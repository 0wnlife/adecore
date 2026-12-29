import { expect, test } from 'bun:test';
import type { ChatOutputSchema, ChatTurnItem } from '@adecore/agent-contracts';
import { createCopilotProvider, createGrokProvider } from '../providers/acp-vendors.ts';
import type { ChatProvider } from '../providers/provider.ts';
import { fakeAcpWith, type FakeAcpOptions } from '../testing/fake-acp.ts';
import { inProcess } from '../testing/fake-cli.ts';
import { chatWatch, info } from './chat-session.fixture.test.ts';
import { ChatSession } from './chat-session.ts';

const COUNT: ChatOutputSchema = { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] };

function acpChat(provider: ChatProvider, options: FakeAcpOptions) {
    const cli = inProcess(fakeAcpWith(options));
    const watch = chatWatch();

    const session = new ChatSession({
        info: info({ provider: provider.kind, selection: provider.catalog.normalize(undefined) }),
        items: [],
        env: () => ({}),
        emit: watch.look,
        persist: () => undefined,
        persistSoon: () => undefined,
        provider,
        spawn: cli.spawn
    });

    const ask = async (text: string, outputSchema?: ChatOutputSchema): Promise<ChatTurnItem> => {
        session.send(text, outputSchema === undefined ? {} : { outputSchema });
        await watch.until(() => session.info.activeTurnId === null);

        return session.thread
            .list()
            .filter((item): item is ChatTurnItem => item.kind === 'turn')
            .at(-1)!;
    };

    return { session, cli, ask };
}

test('an ACP agent is asked at its start whether it takes a schema, and the host checks its answer', async () => {
    const provider = createGrokProvider({});
    expect(provider.capabilities.structuredOutput).toBeUndefined();
    expect(provider.structuredOutputKnown?.()).toBe(false);
    const { session, cli, ask } = acpChat(provider, { outputSchemas: 'grok', metaVersion: '1.0.45' });

    expect((await ask('answer: {"count":7}', COUNT)).structuredOutput).toEqual({ state: 'valid', value: { count: 7 } });
    expect((await ask('answer: {"count":"seven"}', COUNT)).structuredOutput).toMatchObject({ state: 'invalid', value: { count: 'seven' } });
    expect((await ask('no answer: no JSON', COUNT)).structuredOutput).toEqual({ state: 'invalid', errors: ['no JSON'] });
    expect((await ask('hello', COUNT)).structuredOutput).toEqual({ state: 'missing' });
    expect((await ask('hello')).structuredOutput).toBeUndefined();
    expect(await ask('invalid params: outputSchema must be a JSON object', COUNT)).toMatchObject({ state: 'error', errorCode: 'output-schema-refused' });

    expect(provider.capabilities.structuredOutput).toBe('turn');
    expect(provider.structuredOutputKnown?.()).toBe(true);
    expect(cli.started).toHaveLength(1);
    await session.dispose();
});

test('an ACP agent that takes none is refused before its first prompt, and after that at the send', async () => {
    const cases: Array<[ChatProvider, FakeAcpOptions]> = [
        [createGrokProvider({}), { metaVersion: '1.0.44' }],
        [createCopilotProvider({}), {}]
    ];

    for (const [provider, options] of cases) {
        const { session, ask } = acpChat(provider, options);

        expect(await ask('history?', COUNT)).toMatchObject({ state: 'error', errorCode: 'output-schema-unsupported' });
        expect(() => session.send('count', { outputSchema: COUNT })).toThrow(expect.objectContaining({ code: 'output-schema-unsupported' }));
        await ask('history?');
        const said = session.thread.list().flatMap((item) => (item.kind === 'assistant' ? [item.text] : []));
        expect(said.at(-1)).toBe('prompts before: 0');
        await session.dispose();
    }
});
