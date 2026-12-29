import type { RuntimeMode } from '@adecore/agent-contracts';
import { isRecord } from '@adecore/utils/record';
import { olderThan } from './acp-backend.ts';
import { INTERNAL_ERROR, INVALID_PARAMS, promptText, type AcpPrintEnd, type AcpPrintMode } from './acp-print.ts';

/*
 * Antigravity's print mode, as agy 1.6.5 ran it. It keeps its conversations where `agy acp` finds them, ends cleanly on a
 * SIGTERM, and denies a call that would ask with exit code 0, so what it says decides and never the code.
 */

// The oldest agy whose `accept-edits` was seen to keep every edit inside the folders it was given; 1.6.2 did not.
const EDITS_STAY_INSIDE = '1.6.5';

const EFFORTS: ReadonlySet<string> = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

// Over a person's own `always-proceed`, which would let a run do more than the mode it is given.
const ASK_FIRST = JSON.stringify({ agentMode: '', toolPermission: 'request-review' });

/*
 * What agy 1.6.5 says when nobody is signed in. Without a terminal it leaves at once; with one, such as the console of a
 * Windows host, it first prints a link and waits a minute for a code nobody can paste. It signs in before anything else,
 * so these count only until its first line on stdout, and never once a model could have written them.
 */
const WAITS_FOR_SIGN_IN = 'Authentication required. Please visit the URL to log in:';
const SIGNED_OUT = 'authentication failed or timed out';

type Rights = 'ask' | 'edits' | 'all';

/* `auto` gets the rights of accept-edits: agy's own auto mode was never compared with what it does over ACP. */
function rightsOf(mode: RuntimeMode, version: string | null): Rights {
    if (mode === 'full-access') {
        return 'all';
    }

    return mode === 'supervised' || version === null || !/^\D*\d+\.\d+\.\d+/.test(version) || olderThan(version, EDITS_STAY_INSIDE) ? 'ask' : 'edits';
}

const RIGHTS_ARGS: Record<Rights, readonly string[]> = {
    ask: [`--settings=${ASK_FIRST}`],
    edits: ['--mode=accept-edits', `--settings=${ASK_FIRST}`],
    all: ['--dangerously-skip-permissions']
};

function noteOf(mode: RuntimeMode, rights: Rights): string[] {
    if (mode === 'supervised' || rights === 'all') {
        return [];
    }

    const denied = rights === 'ask' ? 'edits and commands' : 'commands';

    return [`Ran without the ${denied} that need approval. Antigravity cannot ask for it when it answers in a schema.`];
}

interface Usage {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedReadTokens: number;
    thoughtTokens: number;
}

const USAGE_FIELDS: ReadonlyArray<[keyof Usage, string]> = [
    ['inputTokens', 'input_tokens'],
    ['outputTokens', 'output_tokens'],
    ['totalTokens', 'total_tokens'],
    ['cachedReadTokens', 'cache_read_tokens'],
    ['thoughtTokens', 'thinking_tokens']
];

/* The session updates of ACP for one step. A tool comes twice, when it starts and when it ended, or once when it was quick. */
function updatesOf(step: Record<string, unknown>, started: Set<string>): Record<string, unknown>[] {
    if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        return [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.text_delta } }];
    }

    if (step.step_type !== 'tool') {
        return [];
    }

    const info = isRecord(step.tool_info) ? step.tool_info : {};
    const toolCallId = `${String(step.conversation_id)}-${String(step.step_index)}`;
    const updates: Record<string, unknown>[] = [];

    if (!started.has(toolCallId)) {
        started.add(toolCallId);

        updates.push({
            sessionUpdate: 'tool_call',
            toolCallId,
            title: String(step.tool_name),
            name: String(step.tool_name),
            kind: 'other',
            status: 'in_progress',
            rawInput: info.parameters
        });
    }

    if (step.state === 'DONE' || step.state === 'ERROR') {
        const said = isRecord(info.error) ? info.error.message : info.output;

        updates.push({
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: step.state === 'DONE' ? 'completed' : 'failed',
            content: typeof said === 'string' ? [{ type: 'content', content: { type: 'text', text: said } }] : []
        });
    }

    return updates;
}

/* `version` is the agy that will run, null while the host does not know it. */
export function antigravityPrint(version: () => string | null): AcpPrintMode {
    return {
        run: (request) => {
            const rights = rightsOf(request.runtimeMode, version());
            const started = new Set<string>();
            const usage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedReadTokens: 0, thoughtTokens: 0 };
            let result: Record<string, unknown> | null = null;
            let lines = 0;
            let waited = false;

            return {
                args: [
                    `--json-schema=${JSON.stringify(request.responseFormat.schema)}`,
                    // The prompt over stdin, since a command line has a limit and other users of the machine can read it.
                    '--input-format=stream-json',
                    '--output-format=stream-json',
                    ...RIGHTS_ARGS[rights],
                    ...(request.model === null ? [] : [`--model=${request.model}`]),
                    ...(request.effort === null || !EFFORTS.has(request.effort) ? [] : [`--effort=${request.effort}`]),
                    ...(request.sessionId === null ? [] : [`--conversation=${request.sessionId}`]),
                    ...request.additionalDirectories.map((folder) => `--add-dir=${folder}`)
                ],
                stdin: `${JSON.stringify({ event: 'user', message: { content: promptText(request.prompt) } })}\n`,
                notes: noteOf(request.runtimeMode, rights),
                waits: (line) => {
                    waited ||= lines === 0 && line.trim() === WAITS_FOR_SIGN_IN;

                    return waited;
                },
                line: (line) => {
                    lines += 1;
                    const frame: unknown = JSON.parse(line);

                    if (isRecord(frame) && isRecord(frame.result)) {
                        result = frame.result;
                    }

                    if (!isRecord(frame) || !isRecord(frame.step_update)) {
                        return [];
                    }

                    const step = frame.step_update;

                    // The result counts the whole conversation, so a run that continued one adds up its own steps.
                    if (isRecord(step.usage)) {
                        for (const [field, name] of USAGE_FIELDS) {
                            const count = step.usage[name];
                            usage[field] += typeof count === 'number' ? count : 0;
                        }
                    }

                    return updatesOf(step, started);
                },
                end: ({ exitCode, stderr }): AcpPrintEnd => {
                    if (waited || (lines === 1 && result?.status === 'ERROR' && result.error === SIGNED_OUT)) {
                        return { signedOut: true };
                    }

                    if (result === null) {
                        const said = stderr ?? `agy ended with ${exitCode === null ? 'a signal' : `code ${exitCode}`} and no answer`;

                        return { error: { code: /invalid --json-schema/i.test(said) ? INVALID_PARAMS : INTERNAL_ERROR, message: said } };
                    }

                    const id = result.conversation_id;
                    const session = typeof id === 'string' && id !== '' ? { sessionId: id } : {};

                    if (result.status !== 'SUCCESS') {
                        const message = typeof result.error === 'string' && result.error !== '' ? result.error : 'agy gave no reason';

                        return { ...session, error: { code: INTERNAL_ERROR, message } };
                    }

                    return {
                        ...session,
                        response: {
                            stopReason: 'end_turn',
                            ...('structured_output' in result ? { output: result.structured_output } : {}),
                            usage
                        }
                    };
                }
            };
        }
    };
}
