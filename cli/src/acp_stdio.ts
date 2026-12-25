/** ACP v1 stdio transport and runtime adapter for Nexus's existing sidecar protocol. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HarnessConfig } from "./types.js";
import { acquireActiveAcpSessionLease, configuredMaxActiveAcpSessions, configuredMaxActiveSessions } from "./core/client_lease.js";
import type { ResourceSlotLease } from "./core/shared_resource_admission.js";
import { ApplicationCore } from "./core/app.js";
import { pinBase, VERIFY_KILL_GRACE_MS, VerifyService, type PinnedBase, type VerifyServiceDeps } from "./core/verify_service.js";
import { formatSafeSidecarDiagnostic, SidecarServer } from "./sidecar.js";
import type { ReceiptSection } from "./evidence.js";
import { PROTOCOL_VERSION, SIDECAR_MAX_HISTORY_PAGES, type SidecarEvent } from "./protocol.js";
import {
  ACP_CANCEL_REQUEST_METHOD, ACP_ERROR, ACP_MAX_INFLIGHT_REQUESTS, ACP_MAX_PENDING_PERMISSIONS_PER_SESSION,
  ACP_MAX_OVERSIZED_LINES, ACP_MAX_SESSIONS, ACP_PERMISSION_TIMEOUT_SECS, ACP_RECEIPT_STORE_SIZE, ACP_TOMBSTONE_COUNT,
  ACP_VERIFY_METHOD, type AcpId, type AcpVerification, type NexusVerifyResult,
} from "./acp/types.js";
import {
  BoundedLineReader, RequestCorrelator, encodeMessage, errorResponse, notification,
  oversizedLineError, parseMessage, request, resultResponse,
} from "./acp/jsonrpc.js";
import {
  approvalToPermissionRequest, assistantDeltaToUpdate, bindApprovalToToolCall, cancelledRequestError,
  fileDiffToUpdate, historyToReplay, historyToolPairsValid, initializeResult, loadSessionResult, newSessionResult, nexusReceipt,
  permissionReplyToCommand, promptResult, sessionUpdate, sidecarErrorToRpc, toolEndToUpdate, toolStartToUpdate,
  turnToStop, verificationFromTurn, verificationUpdate, verdictChunk,
} from "./acp/mapping.js";
import {
  canonicalCwd, validateCancel, validateCancelRequest, validateInitialize, validateLoadSession,
  validateNewSession, validatePrompt, validateReceiptGet, validateVerify,
} from "./acp/validate.js";

type SidecarLike = { start(): void; handleLine(line: string): Promise<void> };
type Session = {
  id: string; cwd: string; mcp: { count: number; names: string[] }; sidecar: SidecarLike;
  admission?: ResourceSlotLease;
  verifyBase: PinnedBase | { error: string };
  events: SidecarEvent[]; tools: SidecarEvent[]; pendingPrompt?: { rpcId: AcpId; commandId: string };
  pendingVerify?: { rpcId: AcpId; controller: AbortController; cancelled: boolean; completion?: Promise<unknown> };
  pendingApproval?: { id: string; rpcId: number; toolCallId: string; timer: NodeJS.Timeout };
  pendingReceipt?: { commandId: string; resolve: (event: SidecarEvent | undefined) => void };
  /** The prompt was answered early (cancelled request, refused checkpoint) and its turn is still winding down: no new prompt until the turn's result arrives, or that result would answer the new prompt. */
  stopping?: boolean;
  /** The command id of the turn that is stopping: only its result ends the stop. */
  stoppingCommandId?: string;
  /** The turn ended and its receipt is being fetched: no new prompt until that settles, so one receipt request is in flight per session and its reply is never attributed to another turn. */
  finishing?: boolean;
};

export interface AcpStdioOptions {
  config: HarnessConfig;
  version: string;
  write?: (line: string) => void;
  createSidecar?: (config: HarnessConfig, resume: string | undefined, write: (line: string) => void) => SidecarLike;
  realpath?: (value: string) => string;
  isDirectory?: (value: string) => boolean;
  /** How long a signalled process waits for its sessions to stop before it exits anyway. */
  shutdownGraceMs?: number;
  verifyDeps?: VerifyServiceDeps;
  /** Test seam for simulating shared admission exhaustion and lease cleanup. */
  acquireSessionLease?: () => ResourceSlotLease | null;
  /** How long a finished turn waits for the sidecar's receipt before it is answered without one (default 2 s). */
  receiptTimeoutMs?: number;
}

const ACP_SHUTDOWN_GRACE_MS = 10_000;
/** The client chooses each session's directory, so the pins are bounded; a full table refuses, it never evicts. */
export const ACP_MAX_PINNED_WORKSPACES = 4 * ACP_MAX_SESSIONS;

/** One ACP connection. Every session still executes through ApplicationCore and SidecarServer gates. */
export class AcpStdioServer {
  private readonly write: (line: string) => void;
  private readonly reader = new BoundedLineReader();
  private readonly permissionRequests = new RequestCorrelator<{ sessionId: string; approvalId: string }>({ tombstones: ACP_TOMBSTONE_COUNT });
  private readonly sessions = new Map<string, Session>();
  private readonly receipts = new Map<string, ReturnType<typeof nexusReceipt>>();
  private readonly latestReceipts = new Map<string, string>();
  /** Validation receipt id -> the store key of the latest turn it covered: several turns can share one validation receipt. */
  private readonly receiptAliases = new Map<string, string>();
  private readonly pending = new Map<string, AcpId>();
  private readonly loadingSessionIds = new Set<string>();
  private readonly verifyService: VerifyService;
  /**
   * The verification base of each canonical workspace path, pinned by the first session on it and kept for the life of
   * the process: a commit made after that is part of the change, whichever session asks. A workspace that had no
   * commit then keeps that answer, or committing and opening another session would choose the base.
   */
  private readonly workspaceBases = new Map<string, PinnedBase | { error: string }>();
  /** Counts accepted prompts. A turn's identity comes from it, never from the client's request id (numeric 3 and "3", or one truncated id, would collide). */
  private turnSeq = 0;
  private startingSessions = 0;
  private initialized = false;
  private closed = false;
  private closePromise?: Promise<void>;
  private readonly receiving = new Set<Promise<void>>();

  constructor(private readonly options: AcpStdioOptions) {
    this.write = options.write ?? ((line) => process.stdout.write(line));
    const config = options.config;
    this.verifyService = new VerifyService({
      verifierCommand: config.authoritativeVerifierCommand,
      deliverables: config.trustedDeliverableFiles ?? [],
      timeoutSecs: config.verifierTimeoutSecs,
      readOnly: Boolean(config.readOnly) || config.approvalMode === "read-only",
      surface: "acp",
    }, options.verifyDeps);
  }

  /**
   * How long a signalled process waits for close(). A running verification is stopped with SIGTERM and its verifier
   * killed one kill grace later; only then can its worker remove its scratch trees, so the wait outlasts that.
   */
  shutdownGraceMs(): number {
    const grace = this.options.shutdownGraceMs ?? ACP_SHUTDOWN_GRACE_MS;
    const verifying = [...this.sessions.values()].some((session) => session.pendingVerify);
    return verifying ? Math.max(grace, (this.options.verifyDeps?.killGraceMs ?? VERIFY_KILL_GRACE_MS) + 5_000) : grace;
  }

  /** Feed raw stdin bytes. Invalid/oversized lines are answered without retaining unbounded input. */
  push(chunk: Uint8Array): void {
    if (this.closed) return;
    for (const event of this.reader.push(chunk)) {
      if (this.closed) break;
      if (event.kind === "oversized") {
        this.write(encodeMessage(oversizedLineError()));
        if (this.reader.oversizedLines >= ACP_MAX_OVERSIZED_LINES) void this.close();
      }
      else {
        const work = this.receive(event.text);
        this.receiving.add(work);
        void work.then(() => this.receiving.delete(work), () => this.receiving.delete(work));
      }
    }
  }

  close(): Promise<void> {
    this.closed = true;
    return this.closePromise ??= this.finishClose();
  }

  private async finishClose(): Promise<void> {
    const shutdowns: Promise<void>[] = [];
    const sessions = [...this.sessions.values()];
    for (const session of sessions) {
      session.pendingVerify?.controller.abort();
      if (session.pendingVerify?.completion) shutdowns.push(session.pendingVerify.completion.then(() => undefined));
      if (session.pendingApproval) clearTimeout(session.pendingApproval.timer);
      shutdowns.push(session.sidecar.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, type: "shutdown" })));
    }
    this.sessions.clear();
    this.pending.clear();
    this.latestReceipts.clear();
    await Promise.allSettled([...shutdowns, ...this.receiving]);
    this.receiptAliases.clear();
    for (const session of sessions) {
      session.admission?.release();
      delete session.admission;
    }
  }

  private reserveActiveSession(id: AcpId): ResourceSlotLease | undefined {
    try {
      const maximum = Math.min(configuredMaxActiveSessions(), configuredMaxActiveAcpSessions());
      const lease = this.options.acquireSessionLease
        ? this.options.acquireSessionLease()
        : acquireActiveAcpSessionLease(process.env.HOME || os.homedir(), maximum);
      if (lease) return lease;
      this.replyError(id, {
        code: ACP_ERROR.INTERNAL_ERROR,
        message: `the global active-session limit affecting ACP (${maximum}) has been reached; close another active session before starting one`,
      });
      return undefined;
    } catch (error: any) {
      this.replyError(id, {
        code: ACP_ERROR.INTERNAL_ERROR,
        message: `global ACP session admission failed closed: ${formatSafeSidecarDiagnostic([String(error?.message ?? error)]).slice(0, 240)}`,
      });
      return undefined;
    }
  }

  private send(message: object): void {
    if (!this.closed) this.write(encodeMessage(message));
  }

  private requestKey(id: AcpId): string { return `${typeof id}:${String(id)}`; }

  private async receive(line: string): Promise<void> {
    const incoming = parseMessage(line);
    if (incoming.kind === "invalid") {
      if (incoming.respond) this.send(errorResponse(incoming.id, incoming.error));
      return;
    }
    if (incoming.kind === "response") {
      const settled = this.permissionRequests.settle(incoming.id);
      if (settled.state !== "matched") return;
      const session = this.sessions.get(settled.context.sessionId);
      if (!session?.pendingApproval || session.pendingApproval.rpcId !== incoming.id) return;
      const pending = session.pendingApproval;
      clearTimeout(pending.timer);
      session.pendingApproval = undefined;
      const command = permissionReplyToCommand(pending.id, incoming);
      await this.sidecarCommand(session, command.type === "approve"
        ? { type: "approve", id: command.id, always: false }
        : { type: "deny", id: command.id });
      return;
    }
    if (this.pending.size >= ACP_MAX_INFLIGHT_REQUESTS && incoming.kind === "request") {
      this.send(errorResponse(incoming.id, { code: ACP_ERROR.INTERNAL_ERROR, message: "too many requests are in flight" }));
      return;
    }
    if (incoming.kind === "request") this.pending.set(this.requestKey(incoming.id), incoming.id);
    try {
      await this.dispatch(incoming);
    } catch (err) {
      if (incoming.kind === "request") this.replyError(incoming.id, { code: ACP_ERROR.INTERNAL_ERROR, message: formatSafeSidecarDiagnostic([err]) });
    } finally {
      const promptStillRunning = incoming.kind === "request" && incoming.method === "session/prompt"
        && [...this.sessions.values()].some((session) => session.pendingPrompt?.rpcId === incoming.id);
      const verifyStillRunning = incoming.kind === "request" && incoming.method === ACP_VERIFY_METHOD
        && [...this.sessions.values()].some((session) => session.pendingVerify?.rpcId === incoming.id);
      if (incoming.kind === "request" && !promptStillRunning && !verifyStillRunning) this.pending.delete(this.requestKey(incoming.id));
    }
  }

  private replyError(id: AcpId, error: { code: number; message: string; data?: unknown }): void {
    this.send(errorResponse(id, error as any));
  }

  private async dispatch(message: Exclude<ReturnType<typeof parseMessage>, { kind: "invalid" | "response" }>): Promise<void> {
    if (message.kind === "request" && !this.initialized && message.method !== "initialize") {
      this.replyError(message.id, { code: ACP_ERROR.INVALID_REQUEST, message: "initialize must be the first request" });
      return;
    }
    if (message.method === "initialize" && message.kind === "request") {
      if (this.initialized) { this.replyError(message.id, { code: ACP_ERROR.INVALID_REQUEST, message: "initialize was already completed" }); return; }
      const parsed = validateInitialize(message.params);
      if (!parsed.ok) { this.replyError(message.id, parsed.error); return; }
      this.initialized = true;
      this.send(resultResponse(message.id, initializeResult({ version: this.options.version, sidecarProtocol: PROTOCOL_VERSION })));
      return;
    }
    if (!this.initialized) return;
    if (message.method === "session/new" && message.kind === "request") return this.newSession(message.id, message.params);
    if (message.method === "session/load" && message.kind === "request") return this.loadSession(message.id, message.params);
    if (message.method === "session/prompt" && message.kind === "request") return this.prompt(message.id, message.params);
    if (message.method === ACP_VERIFY_METHOD && message.kind === "request") return this.verify(message.id, message.params);
    if (message.method === "session/cancel" && message.kind === "notification") {
      const parsed = validateCancel(message.params);
      if (parsed.ok) { const session = this.sessions.get(parsed.value.sessionId); if (session) await this.sidecarCommand(session, { type: "cancel" }); }
      return;
    }
    if (message.method === ACP_CANCEL_REQUEST_METHOD && message.kind === "notification") {
      const parsed = validateCancelRequest(message.params);
      if (parsed.ok) {
        const approval = this.permissionRequests.abandon(parsed.value.requestId as number);
        if (approval) {
          const session = this.sessions.get(approval.sessionId);
          if (session?.pendingApproval?.rpcId === parsed.value.requestId) {
            clearTimeout(session.pendingApproval.timer);
            const approvalId = session.pendingApproval.id;
            session.pendingApproval = undefined;
            await this.sidecarCommand(session, { type: "deny", id: approvalId });
          }
        }
        const id = this.pending.get(this.requestKey(parsed.value.requestId));
        for (const session of this.sessions.values()) {
          const verify = session.pendingVerify;
          if (verify && this.requestKey(verify.rpcId) === this.requestKey(parsed.value.requestId)) {
            verify.cancelled = true;
            verify.controller.abort();
            return;
          }
        }
        if (id !== undefined) {
          for (const session of this.sessions.values()) if (session.pendingPrompt?.rpcId === id) {
            session.stoppingCommandId = session.pendingPrompt.commandId;
            session.pendingPrompt = undefined;
            session.stopping = true;
            // The permission the cancelled prompt was waiting on dies with it; left in place it would silently deny
            // the next prompt's first approval.
            await this.dropPendingApproval(session, true);
            await this.sidecarCommand(session, { type: "cancel" });
            this.send(cancelledRequestError(id));
            this.pending.delete(this.requestKey(id));
          }
        }
      }
      return;
    }
    if (message.method === "_nexus/receipt/get" && message.kind === "request") return this.getReceipt(message.id, message.params);
    if (message.kind === "request") this.replyError(message.id, { code: ACP_ERROR.METHOD_NOT_FOUND, message: `method not found: ${message.method}` });
  }

  private canonical(cwd: string): string | undefined {
    const result = canonicalCwd(cwd, {
      realpath: this.options.realpath ?? ((value) => fs.realpathSync(value)),
      isDirectory: this.options.isDirectory ?? ((value) => fs.statSync(value).isDirectory()),
    });
    return result.ok ? result.value : undefined;
  }

  private workspaceBase(cwd: string): PinnedBase | { error: string } {
    const pinned = this.workspaceBases.get(cwd);
    if (pinned) return pinned;
    if (this.workspaceBases.size >= ACP_MAX_PINNED_WORKSPACES) {
      return { error: `this nexus acp process has already pinned a verification base for ${ACP_MAX_PINNED_WORKSPACES} workspaces and pins no more; restart nexus acp to verify this workspace` };
    }
    const base = pinBase(cwd);
    this.workspaceBases.set(cwd, base);
    return base;
  }

  private async startSession(cwd: string, mcp: { count: number; names: string[] }, resume?: string): Promise<Session | undefined> {
    const verifyBase = this.workspaceBase(cwd);
    const config = { ...this.options.config, workspace: cwd, surface: "tui" as const };
    const events: SidecarEvent[] = [];
    const early: string[] = [];
    let session: Session;
    const sink = (line: string) => session ? this.onSidecarLine(session, line) : early.push(line);
    const sidecar = this.options.createSidecar?.(config, resume, sink)
      ?? new SidecarServer({ sessionKind: "acp", app: new ApplicationCore(config), resume, fullHistoryReplay: resume !== undefined, write: sink });
    session = { id: "", cwd, mcp, sidecar, events, tools: [], verifyBase };
    try {
      sidecar.start();
    } catch (err) {
      await sidecar.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, type: "shutdown" }));
      throw err;
    }
    for (const line of early) this.onSidecarLine(session, line);
    await new Promise((resolve) => setImmediate(resolve));
    if (this.closed) {
      await sidecar.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, type: "shutdown" }));
      return undefined;
    }
    const state = events.find((event) => event.type === "session.state") as Extract<SidecarEvent, { type: "session.state" }> | undefined;
    if (!state?.session || (resume !== undefined && state.session !== resume)) {
      await sidecar.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, type: "shutdown" }));
      return undefined;
    }
    session.id = state.session;
    return session;
  }

  private async newSession(id: AcpId, params: unknown): Promise<void> {
    const parsed = validateNewSession(params);
    if (!parsed.ok) { this.replyError(id, parsed.error); return; }
    const cwd = this.canonical(parsed.value.cwd);
    if (!cwd) { this.replyError(id, { code: ACP_ERROR.INVALID_PARAMS, message: "cwd does not exist or is not a readable directory" }); return; }
    if (this.hasVerificationOverlap(cwd)) { this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "a verification is running for this workspace; retry session creation when it finishes" }); return; }
    if (this.sessions.size + this.startingSessions >= ACP_MAX_SESSIONS) { this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "the connection already has the maximum number of sessions" }); return; }
    const admission = this.reserveActiveSession(id);
    if (!admission) return;
    let retained = false;
    this.startingSessions++;
    try {
      const session = await this.startSession(cwd, parsed.value.mcpServers);
      if (!session) { if (!this.closed) this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "sidecar did not establish a session" }); return; }
      if (this.closed) { await session.sidecar.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, type: "shutdown" })); return; }
      if (this.sessions.has(session.id)) { await session.sidecar.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, type: "shutdown" })); this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "the sidecar generated a duplicate session id" }); return; }
      session.admission = admission;
      this.sessions.set(session.id, session);
      retained = true;
      const state = session.events.find((event) => event.type === "session.state") as any;
      this.send(resultResponse(id, newSessionResult(state, session.mcp) ?? { sessionId: session.id }));
    } finally {
      if (!retained) admission.release();
      this.startingSessions--;
    }
  }

  private async loadSession(id: AcpId, params: unknown): Promise<void> {
    const parsed = validateLoadSession(params);
    if (!parsed.ok) { this.replyError(id, parsed.error); return; }
    const cwd = this.canonical(parsed.value.cwd);
    if (!cwd) { this.replyError(id, { code: ACP_ERROR.INVALID_PARAMS, message: "cwd does not exist or is not a readable directory" }); return; }
    if (this.hasVerificationOverlap(cwd)) { this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "a verification is running for this workspace; retry session loading when it finishes" }); return; }
    if (this.sessions.has(parsed.value.sessionId) || this.loadingSessionIds.has(parsed.value.sessionId)) { this.replyError(id, { code: ACP_ERROR.INVALID_PARAMS, message: "session is already active on this connection" }); return; }
    if (this.sessions.size + this.startingSessions >= ACP_MAX_SESSIONS) { this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "the connection already has the maximum number of sessions" }); return; }
    const admission = this.reserveActiveSession(id);
    if (!admission) return;
    let retained = false;
    this.startingSessions++;
    this.loadingSessionIds.add(parsed.value.sessionId);
    try {
      const session = await this.startSession(cwd, parsed.value.mcpServers, parsed.value.sessionId);
      if (!session) { if (!this.closed) this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "session could not be loaded" }); return; }
      if (this.closed) { await session.sidecar.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, type: "shutdown" })); return; }
      const pages = session.events.filter((event): event is Extract<SidecarEvent, { type: "history" }> => event.type === "history");
      const first = pages[0];
      const valid = Boolean(first && !first.error && Number.isSafeInteger(first.total) && first.total >= 0 &&
        Number.isSafeInteger(first.pages) && first.pages! > 0 && first.pages! <= SIDECAR_MAX_HISTORY_PAGES &&
        pages.length === first.pages && pages.every((page, index) => !page.error && page.session === session.id &&
          page.total === first.total && page.pages === first.pages && page.page === index && Array.isArray(page.messages) &&
          page.messages.every((entry: unknown) => {
            if (!entry || typeof entry !== "object") return false;
            const value = entry as Record<string, unknown>;
            if (typeof value.text !== "string") return false;
            if (["user", "steering", "assistant"].includes(String(value.role))) return true;
            if (value.role === "tool") return (value.tool === undefined || typeof value.tool === "string") &&
              (value.toolCallId === undefined || typeof value.toolCallId === "string") &&
              (value.approvalId === undefined || typeof value.approvalId === "string") &&
              (value.status === undefined || ["pending", "completed", "failed", "denied"].includes(String(value.status)));
            if (value.role === "tool_result") return typeof value.toolCallId === "string" &&
              (value.approvalId === undefined || typeof value.approvalId === "string") &&
              (value.status === undefined || ["completed", "failed", "denied"].includes(String(value.status)));
            return value.role === "outcome" && (value.heading === undefined || typeof value.heading === "string") &&
              (value.text === undefined || typeof value.text === "string");
          })));
      if (!valid || !first || !historyToolPairsValid(pages)) {
        await session.sidecar.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, type: "shutdown" }));
        this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: first?.error ?? "session history is incomplete or invalid; no history was replayed" });
        return;
      }
      const replay = pages.map((page) => historyToReplay(page));
      const extent = { sent: replay.reduce((sum, page) => sum + page.extent.sent, 0), total: first.total };
      if (!Number.isSafeInteger(extent.total) || extent.total < 0 || extent.sent !== extent.total) {
        await session.sidecar.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, type: "shutdown" }));
        this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "session history is incomplete; no history was replayed" });
        return;
      }
      for (const page of replay) for (const update of page.updates) this.send(sessionUpdate(session.id, update));
      session.admission = admission;
      this.sessions.set(session.id, session);
      retained = true;
      const state = session.events.find((event) => event.type === "session.state") as any;
      this.send(resultResponse(id, loadSessionResult(state, session.mcp, extent)));
    } finally {
      if (!retained) admission.release();
      this.startingSessions--;
      this.loadingSessionIds.delete(parsed.value.sessionId);
    }
  }

  private async prompt(id: AcpId, params: unknown): Promise<void> {
    const rawSessionId = (params && typeof params === "object") ? (params as any).sessionId : undefined;
    const session = typeof rawSessionId === "string" ? this.sessions.get(rawSessionId) : undefined;
    if (!session) { this.replyError(id, { code: ACP_ERROR.INVALID_PARAMS, message: "sessionId is not active on this connection" }); return; }
    if (this.hasVerificationOverlap(session.cwd)) { this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "a verification is running for this workspace; retry the prompt when it finishes" }); return; }
    const parsed = validatePrompt(params, { workspace: session.cwd, fs: { realpath: (value) => fs.realpathSync(value), isDirectory: (value) => fs.statSync(value).isDirectory() } });
    if (!parsed.ok) { this.replyError(id, parsed.error); return; }
    if (session.pendingPrompt) { this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "this session already has a prompt in progress" }); return; }
    if (session.stopping) { this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "the previous prompt of this session is still stopping; send the prompt again" }); return; }
    if (session.finishing) { this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "the previous prompt of this session is still finishing; send the prompt again" }); return; }
    const commandId = `acp-${++this.turnSeq}`;
    session.pendingPrompt = { rpcId: id, commandId };
    await this.sidecarCommand(session, { type: "prompt.submit", id: commandId, text: parsed.value.text });
  }

  private async getReceipt(id: AcpId, params: unknown): Promise<void> {
    const parsed = validateReceiptGet(params);
    if (!parsed.ok) { this.replyError(id, parsed.error); return; }
    const explicitReceiptId = parsed.value.receiptId !== undefined;
    const requested = parsed.value.receiptId ?? this.latestReceipts.get(parsed.value.sessionId);
    const receiptId = requested !== undefined && !this.receipts.has(requested) ? (this.receiptAliases.get(requested) ?? requested) : requested;
    // A verification receipt is read by its id only: a request without one returns turn receipts, as it always has.
    if (parsed.value.receiptId !== undefined) {
      const verificationReceipt = this.verifyService.receipt(parsed.value.receiptId, parsed.value.sessionId);
      if (verificationReceipt) {
        this.send(resultResponse(id, { ...verificationReceipt, surface: "acp", session_id: parsed.value.sessionId }));
        return;
      }
    }
    const receipt = receiptId ? this.receipts.get(receiptId) : [...this.receipts.values()].reverse().find((value) => value.session_id === parsed.value.sessionId);
    if (!explicitReceiptId && !receipt) {
      const latestTurn = [...this.receipts.values()].reverse().find((value) => value.session_id === parsed.value.sessionId);
      if (latestTurn) { this.send(resultResponse(id, latestTurn)); return; }
    }
    if (!receipt || receipt.session_id !== parsed.value.sessionId) { this.replyError(id, { code: ACP_ERROR.INVALID_PARAMS, message: "receipt is not available on this connection" }); return; }
    this.send(resultResponse(id, receipt));
  }

  private hasVerificationOverlap(cwd: string): boolean {
    return [...this.sessions.values()].some((session) => session.pendingVerify && this.workspacesOverlap(cwd, session.cwd));
  }

  private hasPromptOverlap(cwd: string): boolean {
    return [...this.sessions.values()].some((session) => (session.pendingPrompt || session.stopping || session.finishing) && this.workspacesOverlap(cwd, session.cwd));
  }

  private workspacesOverlap(left: string, right: string): boolean {
    const within = (parent: string, child: string) => {
      const relative = path.relative(parent, child);
      return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    };
    return within(left, right) || within(right, left);
  }

  private async verify(id: AcpId, params: unknown): Promise<void> {
    const parsed = validateVerify(params);
    if (!parsed.ok) { this.replyError(id, parsed.error); return; }
    const session = this.sessions.get(parsed.value.sessionId);
    if (!session) { this.replyError(id, { code: ACP_ERROR.INVALID_PARAMS, message: "sessionId is not active on this connection" }); return; }
    if (this.startingSessions > 0) {
      this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "verification cannot run while an ACP session is starting or loading" });
      return;
    }
    if (this.hasPromptOverlap(session.cwd)) {
      this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "verification cannot run while a session turn is active or stopping" });
      return;
    }
    if (this.hasVerificationOverlap(session.cwd)) {
      this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: "a verification is already running for this workspace" });
      return;
    }
    if ("error" in session.verifyBase) {
      this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: session.verifyBase.error });
      return;
    }
    const pending: NonNullable<Session["pendingVerify"]> = { rpcId: id, controller: new AbortController(), cancelled: false };
    session.pendingVerify = pending;
    try {
      const completion = this.verifyService.verify({ sessionId: session.id, worktree: session.cwd, base: session.verifyBase }, pending.controller.signal);
      pending.completion = completion;
      const outcome = await completion;
      if (pending.cancelled) { this.send(cancelledRequestError(id)); return; }
      if ("error" in outcome) {
        this.replyError(id, { code: ACP_ERROR.INTERNAL_ERROR, message: `verification did not produce a verdict: ${outcome.error.message}`, data: { reason: outcome.error.kind } });
        return;
      }
      const result: NexusVerifyResult = { ...outcome.summary, workspace: outcome.receipt.workspace, base_pinned_commit: session.verifyBase.commit, base_pinned_at: session.verifyBase.at };
      this.send(resultResponse(id, result));
    } finally {
      if (session.pendingVerify === pending) session.pendingVerify = undefined;
    }
  }

  private async sidecarCommand(session: Session, command: Record<string, unknown>): Promise<void> {
    await session.sidecar.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, ...command }));
  }

  private onSidecarLine(session: Session | undefined, line: string): void {
    if (!session) return;
    let event: SidecarEvent;
    try { event = JSON.parse(line); } catch { return; }
    session.events.push(event);
    if (session.events.length > 2_000) session.events.shift();
    if (event.type === "tool.start") {
      session.tools.push(event);
      this.send(sessionUpdate(session.id, toolStartToUpdate(event as any)));
    } else if (event.type === "assistant.delta") this.send(sessionUpdate(session.id, assistantDeltaToUpdate(event as any)));
    else if (event.type === "file.diff") this.send(sessionUpdate(session.id, fileDiffToUpdate(event as any, session.cwd)));
    else if (event.type === "tool.end") this.send(sessionUpdate(session.id, toolEndToUpdate(event as any)));
    else if (event.type === "approval.request") this.permission(session, event as any);
    else if (event.type === "checkpoint.choice.request") this.checkpointChoice(session, event);
    else if (event.type === "turn.result") {
      // Only the result of the turn this adapter submitted (or is stopping) may change prompt, permission or receipt
      // state: a replayed, foreign or id-less result is ignored.
      const expected = session.pendingPrompt?.commandId ?? session.stoppingCommandId;
      if (expected !== undefined && event.turn_id === expected) void this.finishPrompt(session, event);
    }
    else if (event.type === "error" && session.pendingPrompt && event.id === session.pendingPrompt.commandId) {
      this.replyError(session.pendingPrompt.rpcId, sidecarErrorToRpc(event as any));
      this.pending.delete(this.requestKey(session.pendingPrompt.rpcId));
      session.pendingPrompt = undefined;
    }
    if (session.pendingReceipt && event.type === "receipt" && event.id === session.pendingReceipt.commandId) {
      const pending = session.pendingReceipt; session.pendingReceipt = undefined; pending.resolve(event);
    }
    if (event.type === "session.state") {
      if (!session.id && event.session) session.id = event.session;
      // A pre-turn refusal (for example a cancelled checkpoint choice or provider-gate cancellation) ends with a
      // terminal `error`, not `turn.result`. Keep the session blocked until Sidecar confirms its job is idle.
      if (session.stopping && event.busy === false) { session.stopping = false; session.stoppingCommandId = undefined; }
    }
  }

  /** Forget the session's open permission request: stop its timer, stop accepting a reply, and (optionally) deny it. */
  private async dropPendingApproval(session: Session, deny: boolean): Promise<void> {
    const approval = session.pendingApproval;
    if (!approval) return;
    clearTimeout(approval.timer);
    this.permissionRequests.abandon(approval.rpcId);
    session.pendingApproval = undefined;
    if (deny) await this.sidecarCommand(session, { type: "deny", id: approval.id });
  }

  /**
   * A checkpoint that cannot be made asks the operator how to go on. No ACP client may answer that, and the adapter
   * never picks read-only, no-checkpoint or allow-sensitive for the operator: it cancels, and the prompt fails with
   * the sidecar's message.
   */
  private checkpointChoice(session: Session, event: Extract<SidecarEvent, { type: "checkpoint.choice.request" }>): void {
    const prompt = session.pendingPrompt;
    if (prompt) {
      session.pendingPrompt = undefined;
      session.stopping = true;
      session.stoppingCommandId = prompt.commandId;
      this.replyError(prompt.rpcId, { code: ACP_ERROR.INTERNAL_ERROR, message: formatSafeSidecarDiagnostic([event.message]) });
      this.pending.delete(this.requestKey(prompt.rpcId));
    }
    void this.sidecarCommand(session, { type: "checkpoint.choice", id: event.id, choice: "cancel" });
  }

  private permission(session: Session, event: Extract<SidecarEvent, { type: "approval.request" }>): void {
    if (session.pendingApproval || ACP_MAX_PENDING_PERMISSIONS_PER_SESSION !== 1) {
      void this.sidecarCommand(session, { type: "deny", id: event.id }); return;
    }
    const toolCallId = bindApprovalToToolCall(event as any, session.tools as any);
    const rpcId = this.permissionRequests.open({ sessionId: session.id, approvalId: event.id });
    const timer = setTimeout(() => {
      this.permissionRequests.abandon(rpcId);
      if (session.pendingApproval?.rpcId === rpcId) session.pendingApproval = undefined;
      void this.sidecarCommand(session, { type: "deny", id: event.id });
    }, ACP_PERMISSION_TIMEOUT_SECS * 1000);
    timer.unref?.();
    session.pendingApproval = { id: event.id, rpcId, toolCallId, timer };
    this.send(approvalToPermissionRequest(event as any, { rpcId, sessionId: session.id, toolCallId, workspace: session.cwd }));
  }

  private async finishPrompt(session: Session, event: Extract<SidecarEvent, { type: "turn.result" }>): Promise<void> {
    // Claim the turn before the first await: from here no second result, cancellation or prompt can act on it, and
    // only this call answers the prompt. The prompt stops being cancellable now: a $/cancel_request while the receipt is
    // awaited would otherwise answer it a second time and wait for a turn that has ended.
    const pending = session.pendingPrompt;
    session.pendingPrompt = undefined;
    session.stoppingCommandId = undefined;
    // The turn is over, so nothing can still be waiting on a permission, whether or not a prompt is waiting on the turn.
    session.stopping = false;
    if (pending) session.finishing = true;
    session.tools = [];
    await this.dropPendingApproval(session, false);
    if (!pending) return;
    try {
      const resultId = `acp-receipt-${pending.commandId}`;
      let sections: ReceiptSection[] = [];
      try {
        const detail = await new Promise<SidecarEvent | undefined>((resolve) => {
          const timer = setTimeout(() => { if (session.pendingReceipt?.commandId === resultId) session.pendingReceipt = undefined; resolve(undefined); }, this.options.receiptTimeoutMs ?? 2_000);
          session.pendingReceipt = { commandId: resultId, resolve: (value) => { clearTimeout(timer); resolve(value); } };
          void this.sidecarCommand(session, { type: "receipt", id: resultId });
        });
        if (detail?.type === "receipt") sections = detail.sections;
      } catch { /* A missing receipt is represented as missing evidence, never as a passed verifier. */ }
      const turnId = event.turn_id ?? null;
      const verification: AcpVerification = verificationFromTurn({ sessionId: session.id, turnId, turn: event.turn, sections });
      const receipt = nexusReceipt(session.id, verification, sections);
      // Stored under the turn's own key: the validation receipt id is shared by every turn it covers.
      const storeKey = `turn:${session.id}:${turnId ?? "last"}`;
      this.receipts.set(storeKey, receipt);
      if (receipt.receipt_id !== storeKey) this.receiptAliases.set(receipt.receipt_id, storeKey);
      this.latestReceipts.set(session.id, storeKey);
      while (this.receipts.size > ACP_RECEIPT_STORE_SIZE) {
        const evicted = this.receipts.keys().next().value as string;
        this.receipts.delete(evicted);
        for (const [alias, key] of this.receiptAliases) if (key === evicted) this.receiptAliases.delete(alias);
      }
      const mapped = turnToStop(event.turn);
      this.send(sessionUpdate(session.id, verificationUpdate(verification)));
      this.send(sessionUpdate(session.id, verdictChunk(event.heading, event.line)));
      if ("error" in mapped) this.replyError(pending.rpcId, mapped.error);
      else this.send(resultResponse(pending.rpcId, promptResult(mapped.stopReason, verification)));
      this.pending.delete(this.requestKey(pending.rpcId));
    } finally {
      session.finishing = false;
    }
  }
}

/**
 * Why `nexus acp` must not start with this configuration, or undefined. Only review and read-only are served: the
 * client on the other end is untrusted, and auto approval would let every tool call through without asking it.
 */
export function acpStartupRefusal(config: Pick<HarnessConfig, "approvalMode" | "fullAccess">): string | undefined {
  if (config.approvalMode !== "auto" && !config.fullAccess) return undefined;
  return "nexus acp does not run with automatic approval (--yes, --mode auto or NEXUS_APPROVAL_MODE=auto). Start it in review mode (the default) or with --read-only.";
}

/** Attach the adapter to process stdio. Stdout is reserved for JSON-RPC messages. */
export function runAcpStdio(options: AcpStdioOptions): AcpStdioServer {
  const protocolWrite = process.stdout.write.bind(process.stdout);
  // ACP owns stdout for the lifetime of this command; incidental logs must never corrupt the wire stream.
  (process.stdout as any).write = (_chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") queueMicrotask(done as () => void);
    return true;
  };
  const server = new AcpStdioServer({ ...options, write: options.write ?? ((line) => protocolWrite(line)) });
  process.stdin.on("data", (chunk: Buffer) => server.push(chunk));
  process.stdin.once("end", () => { void server.close(); });
  // The stdin listener keeps the process alive, so setting an exit code would leave it running after a signal.
  // close() waits for every session to stop. A session that never does must not keep a signalled process alive.
  const stop = (code: number) => {
    const deadline = setTimeout(() => process.exit(code), server.shutdownGraceMs());
    void server.close().finally(() => {
      clearTimeout(deadline);
      process.exit(code);
    });
  };
  process.once("SIGINT", () => stop(130));
  process.once("SIGTERM", () => stop(143));
  return server;
}
