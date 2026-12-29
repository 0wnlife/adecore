import type { RuntimeMode } from '@adecore/agent-contracts';
import { isRecord } from '@adecore/utils/record';
import { INTERNAL_ERROR, INVALID_PARAMS, promptText, type AcpPrintEnd, type AcpPrintMode } from './acp-print.ts';

/*
 * Qwen Code's print mode (QwenLM/qwen-code, read at 0.34.0 and never run). Over ACP it refuses `--json-schema` itself, and
 * a run with one ends at the first answer that fits. It keeps its sessions where `qwen --acp` finds them.
 */

// The tool Qwen gives its model for the answer, whose call is the answer itself and no work a person has to see.
const ANSWER_TOOL = 'structured_output';

// How a run ends that found nobody signed in. Qwen never waits for a sign-in outside its own terminal.
const SIGNED_OUT = /^(?:No auth type is selected\.|Qwen OAuth credentials expired\.)/;

// What Qwen puts after the id of a model it lists over ACP, which its command line takes apart from it.
const MODEL_ROUTE = /^(?:\$runtime\|[^|]*\|)?(.+?)(?:\((openai|openai-responses|qwen-oauth|qwen-subscription|gemini|vertex-ai|anthropic)\))?$/;

/*
 * Qwen's `auto-edit` approves every edit, and nothing shows that it stops at the folders of the chat, so the modes
 * between ask-first and full access run as the narrower `default`, in which a run denies what it would ask.
 */
function approvalMode(mode: RuntimeMode): 'default' | 'yolo' {
    return mode === 'full-access' ? 'yolo' : 'default';
}

function modelArgs(model: string | null): string[] {
    const [, id, authType] = (model === null ? null : MODEL_ROUTE.exec(model)) ?? [];

    return [...(id === undefined ? [] : [`--model=${id}`]), ...(authType === undefined ? [] : [`--auth-type=${authType}`])];
}

/* The session updates of ACP for one message of the stream; a subagent's stay out, as the run's last message has all that counts. */
function updatesOf(message: Record<string, unknown>, hidden: Set<string>): Record<string, unknown>[] {
    const content = isRecord(message.message) && Array.isArray(message.message.content) ? message.message.content.filter(isRecord) : [];

    if (typeof message.parent_tool_use_id === 'string') {
        return [];
    }

    return content.flatMap((block): Record<string, unknown>[] => {
        if (message.type === 'assistant' && block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
            return [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: block.text } }];
        }

        if (message.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
            if (block.name === ANSWER_TOOL) {
                hidden.add(block.id);

                return [];
            }

            return [
                {
                    sessionUpdate: 'tool_call',
                    toolCallId: block.id,
                    title: block.name,
                    name: block.name,
                    kind: 'other',
                    status: 'in_progress',
                    rawInput: block.input
                }
            ];
        }

        if (message.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string' && !hidden.has(block.tool_use_id)) {
            const text = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');

            return [
                {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: block.tool_use_id,
                    status: block.is_error === true ? 'failed' : 'completed',
                    content: [{ type: 'content', content: { type: 'text', text } }]
                }
            ];
        }

        return [];
    });
}

function usageOf(usage: unknown): { usage?: Record<string, number> } {
    if (!isRecord(usage) || typeof usage.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') {
        return {};
    }

    const count = (value: unknown): number => (typeof value === 'number' ? value : 0);
    const total = count(usage.total_tokens);

    return {
        usage: {
            inputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
            totalTokens: total === 0 ? usage.input_tokens + usage.output_tokens : total,
            cachedReadTokens: count(usage.cache_read_input_tokens)
        }
    };
}

/* What the last message of a run says of the turn, in ACP's words. */
function endOf(result: Record<string, unknown>): AcpPrintEnd {
    const session = typeof result.session_id === 'string' ? { sessionId: result.session_id } : {};
    const usage = usageOf(result.usage);

    if (result.is_error !== true) {
        const output = 'structured_result' in result ? { output: result.structured_result } : {};

        return { ...session, response: { stopReason: result.terminal_reason === 'model_refusal' ? 'refusal' : 'end_turn', ...output, ...usage } };
    }

    switch (result.terminal_reason) {
        case 'structured_output_missing':
            return { ...session, response: { stopReason: 'end_turn', ...usage } };
        case 'max_turns':
            return { ...session, response: { stopReason: 'max_turn_requests', ...usage } };
        case 'max_tokens':
            return { ...session, response: { stopReason: 'max_tokens', ...usage } };
        default: {
            const message = isRecord(result.error) && typeof result.error.message === 'string' ? result.error.message : 'Qwen Code gave no reason';

            return { ...session, error: { code: INTERNAL_ERROR, message } };
        }
    }
}

/* A run that ended before it had a result, which only says why on stderr. */
function failedStart(exitCode: number | null, stderr: string | null): AcpPrintEnd {
    const said = stderr ?? `Qwen Code ended with ${exitCode === null ? 'a signal' : `code ${exitCode}`} and no answer`;
    // An option it does not know is an old Qwen, not a schema it turned down.
    const schema = /json-schema/i.test(said) && !/unknown argument/i.test(said);

    return { error: { code: schema ? INVALID_PARAMS : INTERNAL_ERROR, message: said } };
}

export const QWEN_PRINT: AcpPrintMode = {
    run: (request) => {
        const approval = approvalMode(request.runtimeMode);
        const hidden = new Set<string>();
        let result: Record<string, unknown> | null = null;
        let messages = 0;

        return {
            args: [
                `--json-schema=${JSON.stringify(request.responseFormat.schema)}`,
                '--output-format=stream-json',
                `--approval-mode=${approval}`,
                ...modelArgs(request.model),
                ...(request.sessionId === null ? [] : [`--resume=${request.sessionId}`]),
                // Qwen splits the value on commas, which would name two other folders.
                ...request.additionalDirectories.filter((folder) => !folder.includes(',')).map((folder) => `--include-directories=${folder}`)
            ],
            stdin: promptText(request.prompt),
            notes:
                request.runtimeMode === 'auto-accept-edits' || request.runtimeMode === 'auto'
                    ? ['Ran without the edits and commands that need approval. Qwen Code cannot ask for it when it answers in a schema.']
                    : [],
            line: (line) => {
                const message: unknown = JSON.parse(line);

                if (!isRecord(message)) {
                    return [];
                }

                messages += 1;

                // Only the last one is the run's; a subagent that failed has one of its own.
                if (message.type === 'result') {
                    result = message;
                }

                return updatesOf(message, hidden);
            },
            end: ({ exitCode, stderr }) => {
                if (result === null) {
                    return failedStart(exitCode, stderr);
                }

                const reason = isRecord(result.error) ? result.error.message : undefined;

                // Qwen signs in before it starts a session, so only a result with nothing before it can be about that.
                return messages === 1 && typeof reason === 'string' && SIGNED_OUT.test(reason) ? { signedOut: true } : endOf(result);
            }
        };
    }
};
