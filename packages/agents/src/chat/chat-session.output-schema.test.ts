import { describe, expect, test } from 'bun:test';
import type { ChatEvent, ChatInfo, ChatItem, ChatOutputSchema, ChatTurnItem } from '@adecore/agent-contracts';
import type { BackendEvent, BackendHost, BackendLaunch, TurnInput } from '../backends/backend.ts';
import { createGrokProvider } from '../providers/acp-vendors.ts';
import type { ChatProvider } from '../providers/provider.ts';
import * as providers from '../testing/providers.ts';
import { flush, info } from './chat-session.fixture.test.ts';
import { ChatSession } from './chat-session.ts';

const COUNT: ChatOutputSchema = { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false };
const WORD: ChatOutputSchema = { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] };

// Neither CLI is given a schema yet, so these two stand in for one that takes it at its start and one that takes it per turn.
const claudeProvider: ChatProvider = {
    ...providers.claudeProvider,
    capabilities: { ...providers.claudeProvider.capabilities, structuredOutput: 'session' }
};
const codexProvider: ChatProvider = {
    ...providers.codexProvider,
    capabilities: { ...providers.codexProvider.capabilities, structuredOutput: 'turn' }
};

interface Started {
    launch: BackendLaunch;
    host: BackendHost;
    sent: TurnInput[];
    gone: boolean;
}

/* A chat whose every process the test speaks for. */
function chat(
    provider: ChatProvider = claudeProvider,
    patch: Partial<ChatInfo> = {},
    items: ChatItem[] = [],
    emit: (event: ChatEvent) => void = () => undefined
) {
    const started: Started[] = [];

    const session = new ChatSession({
        info: info({ provider: provider.kind, selection: provider.catalog.normalize(undefined), ...patch }),
        items,
        env: () => ({}),
        emit,
        persist: () => undefined,
        persistSoon: () => undefined,
        provider: {
            ...provider,
            createBackend: (launch, host) => {
                const process: Started = { launch, host, sent: [], gone: false };
                started.push(process);

                return {
                    get running() {
                        return !process.gone;
                    },
                    pid: null,
                    start: async () => undefined,
                    sendTurn: (input) => {
                        process.sent.push(input);
                    },
                    steerTurn: async () => true,
                    compact: () => undefined,
                    interrupt: () => host.onEvent({ type: 'turn.done', state: 'aborted', costUsd: 0 }),
                    respondApproval: () => false,
                    respondQuestion: () => false,
                    stop: () => undefined,
                    dispose: async () => {
                        process.gone = true;
                    }
                };
            }
        }
    });

    const event = (told: BackendEvent): void => started.at(-1)!.host.onEvent(told);
    const done = (answer?: unknown): void =>
        event({ type: 'turn.done', state: 'done', costUsd: 0, ...(answer === undefined ? {} : { answer: { value: answer } }) });
    const turns = (): ChatTurnItem[] => turnsOf(session);

    return { session, started, event, done, turns };
}

function turnsOf(session: ChatSession): ChatTurnItem[] {
    return session.thread.list().filter((item): item is ChatTurnItem => item.kind === 'turn');
}

describe('what comes of a schema', () => {
    test('a valid answer, an invalid one and none at all all end the turn as done', async () => {
        const run = chat();

        for (const answer of [{ count: 3 }, { count: 'three' }, undefined]) {
            run.session.send('count', { outputSchema: COUNT });
            await flush();
            run.done(answer);
        }

        expect(run.turns().map((turn) => [turn.state, turn.structuredOutput])).toEqual([
            ['done', { state: 'valid', value: { count: 3 } }],
            ['done', { state: 'invalid', errors: ['/count: must be integer'], value: { count: 'three' } }],
            ['done', { state: 'missing' }]
        ]);
        expect(run.session.info.queuePaused ?? false).toBe(false);
    });

    test('a turn that failed or was stopped has no answer, and neither has one that was asked for none', async () => {
        const run = chat();
        run.session.send('count', { outputSchema: COUNT });
        await flush();
        run.event({ type: 'turn.done', state: 'error', costUsd: 0, error: 'overloaded' });
        run.session.send('count', { outputSchema: COUNT });
        await flush();
        run.session.cancel();
        run.session.send('hello');
        await flush();
        run.done();

        expect(run.turns().map((turn) => [turn.state, turn.structuredOutput])).toEqual([
            ['error', undefined],
            ['aborted', undefined],
            ['done', undefined]
        ]);
    });
});

describe('a turn the agent opened, which the next message closes', () => {
    for (const [provider, next] of [
        [claudeProvider, COUNT],
        [codexProvider, undefined]
    ] as const) {
        test(`is missing its answer on ${provider.name} from the moment it is done`, async () => {
            const told: ChatTurnItem[] = [];
            const run = chat(provider, {}, [], (event) => {
                if (event.type === 'item' && event.item.kind === 'turn') {
                    told.push(event.item);
                }
            });
            run.session.send('count', { outputSchema: COUNT });
            await flush();
            run.done({ count: 1 });
            const woken = run.session.wake({ text: 'the task is done', label: 'Task', taskIds: ['task-1'] })!;
            await flush();
            run.session.send('and now?', { outputSchema: next });
            await flush();

            expect(run.turns().find((turn) => turn.id === woken)).toMatchObject({ state: 'done', structuredOutput: { state: 'missing' } });
            expect(told.filter((turn) => turn.state === 'done' && turn.outputSchema !== undefined && turn.structuredOutput === undefined)).toEqual([]);
            expect(run.turns().at(-1)).toMatchObject({ state: 'running' });
        });
    }
});

describe('a schema that is refused', () => {
    test('on a CLI that takes none, before anything starts', () => {
        const run = chat(createGrokProvider({}));

        expect(() => run.session.send('count', { outputSchema: COUNT })).toThrow(expect.objectContaining({ code: 'chat-unsupported' }));
        expect(run.started).toHaveLength(0);
        expect(run.session.thread.list()).toHaveLength(0);
    });

    test('when no answer can be held to it', async () => {
        const run = chat();
        const outputSchema = { type: 'object', properties: { at: { pattern: '^(a+)+$' } } };

        await expect(run.session.sendInput('count', { outputSchema })).rejects.toMatchObject({ code: 'output-schema-invalid' });
        expect(run.started).toHaveLength(0);
    });
});

describe('a CLI that takes a schema at its start', () => {
    test('keeps its process for the same schema, and goes on in a new one for another or none', async () => {
        const run = chat();

        for (const outputSchema of [COUNT, { ...COUNT }, WORD, undefined, undefined]) {
            run.session.send('go', { outputSchema });
            await flush();
            run.event({ type: 'session', agentSessionId: 'conversation', model: null });
            run.done();
        }

        expect(run.started.map(({ launch, sent }) => [launch.outputSchema, launch.resume, sent.length])).toEqual([
            [COUNT, null, 2],
            [WORD, 'conversation', 1],
            [undefined, 'conversation', 2]
        ]);
    });

    test('holds a message with another schema until its background work ended, and says so', async () => {
        const run = chat();
        run.session.send('research');
        await flush();
        run.event({ type: 'task.started', ref: 'agent', taskId: 'agent', description: 'Research', subagentType: null, prompt: null, background: true });
        run.done();

        const asked = run.session.send('count', { outputSchema: COUNT });
        expect(asked.queued).toBe(true);
        expect(run.started).toHaveLength(1);
        expect(run.session.info.queueHeld).toBeDefined();
        expect(run.session.thread.list().findLast((item) => item.kind === 'note')).toMatchObject({
            text: expect.stringContaining('the answer format changed')
        });

        // The CLI reports on the work in a turn of its own, after which the message goes out.
        run.event({ type: 'task.done', ref: 'agent', summary: 'done', ok: true });
        run.event({ type: 'text.done', ref: 'report', text: 'The research is done.' });
        run.done();
        await flush();
        await flush();

        expect(run.started.map(({ launch }) => launch.outputSchema)).toEqual([undefined, COUNT]);
        expect(run.session.info.activeTurnId).toBe(asked.turnId);
    });

    test('a turn it opens by itself answers in the schema of its process', async () => {
        const run = chat();
        run.session.send('count', { outputSchema: COUNT });
        await flush();
        run.done();
        run.event({ type: 'text.done', ref: 'later', text: 'It is four.' });
        run.done({ count: 4 });

        expect(run.turns().map((turn) => [turn.origin, turn.structuredOutput?.state])).toEqual([
            ['user', 'missing'],
            ['agent', 'valid']
        ]);
    });
});

describe('a message with a schema', () => {
    test('waits for a turn of its own when it was sent as a steer, and keeps the schema in the queue', async () => {
        const run = chat(codexProvider);
        run.session.send('work');
        await flush();
        const sent = await run.session.sendInput('count', { delivery: 'steer', outputSchema: COUNT });

        expect(sent.queued).toBe(true);
        expect(run.session.info.queue?.[0]?.outputSchema).toEqual(COUNT);
        run.session.editQueued(run.session.info.queue![0]!.id, 'count again');
        run.done();
        await flush();

        expect(run.started).toHaveLength(1);
        expect(run.started[0]!.sent[1]).toMatchObject({ text: 'count again', outputSchema: COUNT });
    });

    test('lets a plain message steer into its turn', async () => {
        const run = chat();
        run.session.send('count', { outputSchema: COUNT });
        await flush();

        expect(await run.session.sendInput('only the red ones', { delivery: 'steer' })).toMatchObject({ queued: false });
        expect(run.started).toHaveLength(1);
    });

    for (const provider of [claudeProvider, codexProvider]) {
        test(`hands it to the turn that takes up its work on ${provider.name}, and a summary for a fork gets none`, async () => {
            const run = chat(provider);
            run.session.send('count', { outputSchema: COUNT });
            await flush();
            run.done();
            run.session.wake({ text: 'the task is done', label: 'Task', taskIds: ['task-1'] });
            await flush();
            run.done({ count: 5 });
            run.session.wake({ text: 'summarize', label: 'Summary', taskIds: [], summaryFor: 'fork' });
            await flush();
            run.done();

            expect(run.turns().map((turn) => turn.structuredOutput?.state)).toEqual(['missing', 'valid', undefined]);
            expect(run.started.flatMap(({ sent }) => sent.map((input) => input.outputSchema))).toEqual([COUNT, COUNT, undefined]);
        });

        test(`keeps it when the host restarts in the middle of its turn on ${provider.name}`, async () => {
            const turn: ChatTurnItem = {
                id: 'turn-1',
                kind: 'turn',
                createdAt: 1,
                turnId: 'turn-1',
                state: 'running',
                outputSchema: COUNT,
                endedAt: null,
                costUsd: 0
            };
            const run = chat(provider, { activeTurnId: 'turn-1', agentSessionId: 'conversation' }, [turn]);
            await run.session.resume('turn-1', 2, { prompt: 'go on', note: 'restarted', preamble: null });
            run.done({ count: 6 });

            expect(run.started[0]!.sent[0]!.outputSchema).toEqual(COUNT);
            expect(run.started[0]!.launch.outputSchema).toEqual(provider === claudeProvider ? COUNT : undefined);
            expect(run.turns()[0]!.structuredOutput).toEqual({ state: 'valid', value: { count: 6 } });
        });
    }
});
