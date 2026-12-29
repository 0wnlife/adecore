import { isRecord } from '@adecore/utils/record';

// An error is a few sentences; a longer body is not read to its end.
const MAX_ERROR_BYTES = 64 * 1024;

/* The body as text, or null for one that is too long. */
async function shortText(body: ReadableStream<Uint8Array>): Promise<string | null> {
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;

    for await (const chunk of body) {
        bytes += chunk.byteLength;

        if (bytes > MAX_ERROR_BYTES) {
            return null;
        }

        text += decoder.decode(chunk, { stream: true });
    }

    return text + decoder.decode();
}

function namesSchema(body: unknown): boolean {
    if (!isRecord(body)) {
        return false;
    }

    const { code, param, message } = isRecord(body.error) ? body.error : body;

    return (
        code === 'invalid_json_schema' ||
        (typeof param === 'string' && param.startsWith('response_format')) ||
        // Not every API fills in a code or a param for it.
        (typeof message === 'string' && (message.includes('response_format') || message.includes('json_schema')))
    );
}

/*
 * Whether a `/chat/completions` API turned down the `response_format` of a request rather than something else in it.
 * The body may quote the request and with it the key, so this answers only yes or no, and no error of reading it gets out.
 */
export async function refusesSchema(response: Response): Promise<boolean> {
    if ((response.status !== 400 && response.status !== 422) || response.body === null) {
        return false;
    }

    try {
        const text = await shortText(response.body);

        return text !== null && namesSchema(JSON.parse(text));
    } catch {
        return false;
    }
}
