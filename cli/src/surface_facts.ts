/**
 * The session facts every surface reports (v1.1.4 gate I-3): the REPL /status and the sidecar session.state event
 * (which the TUI status line renders) read them from here, so they cannot drift apart.
 */
import type { ApplicationCore } from "./core/app.js";
import { disclosureClass } from "./providers.js";

export interface SurfaceFacts {
  mode: "auto" | "review" | "read-only";
  read_only: boolean;
  /** Estimated tokens the conversation takes of the context window. */
  context_tokens: number;
  context_limit: number;
  /** "<provider> · <model>" for a named provider, the model alone otherwise. */
  model: string;
  endpoint_kind: "local" | "cloud";
  session: string;
}

export function surfaceFacts(app: ApplicationCore, sessionId: string, agent = app.getAgent()): SurfaceFacts {
  const config = app.getConfig();
  const budget = agent.getContextBudget();
  return {
    mode: agent.getApprovalMode(),
    read_only: Boolean(config.readOnly),
    context_tokens: budget.totalActiveTokens,
    context_limit: budget.contextLimit,
    model: config.provider ? `${config.provider} · ${config.model}` : config.model,
    endpoint_kind: disclosureClass(config.endpoint, config.provider, config.cloudRoutedOrigins),
    session: sessionId,
  };
}

/** Net session changes only. Never sum repeated tool operations or substitute the entire dirty tree. */
export function sessionFiles(agent: Pick<ReturnType<ApplicationCore["getAgent"]>, "getSessionDiffTracker">, session: string, workspace: string) {
  try {
    const tracker = agent.getSessionDiffTracker?.();
    if (!tracker || tracker.getSessionId() !== session) return;
    const snapshot = tracker.buildReviewSnapshot("session", {writeArtifact: false});
    if (snapshot.workspace !== workspace || snapshot.sessionId !== session || snapshot.errors.length) return;
    const unknown = (file: typeof snapshot.files[number]) => file.binary || file.oversized ||
      file.missingBaseline || file.ownership === "unknown" || file.conflict || file.stale;
    const partial = snapshot.files.some(unknown);
    const {fileCount, added, removed} = snapshot.summary;
    return {
      total: fileCount, added: partial ? null : added, removed: partial ? null : removed,
      files: snapshot.files.slice(0, 100).map(file => ({
        path: file.path, added: unknown(file) ? null : file.added, removed: unknown(file) ? null : file.removed,
      })),
    };
  } catch {
    // Missing or unreadable history is not evidence of a clean session.
    return undefined;
  }
}
