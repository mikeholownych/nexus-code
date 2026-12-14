import { randomUUID } from "node:crypto";
import { getBuildIdentity } from "../build_identity.js";
import { currentEntry, openRepo } from "../worktrunk/repo.js";
import { readRegistry } from "../worktrunk/registry.js";
import { isTaskWorktree } from "../worktrunk/core.js";
import { InformationFlowBoundary } from "./egress.js";
import { hookLine } from "./hook_runner.js";
import { loadIntegrator, type HookRegistry } from "./hooks.js";
import { ANNOTATIONS_PER_CALL, IntegratorTransport, type Annotation, type SessionKind, type Answer, type Registration } from "./integrator_transport.js";
import type { ContextAdmissionHook, InvocationRequest, InvocationContext, ContextAdmissionDecision } from "./spine.js";

/** What an integrator said about a call: untrusted, kept by id and hash, and never read by any Nexus gate. */
export interface IntegratorAnnotation { source: string; id: string; sha256: string; call_id: string; untrusted: true }

/** How long an integrator may take before the session says it is waiting. */
export const SLOW_DECISION_MS = 1000;
const CALLS_REMEMBERED = 256;
const EVENT_TEXT_LIMIT = 4096;

/** Text handed to an integrator as an event: redacted as for telemetry and capped at 4 KiB. */
export function forIntegrator(text: string): string {
  return InformationFlowBoundary.getGlobalInstance().redactForTelemetry(text).slice(0, EVENT_TEXT_LIMIT);
}

export interface IntegratorEvidence {
  name: string;
  version: string | null;
  required: boolean;
  decision: string;
  latency_ms: number;
}

function managedTree(cwd: string) {
  try {
    const repo = openRepo(cwd);
    const entry = currentEntry(repo);
    if (!entry?.branch || entry.isMain) return;
    const { registry } = readRegistry(repo.commonDir);
    if (isTaskWorktree(repo, entry, registry) || registry.worktrees.some(w => w.path === entry.path && w.branch === entry.branch)) {
      return { branch: entry.branch, head: entry.head };
    }
  } catch { /* Not a supported worktree. */ }
}

interface Options {
  kind: SessionKind;
  sessionId?: string;
  workspace: () => string;
  mode: () => string;
  notify: (message: string) => void;
}

export class IntegratorClient {
  private transport?: IntegratorTransport;
  private identity = "";
  private starts: number[] = [];
  private warned = false;
  private retiredDrops = 0;
  private seen?: { at: number; cwd: string; loaded: ReturnType<typeof loadIntegrator> };
  /** call_id -> invocation id and what the integrator annotated, for the calls this process issued. Bounded. */
  private readonly issued = new Map<string, { invocation: string; source: string; notes: Annotation[] }>();
  private readonly session: string;
  constructor(private readonly options: Options) {
    this.session = options.sessionId ?? randomUUID();
  }

  setSessionKind(kind: "sidecar" | "acp"): void {
    this.options.kind = kind;
  }

  close(): void {
    this.retire();
  }

  private retire(): void {
    const transport = this.transport;
    this.transport = undefined;
    if (!transport) return;
    transport.close();
    this.retiredDrops += transport.dropped;
  }

  /** Observe-only events lost so far, for the turn receipt. */
  droppedEvents(): number {
    return this.retiredDrops + (this.transport?.dropped ?? 0);
  }

  /** Untrusted annotations the integrator attached to this invocation before its receipt closed. Taken once. */
  takeAnnotations(invocation: string): IntegratorAnnotation[] {
    const out: IntegratorAnnotation[] = [];
    for (const [callId, item] of this.issued) {
      if (item.invocation !== invocation) continue;
      for (const note of item.notes) out.push({ source: item.source, id: note.id, sha256: note.sha256, call_id: callId, untrusted: true });
      this.issued.delete(callId);
    }
    return out;
  }

  /**
   * N12: hand one observe-only event to the integrator when the operator asked for events. Never blocks, never throws,
   * and never feeds a decision. `event` must already be capped and redacted by the caller.
   */
  observe(event: Record<string, unknown>): void {
    try {
      const cwd = this.options.workspace();
      // Reading the registration costs file reads and a program lookup, so a burst of events shares one answer for a second.
      const now = performance.now();
      if (!this.seen || this.seen.cwd !== cwd || now - this.seen.at > 1000) this.seen = { at: now, cwd, loaded: loadIntegrator(cwd) };
      const loaded = this.seen.loaded;
      if (loaded.state !== "registered" || !loaded.registration.events) return;
      const peer = this.connect(loaded, cwd, this.options.kind);
      const line = JSON.stringify({ type: "event", schema_version: 1, session_id: this.session, event }) + "\n";
      if (peer) peer.observe(line);
      else this.retiredDrops++;
    } catch { this.retiredDrops++; }
  }

  /** The receipt of one finished call, as an event: status, denial reason and output capped at 4 KiB and redacted. */
  observeReceipt(receipt: { invocationId: string; toolName: string; status: string; success: boolean; denialReason?: string;
    error?: string; output: string; durationMs: number; timestamp: string }): void {
    const redact = forIntegrator;
    this.observe({ kind: "receipt", invocation_id: receipt.invocationId, tool_name: receipt.toolName, status: receipt.status,
      success: receipt.success, denial_reason: receipt.denialReason ?? null, error: receipt.error ? redact(receipt.error) : null,
      output: redact(receipt.output), duration_ms: receipt.durationMs, timestamp: receipt.timestamp });
  }

  private connect(loaded: Registration, cwd: string, kind: SessionKind): IntegratorTransport | undefined {
    const identity = JSON.stringify([loaded.stamp, loaded.program, cwd]);
    if (identity !== this.identity) {
      this.retire();
      this.identity = identity;
      this.warned = false;
      this.starts = [];
    }
    if (!this.transport || this.transport.closed) {
      const now = performance.now();
      this.starts = this.starts.filter(time => now - time < 60000);
      if (this.starts.length >= 4) return;
      this.starts.push(now);
      if (this.transport) this.retiredDrops += this.transport.dropped;
      this.transport = new IntegratorTransport(loaded, cwd, kind);
      this.transport.onAnnotation = note => this.annotated(loaded.registration.name, note);
    }
    return this.transport;
  }

  private annotated(source: string, note: Annotation): void {
    const item = this.issued.get(note.call_id);
    if (item && item.source === source && item.notes.length < ANNOTATIONS_PER_CALL) item.notes.push(note);
  }

  async admit(request: InvocationRequest, context: InvocationContext): Promise<ContextAdmissionDecision> {
    const cwd = context.workspaceRoot;
    const loaded = loadIntegrator(cwd);
    if (loaded.state !== "registered") this.close();
    if (loaded.state === "absent") return { admitted: true };
    if (loaded.state === "invalid") return { admitted: false, denialReason: "INTEGRATOR_CONFIG_INVALID", reason: "Invalid operator integrators.json" };
    const { name, required, decision_deadline_ms } = loaded.registration;
    const start = performance.now();
    let peer: IntegratorTransport | undefined;
    let reply: Answer = { failure: "UNAVAILABLE" };
    if (loaded.state === "registered") {
      const worktree = managedTree(cwd);
      const kind = request.actor === "operator" ? "bang_command" : request.actor === "subagent" ? "subagent"
        : worktree?.branch.startsWith("nexus/op-") ? "operation_unit" : this.options.kind;
      const callId = request.integratorCallId ?? randomUUID();
      if (request.invocationId) {
        // A middleware rewrite asks again under the same call id; keep what the integrator already annotated.
        if (!this.issued.has(callId)) this.issued.set(callId, { invocation: request.invocationId, source: name, notes: [] });
        if (this.issued.size > CALLS_REMEMBERED) this.issued.delete(this.issued.keys().next().value!);
      }
      const message = {
        type: "decide", schema_version: 1, nexus_version: getBuildIdentity().version,
        session_id: this.session, operation_id: request.taskId ?? this.session, call_id: callId,
        rewrite: request.rewrite === true, cwd, permission_mode: this.options.mode(), session_kind: kind,
        tool_name: request.toolName, known_tool: request.integratorEffect !== undefined, effect: request.integratorEffect ?? "unknown",
        tool_input: InformationFlowBoundary.getGlobalInstance().redactForTelemetry(request.args),
        worktree, deadline_ms: decision_deadline_ms,
      };
      // Say so only when the wait is long enough to notice; a decision that takes milliseconds is not news.
      const slow = setTimeout(() => this.options.notify("waiting for " + name), SLOW_DECISION_MS);
      try {
        peer = this.connect(loaded, cwd, kind);
        if (peer) reply = await peer.decide(message, context.integratorSignal);
      } catch { this.close(); } finally { clearTimeout(slow); }
    }
    const integrator = { name, version: peer?.version || null, required, latency_ms: Math.round(performance.now() - start),
      decision: "failure" in reply ? reply.failure.toLowerCase() : reply.decision };
    const deny = (code: string, reason: string) => ({ admitted: false, denialReason: "INTEGRATOR_" + code, reason, integrator });
    if (context.integratorSignal?.aborted) return deny("CANCELLED", "Cancelled during integrator admission");
    if ("failure" in reply) {
      const reason = name + " INTEGRATOR_" + reply.failure;
      if (required || reply.failure === "CANCELLED") return deny(reply.failure, reason);
      if (!this.warned || reply.failure !== "UNAVAILABLE") this.options.notify(reason);
      if (reply.failure === "UNAVAILABLE") this.warned = true;
    } else if (reply.decision === "deny") {
      const reason = InformationFlowBoundary.getGlobalInstance().redactForTelemetry(reply.reason);
      return deny("DENIED", hookLine(name + " denied this call. Reason quoted as data from the program: " + JSON.stringify(reason), 1024));
    } else if (reply.decision === "escalate") {
      if (!context.confirmIntegrator || this.options.kind === "serve_mcp") return deny("ESCALATION_NO_OPERATOR", "Operator required by " + name);
      if (!await context.confirmIntegrator(request.toolName, request.args) || context.integratorSignal?.aborted) {
        return deny("DENIED", "Operator declined escalation by " + name);
      }
    }
    return { admitted: true, integrator };
  }
}

/** Evidence stage that also streams the receipt to the integrator (N12) and attaches its untrusted annotations (N9). */
export function createEvidenceEmission<R extends { invocationId: string; toolName: string; status: string; success: boolean; denialReason?: string;
  error?: string; output: string; durationMs: number; timestamp: string; integratorAnnotations?: IntegratorAnnotation[] }>(
  { emit, integrator }: { emit: (receipt: R) => Promise<void>; integrator: IntegratorClient }): (receipt: R) => Promise<void> {
  return async receipt => {
    try {
      await emit(receipt);
    } finally {
      const notes = integrator.takeAnnotations(receipt.invocationId);
      if (notes.length) receipt.integratorAnnotations = notes;
      integrator.observeReceipt(receipt);
    }
  };
}

export function createContextAdmission({ hooks, integrator }: { hooks: HookRegistry; integrator: IntegratorClient }): ContextAdmissionHook {
  return async (request, context) => {
    const result = await hooks.preToolAdmission(request, context);
    return result.admitted ? integrator.admit(request, context) : result;
  };
}
