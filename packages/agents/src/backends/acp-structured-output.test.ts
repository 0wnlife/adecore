import { describe, expect, test } from 'bun:test';
import type { ChatOutputSchema } from '@adecore/agent-contracts';
import { run, SPEC, turn, type Frame } from '../testing/acp-backend.fixture.test.ts';
import { fakeAcpV2With } from '../testing/fake-acp-v2.ts';
import type { FakeAcpOptions } from '../testing/fake-acp.ts';
import type { AcpAgentSpec } from './acp-backend.ts';

const COUNT: ChatOutputSchema = { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] };

/* Every turn in order, each to its end, with what the backend said of it and the prompts the agent got. */
async function turns(texts: ReadonlyArray<{ text: string; schema?: ChatOutputSchema }>, fake: ReturnType<typeof run>) {
    await fake.backend.start();
    const ends = [];

    for (const { text, schema } of texts) {
        fake.backend.sendTurn({ ...turn(text), ...(schema === undefined ? {} : { outputSchema: schema }) });
        ends.push(await fake.next('turn.done', (event) => event.promptId === `prompt-${text}`));
    }

    await fake.backend.dispose();

    return { ends, prompts: prompts(fake.sent) };
}

function prompts(sent: readonly Frame[]): Array<Record<string, unknown>> {
    return sent.flatMap((frame) => (frame.method === 'session/prompt' && frame.params ? [frame.params] : []));
}

const versions: Array<[string, () => ReturnType<typeof run>]> = [
    ['1', () => run({ outputSchemas: 'announced' })],
    ['2', () => run({}, {}, SPEC, fakeAcpV2With({ outputSchemas: true }))]
];

describe.each(versions)('an agent of version %s that announces `responseFormat`', (_version, start) => {
    test('gets the schema with the turn that asks for one, and its `output` is the answer', async () => {
        const { ends, prompts: sent } = await turns([{ text: 'answer: {"count":7}', schema: COUNT }, { text: 'hello' }], start());

        expect(sent.map((params) => params.responseFormat)).toEqual([{ type: 'jsonSchema', schema: COUNT }, undefined]);
        expect(ends).toMatchObject([{ state: 'done', answer: { value: { count: 7 } } }, { state: 'done' }]);
        expect(ends[1]).not.toHaveProperty('answer');
    });

    test('a turn that ends without an `output` has no answer', async () => {
        const { ends } = await turns([{ text: 'hello', schema: COUNT }], start());

        expect(ends[0]).toMatchObject({ state: 'done' });
        expect(ends[0]).not.toHaveProperty('answer');
    });

    test('a stopped turn ends as stopped', async () => {
        const fake = start();
        await fake.backend.start();
        fake.backend.sendTurn({ ...turn('slow'), outputSchema: COUNT });
        fake.backend.interrupt();

        expect(await fake.next('turn.done')).toMatchObject({ state: 'aborted' });
        await fake.backend.dispose();
    });
});

test('an answer of `null` is an answer', async () => {
    const { ends } = await turns([{ text: 'answer: null', schema: { type: 'null' } }], run({ outputSchemas: 'announced' }));

    expect(ends[0]).toMatchObject({ answer: { value: null } });
});

test('invalid params refuse the schema only when they are about it and the prompt had one', async () => {
    const { ends } = await turns(
        [
            { text: 'invalid params: responseFormat: unsupported keyword "not"', schema: COUNT },
            { text: 'invalid params: unknown content block', schema: COUNT },
            { text: 'invalid params: schema of a tool' }
        ],
        run({ outputSchemas: 'announced' })
    );

    expect(ends.map((end) => [end.state, end.schemaRefused])).toEqual([
        ['error', true],
        ['error', undefined],
        ['error', undefined]
    ]);
});

test('a turn of version 2 that fails over its schema after the prompt was taken refuses it too', async () => {
    const fails = (error: object): string => `fail: ${JSON.stringify(error)}`;

    const { ends } = await turns(
        [
            { text: fails({ code: -32602, message: 'Invalid params: schema' }), schema: COUNT },
            { text: fails({ code: -32603, message: 'No answer fit the schema' }), schema: COUNT }
        ],
        run({}, {}, SPEC, fakeAcpV2With({ outputSchemas: true }))
    );

    expect(ends.map((end) => [end.state, end.schemaRefused])).toEqual([
        ['error', true],
        ['error', undefined]
    ]);
});

test('an agent that takes no schema says so in its handshake, and a turn with one never reaches it', async () => {
    const cases: Array<[FakeAcpOptions, AcpAgentSpec, boolean]> = [
        [{ outputSchemas: 'announced' }, SPEC, true],
        [{}, SPEC, false]
    ];

    for (const [options, spec, takes] of cases) {
        const told: boolean[] = [];
        const fake = run(options, {}, { ...spec, onOutputSchemas: (value) => told.push(value) });
        const { ends, prompts: sent } = await turns([{ text: 'hello', schema: COUNT }], fake);

        expect([options, told]).toEqual([options, [takes]]);
        expect(sent).toHaveLength(takes ? 1 : 0);
        expect(ends[0]?.state).toBe(takes ? 'done' : 'error');
    }
});
