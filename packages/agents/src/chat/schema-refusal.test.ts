import { describe, expect, test } from 'bun:test';
import { refusesSchema } from './schema-refusal.ts';

function refused(body: unknown, status = 400): Promise<boolean> {
    return refusesSchema(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
}

describe('refusesSchema', () => {
    test('knows the ways an API says it does not take the schema', async () => {
        expect(await refused({ error: { message: 'Bad schema', code: 'invalid_json_schema' } })).toBe(true);
        expect(await refused({ error: { message: 'Unsupported parameter', param: 'response_format', code: null } })).toBe(true);
        expect(await refused({ error: { message: 'Bad schema', param: 'response_format.json_schema.schema' } }, 422)).toBe(true);
        expect(await refused({ error: { message: 'This response_format type is unavailable now', code: 'invalid_request_error', param: null } })).toBe(true);
        expect(await refused({ object: 'error', message: 'json_schema is not supported', code: 400 })).toBe(true);
    });

    test('is not misled by another error, another status or a body it cannot read', async () => {
        expect(await refused({ error: { message: 'Too many tokens', param: 'messages', code: 'context_length_exceeded' } })).toBe(false);
        expect(await refused({ error: { code: 'invalid_json_schema' } }, 401)).toBe(false);
        expect(await refused({ error: { code: 'invalid_json_schema' } }, 500)).toBe(false);
        expect(await refused('<html>response_format</html>')).toBe(false);
        expect(await refused('null')).toBe(false);
        expect(await refused('')).toBe(false);
        expect(await refusesSchema(new Response(null, { status: 400 }))).toBe(false);
    });

    test('gives up on a long body and lets go of it', async () => {
        let cancelled = false;

        const body = new ReadableStream<Uint8Array>({
            pull: (controller) => controller.enqueue(new Uint8Array(16 * 1024).fill(32)),
            cancel: () => {
                cancelled = true;
            }
        });

        expect(await refusesSchema(new Response(body, { status: 400 }))).toBe(false);
        expect(cancelled).toBe(true);
    });

    test('a body that breaks off is no refusal and no error', async () => {
        const body = new ReadableStream<Uint8Array>({ start: (controller) => controller.error(new Error('reset with api-key')) });

        expect(await refusesSchema(new Response(body, { status: 400 }))).toBe(false);
    });
});
