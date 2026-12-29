import { randomUUID } from 'node:crypto';
import type { ChatOutputSchema, RuntimeMode } from '@adecore/agent-contracts';
import { isRecord } from '@adecore/utils/record';
import { ChatChild, readStreamLines, spawnChatProcess, type ChatProcess, type ChatSpawnOptions, type SpawnChatProcess } from '../chat-process.ts';
import { errorText } from '../error-text.ts';
import { createAcpBackend, type AcpAgentSpec } from './acp-backend.ts';
import { ACP_AUTH_REQUIRED } from './acp-protocol.ts';
import type { ApprovalDecision, BackendChange, BackendEvent, BackendHost, BackendInterrupt, BackendLaunch, ChatBackend, TurnInput } from './backend.ts';
import type { JsonRpcFrame } from './json-rpc-transport.ts';

/*
 * A turn in a JSON Schema on an agent that takes none over ACP but has a print mode that does. The backend asks for it as
 * it asks every agent, with ACP's `session/prompt` and its `responseFormat`; `printingAgent` stands in for the agent's
 * process, turns that request into one run of the print mode and what the run says into the answer to it.
 */

/* What one run is asked, in the words of ACP's own requests. */
export interface AcpPrintRequest {
    cwd: string;
    additionalDirectories: readonly string[];
    // The session the run continues; null starts a new one.
    sessionId: string | null;
    // Text, and a `resource_link` for every attached file, which the text names by its path as well.
    prompt: readonly unknown[];
    responseFormat: { type: 'jsonSchema'; schema: ChatOutputSchema };
    // The agent's own model id; null leaves the choice to the agent.
    model: string | null;
    // The reasoning effort picked for it, as the host's catalog names it.
    effort: string | null;
    // What the run may do. Nobody can be asked during one, so a call that would ask has to be denied.
    runtimeMode: RuntimeMode;
}

/*
 * How a run ended: the response to the prompt, the JSON-RPC error of one that failed, or that nobody is signed in to the
 * agent. The last carries no words of the agent, since those may hold a link to sign in with.
 */
export type AcpPrintEnd = {
    // The session the run was in, which the chat goes on in.
    sessionId?: string;
} & ({ response: { stopReason: string; output?: unknown; usage?: unknown } } | { error: { code: number; message: string } } | { signedOut: true });

export interface AcpPrintExit {
    // Null when the run ended on a signal.
    exitCode: number | null;
    stderr: string | null;
}

/* One run of the print mode. */
export interface AcpPrintRun {
    // The arguments after the executable.
    args: readonly string[];
    // Written to the run's stdin, which is closed after it.
    stdin?: string;
    env?: Readonly<Record<string, string>>;
    // What a person has to know of this run, such as rights it is narrower in than the chat.
    notes?: readonly string[];
    // A line of its output; what it returns are ACP session updates, shown as they come.
    line(line: string): readonly Record<string, unknown>[];
    // A line of its stderr; true ends the run now, for one that waits for something nobody can give it.
    waits?(line: string): boolean;
    end(exit: AcpPrintExit): AcpPrintEnd;
}

/* The print mode of one agent. */
export interface AcpPrintMode {
    run(request: AcpPrintRequest): AcpPrintRun;
}

// JSON-RPC's codes for a run that failed, and for one whose schema the agent turned down.
export const INTERNAL_ERROR = -32603;
export const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;

// How long the end of a run waits for the rest of its output; a process it started may hold the pipe open.
const OUTPUT_DRAIN_MS = 250;

/* The text of a prompt's blocks. A file goes by its path, which the backend already put in the text. */
export function promptText(prompt: readonly unknown[]): string {
    return prompt.flatMap((block) => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n\n');
}

interface PrintingAgentOptions {
    name: string;
    mode: AcpPrintMode;
    request: Pick<AcpPrintRequest, 'cwd' | 'additionalDirectories' | 'model' | 'effort' | 'runtimeMode'>;
    // The session the next run continues, asked per run.
    sessionId(): string | null;
    onSession(sessionId: string): void;
    onNote(text: string): void;
    onSignedOut(): void;
    // The process of the run, null once it ended.
    onRun(pid: number | null): void;
    spawn?: SpawnChatProcess;
}

async function withinDrain(reading: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const drained = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, OUTPUT_DRAIN_MS);
    });

    await Promise.race([reading, drained]);
    clearTimeout(timer);
}

interface OpenRun {
    child: ChatChild;
    cancelled: boolean;
}

/* A process whose stderr `onLine` reads as it comes, beside the tail that is kept for its end. */
function withStderrLines(spawn: SpawnChatProcess, onLine: (line: string) => void): SpawnChatProcess {
    return (launch) => {
        const started = spawn(launch);

        if (started.stderr === undefined) {
            return started;
        }

        const [tail, lines] = started.stderr.tee();
        void readStreamLines(lines, onLine, () => undefined).catch(() => undefined);

        return { pid: started.pid, stdin: started.stdin, stdout: started.stdout, stderr: tail, kill: (signal) => started.kill(signal) };
    };
}

/* A process that speaks ACP and has none behind it until a prompt comes, which runs the agent's print mode once. */
function printingAgent(options: PrintingAgentOptions): SpawnChatProcess {
    return (launch: ChatSpawnOptions): ChatProcess => {
        const encoder = new TextEncoder();
        let output: ReadableStreamDefaultController<Uint8Array> | null = null;
        let run: OpenRun | null = null;
        let leaving = false;
        let gone = false;

        const stdout = new ReadableStream<Uint8Array>({
            start: (controller) => {
                output = controller;
            }
        });

        const say = (frame: JsonRpcFrame): void => {
            if (!gone) {
                output?.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`));
            }
        };

        const leave = (): void => {
            if (gone) {
                return;
            }

            gone = true;
            output?.close();
            // What was said last is read before the exit is heard, as with a real process.
            setImmediate(() => launch.onExit(0, null));
        };

        const closeRun = (): void => {
            run = null;
            options.onRun(null);

            if (leaving) {
                leave();
            }
        };

        const prompt = (id: unknown, params: Record<string, unknown>): void => {
            const answer = (end: AcpPrintEnd): void => {
                if (end.sessionId !== undefined) {
                    options.onSession(end.sessionId);
                }

                if ('signedOut' in end) {
                    options.onSignedOut();
                    say({ id: id as number, error: { code: ACP_AUTH_REQUIRED, message: `${options.name} is not signed in` } });
                } else {
                    say({ id: id as number, ...('error' in end ? { error: end.error } : { result: end.response }) });
                }
            };

            const fail = (error: unknown): void => answer({ error: { code: INTERNAL_ERROR, message: errorText(error) } });

            if (run !== null) {
                fail(`${options.name} answers one prompt at a time in this mode`);

                return;
            }

            let reading: Promise<void> = Promise.resolve();
            let made: AcpPrintRun;
            let opened: OpenRun;

            try {
                made = options.mode.run({
                    ...options.request,
                    sessionId: options.sessionId(),
                    prompt: params.prompt as unknown[],
                    responseFormat: params.responseFormat as AcpPrintRequest['responseFormat']
                });

                const waits = (line: string): void => {
                    if (made.waits?.(line) === true) {
                        void opened.child.end();
                    }
                };

                const child = new ChatChild({
                    command: [launch.command[0]!, ...made.args],
                    cwd: launch.cwd,
                    env: { ...launch.env, ...made.env },
                    spawn: withStderrLines(options.spawn ?? spawnChatProcess, waits),
                    onExit: (exitCode, stderr) => {
                        void withinDrain(reading).then(() => {
                            let end: AcpPrintEnd;

                            try {
                                end = made.end({ exitCode, stderr });
                            } catch (error) {
                                end = { error: { code: INTERNAL_ERROR, message: errorText(error) } };
                            }

                            answer(
                                opened.cancelled
                                    ? { ...(end.sessionId === undefined ? {} : { sessionId: end.sessionId }), response: { stopReason: 'cancelled' } }
                                    : end
                            );

                            closeRun();
                        });
                    }
                });

                opened = { child, cancelled: false };
            } catch (error) {
                fail(error);

                return;
            }

            run = opened;
            options.onRun(opened.child.pid);

            for (const note of made.notes ?? []) {
                options.onNote(note);
            }

            const update = (line: string): void => {
                let entries: readonly Record<string, unknown>[] = [];

                try {
                    entries = made.line(line);
                } catch {
                    // A line nobody can read costs that line; the end of the run says what came of it.
                }

                for (const entry of entries) {
                    say({ method: 'session/update', params: { sessionId: params.sessionId, update: entry } });
                }
            };

            reading = readStreamLines(opened.child.process.stdout, update, () => undefined).catch(() => undefined);

            try {
                if (made.stdin !== undefined) {
                    opened.child.process.stdin.write(made.stdin);
                    opened.child.process.stdin.flush();
                }

                opened.child.process.stdin.end();
            } catch {
                // A run that left before it read its prompt says why at its end.
            }
        };

        const receive = (line: string): void => {
            const frame = JSON.parse(line) as JsonRpcFrame;
            const params = isRecord(frame.params) ? frame.params : {};

            switch (frame.method) {
                case 'initialize':
                    say({
                        id: frame.id!,
                        result: {
                            protocolVersion: 1,
                            agentCapabilities: {
                                sessionCapabilities: { resume: {} },
                                promptCapabilities: { responseFormat: { jsonSchema: {} } }
                            }
                        }
                    });

                    break;
                case 'session/new':
                    // The run names the session, so this id is only ever said between the backend and this process.
                    say({ id: frame.id!, result: { sessionId: randomUUID() } });

                    break;
                case 'session/resume':
                    // Only the run opens the session, and says so if it is gone.
                    say({ id: frame.id!, result: {} });

                    break;
                case 'session/prompt':
                    prompt(frame.id, params);

                    break;
                case 'session/cancel':
                    if (run !== null) {
                        run.cancelled = true;
                        void run.child.end();
                    }

                    break;
                default:
                    if (frame.id !== undefined) {
                        say({ id: frame.id, error: { code: METHOD_NOT_FOUND, message: `${String(frame.method)} is not part of a print mode` } });
                    }
            }
        };

        return {
            pid: 0,
            stdin: {
                // The backend writes one whole frame at a time.
                write: (chunk) => receive(chunk),
                flush: () => undefined,
                end: () => {
                    leaving = true;

                    if (run === null) {
                        leave();
                    }
                }
            },
            stdout,
            kill: (signal) => {
                leaving = true;

                if (run === null) {
                    leave();
                } else {
                    run.child.process.kill(signal);
                }
            }
        };
    };
}

/*
 * The backend of an agent that speaks ACP and answers in a schema only in its print mode. A chat runs on the agent's ACP
 * process, and a turn with a schema on a run of the print mode in the same session: a process started for such a turn
 * (`BackendLaunch.outputSchema`) is that run alone. A host learns only from the agent's handshake that it takes no schema
 * over ACP, so the first such turn finds the ACP process running, which then ends before the run starts, since two
 * processes in one session overwrite each other's history.
 */
class AcpPrintBackend implements ChatBackend {
    private readonly launch: BackendLaunch;
    private readonly host: BackendHost;
    private readonly spec: AcpAgentSpec;
    private readonly mode: AcpPrintMode;
    private inner: ChatBackend;
    private printing: boolean;
    // Whether the agent takes a schema over ACP itself, once its process said so.
    private takesSchemas = false;
    // The session as the agent knows it; null while it has none with anything said in it.
    private sessionId: string | null;
    private runPid: number | null = null;
    // Set between the end of the ACP process and the start of the run.
    private moving: { stopped: boolean } | null = null;
    private disposed = false;
    private leaving: Promise<void> | null = null;
    private lastSession: Extract<BackendEvent, { type: 'session' }> | null = null;
    private signedOut = false;
    // Set where the turn came to a process started for another kind of turn, which the next message must not get.
    private moved = false;
    readonly steerTurn?: (input: TurnInput) => Promise<boolean>;
    readonly stopTask?: (taskId: string) => void;

    constructor(launch: BackendLaunch, host: BackendHost, spec: AcpAgentSpec, mode: AcpPrintMode) {
        this.launch = launch;
        this.host = host;
        this.spec = spec;
        this.mode = mode;
        this.sessionId = launch.resume;
        this.printing = launch.outputSchema !== undefined;
        this.inner = this.printing ? this.printer() : this.agent();

        if (this.inner.steerTurn !== undefined) {
            this.steerTurn = (input) => (this.printing ? Promise.resolve(false) : this.inner.steerTurn!(input));
        }

        if (this.inner.stopTask !== undefined) {
            this.stopTask = (taskId) => this.inner.stopTask?.(taskId);
        }
    }

    private agent(): ChatBackend {
        const backend: ChatBackend = createAcpBackend({
            ...this.spec,
            onOutputSchemas: (takes) => {
                this.takesSchemas = takes;
                this.spec.onOutputSchemas?.(takes);
            }
        })(this.launch, {
            onEvent: (event) => {
                if (this.inner === backend && !this.printing) {
                    this.heardAgent(event);
                }
            }
        });

        return backend;
    }

    private heardAgent(event: BackendEvent): void {
        if (event.type === 'session.lost') {
            this.sessionId = null;
        }

        this.host.onEvent(event);
    }

    private printer(): ChatBackend {
        const { launch, spec } = this;

        const backend: ChatBackend = createAcpBackend({
            name: spec.name,
            ...(spec.kind === undefined ? {} : { kind: spec.kind }),
            ...(spec.env === undefined ? {} : { env: spec.env }),
            ...(spec.client === undefined ? {} : { client: spec.client }),
            ...(spec.model === undefined ? {} : { model: spec.model }),
            ...(spec.onUsage === undefined ? {} : { onUsage: spec.onUsage })
        })(
            {
                ...launch,
                resume: this.sessionId,
                // None go along, which `noteServers` says.
                mcpServers: [],
                spawn: printingAgent({
                    name: spec.name,
                    mode: this.mode,
                    request: {
                        cwd: launch.cwd,
                        additionalDirectories: launch.folders ?? [],
                        model: spec.model === undefined ? launch.selection.model : spec.model(launch.selection),
                        effort: typeof launch.selection.options.effort === 'string' ? launch.selection.options.effort : null,
                        runtimeMode: launch.runtimeMode
                    },
                    sessionId: () => this.sessionId,
                    onSession: (sessionId) => this.namedSession(sessionId),
                    onNote: (text) => this.host.onEvent({ type: 'note', level: 'warning', text }),
                    onSignedOut: () => {
                        this.signedOut = true;
                    },
                    onRun: (pid) => {
                        this.runPid = pid;
                    },
                    ...(launch.spawn ? { spawn: launch.spawn } : {})
                })
            },
            {
                onEvent: (event) => {
                    if (this.inner === backend) {
                        this.heardRun(event);
                    }
                }
            }
        );

        return backend;
    }

    private heardRun(event: BackendEvent): void {
        if (event.type === 'session') {
            // The id in it is the stand-in's own.
            this.lastSession = { ...event, agentSessionId: this.sessionId };
            this.host.onEvent(this.lastSession);
        } else if (event.type === 'turn.done') {
            const signIn = this.signedOut && event.state === 'error';
            this.signedOut = false;
            this.host.onEvent({
                ...event,
                ...(this.moved || signIn ? { replaceProcess: true } : {}),
                ...(signIn ? { signIn, error: `${this.spec.name} is not signed in.${this.spec.loginHint ? ` ${this.spec.loginHint}` : ''}` } : {})
            });
        } else {
            this.host.onEvent(event);
        }
    }

    private namedSession(sessionId: string): void {
        if (this.sessionId === sessionId) {
            return;
        }

        this.sessionId = sessionId;

        if (this.lastSession !== null) {
            this.host.onEvent({ ...this.lastSession, agentSessionId: sessionId });
        }
    }

    get running(): boolean {
        return this.moving !== null || this.inner.running;
    }

    get pid(): number | null {
        return this.printing ? this.runPid : this.inner.pid;
    }

    start(): Promise<void> {
        return this.inner.start();
    }

    sendTurn(input: TurnInput): void {
        if (this.printing || input.outputSchema === undefined || this.takesSchemas) {
            this.print(input);
        } else {
            void this.move(input);
        }
    }

    private print(input: TurnInput): void {
        if (this.printing) {
            this.noteServers();
        }

        this.inner.sendTurn(input);
    }

    /*
     * The one place that says what a run does with the host's MCP servers: it gets none of them. A print mode takes them
     * only from a file or its command line, and either would show their tokens to others.
     */
    private noteServers(): void {
        const names = (this.launch.mcpServers ?? []).map((server) => server.name);

        if (names.length > 0) {
            this.host.onEvent({
                type: 'note',
                level: 'warning',
                text: `Ran without these MCP servers: ${names.join(', ')}. ${this.spec.name} cannot load them when it answers in a schema.`
            });
        }
    }

    /* Ends the ACP process and runs the turn in the print mode. */
    private async move(input: TurnInput): Promise<void> {
        const agent = this.inner;
        const moving = { stopped: false };
        this.moving = moving;
        this.printing = true;
        this.moved = true;

        const end = (state: 'aborted' | 'error', error?: string): void =>
            this.host.onEvent({
                type: 'turn.done',
                ...(input.promptId === undefined ? {} : { promptId: input.promptId }),
                state,
                costUsd: 0,
                ...(error === undefined ? {} : { error }),
                replaceProcess: true
            });

        try {
            this.leaving = agent.dispose();
            await this.leaving;

            if (this.disposed) {
                return;
            }

            const printer = this.printer();
            this.inner = printer;
            await printer.start();
            this.moving = null;

            if (this.disposed) {
                return;
            }

            if (moving.stopped) {
                end('aborted');
            } else {
                this.print(input);
            }
        } catch (error) {
            this.moving = null;

            if (!this.disposed) {
                end('error', errorText(error));
            }
        }
    }

    compact(): void {
        this.inner.compact();
    }

    reconfigure(change: BackendChange): Promise<boolean> {
        return this.printing ? Promise.resolve(false) : this.inner.reconfigure!(change);
    }

    interrupt(stop?: BackendInterrupt): void {
        if (this.moving !== null) {
            this.moving.stopped = true;
        } else {
            this.inner.interrupt(stop);
        }
    }

    respondApproval(requestId: string, decision: ApprovalDecision, message?: string): boolean {
        return this.inner.respondApproval(requestId, decision, message);
    }

    respondQuestion(requestId: string, answers: Record<string, string>): boolean {
        return this.inner.respondQuestion(requestId, answers);
    }

    declineRequest(requestId: string, message: string): boolean {
        return this.inner.declineRequest!(requestId, message);
    }

    stop(): void {
        this.inner.stop();
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        await Promise.all([this.leaving, this.inner.dispose()]);
    }
}

/* The `createBackend` of a provider whose agent speaks ACP and answers in a schema only in its print mode. */
export function createAcpPrintBackend(spec: AcpAgentSpec, mode: AcpPrintMode): (launch: BackendLaunch, host: BackendHost) => ChatBackend {
    return (launch, host) => new AcpPrintBackend(launch, host, spec, mode);
}
