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

test('a run nobody is signed in for ends as signed out, and an answer with the same words does not', () => {
    const failed = (message: string) => JSON.stringify({ type: 'result', session_id: 's1', is_error: true, num_turns: 0, error: { message } });
    const message = 'No auth type is selected. Please configure an auth type (e.g. via settings or `--auth-type`) before running in non-interactive mode.';

    const end = (...lines: string[]) => {
        const made = QWEN_PRINT.run(REQUEST);
        lines.forEach((line) => made.line(line));

        return made.end({ exitCode: 1, stderr: null });
    };

    expect(end(failed(message))).toEqual({ signedOut: true });
    expect(end(failed('Qwen OAuth credentials expired. Please use /auth to re-authenticate with qwen-oauth.'))).toEqual({ signedOut: true });
    expect(end(failed('Missing API key for OpenAI-compatible auth.'))).toMatchObject({ error: { message: 'Missing API key for OpenAI-compatible auth.' } });

    const answered = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: message }] } });
    expect(end(answered, failed(message))).toMatchObject({ error: { message } });
});
