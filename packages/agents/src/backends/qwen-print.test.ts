import { expect, test } from 'bun:test';
import type { AcpPrintRequest } from './acp-print.ts';
import { QWEN_PRINT } from './qwen-print.ts';

const REQUEST: AcpPrintRequest = {
    cwd: '/work',
    additionalDirectories: [],
    sessionId: null,
    prompt: [{ type: 'text', text: 'count' }],
    responseFormat: { type: 'jsonSchema', schema: { type: 'object' } },
    model: null,
    effort: null,
    runtimeMode: 'supervised'
};

function added(request: Partial<AcpPrintRequest>): string[] {
    const plain = new Set(QWEN_PRINT.run(REQUEST).args);

    return QWEN_PRINT.run({ ...REQUEST, ...request }).args.filter((arg) => !plain.has(arg));
}

test('a model id of the ACP session is taken apart for the command line', () => {
    expect(added({ model: 'coder' })).toEqual(['--model=coder']);
    expect(added({ model: 'coder(openai)' })).toEqual(['--model=coder', '--auth-type=openai']);
    expect(added({ model: '$runtime|openai|coder(openai)' })).toEqual(['--model=coder', '--auth-type=openai']);
    expect(added({ model: 'coder(large)' })).toEqual(['--model=coder(large)']);
});

test('a folder Qwen would read as two others stays out', () => {
    expect(added({ additionalDirectories: ['/shared', '/one,/two'] })).toEqual(['--include-directories=/shared']);
});

test('a prompt goes over stdin, and a linked file by the path in its text', () => {
    const prompt = [
        { type: 'text', text: 'read /tmp/a.txt' },
        { type: 'resource_link', uri: 'file:///tmp/a.txt', name: 'a.txt' }
    ];

    expect(QWEN_PRINT.run({ ...REQUEST, prompt }).stdin).toBe('read /tmp/a.txt');
});
