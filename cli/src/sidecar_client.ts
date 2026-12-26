/**
 * PF-4: a client for the Nexus sidecar, for a program that embeds Nexus. The sidecar is always a separate process
 * (`sidecar.ts`): it takes the client lease, recovers a pending restore, loads managed policy and applies the approval
 * mode and verification itself, so an embedder gets exactly the gates the TUI gets and cannot start without them.
 *
 * This module's runtime imports are node builtins and the bounded line reader only, and importing it does nothing: it
 * reads no environment, HOME or argv, writes nothing and starts no timer (cli/test/lib_entry.test.ts).
 *
 * Approvals: the embedder answers each request "approve" or anything else (a denial). The client cannot approve
 * "always": no method sends `always: true`, and there is no raw send.
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { BoundedLineReader } from "./acp/jsonrpc.js";
import { ACP_MAX_CHILD_LINE_BYTES } from "./acp/types.js";
import type { EngineeringOutcome, ExecutionState } from "./core/turn.js";
import type { ErrorCode, SidecarCommand, SidecarEvent } from "./protocol.js";

/** The sidecar protocol version this client writes; equal to `PROTOCOL_VERSION` in protocol.ts (a test compares them). */
export const CLIENT_PROTOCOL_VERSION = 1;
const STDERR_TAIL_BYTES = 64 * 1024;
const KILL_AFTER_TERM_MS = 5_000;

type EventOf<T extends SidecarEvent["type"]> = Extract<SidecarEvent, { type: T }>;
export type ApprovalRequest = EventOf<"approval.request">;

function isApprovalReview(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const review = value as Record<string, unknown>;
  switch (review.kind) {
    case "change":
      return typeof review.path === "string" &&
        (review.before === null || typeof review.before === "string") &&
        typeof review.after === "string" && typeof review.created === "boolean" && typeof review.truncated === "boolean";
    case "patch":
      return typeof review.path === "string" && typeof review.patch === "string" && typeof review.truncated === "boolean";
    case "command":
      return typeof review.command === "string";
    case "verifier":
      return typeof review.command === "string" &&
        (review.script === undefined || typeof review.script === "string") &&
        (review.detail === undefined || typeof review.detail === "string");
    case "args":
      return typeof review.text === "string" && typeof review.truncated === "boolean";
    default:
      return false;
  }
}

const EXECUTIONS: ReadonlySet<unknown> = new Set<ExecutionState>(["COMPLETED", "INTERRUPTED", "FAILED", "BLOCKED", "LIMIT_REACHED"]);
const OUTCOMES: ReadonlySet<unknown> = new Set<EngineeringOutcome>(["VERIFIED", "REGRESSION_FREE", "UNVERIFIED", "NOT_ESTABLISHED", "NOT_REQUIRED"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isOptionalNumber = (value: unknown): boolean => value === undefined || (typeof value === "number" && Number.isFinite(value));

/**
 * The envelope a `turn.result` must have (protocol.ts): its id, heading and line, `saved`, a null or well-formed
 * `model_summary`, a supported execution and outcome, and well-typed optional receipt, usage and drop-count fields.
 * Additive fields are accepted.
 */
function isTurnResult(value: Record<string, unknown>): boolean {
  const { turn, model_summary: summary, usage } = value;
  return typeof value.turn_id === "string" && value.turn_id.length > 0 &&
    typeof value.heading === "string" && typeof value.line === "string" && typeof value.saved === "boolean" &&
    (summary === null || (isRecord(summary) && typeof summary.summary === "string" && (summary.notes === undefined || typeof summary.notes === "string"))) &&
    isRecord(turn) && EXECUTIONS.has(turn.execution) && OUTCOMES.has(turn.outcome) &&
    (value.receipt_id === undefined || typeof value.receipt_id === "string") &&
    (usage === undefined || (isRecord(usage) && isOptionalNumber(usage.inputTokens) && isOptionalNumber(usage.outputTokens) && isOptionalNumber(usage.costUsd))) &&
    isOptionalNumber(value.integrator_events_dropped);
}

function isApprovalRequest(value: Record<string, unknown>): value is Record<string, unknown> & ApprovalRequest {
  return value.type === "approval.request" &&
    typeof value.id === "string" && value.id.length > 0 &&
    typeof value.turn_id === "string" && value.turn_id.length > 0 &&
    typeof value.tool === "string" && value.tool.length > 0 &&
    typeof value.subject === "string" &&
    typeof value.preview === "string" &&
    isApprovalReview(value.review);
}

/** "approve" lets this one call run. Every other answer denies it, as does a handler that throws. */
export type ApprovalDecision = "approve" | "deny";
export type ApprovalHandler = (request: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>;

export interface PromptOptions {
  /** Called for every approval the turn asks for. Without it every approval is denied. */
  onApproval?: ApprovalHandler;
  /** Aborting cancels the turn; the promise still resolves with the turn's (interrupted) result. */
  signal?: AbortSignal;
}

export interface SpawnSidecarOptions {
  workspace: string;
  endpoint?: string;
  model?: string;
  /** The sidecar's default is "review". "auto" is not offered here. */
  mode?: "review" | "read-only";
  authoritativeVerifier?: string;
  deliverableFiles?: readonly string[];
  sandbox?: string;
  /** Further sidecar options, appended as given. These are the embedder's own authority (it could pass `-y`). */
  extraArgs?: readonly string[];
  /** The child's environment (default: this process's). The child reads its settings from it; this module does not. */
  env?: NodeJS.ProcessEnv;
  /** The Node binary to run the sidecar with (default: the one running this process). */
  node?: string;
  /** The sidecar script (default: the one next to this module). */
  sidecarScript?: string;
  /** Aborting stops the child (SIGTERM), during start-up or later. */
  signal?: AbortSignal;
  /** How long to wait for the sidecar's `hello` (default 30 s). */
  readyTimeoutMs?: number;
}

export type SidecarClientErrorCode = ErrorCode | "ABORTED" | "CHILD_EXITED" | "CLOSED" | "SPAWN_FAILED" | "TIMEOUT" | "PROTOCOL_ERROR";

export class SidecarClientError extends Error {
  constructor(public readonly code: SidecarClientErrorCode, message: string) {
    super(message);
    this.name = "SidecarClientError";
  }
}

export interface SidecarExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** The part of a child process the client uses. */
export interface SidecarChild {
  readonly pid?: number;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  /** Signals this one process (never a process group). */
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

/** What the client may write. No member carries allow-always: an approval is always for one call. */
type ClientCommand = Exclude<SidecarCommand, { type: "approve" }> | { type: "approve"; id: string; always: false };

interface Pending {
  /** The event type that answers the request. */
  answer: SidecarEvent["type"];
  valid(event: Record<string, unknown>): boolean;
  resolve(event: any): void;
  reject(error: Error): void;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const natural = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const nullableString = (v: unknown) => v === null || typeof v === "string";
/** @internal Shared validation for method-specific SDK replies. */
export function validReply(command: SidecarCommand, event: Record<string, unknown>): boolean {
  switch (command.type) {
    case "session.resume": return event.session === command.session && typeof event.session === "string" && event.session.length > 0;
    case "receipt": return Array.isArray(event.sections) && event.sections.every((s: unknown) =>
      record(s) && typeof s.title === "string" && (s.note === undefined || typeof s.note === "string") &&
      Array.isArray(s.rows) && s.rows.every((r: unknown) => Array.isArray(r) && r.length === 2 && r.every(x => typeof x === "string")));
    case "receipt.verify": {
      const v = event.verdict;
      if (!record(v) || !natural(v.records)) return false;
      if (v.status === "unchained") return true;
      if (v.status === "intact") return v.head === undefined || (record(v.head) && natural(v.head.seq) &&
        typeof v.head.prev === "string" && /^[0-9a-f]{64}$/.test(v.head.prev) && typeof v.head.hash === "string" && /^[0-9a-f]{64}$/.test(v.head.hash));
      return v.status === "broken" && natural(v.at) && typeof v.problem === "string" && ["edited", "out_of_order", "unlinked"].includes(v.problem) && typeof v.detail === "string";
    }
    case "gate.status": {
      const s = event.status;
      return record(s) && s.schema_version === 1 && typeof s.valid === "boolean" &&
        typeof s.reason === "string" && ["match", "absent", "stale_head", "wrong_tree", "signature_invalid", "key_unavailable", "registry_unreadable", "not_a_worktree", "hunk_feedback_open", "rules_proof_missing", "rules_stale", "proof_invalid"].includes(s.reason) &&
        s.valid === (s.reason === "match") &&
        nullableString(s.branch) && nullableString(s.head) && nullableString(s.tree) && typeof s.checked_at === "string" &&
        (s.receipt_digest === undefined || typeof s.receipt_digest === "string");
    }
    default: return true;
  }
}

interface ClientEvents {
  /** Every well-formed event the sidecar writes, `hello` included. */
  event: [event: SidecarEvent];
  /** A line that was not a protocol event (not JSON, not an object with a `type`, another version, or over 16 MiB). It is dropped. */
  "protocol-error": [message: string, requestId?: string];
  exit: [exit: SidecarExit];
}

export class SidecarClient {
  private readonly emitter = new EventEmitter<ClientEvents>();
  private readonly pending = new Map<string, Pending>();
  private readonly stderrChunks: Buffer[] = [];
  private stderrBytes = 0;
  private seq = 0;
  private activePrompt?: {
    id: string;
    onApproval?: ApprovalHandler;
    signal?: AbortSignal;
    pendingApproval?: { id: string; settled: boolean };
    choiceCancelled?: boolean;
    approvalTail: Promise<void>;
    turnEnd: AbortController;
    /** The first cancel has been written: later calls, and approvals still arriving for the turn, are refused. */
    cancelled?: boolean;
    /** The turn's own result or error has been taken: it can no longer fail. */
    terminal?: boolean;
    /** Why the turn failed here. Nothing the sidecar sends for it afterwards can turn it into a success. */
    failure?: SidecarClientError;
    /** Rejects the caller of `prompt` at once, while the turn keeps the slot until the sidecar settles it. */
    fail(error: SidecarClientError): void;
  };
  /** A line was discarded since this client was made (read by `NexusClient.connect`, which refuses such a sidecar). */
  private discarded = false;
  private helloEvent?: EventOf<"hello">;
  private exited?: SidecarExit;
  private inputFailure?: SidecarClientError;
  private outputFailure?: SidecarClientError;
  private shutdownPromise?: Promise<SidecarExit>;
  private drainTimer?: NodeJS.Timeout;
  private resumeUnconfirmed = false;
  private resuming = false;

  /** `spawnSidecar` constructs the client; a caller normally does not. */
  constructor(private readonly child: SidecarChild) {
    const reader = new BoundedLineReader(ACP_MAX_CHILD_LINE_BYTES);
    const take = (events: ReturnType<BoundedLineReader["push"]>): void => {
      for (const event of events) {
        if (event.kind === "oversized") this.discard(`a line longer than ${ACP_MAX_CHILD_LINE_BYTES} bytes was discarded`);
        else this.takeLine(event.text);
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => take(reader.push(chunk)));
    let outputEnded = false;
    const endOutput = (): void => {
      if (outputEnded) return;
      outputEnded = true;
      take(reader.end());
      this.failOutput();
    };
    child.stdout?.on("end", endOutput);
    child.stdout?.on("close", endOutput);
    child.stdout?.on("error", (error: Error) => this.failOutput(error));
    child.stderr?.on("data", (chunk: Buffer) => this.keepStderr(chunk));
    child.stderr?.on("error", () => { /* Diagnostic pipe loss does not invalidate protocol traffic. */ });
    if (!child.stdout) this.failOutput();
    // A write after the child closed its end (EPIPE) rejects pending requests instead of hanging them or
    // becoming an uncaught error in the embedder.
    child.stdin?.on("error", (error: Error) => this.failInput(error));
    child.once("exit", (code, signal) => this.onExit({ code, signal }));
    const onChildError = (): void => {
      if (child.pid === undefined) this.onExit({ code: null, signal: null });
      // A started process remains owned until its exit is observed; signal attempts may also emit errors.
      else child.once("error", onChildError);
    };
    child.once("error", onChildError);
  }

  /** The sidecar's `hello`; set before `spawnSidecar` resolves. */
  get hello(): EventOf<"hello"> | undefined {
    return this.helloEvent;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** The last 64 KiB the sidecar wrote to stderr, for the embedder's own diagnostics. The client never prints it. */
  get stderrTail(): string {
    return Buffer.concat(this.stderrChunks).toString("utf8");
  }

  on<K extends keyof ClientEvents>(name: K, listener: (...args: ClientEvents[K]) => void): this {
    (this.emitter as EventEmitter).on(name, listener as (...args: unknown[]) => void);
    return this;
  }

  off<K extends keyof ClientEvents>(name: K, listener: (...args: ClientEvents[K]) => void): this {
    (this.emitter as EventEmitter).off(name, listener as (...args: unknown[]) => void);
    return this;
  }

  /**
   * Optional version negotiation; a client that skips it gets protocol 1. `range`, when given, is the inclusive
   * protocol span this client can speak.
   */
  initialize(
    client: { name: string; version: string },
    range?: { protocol_min: number; protocol_max: number; experimental?: boolean },
  ): Promise<EventOf<"initialized">> {
    const id = this.nextId();
    return this.request({ type: "initialize", id, client, ...(range ?? {}) }, id, "initialized");
  }

  /**
   * Runs one turn and resolves with its `turn.result` event (whatever the outcome: read `turn.outcome`). One turn at a
   * time: a second call while one runs rejects with code BUSY. Rejects when the sidecar answers the prompt with an error
   * or exits first.
   */
  async prompt(text: string, options: PromptOptions = {}): Promise<EventOf<"turn.result">> {
    return this.runPrompt(text, options);
  }

  /** `prompt`, which also tells `onTurnId` the turn's id before the command is written, so a caller can subscribe to its events first. */
  private async runPrompt(text: string, options: PromptOptions, onTurnId?: (id: string) => void): Promise<EventOf<"turn.result">> {
    if (this.resuming) throw new SidecarClientError("BUSY", "session resume is in progress");
    if (this.resumeUnconfirmed) throw new SidecarClientError("PROTOCOL_ERROR", "session identity has not been confirmed");
    if (this.activePrompt) throw new SidecarClientError("BUSY", "a prompt is already running on this client");
    if (options.signal?.aborted) throw new SidecarClientError("ABORTED", "the prompt was aborted before it was sent");
    const id = this.nextId();
    let failEarly!: (error: SidecarClientError) => void;
    const early = new Promise<never>((_resolve, reject) => { failEarly = reject; });
    const active: NonNullable<SidecarClient["activePrompt"]> = {
      id,
      onApproval: options.onApproval,
      signal: options.signal,
      approvalTail: Promise.resolve(),
      turnEnd: new AbortController(),
      fail: failEarly,
    };
    this.activePrompt = active;
    onTurnId?.(id);
    // Subscribe to the early-failure path before writing. A fake child (or an unusually fast transport) can
    // synchronously deliver a malformed frame and a terminal result from the write callback; attaching the
    // race afterwards would let the already-settled result promise win by argument order.
    let resolveSettled!: (value: EventOf<"turn.result">) => void;
    let rejectSettled!: (error: unknown) => void;
    const settled = new Promise<EventOf<"turn.result">>((resolve, reject) => {
      resolveSettled = resolve;
      rejectSettled = reject;
    });
    const outcome = Promise.race([settled, early]);
    const onAbort = (): void => { if (this.activePrompt === active) this.cancel(); };
    active.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (): void => {
      active.signal?.removeEventListener("abort", onAbort);
      active.turnEnd.abort();
      if (active.pendingApproval && !active.pendingApproval.settled) {
        active.pendingApproval.settled = true;
        if (!this.exited && !this.shutdownPromise) this.write({ type: "deny", id: active.pendingApproval.id });
      }
      if (this.activePrompt === active) this.activePrompt = undefined;
    };
    this.request({ type: "prompt.submit", id, text }, id, "turn.result").then(resolveSettled, rejectSettled);
    settled.then(finish, finish);
    return outcome;
  }

  /** The evidence receipt of the last turn. */
  receipt(): Promise<EventOf<"receipt">> {
    const id = this.nextId();
    return this.request({ type: "receipt", id }, id, "receipt");
  }

  /** Resumes one existing session on this sidecar; the server returns NOT_FOUND for an unknown id. */
  async resumeSession(session: string): Promise<EventOf<"session.resumed">> {
    if (this.activePrompt) throw new SidecarClientError("BUSY", "a prompt is running");
    if (this.resuming) throw new SidecarClientError("BUSY", "session resume is in progress");
    this.resuming = true;
    this.resumeUnconfirmed = true;
    const id = this.nextId();
    try {
      const result = await this.request({ type: "session.resume", id, session }, id, "session.resumed");
      if (result.session !== session) throw new SidecarClientError("PROTOCOL_ERROR", "resumed session identity does not match the request");
      this.resumeUnconfirmed = false;
      return result;
    } catch (error) {
      // These responses are emitted before the server changes the live session.
      if (error instanceof SidecarClientError && (error.code === "NOT_FOUND" || error.code === "NOT_PERMITTED")) this.resumeUnconfirmed = false;
      throw error;
    } finally { this.resuming = false; }
  }

  gateStatus(cwd: string, branch?: string): Promise<EventOf<"gate.status.result">> {
    const id = this.nextId();
    return this.request({ type: "gate.status", id, cwd, branch }, id, "gate.status.result");
  }

  /** Verifies the current sidecar session's flight-recorder log. */
  verifyReceiptChain(): Promise<EventOf<"receipt.verify.result">> {
    const id = this.nextId();
    return this.request({ type: "receipt.verify", id }, id, "receipt.verify.result");
  }

  /** Cancels the running turn, if any; its `prompt` promise then resolves with the interrupted result. */
  cancel(): void {
    const prompt = this.activePrompt;
    if (prompt) {
      if (prompt.cancelled) return;
      prompt.cancelled = true;
      // A cancelled turn may not be approved any more: refuse what is open, and anything it still asks.
      if (prompt.pendingApproval && !prompt.pendingApproval.settled) {
        prompt.pendingApproval.settled = true;
        this.write({ type: "deny", id: prompt.pendingApproval.id });
      }
      prompt.turnEnd.abort();
    }
    this.write({ type: "cancel" });
  }

  /**
   * Stops the sidecar: asks it to shut down and closes its stdin; if it has not exited after `graceMs`, SIGTERM, and
   * SIGKILL 5 s later. Only the child itself is signalled. Resolves with how it exited; safe to call more than once.
   */
  shutdown(options: { graceMs?: number } = {}): Promise<SidecarExit> {
    this.shutdownPromise ??= new Promise<SidecarExit>((resolve, reject) => {
      if (this.exited) return resolve(this.exited);
      const signal = (sig: NodeJS.Signals): void => {
        try { this.child.kill(sig); } catch { /* Exit must still be observed. */ }
      };
      let timer: NodeJS.Timeout = setTimeout(() => {
        signal("SIGTERM");
        timer = setTimeout(() => {
          signal("SIGKILL");
          timer = setTimeout(() => reject(new SidecarClientError("CHILD_EXITED", "could not confirm sidecar termination after SIGKILL")), KILL_AFTER_TERM_MS);
        }, KILL_AFTER_TERM_MS);
      }, options.graceMs ?? 10_000);
      this.emitter.once("exit", (exit) => {
        clearTimeout(timer);
        resolve(exit);
      });
      this.write({ type: "shutdown" });
      this.child.stdin?.end();
    });
    return this.shutdownPromise;
  }

  private nextId(): string {
    return `lib-${++this.seq}`;
  }

  private request<T extends SidecarEvent["type"]>(command: ClientCommand, id: string, answer: T): Promise<EventOf<T>> {
    return new Promise<EventOf<T>>((resolve, reject) => {
      if (this.inputFailure) return reject(this.inputFailure);
      if (this.exited || this.shutdownPromise) return reject(new SidecarClientError("CLOSED", "the sidecar has exited or is shutting down"));
      if (this.outputFailure) return reject(this.outputFailure);
      if (!this.child.stdin?.writable) return reject(new SidecarClientError("CLOSED", "the sidecar input is closed"));
      this.pending.set(id, { answer, resolve, reject, valid: event => validReply(command, event) });
      const failure = this.write(command);
      if (failure) {
        this.pending.delete(id);
        reject(failure);
      }
    });
  }

  /** The only writer. A false result is a closed or failed input stream, not ordinary writable backpressure. */
  private write(command: ClientCommand): SidecarClientError | undefined {
    if (this.inputFailure) return this.inputFailure;
    if (this.outputFailure) return this.outputFailure;
    const stdin = this.child.stdin;
    if (this.exited || !stdin || !stdin.writable) return new SidecarClientError("CLOSED", "the sidecar input is closed");
    try {
      stdin.write(`${JSON.stringify({ v: CLIENT_PROTOCOL_VERSION, ...command })}\n`);
      return undefined;
    } catch (error) {
      return this.failInput(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private failInput(error: Error): SidecarClientError {
    this.inputFailure ??= new SidecarClientError("CLOSED", `the sidecar input failed: ${error.message}`);
    for (const waiting of this.pending.values()) waiting.reject(this.inputFailure);
    this.pending.clear();
    return this.inputFailure;
  }

  private failOutput(error?: Error): SidecarClientError {
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    this.outputFailure ??= new SidecarClientError("CHILD_EXITED", error
      ? `the sidecar output failed: ${error.message}`
      : "the sidecar closed its output before answering");
    for (const waiting of this.pending.values()) waiting.reject(this.outputFailure);
    this.pending.clear();
    return this.outputFailure;
  }

  /**
   * A line was dropped and cannot be attributed to a request: it may have been the reply some request is waiting for,
   * so every open request fails now (and leaves the table), and a running turn is failed and cancelled. The turn keeps
   * the prompt slot until the sidecar settles it, unless it has already ended with its own result or error.
   */
  private discard(message: string): void {
    this.discarded = true;
    this.emitter.emit("protocol-error", message);
    const error = new SidecarClientError("PROTOCOL_ERROR", `the sidecar sent output the client could not use: ${message}`);
    const prompt = this.activePrompt;
    for (const [id, waiting] of [...this.pending]) {
      if (prompt && id === prompt.id) continue;
      this.pending.delete(id);
      waiting.reject(error);
    }
    if (prompt && !prompt.terminal) {
      prompt.failure ??= error;
      prompt.fail(error);
      this.cancel();
    }
  }

  /** A `turn.result` that is not usable: only the operation it names is failed; an unreadable id ends the connection. */
  private dropMalformedResult(id: unknown): void {
    const prompt = this.activePrompt;
    if (typeof id === "string" && id.length > 0) {
      this.discarded = true;
      this.emitter.emit("protocol-error", "a malformed turn.result event was dropped", id);
      const waiting = this.pending.get(id);
      if (!waiting) return; // another turn's result, or one already settled: nothing of this client's is affected
      const error = new SidecarClientError("PROTOCOL_ERROR", "the sidecar sent a malformed turn.result");
      if (prompt?.id === id) {
        prompt.terminal = true;
        prompt.failure ??= error;
        prompt.turnEnd.abort();
      }
      this.pending.delete(id);
      waiting.reject((prompt?.id === id && prompt.failure) || error);
      return;
    }
    // No id: whose turn ended cannot be told. A running turn would keep the slot for ever, so stop the sidecar.
    this.discard("a turn.result event without a readable turn id was dropped");
    if (prompt) {
      prompt.turnEnd.abort();
      this.activePrompt = undefined;
      const waiting = this.pending.get(prompt.id);
      this.pending.delete(prompt.id);
      waiting?.reject(new SidecarClientError("PROTOCOL_ERROR", "the sidecar sent a turn.result without a turn id"));
      void this.shutdown().catch(() => { /* shutdown failure is reported by the exit path */ });
    }
  }

  private takeLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.discard("a line was not valid JSON");
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof (raw as { type?: unknown }).type !== "string") {
      this.discard("a line was not a protocol event");
      return;
    }
    if ((raw as { v?: unknown }).v !== CLIENT_PROTOCOL_VERSION) {
      this.discard(`an event of protocol version ${String((raw as { v?: unknown }).v)} was dropped`);
      return;
    }
    if ((raw as { type?: unknown }).type === "approval.request" && !isApprovalRequest(raw as Record<string, unknown>)) {
      const malformed = raw as Record<string, unknown>;
      this.emitter.emit("protocol-error", "a malformed approval.request event was dropped", typeof malformed.turn_id === "string" && malformed.turn_id.length > 0 ? malformed.turn_id : undefined);
      if (typeof malformed.id === "string" && malformed.id.length > 0) this.write({ type: "deny", id: malformed.id });
      else if (this.activePrompt) this.cancel();
      return;
    }
    if ((raw as { type?: unknown }).type === "turn.result" && !isTurnResult(raw as Record<string, unknown>)) {
      this.dropMalformedResult((raw as { turn_id?: unknown }).turn_id);
      return;
    }
    const event = raw as SidecarEvent;
    if (event.type === "hello") this.helloEvent ??= event;
    else if (event.type === "approval.request") {
      const prompt = this.activePrompt;
      if (!prompt || event.turn_id !== prompt.id || prompt.turnEnd.signal.aborted || prompt.signal?.aborted || this.exited || this.shutdownPromise) {
        this.write({ type: "deny", id: event.id });
      } else {
        prompt.approvalTail = prompt.approvalTail.then(
          () => this.answerApproval(event, prompt),
          () => this.answerApproval(event, prompt),
        );
      }
    }
    // No choice is granted on the embedder's behalf (the others drop the rollback checkpoint or persist sensitive
    // content): the turn is cancelled, which the sidecar takes as the choice "cancel", instead of waiting for ever.
    else if (event.type === "checkpoint.choice.request") {
      if (this.activePrompt?.id === event.turn_id && !this.activePrompt.choiceCancelled) {
        this.activePrompt.choiceCancelled = true;
        this.cancel();
      }
    }
    else {
      const failed = this.activePrompt?.failure ? this.activePrompt.id : undefined;
      this.settle(event);
      // A failed turn's later frames still release its slot above, but reach no subscriber.
      if (failed !== undefined && (("turn_id" in event && event.turn_id === failed) || (event.type === "error" && event.id === failed))) return;
    }
    this.emitter.emit("event", event);
  }

  private settle(event: SidecarEvent): void {
    const id = event.type === "turn.result" ? event.turn_id : "id" in event ? event.id : undefined;
    const waiting = typeof id === "string" ? this.pending.get(id) : undefined;
    if (!waiting || typeof id !== "string") return;
    if (this.activePrompt?.id === id && (event.type === "error" || event.type === waiting.answer)) this.activePrompt.terminal = true;
    const failure = this.activePrompt?.id === id ? this.activePrompt.failure : undefined;
    if (failure && (event.type === "error" || event.type === waiting.answer)) {
      this.pending.delete(id);
      waiting.reject(failure);
    } else if (event.type === "error") {
      this.pending.delete(id);
      waiting.reject(new SidecarClientError(event.code, String(event.message)));
    } else if (event.type === waiting.answer) {
      this.pending.delete(id);
      if (!waiting.valid(event as unknown as Record<string, unknown>)) waiting.reject(new SidecarClientError("PROTOCOL_ERROR", `invalid ${event.type} response`));
      else waiting.resolve(event);
    }
  }

  /** Approve once only on the handler's exact "approve"; no handler, out-of-scope turn, abort, any other value or a throw is a denial. */
  private async answerApproval(
    request: ApprovalRequest,
    prompt?: NonNullable<SidecarClient["activePrompt"]>,
  ): Promise<void> {
    if (!prompt || this.activePrompt !== prompt || prompt.turnEnd.signal.aborted || prompt.signal?.aborted || this.exited || this.shutdownPromise) {
      this.write({ type: "deny", id: request.id });
      return;
    }
    const handler = prompt.onApproval;
    if (!handler) {
      this.write({ type: "deny", id: request.id });
      return;
    }
    const pending = { id: request.id, settled: false };
    prompt.pendingApproval = pending;
    let onAbort: (() => void) | undefined;
    let onTurnEnd: (() => void) | undefined;
    let decision: unknown = "deny";
    try {
      decision = await new Promise<unknown>((resolve) => {
        const settleDeny = () => resolve("deny");
        onAbort = settleDeny;
        onTurnEnd = settleDeny;
        prompt.signal?.addEventListener("abort", onAbort, { once: true });
        prompt.turnEnd.signal.addEventListener("abort", onTurnEnd, { once: true });
        // Called in the same step as the turn-lifetime check above: a deferred call could start user code for a turn
        // cancelled in between. The listeners are already in place for a handler that cancels.
        new Promise<unknown>((answer) => answer(handler(request))).then(resolve, settleDeny);
      });
    } catch {
      decision = "deny";
    } finally {
      if (onAbort) prompt.signal?.removeEventListener("abort", onAbort);
      if (onTurnEnd) prompt.turnEnd.signal.removeEventListener("abort", onTurnEnd);
      if (prompt.pendingApproval === pending) prompt.pendingApproval = undefined;
    }
    if (pending.settled) return;
    pending.settled = true;
    if (
      this.activePrompt === prompt &&
      !prompt.turnEnd.signal.aborted &&
      !prompt.signal?.aborted &&
      !this.exited &&
      !this.shutdownPromise &&
      decision === "approve"
    ) {
      this.write({ type: "approve", id: request.id, always: false });
    } else {
      this.write({ type: "deny", id: request.id });
    }
  }

  private keepStderr(chunk: Buffer): void {
    this.stderrChunks.push(chunk);
    this.stderrBytes += chunk.length;
    while (this.stderrChunks.length > 1 && this.stderrBytes - this.stderrChunks[0].length >= STDERR_TAIL_BYTES) {
      this.stderrBytes -= (this.stderrChunks.shift() as Buffer).length;
    }
    if (this.stderrBytes > STDERR_TAIL_BYTES) {
      this.stderrChunks[0] = this.stderrChunks[0].subarray(this.stderrBytes - STDERR_TAIL_BYTES);
      this.stderrBytes = STDERR_TAIL_BYTES;
    }
  }

  private onExit(exit: SidecarExit): void {
    if (this.exited) return;
    this.exited = exit;
    // stdout can still contain the final reply after the process exit event.
    if (!this.outputFailure && this.pending.size) this.drainTimer = setTimeout(() => this.failOutput(), 1000);
    this.emitter.emit("exit", exit);
  }
}

/**
 * The id of the prompt `client` is running, which is also the `turn_id` of every event of that turn. Package-internal
 * (lib.ts does not export it): the SDK client binds a stream to it without widening SidecarClient's public surface.
 */
export function activeTurnIdOf(client: SidecarClient): string | undefined {
  return client["activePrompt"]?.id;
}

/** True when this client has dropped a line (not valid JSON, oversized, another version, or a malformed result). */
export function hasDiscardedLine(client: SidecarClient): boolean {
  return client["discarded"];
}

/** Package-internal `prompt` that reports the turn's id before the command is written. */
export function promptWithTurnId(client: SidecarClient, text: string, options: PromptOptions, onTurnId: (id: string) => void): Promise<EventOf<"turn.result">> {
  return client["runPrompt"](text, options, onTurnId);
}

function sidecarCommand(options: SpawnSidecarOptions): { node: string; args: string[] } {
  // Run from source (tests, a checkout under tsx) the sidecar is the .ts file next to this one and needs the same loader.
  const fromSource = import.meta.url.endsWith(".ts");
  const script = options.sidecarScript ?? fileURLToPath(new URL(fromSource ? "./sidecar.ts" : "./sidecar.js", import.meta.url));
  const args = script.endsWith(".ts") ? ["--import", import.meta.resolve("tsx"), script] : [script];
  args.push("-w", options.workspace);
  if (options.endpoint) args.push("-e", options.endpoint);
  if (options.model) args.push("-m", options.model);
  if (options.mode) args.push("--mode", options.mode);
  if (options.authoritativeVerifier) args.push("--authoritative-verifier", options.authoritativeVerifier);
  for (const file of options.deliverableFiles ?? []) args.push("--deliverable-file", file);
  if (options.sandbox) args.push("--sandbox", options.sandbox);
  args.push(...(options.extraArgs ?? []));
  return { node: options.node ?? process.execPath, args };
}

/**
 * Starts a sidecar for `workspace` and resolves once it has said `hello`. The child is this process's own child with
 * piped stdio; stop it with `client.shutdown()`. Every failure, an invalid option included, is a rejection.
 */
export async function spawnSidecar(options: SpawnSidecarOptions): Promise<SidecarClient> {
  if (options.signal?.aborted) {
    throw Object.assign(new SidecarClientError("ABORTED", "the sidecar start was aborted"), { stderrTail: "" });
  }
  const { node, args } = sidecarCommand(options);
  const signal = options.signal;
  const child = spawn(node, args, { stdio: ["pipe", "pipe", "pipe"], env: options.env });
  const client = new SidecarClient(child);
  return new Promise<SidecarClient>((resolve, reject) => {
    let settled = false;
    let failure: SidecarClientError | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const stopWaitingTimers = (): void => {
      clearTimeout(readyTimer);
      if (killTimer) clearTimeout(killTimer);
      killTimer = undefined;
    };
    const finish = (error?: SidecarClientError): void => {
      if (settled) return;
      settled = true;
      stopWaitingTimers();
      signal?.removeEventListener("abort", onAbortDuringStart);
      client.off("event", onEvent).off("exit", onExit).off("protocol-error", onDiscard);
      if (error) reject(Object.assign(error, { stderrTail: client.stderrTail }));
      else resolve(client);
    };
    const onEvent = (event: SidecarEvent): void => {
      if (event.type !== "hello" || failure) return;
      if (signal) {
        const onAbortAfterStart = (): void => {
          void client.shutdown({ graceMs: 0 }).catch(() => { /* termination failure is available through shutdown */ });
        };
        signal.addEventListener("abort", onAbortAfterStart, { once: true });
        client.on("exit", () => signal.removeEventListener("abort", onAbortAfterStart));
      }
      finish();
    };
    const onExit = (exit: SidecarExit): void => {
      finish(
        failure ??
          new SidecarClientError(
            child.pid === undefined ? "SPAWN_FAILED" : "CHILD_EXITED",
            `the sidecar did not start (${exit.signal ?? `code ${exit.code}`}); see the error's stderrTail`,
          ),
      );
    };
    // A line dropped before the greeting, or beside it, is not a sidecar this client can trust: stop it.
    const onDiscard = (message: string): void => {
      if (failure || settled) return;
      clearTimeout(readyTimer);
      failure = new SidecarClientError("PROTOCOL_ERROR", `the sidecar sent output the client could not use before it said hello: ${message}`);
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_TERM_MS);
    };
    const onAbortDuringStart = (): void => {
      if (failure || settled) return;
      clearTimeout(readyTimer);
      failure = new SidecarClientError("ABORTED", "the sidecar start was aborted");
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_TERM_MS);
    };
    const readyTimer = setTimeout(() => {
      if (failure || settled) return;
      failure = new SidecarClientError("TIMEOUT", "the sidecar did not say hello in time");
      child.kill("SIGKILL");
    }, options.readyTimeoutMs ?? 30_000);
    signal?.addEventListener("abort", onAbortDuringStart, { once: true });
    client.on("event", onEvent).on("exit", onExit).on("protocol-error", onDiscard);
  });
}
