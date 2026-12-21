/**
 * SDK-1 slice (i): NexusClient session lifecycle over SidecarClient.
 * Importing this module has no side effects. `connect()` is the only entry that spawns a sidecar,
 * negotiates protocol version 1..1, and refuses restart once closed or exited (F-14).
 */
import type { EngineeringOutcome, ExecutionState } from "./core/turn.js";
import type { ErrorCode, SidecarEvent, TurnUsage } from "./protocol.js";
import type { GateStatus } from "./worktrunk/verification.js";
import type { ChainVerdict } from "./core/hash_chain.js";
import {
  SidecarClient,
  SidecarClientError,
  activeTurnIdOf,
  spawnSidecar,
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

/** A PROTOCOL_ERROR raised because the sidecar's output had a line the client had to discard. */
class DiscardedLineError extends NexusClientError {
  constructor(message: string) {
    super("PROTOCOL_ERROR", message);
  }
}

function protocolFailure(message: string): NexusClientError {
  return new DiscardedLineError(`the sidecar sent output the client could not use: ${message}`);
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
  private activeTurn = false;
  private negotiatedExperimental = new Set<string>();
  private readonly spawner: SidecarSpawner;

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
    // The slot is the prompt's until the sidecar settles it, even when a protocol failure rejects this call first.
    try {
      const result = await this.guard(
        sidecar,
        () => sidecar.prompt(prompt, this.promptOptions(options)).finally(() => { this.activeTurn = false; }),
        () => sidecar.cancel(),
      );
      return {
        execution: result.turn.execution,
        outcome: result.turn.outcome,
        finalResponse: result.line,
        turnId: result.turn_id,
        receiptId: result.receipt_id ?? null,
        deliverableFiles: [...(this.options.deliverableFiles ?? [])],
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
    let cancelled = false;
    let stopped = false;
    const cancelOnce = (): void => {
      if (!cancelled) {
        cancelled = true;
        sidecar.cancel();       // writes cancel once (idempotent per prompt)
        sidecar.rejectPendingApprovals();  // deny any outstanding approval
        sidecar.abortTurnEnd(); // prevent late approvals after cancellation
      }
    };
    const signal = (): void => { wake?.(); wake = undefined; };
    // A discarded line may have been this turn's own event: fail it, once, and stop collecting. Listening starts
    // before the prompt is written, so a line discarded straight after it is not missed.
    const onProtocolError = (message: string): void => {
      if (resultSeen || failure) return;
      failure = protocolFailure(message);
      cancelOnce();
      signal();
    };
    sidecar.on("protocol-error", onProtocolError);
    const busyBefore = activeTurnIdOf(sidecar) !== undefined;
    const promptPromise = sidecar.prompt(prompt, this.promptOptions(options)).then(
      () => { done = true; signal(); },
      (error: unknown) => { failure ??= this.fromTurn(error); done = true; signal(); },
    );
    // prompt() registers the turn synchronously, so its id is known before any event can arrive.
    const turnId = busyBefore ? undefined : activeTurnIdOf(sidecar);
    const onEvent = (event: SidecarEvent): void => {
      if (!belongsToTurn(event, turnId)) return;
      // After the first overflow later frames are discarded: the turn is already cancelled.
      if (resultSeen || failure || overflow) return;
      if (queue.length >= STREAM_BUFFER_LIMIT) {
        overflow = true;
        cancelOnce();
        signal();
        return;
      }
      queue.push(event);
      if (event.type === "turn.result") resultSeen = true;
      signal();
    };
    sidecar.on("event", onEvent);
    // return() while a read waits: end the wait and cancel the turn, unless it already ended.
    control.stop = () => {
      stopped = true;
      if (!resultSeen && !done) cancelOnce();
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
      if (!resultSeen && !done) cancelOnce();
      // The prompt owns the single-turn slot until the sidecar settles it, even if the consumer stopped early.
      // After a completed turn, wait for that settlement so `for await (...) {}` followed by runTask() is not BUSY.
      // promptPromise never rejects: both outcomes are handled where it is created.
      const release = (): void => { this.activeTurn = false; };
      if (resultSeen) await promptPromise.then(release);
      else void promptPromise.then(release);
    }
  }

  /** Cancels the currently running turn, if any. */
  cancel(): void {
    if (this.activeTurn) this.sidecar?.cancel();
  }

  /** Inspect the current workspace's verification gate without recording a verification. */
  async gateStatus({ cwd, branch }: { cwd: string; branch?: string }): Promise<GateStatus> {
    if (this.phase !== "connected" || !this.sidecar) throw this.phaseError();
    const sidecar = this.sidecar;
    if (!this.hello?.capabilities?.includes("gate.status")) {
      throw new NexusClientError("UNSUPPORTED_PROTOCOL", "The sidecar does not support gate.status");
    }
    try {
      return (await this.guard(sidecar, () => sidecar.gateStatus(cwd, branch))).status;
    } catch (error) {
      throw this.fromTurn(error);
    }
  }

  /** Returns the sidecar's evidence receipt unchanged. */
  async receipt(): Promise<Receipt> {
    if (this.activeTurn) throw new NexusClientError("BUSY", "a turn is already running");
    if (this.phase !== "connected" || !this.sidecar) throw this.phaseError();
    const sidecar = this.sidecar;
    try {
      return await this.guard(sidecar, () => sidecar.receipt());
    } catch (error) {
      throw this.fromTurn(error);
    }
  }

  /** Resumes the requested session on this sidecar; it never starts a replacement session. */
  async resumeSession(sessionId: string): Promise<void> {
    if (this.activeTurn) throw new NexusClientError("BUSY", "a turn is already running");
    if (this.phase !== "connected" || !this.sidecar) throw this.phaseError();
    const sidecar = this.sidecar;
    if (this.options.experimental !== true || !this.negotiatedExperimental.has("session.resume")) {
      throw new NexusClientError("EXPERIMENTAL_DISABLED", "session.resume was not enabled by both client and sidecar");
    }
    try {
      await this.guard(sidecar, () => sidecar.resumeSession(sessionId));
    } catch (error) {
      throw this.fromTurn(error);
    }
  }

  /** Verifies the current sidecar session's flight-recorder log and returns its explicit verdict. */
  async verifyReceiptChain(): Promise<ChainVerdict> {
    if (this.activeTurn) throw new NexusClientError("BUSY", "a turn is already running");
    if (this.phase !== "connected" || !this.sidecar) throw this.phaseError();
    const sidecar = this.sidecar;
    if (this.options.experimental !== true || !this.negotiatedExperimental.has("receipt.verify")) {
      throw new NexusClientError("EXPERIMENTAL_DISABLED", "receipt.verify was not enabled by both client and sidecar");
    }
    try {
      return (await this.guard(sidecar, () => sidecar.verifyReceiptChain())).verdict;
    } catch (error) {
      throw this.fromTurn(error);
    }
  }

  /**
   * Settles with `work`, or rejects as soon as the sidecar's output has a line the client had to discard: that line may
   * have been the reply `work` is waiting for, so waiting on would never end. `onInvalid` runs once, then.
   */
  private guard<T>(sidecar: SidecarClient, start: () => Promise<T>, onInvalid?: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const onProtocolError = (message: string): void => {
        stop();
        onInvalid?.();
        reject(protocolFailure(message));
      };
      const stop = (): void => { sidecar.off("protocol-error", onProtocolError); };
      // Listen before the request is written: a reply can come back, and be discarded, before start() returns.
      sidecar.on("protocol-error", onProtocolError);
      start().then((value) => { stop(); resolve(value); }, (error: unknown) => { stop(); reject(error); });
    });
  }

  private beginTurn(signal?: AbortSignal): SidecarClient {
    if (this.activeTurn) throw new NexusClientError("BUSY", "a turn is already running");
    if (signal?.aborted) throw new NexusClientError("ABORTED", "the turn was aborted before it was sent");
    if (this.phase !== "connected" || !this.sidecar) throw this.phaseError();
    this.activeTurn = true;
    return this.sidecar;
  }

  private promptOptions(options: PromptOptions): PromptOptions {
    const handler = options.onApproval;
    if (!handler) return options;
    let pending = Promise.resolve<unknown>(undefined);
    return {
      ...options,
      onApproval: (request) => {
        const answer = pending.then(async () => {
          if (options.signal?.aborted) return "deny";
          const decision = await handler(request);
          return options.signal?.aborted ? "deny" : decision;
        });
        pending = answer.then(() => undefined, () => undefined);
        return answer as ReturnType<ApprovalHandler>;
      },
    };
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
      const initialized = await this.guard(sidecar, () => sidecar.initialize(
        { name: "nexus-sdk", version: "1" },
        {
          protocol_min: NEXUS_PROTOCOL_MIN,
          protocol_max: NEXUS_PROTOCOL_MAX,
          ...(this.options.experimental === true ? { experimental: true } : {}),
        },
      ));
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
      // A NexusClientError thrown above has already stopped the sidecar; a discarded line has not.
      if (error instanceof NexusClientError && !(error instanceof DiscardedLineError)) throw error;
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
