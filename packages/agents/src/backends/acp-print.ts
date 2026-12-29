import { errorText } from '../error-text.ts';
import { createAcpBackend, type AcpAgentSpec } from './acp-backend.ts';
import { printingAgent } from './acp-print-agent.ts';
import type { AcpPrintMode, AcpPrintUsage } from './acp-print-mode.ts';
import { promptUsageOf } from './acp-protocol.ts';
import type { ApprovalDecision, BackendChange, BackendEvent, BackendHost, BackendInterrupt, BackendLaunch, ChatBackend, TurnInput } from './backend.ts';
import { atLeast } from './version.ts';

/*
 * A turn in a JSON Schema on an agent that takes none over ACP but has a print mode that does. The backend asks for it as
 * it asks every agent, with ACP's `session/prompt` and its `responseFormat`; `printingAgent` stands in for the agent's
 * process, turns that request into one run of the print mode and what the run says into the answer to it.
 */

/* On the agent's ACP process. */
interface OnAgent {
    on: 'agent';
    backend: ChatBackend;
    // The session this process opened and nothing was sent to yet; null once it is the chat's own.
    unused: string | null;
}

/* From the end of the ACP process until the run may start. */
interface Moving {
    on: 'moving';
    leaving: Promise<void>;
    // What the turn goes on to, once the ACP process is gone.
    next: Printing | null;
    // `turn` for a person who stopped the turn, `process` for a host that lets the whole process go.
    stopped: 'turn' | 'process' | null;
}

/* On runs of the print mode. */
interface Printing {
    on: 'printing';
    backend: ChatBackend;
    // The turn came to a process started for another kind of turn, which the next message must not get.
    moved: boolean;
    // The process of the run; null between two.
    pid: number | null;
    // Why the run gave no answer, for the end of its turn.
    failure: 'signed-out' | 'session-lost' | null;
    session: Extract<BackendEvent, { type: 'session' }> | null;
}

type PrintState = OnAgent | Moving | Printing | { on: 'gone'; leaving: Promise<void> };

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
    private state: PrintState;
    // What the chat runs with now, which a change in place moved on from the launch.
    private setup: BackendChange;
    // Whether this chat's own process answers in a schema either way, over ACP or in the print mode.
    takesOutputSchema: boolean;
    // Whether the ACP process said that it takes no schema and is an agent the print mode is known to work on.
    private printsSchemas = false;
    // The session as the agent knows it; null while it has none with anything said in it.
    private sessionId: string | null;
    readonly steerTurn?: (input: TurnInput) => Promise<boolean>;
    readonly stopTask?: (taskId: string) => void;

    constructor(launch: BackendLaunch, host: BackendHost, spec: AcpAgentSpec, mode: AcpPrintMode) {
        this.launch = launch;
        this.host = host;
        this.spec = spec;
        this.mode = mode;
        this.sessionId = launch.resume;
        this.takesOutputSchema = launch.outputSchema !== undefined;
        this.setup = { selection: launch.selection, runtimeMode: launch.runtimeMode };
        const state = launch.outputSchema === undefined ? this.onAgent() : this.onRuns(false);
        this.state = state;

        if (state.backend.steerTurn !== undefined) {
            this.steerTurn = (input) => (this.state.on === 'agent' ? this.state.backend.steerTurn!(input) : Promise.resolve(false));
        }

        if (state.backend.stopTask !== undefined) {
            this.stopTask = (taskId) => this.backend?.stopTask?.(taskId);
        }
    }

    private get gone(): boolean {
        return this.state.on === 'gone';
    }

    private get backend(): ChatBackend | null {
        return this.state.on === 'agent' || this.state.on === 'printing' ? this.state.backend : null;
    }

    private onAgent(): OnAgent {
        const backend = createAcpBackend({
            ...this.spec,
            onOutputSchemas: (takes, version) => {
                this.printsSchemas = !takes && printsOn(this.mode, version);
                this.takesOutputSchema = takes || this.printsSchemas;
                this.spec.onOutputSchemas?.(takes, version);
            }
        })(this.launch, {
            onEvent: (event) => {
                if (this.state === state) {
                    this.heardAgent(state, event);
                }
            }
        });

        const state: OnAgent = { on: 'agent', backend, unused: null };

        return state;
    }

    /*
     * A session nothing was sent to is no session to go on in: its agent may never have kept it, and it did not hear the
     * host's instructions. So the host hears its id only with the first message.
     */
    private heardAgent(state: OnAgent, event: BackendEvent): void {
        if (event.type === 'session.lost') {
            this.sessionId = null;
        }

        if (event.type === 'session' && event.agentSessionId !== null && event.agentSessionId !== this.sessionId) {
            state.unused = event.agentSessionId;
            this.host.onEvent({ ...event, agentSessionId: null });
        } else {
            this.host.onEvent(event);
        }
    }

    private usedSession(state: OnAgent): void {
        if (state.unused !== null) {
            this.sessionId = state.unused;
            state.unused = null;
            this.host.onEvent({ type: 'session', agentSessionId: this.sessionId, model: null });
        }
    }

    private onRuns(moved: boolean): Printing {
        const { launch, spec, setup } = this;

        const backend = createAcpBackend({
            name: spec.name,
            ...(spec.kind === undefined ? {} : { kind: spec.kind }),
            ...(spec.env === undefined ? {} : { env: spec.env }),
            ...(spec.client === undefined ? {} : { client: spec.client }),
            ...(spec.model === undefined ? {} : { model: spec.model })
        })(
            {
                ...launch,
                ...setup,
                resume: this.sessionId,
                // None go along, which `noteServers` says.
                mcpServers: [],
                spawn: printingAgent({
                    name: spec.name,
                    mode: this.mode,
                    request: {
                        cwd: launch.cwd,
                        additionalDirectories: launch.folders ?? [],
                        model: this.agentModel(),
                        effort: typeof setup.selection.options.effort === 'string' ? setup.selection.options.effort : null,
                        runtimeMode: setup.runtimeMode
                    },
                    sessionId: () => this.sessionId,
                    onSession: (sessionId) => this.namedSession(state, sessionId),
                    onNote: (text) => this.warn(text),
                    onUsage: (usage) => this.reportUsage(usage),
                    onSignedOut: () => {
                        state.failure = 'signed-out';
                    },
                    onSessionLost: () => {
                        state.failure = 'session-lost';
                    },
                    onRun: (pid) => {
                        state.pid = pid;
                    },
                    ...(launch.spawn ? { spawn: launch.spawn } : {})
                })
            },
            {
                onEvent: (event) => {
                    if (this.printsNow(state)) {
                        this.heardRun(state, event);
                    }
                }
            }
        );

        const state: Printing = { on: 'printing', backend, moved, pid: null, failure: null, session: null };

        return state;
    }

    private printsNow(state: Printing): boolean {
        return this.state === state || (this.state.on === 'moving' && this.state.next === state);
    }

    private agentModel(): string | null {
        const { selection } = this.setup;

        return this.spec.model === undefined ? selection.model : this.spec.model(selection);
    }

    private warn(text: string): void {
        this.host.onEvent({ type: 'note', level: 'warning', text });
    }

    private heardRun(state: Printing, event: BackendEvent): void {
        if (event.type === 'session') {
            // The id in it is the stand-in's own.
            state.session = { ...event, agentSessionId: this.sessionId };
            this.host.onEvent(state.session);
        } else if (event.type === 'turn.done') {
            this.endTurn(state, event);
        } else {
            this.host.onEvent(event);
        }
    }

    private endTurn(state: Printing, event: Extract<BackendEvent, { type: 'turn.done' }>): void {
        const { failure } = state;
        state.failure = null;

        if (failure === 'session-lost') {
            this.sessionId = null;
            this.host.onEvent({ type: 'session.lost', text: `${this.spec.name} no longer has its session. The next message starts a new one.` });
        }

        const signIn = failure === 'signed-out' && event.state === 'error';
        const lost = failure === 'session-lost' && event.state === 'error';

        this.host.onEvent({
            ...event,
            ...(lost ? { error: `${this.spec.name} could not continue its session. Send your message again to go on in a new one.` } : {}),
            // Only a new process gives its session the host's instructions, which a run without a session took with it.
            ...(state.moved || signIn || this.sessionId === null ? { replaceProcess: true } : {}),
            ...(signIn ? { signIn, error: `${this.spec.name} is not signed in.${this.spec.loginHint ? ` ${this.spec.loginHint}` : ''}` } : {})
        });
    }

    private namedSession(state: Printing, sessionId: string): void {
        if (this.sessionId === sessionId || !this.printsNow(state)) {
            return;
        }

        if (this.sessionId !== null) {
            this.host.onEvent({
                type: 'session.lost',
                text: `${this.spec.name} did not continue its session and answered this message in a new one, without the conversation before it.`
            });
        }

        this.sessionId = sessionId;

        if (state.session !== null) {
            this.host.onEvent({ ...state.session, agentSessionId: sessionId });
        }
    }

    /* A run says what it spent however it ended. A host that fails to keep it costs the record, never the end of the turn. */
    private reportUsage(spent: AcpPrintUsage): void {
        const usage = promptUsageOf({ usage: spent });

        if (usage === null || this.spec.onUsage === undefined) {
            return;
        }

        try {
            this.spec.onUsage({ ...usage, sessionId: this.sessionId ?? '', cwd: this.launch.cwd, model: this.agentModel() ?? this.setup.selection.model });
        } catch (error) {
            console.warn(`Could not keep the usage of a ${this.spec.name} turn:`, errorText(error));
        }
    }

    get running(): boolean {
        return this.state.on === 'moving' || this.backend?.running === true;
    }

    get pid(): number | null {
        return this.state.on === 'printing' ? this.state.pid : (this.backend?.pid ?? null);
    }

    start(): Promise<void> {
        return this.backend?.start() ?? Promise.reject(new Error(`${this.spec.name} is not running`));
    }

    sendTurn(input: TurnInput): void {
        const { state } = this;

        switch (state.on) {
            case 'agent':
                if (input.outputSchema !== undefined && this.printsSchemas) {
                    void this.move(state.backend, input);
                } else {
                    state.backend.sendTurn(input);
                    this.usedSession(state);
                }

                break;
            case 'printing':
                this.print(state, input);

                break;
            default:
                this.host.onEvent({ type: 'failed', message: `${this.spec.name} is not running` });
        }
    }

    private print(state: Printing, input: TurnInput): void {
        this.noteServers();
        state.backend.sendTurn(input);
    }

    /*
     * The one place that says what a run does with the host's MCP servers: it gets none of them. A print mode takes them
     * only from a file or its command line, and either would show their tokens to others.
     */
    private noteServers(): void {
        const names = (this.launch.mcpServers ?? []).map((server) => server.name);

        if (names.length > 0) {
            this.warn(`Ran without these MCP servers: ${names.join(', ')}. ${this.spec.name} cannot load them when it answers in a schema.`);
        }
    }

    /* Ends the ACP process and runs the turn in the print mode. */
    private async move(agent: ChatBackend, input: TurnInput): Promise<void> {
        const moving: Moving = { on: 'moving', leaving: agent.dispose(), next: null, stopped: null };
        this.state = moving;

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
            await moving.leaving;

            // Disposed meanwhile.
            if (this.state !== moving) {
                return;
            }

            const printing = this.onRuns(true);
            moving.next = printing;
            await printing.backend.start();

            if (this.state !== moving) {
                return;
            }

            if (moving.stopped === 'process') {
                await this.dispose();
                this.host.onEvent({ type: 'exit', exitCode: 0 });

                return;
            }

            this.state = printing;

            if (moving.stopped === 'turn') {
                end('aborted');
            } else {
                this.print(printing, input);
            }
        } catch (error) {
            if (!this.gone) {
                void this.dispose();
                end('error', errorText(error));
            }
        }
    }

    compact(): void {
        this.backend?.compact();

        if (this.state.on === 'agent') {
            this.usedSession(this.state);
        }
    }

    async reconfigure(change: BackendChange): Promise<boolean> {
        if (this.state.on !== 'agent' || !(await this.state.backend.reconfigure!(change))) {
            return false;
        }

        this.setup = change;

        return true;
    }

    interrupt(stop?: BackendInterrupt): void {
        if (this.state.on === 'moving') {
            this.state.stopped ??= 'turn';
        } else {
            this.backend?.interrupt(stop);
        }
    }

    respondApproval(requestId: string, decision: ApprovalDecision, message?: string): boolean {
        return this.backend?.respondApproval(requestId, decision, message) ?? false;
    }

    respondQuestion(requestId: string, answers: Record<string, string>): boolean {
        return this.backend?.respondQuestion(requestId, answers) ?? false;
    }

    declineRequest(requestId: string, message: string): boolean {
        return this.backend?.declineRequest?.(requestId, message) ?? false;
    }

    stop(): void {
        if (this.state.on === 'moving') {
            this.state.stopped = 'process';
        } else {
            this.backend?.stop();
        }
    }

    async dispose(): Promise<void> {
        const { state } = this;

        if (state.on === 'agent' || state.on === 'printing') {
            this.state = { on: 'gone', leaving: state.backend.dispose() };
        } else if (state.on === 'moving') {
            this.state = { on: 'gone', leaving: Promise.all([state.leaving, state.next?.backend.dispose()]).then(() => undefined) };
        }

        if (this.state.on === 'gone') {
            await this.state.leaving;
        }
    }
}

/* Whether the print mode was checked on this version of the agent. */
export function printsOn(mode: AcpPrintMode, version: string | null): boolean {
    return mode.since === undefined || (version !== null && atLeast(version, mode.since));
}

/* The `createBackend` of a provider whose agent speaks ACP and answers in a schema only in its print mode. */
export function createAcpPrintBackend(spec: AcpAgentSpec, mode: AcpPrintMode): (launch: BackendLaunch, host: BackendHost) => ChatBackend {
    return (launch, host) => new AcpPrintBackend(launch, host, spec, mode);
}
