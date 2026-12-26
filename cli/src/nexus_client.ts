/**
 * SDK-1 slice (i): NexusClient session lifecycle over SidecarClient.
 * Importing this module has no side effects. `connect()` is the only entry that spawns a sidecar,
 * negotiates protocol version 1..1, and refuses restart once closed or exited (F-14).
 */
import type { EngineeringOutcome, ExecutionState } from "./core/turn.js";
import type { ErrorCode, SidecarCommand, SidecarEvent, TurnUsage } from "./protocol.js";
import type { GateStatus } from "./worktrunk/verification.js";
import type { ChainVerdict } from "./core/hash_chain.js";
import {
  SidecarClient,
  SidecarClientError,
  activeTurnIdOf,
  hasDiscardedLine,
  promptWithTurnId,
  spawnSidecar,
  validReply,
  type ApprovalHandler,
  type ApprovalRequest,
  type PromptOptions as SidecarPromptOptions,
  type SidecarExit,
  type SpawnSidecarOptions,
} from "./sidecar_client.js";

/** Inclusive protocol versions this client accepts. No silent downgrade or higher-version tolerance. */
export const NEXUS_PROTOCOL_MIN = 1;
export const NEXUS_PROTOCOL_MAX = 1;

export type NexusClientErrorCode =
  | ErrorCode
  | "ABORTED"
  | "BUSY"
  | "CHILD_EXITED"
  | "CLOSED"
  | "EXPERIMENTAL_DISABLED"
  | "NOT_FOUND"
  | "PROTOCOL_ERROR"
  | "SPAWN_FAILED"
  | "TIMEOUT";

/** Distinct error class from SidecarClientError (Q13). */
export class NexusClientError extends Error {
  constructor(public readonly code: NexusClientErrorCode, message: string) {
    super(message);
    this.name = "NexusClientError";
  }
}

/**
 * Public SDK client options. Process selection options are embedder authority (Q4),
 * while protocol and Nexus gates remain enforced by the selected sidecar.
 */
export interface NexusClientOptions {
  workspace: string;
  endpoint?: string;
  model?: string;
  /** "auto" is never offered. The sidecar defaults to "review". */
  mode?: "review" | "read-only";
  sandbox?: "bwrap" | "docker" | "seatbelt" | "none";
  authoritativeVerifier?: string;
  deliverableFiles?: readonly string[];
  env?: NodeJS.ProcessEnv;
  node?: string;
  sidecarScript?: string;
  extraArgs?: readonly string[];
  /** Enables experimental protocol methods such as session resume and receipt-chain verification. */
  experimental?: boolean;
  signal?: AbortSignal;
  readyTimeoutMs?: number;
}

export type SidecarHello = Extract<SidecarEvent, { type: "hello" }>;
export type SidecarSpawner = (options: SpawnSidecarOptions) => Promise<SidecarClient>;

export type TurnEvent = Exclude<SidecarEvent, { type: "hello" | "initialized" | "receipt" | "session.state" | "slash.result" }>;
export type { ApprovalHandler, ApprovalRequest };
export interface PromptOptions extends SidecarPromptOptions {}

export interface TaskResult {
  execution: ExecutionState;
  outcome: EngineeringOutcome;
  finalResponse: string;
  turnId: string;
  receiptId: string | null;
  deliverableFiles: string[];
  usage?: TurnUsage;
}

/** Evidence receipt returned unchanged by the sidecar. */
export type Receipt = Extract<SidecarEvent, { type: "receipt" }>;

const STREAM_BUFFER_LIMIT = 256;

type Phase = "idle" | "connecting" | "connected" | "closing" | "closed" | "exited";

export class NexusClient implements AsyncDisposable {
  private phase: Phase = "idle";
  private closeReason?: "closed" | "signal";
  private sidecar?: SidecarClient;
  private startupAbort?: AbortController;
  private startupPromise?: Promise<void>;
  private sidecarShutdownPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private userAbortCleanup?: () => void;
  private resuming = false;
  private sessionUnconfirmed = false;
  private negotiatedExperimental = new Set<string>();
  private readonly spawner: SidecarSpawner;
  private deliverableFiles: string[] = [];

  /** A turn owns the sidecar from when its prompt is registered until the sidecar settles it, a failed turn included. */
  private get activeTurn(): boolean {
    return this.sidecar !== undefined && activeTurnIdOf(this.sidecar) !== undefined;
  }

  constructor(private readonly options: NexusClientOptions, spawner: SidecarSpawner = spawnSidecar) {
    this.spawner = spawner;
  }

  /** Sidecar hello banner captured before connect() resolves. */
  get hello(): SidecarHello | undefined {
    return this.sidecar?.hello;
  }

  /** Runs one turn and returns Nexus's own outcome fields unchanged. */
  async runTask(prompt: string, options: PromptOptions = {}): Promise<TaskResult> {
    const sidecar = this.beginTurn(options.signal);
    try {
      const result = await sidecar.prompt(prompt, options);
      return {
        execution: result.turn.execution,
        outcome: result.turn.outcome,
        finalResponse: result.line,
        turnId: result.turn_id,
        receiptId: result.receipt_id ?? null,
        deliverableFiles: [...this.deliverableFiles],
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      };
    } catch (error) {
      throw this.fromTurn(error);
    }
  }

  /** Streams the ordered protocol events for one turn. Returning early cancels that turn. */
  streamTurns(prompt: string, options: PromptOptions = {}): AsyncIterable<TurnEvent> {
    const control = { stop: (): void => undefined };
    const stream = this.runStream(prompt, options, control);
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => stream.next(),
        // A generator queues return() behind a read that is still waiting; stop the wait first.
        return: () => { control.stop(); return stream.return(); },
        throw: (error?: unknown) => stream.throw(error),
      }),
    };
  }

  private async *runStream(prompt: string, options: PromptOptions, control: { stop: () => void }): AsyncGenerator<TurnEvent, void, undefined> {
    const sidecar = this.beginTurn(options.signal);
    const queue: TurnEvent[] = [];
    let wake: (() => void) | undefined;
    let failure: unknown;
    let done = false;
    let overflow = false;
    let resultSeen = false;
    let stopped = false;
    const signal = (): void => { wake?.(); wake = undefined; };
    // The turn's id is learned as the prompt is registered, before its command is written: a transport that answers
    // inside the write is still seen by this subscription.
    let turnId: string | undefined;
    let errorSeen = false;
    const onEvent = (event: SidecarEvent): void => {
      if (!belongsToTurn(event, turnId)) return;
      // A protocol error is emitted synchronously while the line is parsed. Do not accept a later terminal
      // event from the same output chunk after that failure has already invalidated the stream.
      if (failure) return;
      // The first terminal frame (result or the prompt's own error) decides the turn; later frames are dropped.
      // After the first overflow later frames are discarded: the turn is already cancelled (once).
      if (resultSeen || errorSeen || overflow) return;
      if (queue.length >= STREAM_BUFFER_LIMIT) {
        overflow = true;
        sidecar.cancel();
        signal();
        return;
      }
      queue.push(event);
      if (event.type === "turn.result") resultSeen = true;
      if (event.type === "error") errorSeen = true;
      signal();
    };
    const onProtocolError = (message: string, requestId?: string): void => {
      // A malformed result with a readable foreign request id is scoped to that request. Framing errors and failures
      // for this prompt remain fatal because they cannot be safely ignored by the active turn.
      if (requestId !== undefined && requestId !== turnId) return;
      failure ??= new NexusClientError("PROTOCOL_ERROR", `the sidecar sent output the client could not use: ${message}`);
      done = true;
      signal();
    };
    sidecar.on("event", onEvent);
    sidecar.on("protocol-error", onProtocolError);
    const promptPromise = promptWithTurnId(sidecar, prompt, this.promptOptions(options), (id) => { turnId = id; }).then(
      () => { done = true; signal(); },
      (error: unknown) => { failure = this.fromTurn(error); done = true; signal(); },
    );
    // return() while a read waits: end the wait and cancel the turn, unless it already ended.
    control.stop = () => {
      stopped = true;
      if (!resultSeen && !done && turnId !== undefined) sidecar.cancel();
      signal();
    };
    // Prevent a rejected promise from becoming unhandled if the consumer exits before the sidecar answers.
    void promptPromise;
    try {
      while (true) {
        if (overflow) throw new NexusClientError("PROTOCOL_ERROR", "the turn event buffer exceeded its limit; the turn was cancelled");
        if (stopped) return;
        if (queue.length) {
          const event = queue.shift() as TurnEvent;
          yield event;
          if (event.type === "turn.result") break;
          continue;
        }
        if (failure) throw failure;
        if (done) break;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally {
      sidecar.off("event", onEvent);
      sidecar.off("protocol-error", onProtocolError);
      // A stream that never owned a turn (BUSY, aborted before sending) has nothing to cancel.
      if (!resultSeen && !done && turnId !== undefined) sidecar.cancel();
      // The prompt owns the single-turn slot until the sidecar settles it, even if the consumer stopped early.
      // After a completed turn, wait for that settlement so `for await (...) {}` followed by runTask() is not BUSY.
      // promptPromise never rejects: both outcomes are handled where it is created.
      if (resultSeen) await promptPromise;
    }
  }

  /** Cancels the currently running turn, if any. */
  cancel(): void {
    if (this.activeTurn) this.sidecar?.cancel();
  }

  /** Inspect the current workspace's verification gate without recording a verification. */
  async gateStatus({ cwd, branch }: { cwd: string; branch?: string }): Promise<GateStatus> {
    if (this.phase !== "connected" || !this.sidecar) throw this.phaseError();
    if (!this.hello?.capabilities?.includes("gate.status")) {
      throw new NexusClientError("UNSUPPORTED_PROTOCOL", "The sidecar does not support gate.status");
    }
    try {
      const result = await this.sidecar.gateStatus(cwd, branch);
      this.checkReply({ type: "gate.status", id: "", cwd, branch }, result, "gate.status.result");
      return result.status;
    } catch (error) {
      throw this.fromTurn(error);
    }
  }

  /** Returns the sidecar's evidence receipt unchanged. */
  async receipt(): Promise<Receipt> {
    if (this.resuming) throw new NexusClientError("BUSY", "session resume is in progress");
    if (this.sessionUnconfirmed) throw new NexusClientError("PROTOCOL_ERROR", "session identity has not been confirmed");
    if (this.activeTurn) throw new NexusClientError("BUSY", "a turn is already running");
    if (this.phase !== "connected" || !this.sidecar) throw this.phaseError();
    try {
      const result = await this.sidecar.receipt();
      this.checkReply({ type: "receipt", id: "" }, result, "receipt");
      return result;
    } catch (error) {
      throw this.fromTurn(error);
    }
  }

  /** Resumes the requested session on this sidecar; it never starts a replacement session. */
  async resumeSession(sessionId: string): Promise<void> {
    if (this.activeTurn) throw new NexusClientError("BUSY", "a turn is already running");
    if (this.resuming) throw new NexusClientError("BUSY", "session resume is in progress");
    if (this.phase !== "connected" || !this.sidecar) throw this.phaseError();
    if (this.options.experimental !== true || !this.negotiatedExperimental.has("session.resume")) {
      throw new NexusClientError("EXPERIMENTAL_DISABLED", "session.resume was not enabled by both client and sidecar");
    }
    this.resuming = this.sessionUnconfirmed = true;
    try {
      const result = await this.sidecar.resumeSession(sessionId);
      this.checkReply({ type: "session.resume", id: "", session: sessionId }, result, "session.resumed");
      this.sessionUnconfirmed = false;
    } catch (error) {
      if (error instanceof SidecarClientError && (error.code === "NOT_FOUND" || error.code === "NOT_PERMITTED")) this.sessionUnconfirmed = false;
      throw this.fromTurn(error);
    } finally { this.resuming = false; }
  }

  /** Verifies the current sidecar session's flight-recorder log and returns its explicit verdict. */
  async verifyReceiptChain(): Promise<ChainVerdict> {
    if (this.resuming) throw new NexusClientError("BUSY", "session resume is in progress");
    if (this.sessionUnconfirmed) throw new NexusClientError("PROTOCOL_ERROR", "session identity has not been confirmed");
    if (this.activeTurn) throw new NexusClientError("BUSY", "a turn is already running");
    if (this.phase !== "connected" || !this.sidecar) throw this.phaseError();
    if (this.options.experimental !== true || !this.negotiatedExperimental.has("receipt.verify")) {
      throw new NexusClientError("EXPERIMENTAL_DISABLED", "receipt.verify was not enabled by both client and sidecar");
    }
    try {
      const result = await this.sidecar.verifyReceiptChain();
      this.checkReply({ type: "receipt.verify", id: "" }, result, "receipt.verify.result");
      return result.verdict;
    } catch (error) {
      throw this.fromTurn(error);
    }
  }

  private beginTurn(signal?: AbortSignal): SidecarClient {
    if (this.activeTurn) throw new NexusClientError("BUSY", "a turn is already running");
    if (this.resuming) throw new NexusClientError("BUSY", "session resume is in progress");
    if (this.sessionUnconfirmed) throw new NexusClientError("PROTOCOL_ERROR", "session identity has not been confirmed");
    if (signal?.aborted) throw new NexusClientError("ABORTED", "the turn was aborted before it was sent");
    if (this.phase !== "connected" || !this.sidecar) throw this.phaseError();
    return this.sidecar;
  }

  private checkReply(command: SidecarCommand, event: SidecarEvent, type: SidecarEvent["type"]): void {
    if (!event || event.type !== type || !validReply(command, event as unknown as Record<string, unknown>)) {
      throw new NexusClientError("PROTOCOL_ERROR", `invalid ${type} response`);
    }
  }

  private phaseError(): NexusClientError {
    if (this.phase === "exited") return new NexusClientError("CHILD_EXITED", "the sidecar exited");
    if (this.phase === "closing" || this.phase === "closed") {
      return new NexusClientError(this.closeReason === "signal" ? "ABORTED" : "CLOSED", "the client is closed");
    }
    return new NexusClientError("CLOSED", "the client is not connected");
  }

  private fromTurn(error: unknown): NexusClientError {
    if (error instanceof NexusClientError) return error;
    if (error instanceof SidecarClientError) return new NexusClientError(error.code, error.message);
    return new NexusClientError("PROTOCOL_ERROR", error instanceof Error ? error.message : String(error));
  }

  /** Spawns one sidecar, waits for `hello`, and negotiates protocol 1..1. */
  async connect(): Promise<void> {
    if (this.phase === "exited") {
      throw new NexusClientError("CHILD_EXITED", "the sidecar exited; this client does not start another");
    }
    if (this.phase === "closing" || this.phase === "closed") {
      const code = this.closeReason === "signal" ? "ABORTED" : "CLOSED";
      throw new NexusClientError(code, code === "ABORTED" ? "the client was aborted" : "the client is closed");
    }
    if (this.phase === "connecting" || this.phase === "connected") {
      throw new NexusClientError("BUSY", "the client is already connecting or connected");
    }
    if (this.options.signal?.aborted) {
      this.closeReason = "signal";
      this.phase = "closed";
      throw new NexusClientError("ABORTED", "the client signal was already aborted before connect");
    }

    let spawnOpts: SpawnSidecarOptions;
    try {
      spawnOpts = this.validateOptions();
      this.deliverableFiles = [...(spawnOpts.deliverableFiles ?? [])];
      spawnOpts.deliverableFiles = [...this.deliverableFiles];
    } catch (error) {
      this.phase = "closed";
      throw error;
    }

    this.phase = "connecting";
    this.bindUserSignal();

    const startupAbort = new AbortController();
    this.startupAbort = startupAbort;
    const spawnCall = this.spawner({ ...spawnOpts, signal: startupAbort.signal });
    this.startupPromise = spawnCall.then(() => undefined, () => undefined);

    let sidecar: SidecarClient;
    try {
      sidecar = await spawnCall;
    } catch (error) {
      this.startupAbort = undefined;
      this.startupPromise = undefined;
      if ((this.phase as Phase) === "closing" || (this.phase as Phase) === "closed") {
        this.cleanupUserSignal();
        const code = this.closeReason === "signal" ? "ABORTED" : "CLOSED";
        throw new NexusClientError(code, "the client closed before the sidecar finished starting");
      }
      const mapped = this.fromSpawn(error);
      this.phase = mapped.code === "CHILD_EXITED" ? "exited" : "closed";
      this.cleanupUserSignal();
      throw mapped;
    }

    this.startupAbort = undefined;
    this.startupPromise = undefined;

    if ((this.phase as Phase) === "connecting" && hasDiscardedLine(sidecar)) {
      // A line was dropped around the greeting: this sidecar is not one the client can trust, so stop it.
      this.sidecar = sidecar;
      await this.shutdownSidecar();
      this.cleanupUserSignal();
      throw new NexusClientError("PROTOCOL_ERROR", "the sidecar sent output the client could not use while starting");
    }

    if ((this.phase as Phase) !== "connecting") {
      this.sidecar ??= sidecar;
      const code = (this.phase as Phase) === "exited" ? "CHILD_EXITED" : this.closeReason === "signal" ? "ABORTED" : "CLOSED";
      await this.shutdownSidecar();
      this.cleanupUserSignal();
      throw new NexusClientError(code, "the client closed before initialization began");
    }

    this.sidecar = sidecar;
    sidecar.on("exit", () => {
      if (this.phase === "connecting" || this.phase === "connected") this.phase = "exited";
      this.cleanupUserSignal();
    });

    try {
      const initialized = await sidecar.initialize(
        { name: "nexus-sdk", version: "1" },
        {
          protocol_min: NEXUS_PROTOCOL_MIN,
          protocol_max: NEXUS_PROTOCOL_MAX,
          ...(this.options.experimental === true ? { experimental: true } : {}),
        },
      );
      if ((this.phase as Phase) !== "connecting") {
        const code = (this.phase as Phase) === "exited" ? "CHILD_EXITED" : this.closeReason === "signal" ? "ABORTED" : "CLOSED";
        await this.shutdownSidecar();
        this.cleanupUserSignal();
        throw new NexusClientError(code, "the client closed before initialization finished");
      }
      // Fail closed on a malformed payload: a missing or non-integer protocol compares false against both bounds.
      const { protocol, experimental } = initialized as { protocol: unknown; experimental: unknown };
      const protocolOk = Number.isInteger(protocol) && (protocol as number) >= NEXUS_PROTOCOL_MIN && (protocol as number) <= NEXUS_PROTOCOL_MAX;
      const experimentalOk = experimental === undefined || (Array.isArray(experimental) && experimental.every((name) => typeof name === "string"));
      if (!protocolOk || !experimentalOk) {
        await this.shutdownSidecar();
        this.cleanupUserSignal();
        throw new NexusClientError(
          "PROTOCOL_ERROR",
          protocolOk
            ? "the sidecar reported a malformed experimental feature list"
            : `the sidecar negotiated protocol ${String(protocol)}, which this client does not speak`,
        );
      }
      this.negotiatedExperimental = new Set((experimental as string[] | undefined) ?? []);
      this.phase = "connected";
    } catch (error) {
      if (error instanceof NexusClientError) throw error;
      const preShutdownPhase = this.phase as Phase;
      await this.shutdownSidecar();
      this.cleanupUserSignal();
      if (preShutdownPhase === "closing" || preShutdownPhase === "closed") {
        const code = this.closeReason === "signal" ? "ABORTED" : "CLOSED";
        throw new NexusClientError(code, "the client closed while initializing");
      }
      if (preShutdownPhase === "exited") {
        throw new NexusClientError("CHILD_EXITED", "the sidecar stopped while initializing");
      }
      throw this.fromNegotiation(error);
    }
  }

  /** Stops the sidecar gracefully (and aborts startup if still waiting for hello). Safe to call multiple times. */
  close(): Promise<void> {
    this.closeReason ??= "closed";
    if (this.phase === "closed" || this.phase === "exited") {
      this.cleanupUserSignal();
      return Promise.resolve();
    }
    if (this.phase === "idle") {
      this.phase = "closed";
      this.cleanupUserSignal();
      return Promise.resolve();
    }
    if (this.phase === "connecting" || this.phase === "connected") {
      this.phase = "closing";
    }
    this.startupAbort?.abort();
    return (this.closePromise ??= this.finishClose());
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private async finishClose(): Promise<void> {
    try {
      if (this.startupPromise) await this.startupPromise;
      await this.shutdownSidecar();
    } finally {
      if (this.phase === "closing" || this.phase === "connecting" || this.phase === "connected") {
        this.phase = "closed";
      }
      this.cleanupUserSignal();
    }
  }

  private async shutdownSidecar(): Promise<void> {
    if (!this.sidecar) {
      if (this.phase !== "exited" && this.phase !== "closing") this.phase = "closed";
      return;
    }
    if (this.phase === "connecting" || this.phase === "connected") {
      this.phase = "closing";
    }
    this.sidecarShutdownPromise ??= this.sidecar.shutdown().then((exit: SidecarExit) => {
      if (this.phase === "closing" || this.phase === "connecting" || this.phase === "connected") {
        this.phase = exit.signal || (exit.code !== 0 && exit.code !== null) ? "exited" : "closed";
      }
    });
    await this.sidecarShutdownPromise;
  }

  private bindUserSignal(): void {
    const signal = this.options.signal;
    if (!signal) return;
    const onAbort = (): void => {
      this.closeReason ??= "signal";
      void this.close();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    this.userAbortCleanup = () => signal.removeEventListener("abort", onAbort);
  }

  private cleanupUserSignal(): void {
    this.userAbortCleanup?.();
    this.userAbortCleanup = undefined;
  }

  private validateOptions(): SpawnSidecarOptions {
    const raw = this.options as NexusClientOptions & Record<string, unknown>;
    if (raw.mode !== undefined && raw.mode !== "review" && raw.mode !== "read-only") {
      throw new NexusClientError("SPAWN_FAILED", "mode must be review or read-only");
    }
    if (raw.sandbox !== undefined && raw.sandbox !== "bwrap" && raw.sandbox !== "docker" && raw.sandbox !== "seatbelt" && raw.sandbox !== "none") {
      throw new NexusClientError("SPAWN_FAILED", "sandbox must be bwrap, docker, seatbelt, or none");
    }
    if (raw.extraArgs !== undefined && (!Array.isArray(raw.extraArgs) || raw.extraArgs.some((arg) => typeof arg !== "string"))) {
      throw new NexusClientError("SPAWN_FAILED", "extraArgs must be an array of strings");
    }
    return {
      workspace: raw.workspace,
      endpoint: raw.endpoint,
      model: raw.model,
      mode: raw.mode,
      sandbox: raw.sandbox,
      authoritativeVerifier: raw.authoritativeVerifier,
      deliverableFiles: raw.deliverableFiles,
      env: raw.env,
      node: raw.node,
      sidecarScript: raw.sidecarScript,
      extraArgs: raw.extraArgs,
      readyTimeoutMs: raw.readyTimeoutMs,
    };
  }

  private fromSpawn(error: unknown): NexusClientError {
    if (error instanceof SidecarClientError && (error.code === "TIMEOUT" || error.code === "SPAWN_FAILED" || error.code === "CHILD_EXITED" || error.code === "ABORTED")) {
      return new NexusClientError(error.code, error.message);
    }
    if (error instanceof NexusClientError) return error;
    return new NexusClientError("SPAWN_FAILED", error instanceof Error ? error.message : String(error));
  }

  private fromNegotiation(error: unknown): NexusClientError {
    if (error instanceof SidecarClientError && error.code === "UNSUPPORTED_PROTOCOL") {
      return new NexusClientError("PROTOCOL_ERROR", error.message);
    }
    if (error instanceof SidecarClientError && error.code === "CHILD_EXITED") {
      this.phase = "exited";
      return new NexusClientError("CHILD_EXITED", error.message);
    }
    this.phase = "closed";
    return new NexusClientError("PROTOCOL_ERROR", error instanceof Error ? error.message : String(error));
  }
}

/**
 * @internal Test-only seam for injecting a scripted or custom sidecar spawner while keeping `NexusClientOptions` free
 * of process-authority overrides. Not re-exported from `cli/src/lib.ts`.
 */
export function createNexusClientWithSpawner(options: NexusClientOptions, spawner: SidecarSpawner): NexusClient {
  return new NexusClient(options, spawner);
}

/**
 * True for the events one turn owns: those stamped with its id, an error answering its own prompt, and notices (which
 * carry no id). Replies to other requests (gate status, receipt, resume) and events of any other turn are not its events.
 */
function belongsToTurn(event: SidecarEvent, turnId: string | undefined): event is TurnEvent {
  if (turnId === undefined) return false;
  switch (event.type) {
    case "assistant.delta": case "stream.stall": case "activity": case "file.diff": case "tool.start": case "tool.end":
    case "approval.request": case "checkpoint.choice.request": case "turn.result":
      return event.turn_id === turnId;
    case "error":
      return event.id === turnId;
    case "notice":
      return true;
    default:
      return false;
  }
}
