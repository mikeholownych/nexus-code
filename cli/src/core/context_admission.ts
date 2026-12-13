import { randomUUID } from "node:crypto";
import { getBuildIdentity } from "../build_identity.js";
import { currentEntry, openRepo } from "../worktrunk/repo.js";
import { readRegistry } from "../worktrunk/registry.js";
import { isTaskWorktree } from "../worktrunk/core.js";
import { InformationFlowBoundary } from "./egress.js";
import { hookLine } from "./hook_runner.js";
import { loadIntegrator, type HookRegistry } from "./hooks.js";
import { IntegratorTransport, type SessionKind, type Answer, type Registration } from "./integrator_transport.js";
import type { ContextAdmissionHook, InvocationRequest, InvocationContext, ContextAdmissionDecision } from "./spine.js";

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
  mode: () => string;
  notify: (message: string) => void;
}

export class IntegratorClient {
  private transport?: IntegratorTransport;
  private identity = "";
  private starts: number[] = [];
  private warned = false;
  private readonly session: string;
  constructor(private readonly options: Options) {
    this.session = options.sessionId ?? randomUUID();
  }

  setSessionKind(kind: "sidecar" | "acp"): void {
    this.options.kind = kind;
  }

  close(): void {
    this.transport?.close();
    this.transport = undefined;
  }

  private connect(loaded: Registration, cwd: string, kind: SessionKind): IntegratorTransport | undefined {
    const identity = JSON.stringify([loaded.stamp, loaded.program, cwd]);
    if (identity !== this.identity) {
      this.close();
      this.identity = identity;
      this.warned = false;
      this.starts = [];
    }
    if (!this.transport || this.transport.closed) {
      const now = performance.now();
      this.starts = this.starts.filter(time => now - time < 60000);
      if (this.starts.length >= 4) return;
      this.starts.push(now);
      this.transport = new IntegratorTransport(loaded, cwd, kind);
    }
    return this.transport;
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
      const message = {
        type: "decide", schema_version: 1, nexus_version: getBuildIdentity().version,
        session_id: this.session, operation_id: request.taskId ?? this.session, call_id: request.integratorCallId ?? randomUUID(),
        rewrite: request.rewrite === true, cwd, permission_mode: this.options.mode(), session_kind: kind,
        tool_name: request.toolName, known_tool: request.integratorEffect !== undefined, effect: request.integratorEffect ?? "unknown",
        tool_input: InformationFlowBoundary.getGlobalInstance().redactForTelemetry(request.args),
        worktree, deadline_ms: decision_deadline_ms,
      };
      this.options.notify("waiting for " + name);
      try {
        peer = this.connect(loaded, cwd, kind);
        if (peer) reply = await peer.decide(message, context.integratorSignal);
      } catch { this.close(); }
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

export function createContextAdmission({ hooks, integrator }: { hooks: HookRegistry; integrator: IntegratorClient }): ContextAdmissionHook {
  return async (request, context) => {
    const result = await hooks.preToolAdmission(request, context);
    return result.admitted ? integrator.admit(request, context) : result;
  };
}
