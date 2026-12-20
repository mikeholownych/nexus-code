/**
 * Session export (`/export` in the TUI and the REPL). The export carries the authoritative task state — objective,
 * requirement states, steering, verifier attempts, plan, milestones, receipts, last turn — beside the conversation,
 * and says plainly whether the conversation is the full history or a compacted context whose earlier messages were
 * replaced by summaries (the replaced originals are included from the session's archive when it exists).
 */
import type { SessionData, SessionManager } from "./session.js";
import type { DeniedApprovalRecord } from "./core/denied_approvals.js";
import { redactForPersistence } from "./core/persistence_protection.js";
import { buildSessionContextInventory, isContextInventorySnapshot, isInferenceContextManifest, markPersistedContextFreshnessUnknown, mergeContextInventorySnapshots, type ContextInventorySnapshot } from "./core/context_inventory.js";
import { capText, safeOperatorText, toolSubject } from "./protocol.js";
import type { ChatMessage } from "./types.js";
import { gatingRequirements, requirementDone } from "./core/objective.js";
import { describeChain, verifyChain } from "./core/hash_chain.js";
import { knowledgeSuggestionAudit } from "./knowledge_suggestions.js";

export const EXPORT_FORMAT = "nexus-session-export/2";
const SUMMARY_PREFIX = "[Structured Context Memory";

export interface HistoryCompleteness {
  complete: boolean | "unknown";
  compactions: number;
  archivedMessages: number;
  archivedIncluded: number;
  unreadableArchiveLines: number;
  /** Archive lines of compactions the session record never committed: left out of the export, not lost. */
  excludedArchiveLines: number;
  /** Compactions the record committed that have no line in the archive. */
  missingCompactions: string[];
  summaryMessagesInContext: number;
  note: string;
}

function contentText(message: ChatMessage): string {
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
}

export interface ArchiveReadSummary {
  messages: ChatMessage[];
  unreadableLines: number;
  uncommittedLines?: number;
  missingCompactions?: string[];
}

/** A compaction id as shown in prose: control characters removed and the length capped. */
function noteId(id: string): string {
  const clean = id.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
  return clean.length > 40 ? `${clean.slice(0, 40)}…` : clean;
}

export function historyCompleteness(session: SessionData, archived: ArchiveReadSummary): HistoryCompleteness {
  const summaries = session.messages.filter((m, i) => i > 0 && m.role === "system" && contentText(m).startsWith(SUMMARY_PREFIX)).length;
  const recorded = session.history;
  const compactions = recorded?.compactions ?? (summaries > 0 ? summaries : 0);
  const compacted = compactions > 0 || summaries > 0;
  const excluded = archived.uncommittedLines ?? 0;
  const missing = archived.missingCompactions ?? [];
  // Damage the reader cannot attribute to a group means the archive cannot be shown to hold everything, whatever the record counts.
  const damaged = archived.unreadableLines > 0;
  const complete: HistoryCompleteness["complete"] = damaged ? false : recorded ? !compacted : compacted ? false : "unknown";
  const archivedMessages = recorded?.archivedMessages ?? 0;
  let note: string;
  if (!compacted) {
    note = recorded ? "The conversation below is the full history of this session." : "This session predates history tracking; no compaction summary is present in its context.";
  } else if (archived.messages.length > 0 && archived.messages.length >= archivedMessages && archived.unreadableLines === 0 && missing.length === 0) {
    note = `Context compaction replaced earlier messages with summaries ${compactions} time(s); the ${archived.messages.length} replaced originals are included under archivedHistory, so together they are the full history.`;
  } else {
    note =
      `Context compaction replaced earlier messages with summaries ${compactions} time(s). ` +
      `${archived.messages.length} of ${archivedMessages || "an unknown number of"} replaced originals are available in the archive` +
      `${archived.unreadableLines ? ` (${archived.unreadableLines} unreadable line(s))` : ""}; the rest exist only as the summaries in the context below. This export is NOT the full history.`;
  }
  if (!compacted && damaged) {
    note += ` The session archive has ${archived.unreadableLines} unreadable line(s), so this export cannot show that the history is complete.`;
  }
  if (missing.length) note += ` ${missing.length} committed compaction(s) have no archived lines: ${missing.slice(0, 5).map(noteId).join(", ")}${missing.length > 5 ? ", ..." : ""}.`;
  if (excluded) note += ` ${excluded} archived line(s) of compactions no record committed were left out.`;
  return {
    complete,
    compactions,
    archivedMessages,
    archivedIncluded: archived.messages.length,
    unreadableArchiveLines: archived.unreadableLines,
    excludedArchiveLines: excluded,
    missingCompactions: missing,
    summaryMessagesInContext: summaries,
    note,
  };
}

export interface SessionExport {
  json: Record<string, unknown>;
  markdown: string;
}

/** Each requirement evidence item with who produced it; an item nothing records as tool output is the model's claim. */
export function evidenceProvenance(objective: SessionData["objective"] | null | undefined): { requirement: string; evidence: string; source: "tool" | "model" }[] {
  return (objective?.requirements ?? []).flatMap((r) => r.evidence.map((evidence) => ({ requirement: r.id, evidence, source: r.evidenceSources?.[evidence] ?? ("model" as const) })));
}

export function buildSessionExport(manager: SessionManager, session: SessionData, exportedAt = new Date()): SessionExport {
  const capturedAt = exportedAt.toISOString();
  let archived: ArchiveReadSummary = { messages: [], unreadableLines: 0 };
  // Select by the committed identities the record names; a record that names none (legacy) reads the whole archive.
  const recordedIds = (session.history as { committedCompactions?: unknown } | undefined)?.committedCompactions;
  // The same reading as the agent's: a list names the committed compactions by its string ids; a non-list is a legacy record.
  const committed = Array.isArray(recordedIds) ? new Set<string>(recordedIds.filter((id): id is string => typeof id === "string")) : undefined;
  try {
    archived = manager.readArchivedHistory(session.id, committed);
  } catch {}
  let deniedApprovals: DeniedApprovalRecord[] = [];
  try {
    if (typeof manager?.readDeniedApprovals === "function") {
      deniedApprovals = manager.readDeniedApprovals(session.id);
    }
  } catch {}
  const history = historyCompleteness(session, archived);
  const reconstructedInventory = buildSessionContextInventory(session, archived, capturedAt, false);
  const savedInventory = isContextInventorySnapshot(session.contextInventory) ? markPersistedContextFreshnessUnknown(session.contextInventory) : undefined;
  const contextInventory = savedInventory
    ? mergeContextInventorySnapshots(savedInventory, buildSessionContextInventory({ ...session, messages: [], objective: undefined, durableNotes: undefined, activePlan: [], compactionProvenance: null }, archived, capturedAt, false))
    : reconstructedInventory;
  const inferenceContextManifests = Array.isArray(session.inferenceContextManifests) && session.inferenceContextManifests.length <= 24 && session.inferenceContextManifests.every(isInferenceContextManifest)
    ? session.inferenceContextManifests
    : [];
  const exportSession = { ...session, inferenceContextManifests };
  let knowledgeSuggestions: ReturnType<typeof knowledgeSuggestionAudit> | undefined;
  let knowledgeSuggestionsUnavailable = false;
  try {
    if (session.workspace && session.id) knowledgeSuggestions = knowledgeSuggestionAudit(session.workspace, session.id);
  } catch {
    knowledgeSuggestionsUnavailable = true;
  }
  const objective = session.objective ?? null;
  const lastTurn = session.lastTurn ?? null;
  const json: Record<string, unknown> = {
    ...session,
    contextInventory,
    inferenceContextManifests,
    export: {
      format: EXPORT_FORMAT,
      exportedAt: capturedAt,
      history,
      ...(knowledgeSuggestions?.length ? { knowledgeSuggestions } : {}),
      ...(knowledgeSuggestionsUnavailable ? { knowledgeSuggestionsStatus: "unavailable" } : {}),
      ...(deniedApprovals.length ? { deniedApprovals } : {}),
      taskState: {
        status: session.status,
        outcome: lastTurn ? { execution: lastTurn.execution, outcome: lastTurn.outcome, reason: lastTurn.reason ?? null, detail: lastTurn.detail ?? null } : null,
        objectiveOutcome: objective?.outcome ?? null,
        unresolvedRequirements: objective ? gatingRequirements(objective).filter((r) => !requirementDone(r)) : [],
        steering: objective?.steering ?? [],
        steeringConflicts: objective?.steeringConflicts ?? [],
        supersededObjectives: objective?.superseded ?? [],
        evidenceProvenance: evidenceProvenance(objective),
        verificationAttempts: objective?.verification ?? [],
        verificationEvidence: lastTurn?.verification ?? null,
        verificationConfigAttempts: session.verificationConfigAttempts ?? [],
        commandRuleDecisions: session.commandRuleDecisions ?? [],
        unverifiedChangesPending: session.unverifiedChangesPending ?? null,
      },
      tokenAccounting:
        "tokenStats.prompt sums the input tokens of every inference request; each request re-sends the whole context, so it grows " +
        "with steps x context size. reportedRequests came from provider usage reports, estimatedRequests were estimated locally.",
    },
    archivedHistory: archived.messages,
  };
  return { json, markdown: markdownExport(exportSession, history, archived.messages, contextInventory, knowledgeSuggestions, knowledgeSuggestionsUnavailable, deniedApprovals) };
}

function summarizeToolCallArguments(toolName: string, rawArguments: string | undefined): string {
  if (!rawArguments || !rawArguments.trim()) return "";
  try {
    const parsed = JSON.parse(rawArguments) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return capText(safeOperatorText(String(redactForPersistence(rawArguments))), 200);
    }
    const redacted = redactForPersistence(parsed) as Record<string, unknown>;
    const subject = toolSubject(redacted, toolName);
    const keys = Object.keys(redacted).filter((k) => !["content", "new_content", "old_content", "patch"].includes(k));
    const compact: Record<string, unknown> = {};
    for (const k of keys.slice(0, 6)) compact[k] = redacted[k];
    const encoded = Object.keys(compact).length ? JSON.stringify(compact) : subject;
    return capText(safeOperatorText(encoded || subject), 240);
  } catch {
    return capText(safeOperatorText(String(redactForPersistence(rawArguments))), 200);
  }
}

/**
 * Escape a value for a Markdown table cell. Newlines are normalized to spaces first so they
 * cannot terminate the table row; backslashes are escaped next, then pipes, so an existing
 * backslash (e.g. from `\|` in the source) cannot neutralise the pipe escape and break the
 * surrounding table row (CodeQL js/incomplete-sanitization).
 */
export function escapeTableCell(value: string): string {
  return value
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|");
}

function markdownExport(
  session: SessionData,
  history: HistoryCompleteness,
  archived: ChatMessage[],
  contextInventory?: ContextInventorySnapshot,
  knowledgeSuggestions?: ReturnType<typeof knowledgeSuggestionAudit>,
  knowledgeSuggestionsUnavailable = false,
  deniedApprovals: DeniedApprovalRecord[] = [],
): string {
  const out: string[] = [
    "# Nexus Code Session Export",
    "",
    `- **Session ID:** \`${session.id}\``,
    `- **Workspace:** \`${session.workspace}\``,
    `- **Date:** ${session.createdAt}`,
    `- **Model:** \`${session.model}\``,
    `- **Status:** ${session.status}`,
  ];
  const t = session.lastTurn;
  if (t) out.push(`- **Last turn:** execution=${t.execution} outcome=${t.outcome}${t.reason ? ` reason=${t.reason}` : ""}${t.detail ? ` (${t.detail})` : ""}`);
  out.push("", `> **History:** ${history.note}`, "");
  const objective = session.objective;
  if (objective) {
    out.push("## Objective", "", "```text", objective.objective, "```", "");
    const gating = gatingRequirements(objective);
    if (gating.length) {
      out.push("| Requirement | Status | Evidence / note |", "|---|---|---|");
      for (const r of gating) out.push(`| ${escapeTableCell(r.id)} ${escapeTableCell(r.text)} | ${escapeTableCell(r.status)} | ${escapeTableCell([...r.evidence.map((e) => `[${r.evidenceSources?.[e] ?? "model"}] ${e}`), r.note ?? ""].filter(Boolean).join("; "))} |`);
      out.push("");
    }
    if (objective.outcome) {
      const o = objective.outcome;
      out.push(`**Objective outcome:** ${o.status} (${o.reason})${o.failedCheck ? ` — failed check: ${o.failedCheck}` : ""}${o.nextAction ? ` — next: ${o.nextAction}` : ""}`, "");
    }
    if (objective.steering.length) {
      out.push("**Operator steering:**", "");
      for (const s of objective.steering) out.push(`- ${s.id} [${s.status}${s.appliedAtStep ? ` at step ${s.appliedAtStep}` : ""}] ${s.text}`);
      out.push("");
    }
    if (objective.steeringConflicts?.length) {
      out.push("**Steering conflicts (negated requirements):**", "");
      for (const c of objective.steeringConflicts) out.push(`- ${c.id} [${c.status}] negates ${c.requirements.join(", ")}: ${safeOperatorText(c.text)}`);
      out.push("");
    }
    if (objective.superseded?.length) {
      out.push("**Requirements left unmet by a replaced objective:**", "");
      for (const o of objective.superseded) out.push(`- [${o.status}] ${o.requirements.map((r) => `${r.id} (${r.status}) ${r.text}`).join("; ")}`);
      out.push("");
    }
    if (objective.verification.length) {
      out.push("**Verifier attempts:**", "");
      for (const a of objective.verification) out.push(`- #${a.n} \`${a.command}\` → ${a.status} on ${a.inputs.slice(0, 12)}${a.failedCheck ? ` (${a.failedCheck})` : ""}`);
      out.push("");
    }
  }
  if (session.verificationConfigAttempts?.length) {
    out.push("**Verification configuration edits (tests, CI, build):**", "");
    for (const a of session.verificationConfigAttempts) out.push(`- ${a.timestamp} ${a.decision} \`${a.tool}\` ${a.path} (${a.class}${a.role ? `, ${a.role}` : ""})`);
    out.push("", `Record integrity: ${describeChain(verifyChain(session.verificationConfigAttempts))}.`);
    out.push("");
  }
  if (session.commandRuleDecisions?.length) {
    out.push("**Operator command rules (which rule decided a shell command):**", "");
    for (const d of session.commandRuleDecisions) out.push(`- ${d.timestamp} ${d.effect}: \`${d.command}\` by rule ${d.rule} (${d.decision} \`${d.prefix}\`${d.justification ? `: ${d.justification}` : ""})`);
    out.push("");
  }
  if (session.activePlan?.length) {
    out.push("**Plan (the agent's roadmap; requirement states above are authoritative):**", "");
    for (const p of session.activePlan) out.push(`- [${p.status}] ${p.name}${p.detail ? ` — ${p.detail}` : ""}`);
    out.push("");
  }
  if (knowledgeSuggestionsUnavailable || knowledgeSuggestions?.length) {
    out.push("## Knowledge suggestion provenance (content omitted)", "");
    if (knowledgeSuggestionsUnavailable) out.push("Suggestion records were unavailable.");
    for (const item of knowledgeSuggestions ?? []) {
      const refs = item.evidence?.map(({ ref, source }) => `${escapeTableCell(ref)} (${source})`).join(", ");
      out.push(`- \`${item.id}\` ${item.state}; freshness=${item.freshness}; trust=${item.validationStatus}; refs=${refs ?? "unavailable"}`);
    }
    out.push("");
  }
  if (contextInventory) {
    out.push("## Context inventory (source references; content omitted)", "", `Coverage: **${contextInventory.coverage}** · ${contextInventory.metrics.includedItems} item(s) · ${contextInventory.metrics.omittedItems} omitted · ${contextInventory.metrics.estimatedTokens} estimated tokens (${contextInventory.metrics.tokenSource})`, "");
    for (const item of contextInventory.items) out.push(`- \`${item.id}\` ${item.sourceType} — ${item.sourceLocation}; scope=${item.scope}; observed=${item.observedAt}; freshness=${item.freshness}${item.freshnessRule ? ` (${item.freshnessRule})` : ""}${item.sourceVersion ? `; source-version=\`${encodeURIComponent(item.sourceVersion)}\`` : ""}${item.observationState ? `; outcome=${item.observationState}` : ""}${item.observationSequence !== undefined ? `; sequence=${item.observationSequence}` : ""}; trust=${item.trust}; via=${item.retrievalMethod}${item.sourceRefs?.length ? `; refs=${item.sourceRefs.join(",")}` : ""}`);
    if (contextInventory.coverageGaps.length) out.push("", "Coverage gaps:", ...contextInventory.coverageGaps.map((gap) => `- ${gap}`));
    out.push("");
  }
  if (session.inferenceContextManifests?.length) {
    out.push("## Inference context manifests (content omitted)", "");
    for (const manifest of session.inferenceContextManifests) {
      out.push(`- \`${manifest.id}\` sequence=${manifest.sequence}; captured=${manifest.capturedAt}; status=${manifest.status}; coverage=${manifest.coverage}; messages=${manifest.messages.length}; tools=${manifest.tools.count}; request estimate=${manifest.budget.requestEstimateTokens} tokens; context limit=${manifest.budget.contextLimit} (${manifest.budget.contextLimitSource}); output allowance=${manifest.budget.outputAllowance} (${manifest.budget.outputAllowanceSource}); tool reserve=${manifest.budget.toolResponseReserve}`);
      for (const item of manifest.messages) out.push(`  - ${item.sourceRef}; role=${item.role}; estimated=${item.estimatedTokens} tokens`);
      for (const ref of manifest.tools.schemaRefs) out.push(`  - ${ref}; effective tool schema included`);
      if (manifest.coverageGaps.length) out.push(`  - Coverage gaps: ${manifest.coverageGaps.join("; ")}`);
    }
    out.push("");
  }
  const deniedByCallId = new Map<string, DeniedApprovalRecord>();
  for (const record of deniedApprovals) {
    deniedByCallId.set(record.callId, record);
  }
  if (deniedApprovals.length) {
    out.push("## Denied approval proposals", "");
    for (const record of deniedApprovals) {
      const actorLabel = record.actor === "subagent" && record.subagentProfile
        ? `subagent:${record.subagentProfile}`
        : record.actor;
      const hashNote = record.beforeSha256 ? `; beforeSha256=\`${record.beforeSha256.slice(0, 16)}…\`` : "";
      const truncNote = record.truncated ? " _(truncated to 64 KiB record bound)_" : "";
      out.push(`- \`${record.approvalId}\` ${record.decidedAt} [${actorLabel}] \`${record.tool}\` \`${safeOperatorText(record.targetPath)}\` (call \`${record.callId}\`${hashNote})${truncNote}`);
      if (record.proposedDiffPreview !== undefined && record.proposedDiffPreview.length > 0) {
        const fence = record.proposedDiffPreview.includes("```") ? "````" : "```";
        out.push("", `${fence}diff`, record.proposedDiffPreview, fence, "");
      }
    }
    out.push("");
  }
  out.push("---", "");
  const render = (m: ChatMessage, archivedMessage: boolean) => {
    if (m.role === "system") {
      const text = contentText(m);
      if (!text.startsWith(SUMMARY_PREFIX)) return;
      out.push("### Context summary (earlier messages replaced by compaction)", "", "```json", text.slice(text.indexOf("\n") + 1), "```", "", "---", "");
      return;
    }
    const who = m.role === "user" ? "User" : m.role === "assistant" ? "Nexus" : `Tool (${m.name})`;
    let calls = "";
    const deniedBlocks: string[] = [];
    if (m.tool_calls?.length) {
      const items = m.tool_calls.map((c) => {
        const summary = summarizeToolCallArguments(c.function.name, c.function.arguments);
        const denied = deniedByCallId.get(c.id);
        if (denied?.proposedDiffPreview) {
          const fence = denied.proposedDiffPreview.includes("```") ? "````" : "```";
          deniedBlocks.push(
            `**Denied proposal (\`${denied.approvalId}\` · \`${c.function.name}\` \`${safeOperatorText(denied.targetPath)}\`):**`,
            "",
            `${fence}diff`,
            denied.proposedDiffPreview,
            fence,
          );
        }
        const badge = denied ? ` [DENIED · ${denied.approvalId}]` : "";
        return `${c.function.name} [${c.id}]${badge}${summary ? ` \`${summary.replace(/`/g, "'")}\`` : ""}`;
      });
      calls = `\n\n_tool calls: ${items.join(", ")}_`;
    }
    const ref = m.role === "tool" && m.tool_call_id ? ` [${m.tool_call_id}]` : "";
    const extraDiff = deniedBlocks.length ? `\n\n${deniedBlocks.join("\n")}` : "";
    out.push(`### ${archivedMessage ? "(archived) " : ""}${who}${ref}`, "", `${contentText(m)}${calls}${extraDiff}`, "", "---", "");
  };
  if (archived.length) {
    out.push("## Archived history (replaced in context by summaries)", "");
    for (const m of archived) render(m, true);
  }
  out.push("## Conversation context", "");
  for (const m of session.messages) render(m, false);
  return out.join("\n");
}
