/**
 * BG-1: the receipt of a detached job, `nexus-job-receipt` v1 (`jobs/<id>/receipt.json`). The runner writes it when a
 * job reaches a terminal state, from the job record and the operation record. It reports; it decides nothing: the
 * outcome is the job's own, a unit's `outcome` is copied from the operation, and `unattended` is always true.
 * Schema: docs/protocol/job-receipt-v<N>.schema.json (cli/scripts/gen_job_receipt_schema.mjs).
 */
import type { DurableOperationState, EscalationDecision, OperationOrigin, QualityCheckRun, WorkUnit } from "./operation.js";
import { isTerminal, RunnerStoreError, type JobBudgets, type JobPolicy, type JobRecord, type TerminalJobState } from "./runner_store.js";
import { unattendedApprovalMode } from "./unattended.js";

export const JOB_RECEIPT_SCHEMA_VERSION = 2;

export interface JobReceiptUnit {
  id: string;
  status: string;
  /** The unit's turn outcome as the operation recorded it (for example VERIFIED or UNVERIFIED); null when it has none. */
  outcome: string | null;
  reason: string | null;
  blocked: { cause: string; question: string } | null;
}

export interface JobReceiptDecision {
  id: string;
  question: string;
  /** The command that records the operator's answer; `nexus job resume <job>` then continues the job. */
  decide: string;
}

/** Slots a schedule missed just before this job started (BG-2): `truncated` marks `count` as a lower bound. */
export interface JobReceiptMissed {
  count: number;
  first: string;
  last: string;
  truncated?: true;
}

export interface JobReceipt {
  format: "nexus-job-receipt";
  schema_version: typeof JOB_RECEIPT_SCHEMA_VERSION;
  job_id: string;
  schedule_id: string | null;
  /** The slot of the schedule this job stands for (for a catch-up, the last slot that was missed); absent for a job started by hand. */
  schedule_occurrence?: string;
  /** BG-3: the trigger that started this job; absent for a job started by hand or by a schedule. */
  trigger_id?: string;
  /** BG-3: the one event the job stands for, and the SHA-256 of the approved spec it was fired from. */
  trigger_event?: { id: string; kind: "file-change" | "webhook"; approved_sha256: string };
  /** No operator was present: no call was approved by a person, and none was approved "always". */
  unattended: true;
  workspace: string;
  base_commit: string;
  operation_id: string;
  /** Where the job's results are. Nothing is merged into the operator's branch. */
  integration_branch: string | null;
  policy: JobPolicy;
  approval_mode: "review" | "read-only";
  /**
   * The operator's verifier and what became of it: `status` is the run the operation recorded (PASSED, FAILED, TIMED_OUT, ...)
   * or NOT_RUN when no unit recorded one; `detail` says what NOT_RUN means. Absent on a receipt written before BG-2.
   */
  verifier: { command: string; source: "operator"; status?: string; detail?: string } | null;
  budgets: JobBudgets;
  created_at: string;
  started_at: string | null;
  ended_at: string;
  attempts: number;
  outcome: TerminalJobState;
  reason: string | null;
  summary: string;
  units: JobReceiptUnit[];
  pending_decisions: JobReceiptDecision[];
  /** Slots the schedule missed before this job (it was down, or asleep); null when none, and for a job started by hand. */
  missed: JobReceiptMissed | null;
}

/** The document `docs/protocol/job-receipt-v<N>.schema.json` describes. */
export type JobReceiptDocument = JobReceipt;

export const JOB_STATUS_SCHEMA_VERSION = 3;

/** What `nexus job status <id> --json` prints: the job record, a summary of its operation, and its receipt once it ended. */
export interface JobStatusOutput {
  schema_version: typeof JOB_STATUS_SCHEMA_VERSION;
  job: JobRecord;
  /** Null when the operation was never created (the job has not started, or failed before it could). */
  operation: { id: string; status: string; origin: OperationOrigin | null; units: Array<{ id: string; status: string }> } | null;
  receipt: JobReceipt | null;
}

/** The document `docs/protocol/job-status-v<N>.schema.json` describes. */
export type JobStatusDocument = JobStatusOutput;

export function buildJobStatus(job: JobRecord, operation: DurableOperationState | undefined, receipt: JobReceipt | undefined): JobStatusOutput {
  return {
    schema_version: JOB_STATUS_SCHEMA_VERSION,
    job,
    operation: operation ? { id: operation.id, status: operation.status, origin: operation.origin ?? null, units: operation.units.map((unit) => ({ id: unit.id, status: unit.status })) } : null,
    receipt: receipt ?? null,
  };
}

export interface JobEnd {
  outcome: TerminalJobState;
  /** A reason the runner itself knows (CRASH_LIMIT, DEADLINE, ...). Otherwise it is read from the first blocked unit. */
  reason?: string;
  /** One sentence for a job that ended outside the operation (a worker failure). */
  detail?: string;
  endedAt: string;
  /** Slots the job's schedule missed just before it started. */
  missed?: JobReceiptMissed | null;
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** A blocked unit's reason code: the turn's reason when the block text carries one, else the block cause. */
function unitReason(unit: WorkUnit): string | null {
  if (unit.status !== "BLOCKED" || !unit.blocked) return null;
  return /^[A-Z_]+\/[A-Z_]+ \(([A-Z_]+)\)/.exec(unit.blocked.reason)?.[1] ?? unit.blocked.decision.cause;
}

const UNORDERED = { status: "UNKNOWN", detail: "the verifier evidence cannot be put in order; Nexus will not pick one result over another" };

/**
 * The newest recorded run of this job's verifier command for each unit's current frozen candidate: unit receipts
 * (stamped by when the unit finished or failed) and the operator-verifier runs of the quality record for that unit and
 * revision, as `runQualityChecks` selects them. Evidence for another command, another unit or revision, or bound to
 * another candidate does not apply. Evidence that cannot be ordered, or that disagrees at the same instant, is UNKNOWN.
 * `excluded` says that evidence existed but none applied, so no fallback may speak for it.
 */
function recordedVerifierRun(operation: DurableOperationState | undefined, command: string | undefined): { run?: { status: string; detail?: string }; excluded: boolean } {
  if (command === undefined) return { excluded: false };
  const evidence: Array<{ at: number; status: string; detail?: string }> = [];
  let excluded = false;
  const units = operation?.units ?? [];
  for (const unit of units) {
    for (const [at, run] of [[unit.failedRun?.at, unit.failedRun?.verification], [unit.result?.completedAt, unit.result?.verification]] as const) {
      if (!run) continue;
      // A receipt proves the current candidate only when the runner bound it to the frozen one: not stale, not
      // unestablished, not filtered, its definition bound. A unit with no frozen candidate (no isolation) has nothing to bind to.
      const frozen = operation?.git?.units[unit.id]?.frozenCandidate !== undefined;
      const bound = run.frozenCandidateRelationship === "bound" || (run.frozenCandidateRelationship === undefined && !frozen);
      if (run.command !== command || !bound || run.filtered === true || run.definitionBound === false) { excluded = true; continue; }
      evidence.push({ at: at === undefined ? NaN : Date.parse(at), status: run.status });
    }
  }
  for (const change of operation?.qualityChanges ?? []) {
    const unit = units.find((candidate) => candidate.id === change.binding.sourceUnitId);
    const frozen = unit ? operation?.git?.units[unit.id]?.frozenCandidate : undefined;
    const current = frozen !== undefined && change.binding.candidateRevision === frozen.candidateRevision;
    for (const run of change.checkRuns) {
      if (run.checkId !== "nexus-operator-verifier") continue;
      if (!current || run.command !== command) { excluded = true; continue; }
      const at = Date.parse(run.completedAt ?? run.startedAt);
      if (run.outcome === "PENDING" || run.outcome === "UNKNOWN") evidence.push({ at, status: "UNKNOWN", detail: "the candidate-bound verifier result is unknown; Nexus will not replay that check" });
      else if (run.outcome === "PASSED" || run.outcome === "FAILED" || run.outcome === "TIMED_OUT") evidence.push({ at, status: run.outcome });
      else evidence.push({ at, status: run.outcome, detail: run.failureReason });
    }
  }
  if (evidence.length === 0) return { excluded };
  if (evidence.some((entry) => Number.isNaN(entry.at))) return { run: UNORDERED, excluded };
  const newest = Math.max(...evidence.map((entry) => entry.at));
  const latest = evidence.filter((entry) => entry.at === newest);
  if (latest.some((entry) => entry.status !== latest[0].status)) return { run: UNORDERED, excluded };
  return { run: { status: latest[0].status, ...(latest[0].detail === undefined ? {} : { detail: latest[0].detail }) }, excluded };
}

/** The operator verifier's newest applicable run; NOT_RUN when no unit recorded one (never started: a read-only run, or one that ended first). */
function verifierState(operation: DurableOperationState | undefined, command?: string): { status: string; detail?: string } {
  const { run, excluded } = recordedVerifierRun(operation, command);
  if (run) return run;
  if (excluded) return { status: "NOT_RUN", detail: "the recorded verifier evidence belongs to another command or candidate; none applies to the current frozen candidate" };
  // A blocked unit whose turn ended after the verifier ran says how (the run is recorded only when it established a result).
  for (const unit of operation?.units ?? []) {
    const code = unitReason(unit);
    const text = unit.blocked?.reason.replace(/^[^:]*: /, "") ?? "";
    if (code === "REGRESSION_FREE") return { status: "PASSED", detail: `the verifier passed but did not establish the change (REGRESSION_FREE): ${text}`.slice(0, 300) };
    if (code === "NO_TESTS_EXECUTED") return { status: "PASSED", detail: "the verifier passed but executed no tests (NO_TESTS_EXECUTED)" };
    if (code === "VERIFIER_FAILED") return { status: "FAILED" };
    if (code === "VERIFIER_TIMED_OUT") return { status: "TIMED_OUT" };
  }
  return { status: "NOT_RUN", detail: "no unit recorded a verifier run: the verifier was not run (a read-only run does not run it, or the job ended before completion was attempted)" };
}

/** Required work first: a decision on it outranks one on advisory work. */
const byRelevance = (units: readonly WorkUnit[]): WorkUnit[] => [...units.filter((unit) => unit.required !== false), ...units.filter((unit) => unit.required === false)];

function summarize(job: JobRecord, operation: DurableOperationState | undefined, end: JobEnd, reason: string | null): string {
  const branch = operation?.git?.integrationBranch;
  if (end.outcome === "COMPLETE") {
    const units = operation?.units ?? [];
    const open = units.filter((unit) => unit.status !== "COMPLETE");
    const shown = open.slice(0, 5).map((unit) => `${unit.id} (${unit.dropped ? "DROPPED" : unit.status})`).join(", ") + (open.length > 5 ? `, and ${open.length - 5} more` : "");
    return `COMPLETE: ${units.length - open.length} unit(s) finished${open.length ? `; ${open.length} advisory unit(s) not finished: ${shown}` : ""}${branch ? `; results are on ${branch}` : ""}; nothing was merged into your branch.`;
  }
  const blocked = byRelevance(operation?.units ?? []).find((unit) => unit.status === "BLOCKED" && unit.blocked);
  if (end.outcome === "BLOCKED" && blocked && reason === "VERIFIER_FAILED" && job.verifier) {
    return `BLOCKED: unit '${blocked.id}' VERIFIER_FAILED: operator verifier '${job.verifier.slice(0, 80)}' failed on the frozen candidate; nothing was merged.`.slice(0, 600);
  }
  if (end.outcome === "BLOCKED" && blocked) return `BLOCKED: unit '${blocked.id}' ${blocked.blocked!.reason}; nothing was merged.`.slice(0, 600);
  return `${end.outcome}: ${end.detail ?? reason ?? "the job ended without a result"}; nothing was merged.`.slice(0, 600);
}

/** A job that did not complete says when its operator verifier did not run or did not pass. */
function withVerifierNote(summary: string, job: JobRecord, operation: DurableOperationState | undefined, end: JobEnd): string {
  if (job.verifier === null || end.outcome === "COMPLETE") return summary;
  const state = verifierState(operation, job.verifier);
  if (state.status === "PASSED" && !state.detail) return summary;
  if (state.status === "PASSED") return `${summary} Verifier passed without establishing the change: ${job.verifier.slice(0, 80)}.`.slice(0, 700);
  const note = state.status === "NOT_RUN" ? ` Verifier not run: ${job.verifier.slice(0, 80)}.` : ` Verifier ${state.status.toLowerCase().replace(/_/g, " ")}: ${job.verifier.slice(0, 80)}.`;
  return `${summary}${note}`.slice(0, 700);
}

export function buildJobReceipt(job: JobRecord, operation: DurableOperationState | undefined, end: JobEnd): JobReceipt {
  const units = operation?.units ?? [];
  const verifier = job.verifier === null ? undefined : verifierState(operation, job.verifier);
  // A complete job has met its objective: unfinished advisory work is listed in its units, not reported as a failure or a request.
  const complete = end.outcome === "COMPLETE";
  const reason = complete ? end.reason ?? null : end.reason ?? (verifier?.status === "FAILED" ? "VERIFIER_FAILED" : undefined) ?? byRelevance(units).map(unitReason).find((r) => r !== null) ?? null;
  const decisions = new Map<string, EscalationDecision>();
  const rank = (decision: EscalationDecision) => (units.find((unit) => unit.id === decision.unitId)?.required === false ? 1 : 0);
  // The operation lists its decisions in unit order: required work leads across the combined list, before duplicates drop.
  const combined = [...(operation?.blocked?.decisions ?? []), ...units.flatMap((unit) => (unit.status === "BLOCKED" && unit.blocked ? [unit.blocked.decision] : []))]
    .map((decision, index) => ({ decision, index })).sort((x, y) => rank(x.decision) - rank(y.decision) || x.index - y.index).map((entry) => entry.decision);
  for (const decision of complete ? [] : combined) {
    if (!decisions.has(decision.id)) decisions.set(decision.id, decision);
  }
  return {
    format: "nexus-job-receipt",
    schema_version: JOB_RECEIPT_SCHEMA_VERSION,
    job_id: job.id,
    schedule_id: job.origin.kind === "schedule" ? job.origin.scheduleId : null,
    ...(job.origin.kind === "schedule" ? { schedule_occurrence: job.origin.dueAt } : {}),
    ...(job.origin.kind === "trigger" ? { trigger_id: job.origin.triggerId, trigger_event: { id: job.origin.eventId, kind: job.origin.eventKind, approved_sha256: job.origin.approvedSha256 } } : {}),
    unattended: true,
    workspace: job.workspace,
    base_commit: job.baseCommit,
    operation_id: job.operationId,
    integration_branch: operation?.git?.integrationBranch ?? null,
    policy: job.policy,
    approval_mode: unattendedApprovalMode(job.policy),
    verifier: job.verifier === null ? null : { command: job.verifier, source: "operator", ...verifier },
    budgets: { ...job.budgets },
    created_at: job.createdAt,
    started_at: job.attempts[0]?.startedAt ?? null,
    ended_at: end.endedAt,
    attempts: job.attempts.length,
    outcome: end.outcome,
    reason,
    summary: withVerifierNote(summarize(job, operation, end, reason), job, operation, end),
    units: units.map((unit) => ({
      id: unit.id,
      status: unit.status,
      outcome: unit.result?.outcome ?? null,
      reason: unitReason(unit),
      blocked: unit.status === "BLOCKED" && unit.blocked ? { cause: unit.blocked.decision.cause, question: unit.blocked.decision.question } : null,
    })),
    pending_decisions: [...decisions.values()].map((decision) => ({
      id: decision.id,
      question: decision.question,
      decide: `nexus operation decide ${job.operationId} ${shellQuote(decision.id)} <option> --no-resume -w ${shellQuote(job.workspace)}`,
    })),
    missed: end.missed ?? null,
  };
}


export function validateJobReceipt(value: unknown, job: JobRecord): JobReceipt {
  const r = value as Partial<JobReceipt> | undefined;
  const version: unknown = r?.schema_version;
  const invalid = (): never => { throw new RunnerStoreError(`Job ${job.id} has missing or inconsistent receipt evidence.`); };
  if (!isTerminal(job.state) || !r || r.format !== "nexus-job-receipt" || (version !== 1 && version !== JOB_RECEIPT_SCHEMA_VERSION)
    || r.job_id !== job.id || r.operation_id !== job.operationId || r.outcome !== job.state || r.unattended !== true
    || r.workspace !== job.workspace || r.base_commit !== job.baseCommit || r.policy !== job.policy
    || r.attempts !== job.attempts.length || r.schedule_id !== (job.origin.kind === "schedule" ? job.origin.scheduleId : null)
    || (job.origin.kind === "trigger" && (r.trigger_id !== job.origin.triggerId || r.trigger_event?.id !== job.origin.eventId
      || r.trigger_event.kind !== job.origin.eventKind || r.trigger_event.approved_sha256 !== job.origin.approvedSha256))
    || (job.origin.kind === "schedule" && r.schedule_occurrence !== job.origin.dueAt)
    || typeof r.summary !== "string" || typeof r.ended_at !== "string" || !Number.isFinite(Date.parse(r.ended_at))
    || !Array.isArray(r.units) || r.units.some(u => !u || typeof u.id !== "string" || typeof u.status !== "string")
    || !Array.isArray(r.pending_decisions) || r.pending_decisions.some(d => !d || typeof d.id !== "string" || typeof d.question !== "string" || typeof d.decide !== "string")) return invalid();
  return r as JobReceipt;
}
