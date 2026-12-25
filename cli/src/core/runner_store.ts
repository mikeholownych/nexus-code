/**
 * BG-1: the detached runner's state on disk (`${NEXUS_STATE_DIR:-~/.nexus}/runner`) and the job record `nexus-job` v1.
 *
 * Every directory is 0700 and every file 0600, and every JSON file is read through `readPrivateJson`: no symbolic
 * link, a regular file owned by this user with no group or world bits, a bounded size, and strict JSON. That keeps
 * other local users out. It is not a boundary against programs running as the same user (see client_lease.ts).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { MAX_CONTINUATION_MINUTES, MAX_CONTINUATION_STEPS, MAX_INFERENCE_SUBMISSIONS, MAX_TOOL_INVOCATIONS } from "../types.js";
import { ensurePrivateDir, writePrivateFile } from "./durable_file.js";
import { parseStrictJson, StrictJsonError } from "./strict_json.js";

export const JOB_RECORD_VERSION = 3;
/** Version of the runner's other files: requests, the runner and worker records, the worker result and the frozen spec. */
export const RUNNER_FILE_VERSION = 2;
/** Size bound of a job record, a request and the runner's small state files. */
export const RUNNER_JSON_LIMIT = 64 * 1024;
/** Size bound of a job receipt. */
export const RECEIPT_JSON_LIMIT = 1024 * 1024;
export const MAX_QUEUED_JOBS = 32;
export const DEFAULT_MAX_AUTO_RESUMES = 3;
/** Attempts a record keeps. Reboots and orderly runner stops do not count as crashes, so this bounds them instead. */
export const MAX_JOB_ATTEMPTS = 64;

export const JOB_STATES = ["QUEUED", "STARTING", "RUNNING", "STOPPING", "COMPLETE", "BLOCKED", "FAILED", "CANCELLED", "TIMED_OUT"] as const;
export type JobState = (typeof JOB_STATES)[number];
export type TerminalJobState = "COMPLETE" | "BLOCKED" | "FAILED" | "CANCELLED" | "TIMED_OUT";
export const TERMINAL_JOB_STATES: readonly JobState[] = ["COMPLETE", "BLOCKED", "FAILED", "CANCELLED", "TIMED_OUT"];

/** What an unattended job may do to the fresh worktree it runs in. Nothing else is expressible. */
export type JobPolicy = "read-only" | "worktree-write";
export const JOB_POLICIES: readonly JobPolicy[] = ["read-only", "worktree-write"];

/**
 * Who asked for the job. A trigger job (BG-3) names the trigger, the one event it stands for (`eventId` is unique per
 * trigger: a second job for the same event is never made) and the SHA-256 of the approved spec it was fired from.
 */
export type JobOrigin =
  | { kind: "cli" }
  | { kind: "schedule"; scheduleId: string; dueAt: string; /** The schedule record's durable identity; absent on a job a record without one made. */ instanceId?: string }
  | { kind: "trigger"; triggerId: string; eventId: string; eventKind: "file-change" | "webhook"; approvedSha256: string };

export interface JobProvider {
  endpoint?: string;
  model?: string;
  provider?: string;
}

export interface JobBudgets {
  /** Objective-wide, counted across attempts. */
  maxTotalSteps?: number;
  maxToolInvocations?: number;
  maxInferenceSubmissions?: number;
  /** One attempt's turn deadline. */
  maxTurnMinutes?: number;
  /** The whole job, from `createdAt`; `deadlineAt` is derived from it once. */
  timeoutMinutes?: number;
}

/** Execution limits are opt-in for detached jobs too. */
export const DEFAULT_JOB_BUDGETS: JobBudgets = {};

export type JobAttemptEndReason = "exited" | "crashed" | "reboot" | "runner_stop" | "deadline" | "stopped";
export const JOB_ATTEMPT_END_REASONS: readonly JobAttemptEndReason[] = ["exited", "crashed", "reboot", "runner_stop", "deadline", "stopped"];

export interface JobAttempt {
  n: number;
  startedAt: string;
  endedAt?: string;
  /** The worker's identity: signals go only to a process that still matches all three. */
  pid: number;
  startTicks: string;
  bootId: string;
  end?: { code: number | null; signal: string | null; reason: JobAttemptEndReason };
}

export interface JobOutcome {
  status: TerminalJobState;
  reason?: string;
  /** File name of the receipt in the job directory. */
  receipt: string;
}

/** `jobs/<id>/job.json`. The runner is its only writer. */
export interface JobRecord {
  format: "nexus-job";
  version: typeof JOB_RECORD_VERSION;
  id: string;
  createdAt: string;
  updatedAt: string;
  /** Real path of the repository at submit. */
  workspace: string;
  /** HEAD at submit: the job never sees a later commit. */
  baseCommit: string;
  operationId: string;
  specSha256: string;
  origin: JobOrigin;
  /** Constant. A record without it is invalid, so no reader can take an attended run for a job. */
  unattended: true;
  policy: JobPolicy;
  /** The operator's verifier command, or null. */
  verifier: string | null;
  deliverables: string[];
  provider: JobProvider;
  budgets: JobBudgets;
  /** Absolute, so it survives runner and machine restarts. */
  deadlineAt?: string;
  state: JobState;
  attempts: JobAttempt[];
  /** Crash resumes used; reboots and orderly runner stops are not counted. */
  autoResumes: number;
  maxAutoResumes: number;
  outcome?: JobOutcome;
  /** First durable stop decision. Older STOPPING records have no decision. */
  stop?: { reason: "stopped" | "deadline" | "runner_stop" | "log_limit"; at: string };
  /** A committed resume request, retained to make inbox replay idempotent. */
  lastResumeRequest?: string;
}

/** The document `docs/protocol/job-v<N>.schema.json` describes. */
export type JobRecordDocument = JobRecord;

/** What a client states when it submits a job; the runner adds the rest. */
export type JobSubmission = Pick<JobRecord, "id" | "workspace" | "baseCommit" | "operationId" | "specSha256" | "origin" | "unattended" | "policy" | "verifier" | "deliverables" | "provider" | "budgets">;

/** A record or request the reader refuses. The message names the file or the field. */
export class RunnerStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerStoreError";
  }
}

// ---------------------------------------------------------------- layout

export function runnerRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.NEXUS_STATE_DIR || path.join(os.homedir(), ".nexus"), "runner");
}

export interface RunnerPaths {
  root: string;
  guard: string;
  runnerJson: string;
  inbox: string;
  rejected: string;
  /** `inbox/accepted/<request id>.json`: the runner's durable answer to a request it carried out. */
  accepted: string;
  jobs: string;
  request(requestId: string): string;
  jobDir(id: string): string;
  job(id: string): string;
  spec(id: string): string;
  workerGuard(id: string): string;
  workerJson(id: string): string;
  events(id: string): string;
  stderr(id: string): string;
  result(id: string): string;
  receipt(id: string): string;
}

export function runnerPaths(root: string = runnerRoot()): RunnerPaths {
  const jobs = path.join(root, "jobs");
  const jobDir = (id: string) => {
    if (!JOB_ID.test(id)) throw new RunnerStoreError(`'${id.slice(0, 80)}' is not a job id (job-<12 hex digits>).`);
    return path.join(jobs, id);
  };
  return {
    root,
    guard: path.join(root, "runner.guard"),
    runnerJson: path.join(root, "runner.json"),
    inbox: path.join(root, "inbox"),
    rejected: path.join(root, "inbox", "rejected"),
    accepted: path.join(root, "inbox", "accepted"),
    jobs,
    request: (requestId) => {
      if (!REQUEST_ID.test(requestId)) throw new RunnerStoreError(`'${requestId.slice(0, 80)}' is not a request id.`);
      return path.join(root, "inbox", `${requestId}.json`);
    },
    jobDir,
    job: (id) => path.join(jobDir(id), "job.json"),
    spec: (id) => path.join(jobDir(id), "spec.json"),
    workerGuard: (id) => path.join(jobDir(id), "worker.guard"),
    workerJson: (id) => path.join(jobDir(id), "worker.json"),
    events: (id) => path.join(jobDir(id), "events.ndjson"),
    stderr: (id) => path.join(jobDir(id), "stderr.log"),
    result: (id) => path.join(jobDir(id), "result.json"),
    receipt: (id) => path.join(jobDir(id), "receipt.json"),
  };
}

const euid = (): number | undefined => (typeof process.geteuid === "function" ? process.geteuid() : undefined);

/** Refuses a state directory that someone else could have prepared or can read. */
export function assertPrivateDir(dir: string, owner: number | undefined = euid()): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    throw new RunnerStoreError(`Runner state directory ${dir} cannot be inspected. Run \`nexus doctor --fix\`.`);
  }
  const problem = stat.isSymbolicLink() ? "is a symbolic link"
    : !stat.isDirectory() ? "is not a directory"
    : owner !== undefined && stat.uid !== owner ? "is not owned by the running user"
    : (stat.mode & 0o077) !== 0 ? `has unsafe permissions (${(stat.mode & 0o777).toString(8)}); expected 700`
    : undefined;
  if (problem) throw new RunnerStoreError(`Runner state directory ${dir} ${problem}. Run \`nexus doctor --fix\`.`);
}

/** Creates the runner's directories (0700) and checks every one, the existing job directories included. */
export function ensureRunnerTree(root: string = runnerRoot(), owner: number | undefined = euid()): RunnerPaths {
  const paths = runnerPaths(root);
  const dirs = [paths.root, paths.inbox, paths.rejected, paths.accepted, paths.jobs];
  for (const dir of dirs) {
    ensurePrivateDir(dir);
    assertPrivateDir(dir, owner);
  }
  for (const entry of fs.readdirSync(paths.jobs)) assertPrivateDir(path.join(paths.jobs, entry), owner);
  return paths;
}

// ---------------------------------------------------------------- the one reader and writer

export interface ReadPrivateJsonOptions {
  /** What the file is, for messages ("Job record"). */
  label: string;
  limit?: number;
  /** The user the file must belong to; the effective user when omitted. */
  owner?: number;
}

const kib = (bytes: number) => (bytes >= 1024 * 1024 ? `${bytes / (1024 * 1024)} MiB` : `${bytes / 1024} KiB`);

/**
 * Reads one private JSON file. Returns undefined when it does not exist; throws `RunnerStoreError` when it exists and
 * cannot be trusted. The checks are made on the open descriptor, so the file checked is the file read.
 */
export function readPrivateJson(file: string, options: ReadPrivateJsonOptions): unknown {
  const { label } = options;
  const limit = options.limit ?? RUNNER_JSON_LIMIT;
  const owner = options.owner ?? euid();
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    if (error?.code === "ELOOP") throw new RunnerStoreError(`${label} ${file} must not be a symbolic link.`);
    throw new RunnerStoreError(`${label} ${file} cannot be read (${error?.code ?? "error"}).`);
  }
  let text: string;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new RunnerStoreError(`${label} ${file} must be a regular file.`);
    if (owner !== undefined && stat.uid !== owner) throw new RunnerStoreError(`${label} ${file} is not owned by the running user.`);
    if ((stat.mode & 0o077) !== 0) throw new RunnerStoreError(`${label} ${file} has unsafe permissions (${(stat.mode & 0o777).toString(8)}); expected 600.`);
    if (stat.size > limit) throw new RunnerStoreError(`${label} ${file} exceeds the ${kib(limit)} size limit.`);
    // One byte more than the limit: a file that grew after the check is still refused.
    const buffer = Buffer.allocUnsafe(limit + 1);
    let length = 0;
    for (let count = -1; count !== 0 && length < buffer.length; length += count) count = fs.readSync(fd, buffer, length, buffer.length - length, null);
    if (length > limit) throw new RunnerStoreError(`${label} ${file} exceeds the ${kib(limit)} size limit.`);
    text = buffer.subarray(0, length).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  try {
    return parseStrictJson(text);
  } catch (error) {
    if (!(error instanceof StrictJsonError)) throw error;
    throw new RunnerStoreError(`${label} ${file} is not valid JSON: ${error.message}.`);
  }
}

/** Writes one private JSON file durably (0600, temporary file + fsynced file/directory + rename). */
export function writePrivateJson(file: string, value: unknown): void {
  writePrivateFile(file, `${JSON.stringify(value, null, 2)}\n`, { durable: true });
}

// ---------------------------------------------------------------- validation

export const JOB_ID = /^job-[0-9a-f]{12}$/;
export const REQUEST_ID = /^req-[0-9a-f]{16}$/;
const OPERATION_ID = /^bg-[0-9a-f]{12}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SCHEDULE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Durable identity of one schedule record (`ScheduleRecord.instanceId`); a removed and re-added name gets a new one. */
export const SCHEDULE_INSTANCE_ID = /^[0-9a-f]{16}$/;
const TRIGGER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** `job-<12 hex>` and the operation id that goes with it: a new operation id is what makes the worktree fresh. */
export function newJobIds(): { id: string; operationId: string } {
  const hex = randomBytes(6).toString("hex");
  return { id: `job-${hex}`, operationId: `bg-${hex}` };
}

type Json = Record<string, unknown>;

/** `value` as an object with exactly the keys named: every required one present, nothing unknown. */
export function strictObject(label: string, value: unknown, required: readonly string[], optional: readonly string[] = []): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RunnerStoreError(`${label} must be an object.`);
  const object = value as Json;
  for (const key of Object.keys(object)) {
    if (!required.includes(key) && !optional.includes(key)) throw new RunnerStoreError(`${label}: unknown key '${key.slice(0, 80)}'.`);
  }
  for (const key of required) if (!Object.hasOwn(object, key)) throw new RunnerStoreError(`${label}: '${key}' is missing.`);
  return object;
}

export function text(label: string, value: unknown, max: number, pattern?: RegExp): string {
  if (typeof value !== "string" || !value || value.length > max || (pattern && !pattern.test(value))) throw new RunnerStoreError(`${label} is not valid.`);
  return value;
}

export function timestamp(label: string, value: unknown): string {
  if (typeof value !== "string" || !TIMESTAMP.test(value) || Number.isNaN(Date.parse(value))) throw new RunnerStoreError(`${label} must be a UTC timestamp.`);
  return value;
}

export function integer(label: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new RunnerStoreError(`${label} must be an integer from ${min} to ${max}.`);
  return value;
}

export function oneOf<T extends string>(label: string, value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new RunnerStoreError(`${label} must be one of ${allowed.join(", ")}.`);
  return value as T;
}

function minutes(label: string, value: unknown): number {
  // One second is the floor of the turn budget (assertValidContinuationBudget); the CLI's own floor is one minute.
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1 / 60 || value > MAX_CONTINUATION_MINUTES) {
    throw new RunnerStoreError(`${label} must be a number of minutes up to ${MAX_CONTINUATION_MINUTES}.`);
  }
  return value;
}

export function parseJobBudgets(label: string, value: unknown): JobBudgets {
  const b = strictObject(label, value, [], ["maxTotalSteps", "maxToolInvocations", "maxInferenceSubmissions", "maxTurnMinutes", "timeoutMinutes"]);
  return {
    ...(b.maxTotalSteps === undefined ? {} : { maxTotalSteps: integer(`${label}.maxTotalSteps`, b.maxTotalSteps, 1, MAX_CONTINUATION_STEPS) }),
    ...(b.maxToolInvocations === undefined ? {} : { maxToolInvocations: integer(`${label}.maxToolInvocations`, b.maxToolInvocations, 1, MAX_TOOL_INVOCATIONS) }),
    ...(b.maxInferenceSubmissions === undefined ? {} : { maxInferenceSubmissions: integer(`${label}.maxInferenceSubmissions`, b.maxInferenceSubmissions, 1, MAX_INFERENCE_SUBMISSIONS) }),
    ...(b.maxTurnMinutes === undefined ? {} : { maxTurnMinutes: minutes(`${label}.maxTurnMinutes`, b.maxTurnMinutes) }),
    ...(b.timeoutMinutes === undefined ? {} : { timeoutMinutes: minutes(`${label}.timeoutMinutes`, b.timeoutMinutes) }),
  };
}

function parseOrigin(label: string, value: unknown): JobOrigin {
  const kind = (value as Json | null)?.kind;
  if (kind === "cli") {
    strictObject(label, value, ["kind"]);
    return { kind };
  }
  if (kind === "schedule") {
    const o = strictObject(label, value, ["kind", "scheduleId", "dueAt"], ["instanceId"]);
    return {
      kind, scheduleId: text(`${label}.scheduleId`, o.scheduleId, 40, SCHEDULE_ID), dueAt: timestamp(`${label}.dueAt`, o.dueAt),
      ...(o.instanceId === undefined ? {} : { instanceId: text(`${label}.instanceId`, o.instanceId, 16, SCHEDULE_INSTANCE_ID) }),
    };
  }
  if (kind === "trigger") {
    const o = strictObject(label, value, ["kind", "triggerId", "eventId", "eventKind", "approvedSha256"]);
    return {
      kind,
      triggerId: text(`${label}.triggerId`, o.triggerId, 63, TRIGGER_ID),
      eventId: text(`${label}.eventId`, o.eventId, 64, EVENT_ID),
      eventKind: oneOf(`${label}.eventKind`, o.eventKind, ["file-change", "webhook"] as const),
      approvedSha256: text(`${label}.approvedSha256`, o.approvedSha256, 64, SHA256),
    };
  }
  throw new RunnerStoreError(`${label}.kind must be one of cli, schedule, trigger.`);
}

function parseProvider(label: string, value: unknown): JobProvider {
  const p = strictObject(label, value, [], ["endpoint", "model", "provider"]);
  const out: JobProvider = {};
  for (const key of ["endpoint", "model", "provider"] as const) if (p[key] !== undefined) out[key] = text(`${label}.${key}`, p[key], 2048);
  return out;
}

const SUBMISSION_KEYS = ["id", "workspace", "baseCommit", "operationId", "specSha256", "origin", "unattended", "policy", "verifier", "deliverables", "provider", "budgets"] as const;

function submissionFields(label: string, j: Json): JobSubmission {
  const id = text(`${label}.id`, j.id, 16, JOB_ID);
  const operationId = text(`${label}.operationId`, j.operationId, 15, OPERATION_ID);
  // One id names the job, its operation and so its worktree: a submission cannot point a job at another operation.
  if (operationId.slice(3) !== id.slice(4)) throw new RunnerStoreError(`${label}.operationId does not belong to ${id}.`);
  if (j.unattended !== true) throw new RunnerStoreError(`${label}.unattended must be true.`);
  const workspace = text(`${label}.workspace`, j.workspace, 4096);
  if (!path.isAbsolute(workspace) || path.normalize(workspace) !== workspace) throw new RunnerStoreError(`${label}.workspace must be an absolute, normalized path.`);
  if (!Array.isArray(j.deliverables) || j.deliverables.length > 64) throw new RunnerStoreError(`${label}.deliverables must be a list of at most 64 paths.`);
  return {
    id,
    workspace,
    baseCommit: text(`${label}.baseCommit`, j.baseCommit, 64, COMMIT),
    operationId,
    specSha256: text(`${label}.specSha256`, j.specSha256, 64, SHA256),
    origin: parseOrigin(`${label}.origin`, j.origin),
    unattended: true,
    policy: oneOf(`${label}.policy`, j.policy, JOB_POLICIES),
    verifier: j.verifier === null ? null : text(`${label}.verifier`, j.verifier, 2000, /^[^\0\r\n]+$/),
    deliverables: j.deliverables.map((d, i) => text(`${label}.deliverables[${i}]`, d, 1024, /^[^\0]+$/)),
    provider: parseProvider(`${label}.provider`, j.provider),
    budgets: parseJobBudgets(`${label}.budgets`, j.budgets),
  };
}

/** A client's submission, validated field by field. Unknown keys are refused: no grant or mode can ride along. */
export function parseJobSubmission(value: unknown, label = "job"): JobSubmission {
  return submissionFields(label, strictObject(label, value, SUBMISSION_KEYS));
}

function parseAttempt(label: string, value: unknown): JobAttempt {
  const a = strictObject(label, value, ["n", "startedAt", "pid", "startTicks", "bootId"], ["endedAt", "end"]);
  const attempt: JobAttempt = {
    n: integer(`${label}.n`, a.n, 1, MAX_JOB_ATTEMPTS),
    startedAt: timestamp(`${label}.startedAt`, a.startedAt),
    pid: integer(`${label}.pid`, a.pid, 1, 2 ** 31 - 1),
    startTicks: text(`${label}.startTicks`, a.startTicks, 32, /^\d+$/),
    bootId: text(`${label}.bootId`, a.bootId, 64, /^[0-9A-Za-z-]+$/),
  };
  if (a.endedAt !== undefined) attempt.endedAt = timestamp(`${label}.endedAt`, a.endedAt);
  if (a.end !== undefined) {
    const e = strictObject(`${label}.end`, a.end, ["code", "signal", "reason"]);
    attempt.end = {
      code: e.code === null ? null : integer(`${label}.end.code`, e.code, 0, 255),
      signal: e.signal === null ? null : text(`${label}.end.signal`, e.signal, 16, /^SIG[A-Z0-9]+$/),
      reason: oneOf(`${label}.end.reason`, e.reason, JOB_ATTEMPT_END_REASONS),
    };
  }
  return attempt;
}

/** A stored job record, validated in full. Throws `RunnerStoreError` naming the first field that is wrong. */
export function parseJobRecord(value: unknown): JobRecord {
  const label = "job record";
  const j = strictObject(label, value, ["format", "version", ...SUBMISSION_KEYS, "createdAt", "updatedAt", "state", "attempts", "autoResumes", "maxAutoResumes"], ["outcome", "deadlineAt", "stop", "lastResumeRequest"]);
  if (j.format !== "nexus-job") throw new RunnerStoreError(`${label}: format must be nexus-job.`);
  if (j.version !== 1 && j.version !== 2 && j.version !== JOB_RECORD_VERSION) throw new RunnerStoreError(`${label}: unsupported version ${JSON.stringify(j.version)} (this build reads version ${JOB_RECORD_VERSION}).`);
  if (!Array.isArray(j.attempts) || j.attempts.length > MAX_JOB_ATTEMPTS) throw new RunnerStoreError(`${label}.attempts must be a list of at most ${MAX_JOB_ATTEMPTS} attempts.`);
  const record: JobRecord = {
    format: "nexus-job",
    version: JOB_RECORD_VERSION,
    ...submissionFields(label, j),
    createdAt: timestamp(`${label}.createdAt`, j.createdAt),
    updatedAt: timestamp(`${label}.updatedAt`, j.updatedAt),
    ...(j.deadlineAt === undefined ? {} : { deadlineAt: timestamp(`${label}.deadlineAt`, j.deadlineAt) }),
    state: oneOf(`${label}.state`, j.state, JOB_STATES),
    attempts: j.attempts.map((a, i) => parseAttempt(`${label}.attempts[${i}]`, a)),
    autoResumes: integer(`${label}.autoResumes`, j.autoResumes, 0, 16),
    maxAutoResumes: integer(`${label}.maxAutoResumes`, j.maxAutoResumes, 0, 16),
  };
  if ((record.budgets.timeoutMinutes === undefined) !== (record.deadlineAt === undefined)) {
    throw new RunnerStoreError("job timeout and deadline must be set together");
  }
  if (j.outcome !== undefined) {
    const o = strictObject(`${label}.outcome`, j.outcome, ["status", "receipt"], ["reason"]);
    record.outcome = {
      status: oneOf(`${label}.outcome.status`, o.status, TERMINAL_JOB_STATES) as TerminalJobState,
      ...(o.reason !== undefined ? { reason: text(`${label}.outcome.reason`, o.reason, 200) } : {}),
      receipt: text(`${label}.outcome.receipt`, o.receipt, 64, /^[A-Za-z0-9._-]+$/),
    };
  }
  if (j.lastResumeRequest !== undefined) record.lastResumeRequest = text("lastResumeRequest", j.lastResumeRequest, 20, REQUEST_ID);
  if (j.stop !== undefined) {
    const stop = strictObject("job record.stop", j.stop, ["reason", "at"]);
    record.stop = { reason: oneOf("stop.reason", stop.reason, ["stopped", "deadline", "runner_stop", "log_limit"] as const), at: timestamp("stop.at", stop.at) };
    if (record.state !== "STOPPING") throw new RunnerStoreError("only STOPPING jobs may have a stop decision");
  }
  const charged = record.attempts.slice(0, -1).filter(a => a.end?.reason === "crashed").length;
  if (record.autoResumes > record.maxAutoResumes) throw new RunnerStoreError("job autoResumes exceeds its limit");
  if (record.autoResumes !== charged) throw new RunnerStoreError("job crash resume count is inconsistent with its attempts");
  if (record.attempts.some((a, i) => a.n !== i + 1 || Boolean(a.end) !== Boolean(a.endedAt) || (i < record.attempts.length - 1 && !a.end)))
    throw new RunnerStoreError("job attempt history is inconsistent");
  if (isTerminal(record.state) ? record.outcome?.status !== record.state || record.outcome?.receipt !== "receipt.json" : record.outcome !== undefined)
    throw new RunnerStoreError("job state and outcome are inconsistent");
  if ((record.state === "STARTING" || record.state === "RUNNING") && !record.attempts.length)
    throw new RunnerStoreError("active job must have an open attempt");
  if (record.state === "QUEUED" && record.attempts.some(a => !a.end)) throw new RunnerStoreError("queued job has an open attempt");
  return record;
}

// ---------------------------------------------------------------- the record's life

/** The job's first record, QUEUED. `deadlineAt` is fixed here and never moves. */
export function newJobRecord(submission: JobSubmission, now: Date): JobRecord {
  const at = now.toISOString();
  return {
    format: "nexus-job",
    version: JOB_RECORD_VERSION,
    ...submission,
    createdAt: at,
    updatedAt: at,
    ...(submission.budgets.timeoutMinutes === undefined ? {} : { deadlineAt: new Date(now.getTime() + submission.budgets.timeoutMinutes * 60_000).toISOString() }),
    state: "QUEUED",
    attempts: [],
    autoResumes: 0,
    maxAutoResumes: DEFAULT_MAX_AUTO_RESUMES,
  };
}

/** Reserve space for the entire bounded attempt history before accepting a submission. */
export function assertJobRecordCapacity(job: JobRecord): void {
  const attempts: JobAttempt[] = Array.from({ length: MAX_JOB_ATTEMPTS }, (_, i) => ({
    n: i + 1, startedAt: "2199-12-31T23:59:59.999Z", endedAt: "2199-12-31T23:59:59.999Z",
    pid: 2147483647, startTicks: "9".repeat(32), bootId: "a".repeat(64),
    end: { code: 255, signal: "SIG" + "A".repeat(13), reason: "runner_stop" },
  }));
  const worst = { ...job, lastResumeRequest: "req-" + "f".repeat(16), attempts, state: "TIMED_OUT", stop: { reason: "runner_stop", at: "2199-12-31T23:59:59.999Z" },
    outcome: { status: "TIMED_OUT", reason: "X".repeat(200), receipt: "receipt.json" } };
  if (Buffer.byteLength(JSON.stringify(worst, null, 2) + "\n") > RUNNER_JSON_LIMIT)
    throw new RunnerStoreError("Job submission leaves insufficient space for its attempt history.");
}

/**
 * The state machine. STARTING -> terminal covers a worker that never became ready; RUNNING -> STARTING is a resume
 * after a crash, a reboot or a runner stop; BLOCKED -> QUEUED is `nexus job resume` after the operator decided.
 */
const TRANSITIONS: Record<JobState, readonly JobState[]> = {
  QUEUED: ["STARTING", "CANCELLED", "TIMED_OUT", "FAILED"],
  STARTING: ["QUEUED", "RUNNING", "STARTING", "STOPPING", "COMPLETE", "BLOCKED", "FAILED", "CANCELLED", "TIMED_OUT"],
  RUNNING: ["QUEUED", "STARTING", "STOPPING", "COMPLETE", "BLOCKED", "FAILED", "CANCELLED", "TIMED_OUT"],
  STOPPING: ["QUEUED", "CANCELLED", "COMPLETE", "BLOCKED", "FAILED", "TIMED_OUT"],
  BLOCKED: ["QUEUED"],
  COMPLETE: [],
  FAILED: [],
  CANCELLED: [],
  TIMED_OUT: [],
};

export function canTransition(from: JobState, to: JobState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(state: JobState): state is TerminalJobState {
  return TERMINAL_JOB_STATES.includes(state);
}

/** The record in its next state. A move the state machine does not have is a bug in the caller, never applied. */
export function transition(job: JobRecord, to: JobState, now: Date, patch: Partial<Pick<JobRecord, "attempts" | "autoResumes" | "outcome">> = {}): JobRecord {
  if (!canTransition(job.state, to)) throw new RunnerStoreError(`Job ${job.id} cannot go from ${job.state} to ${to}.`);
  const next: JobRecord = { ...job, ...patch, state: to, updatedAt: now.toISOString() };
  // A requeued job has no outcome until it ends again.
  if (!isTerminal(to)) delete next.outcome;
  if (to !== "STOPPING") delete next.stop;
  return next;
}

// ---------------------------------------------------------------- job records on disk

export function readJob(paths: RunnerPaths, id: string): JobRecord | undefined {
  const value = readPrivateJson(paths.job(id), { label: "Job record" });
  if (value === undefined) return undefined;
  const record = parseJobRecord(value);
  if (record.id !== id) throw new RunnerStoreError(`Job record ${paths.job(id)} names another job (${record.id}).`);
  return record;
}

/** Runner only. The record is validated on the way out as well, so an invalid one is never written. */
export function writeJob(paths: RunnerPaths, job: JobRecord): void {
  const dir = paths.jobDir(job.id);
  ensurePrivateDir(dir);
  const parsed = parseJobRecord(job);
  const encoded = JSON.stringify(parsed, null, 2) + "\n";
  if (Buffer.byteLength(encoded) > RUNNER_JSON_LIMIT) throw new RunnerStoreError("Job record exceeds its size limit.");
  writePrivateJson(path.join(dir, "job.json"), parsed);
}

export interface JobListing {
  jobs: JobRecord[];
  /** Job directories whose record could not be read, with the reason. Reported, never run. */
  invalid: Array<{ id: string; error: string }>;
}

/** Every job, oldest first. Directories named in `skip` are not read. */
export function listJobs(paths: RunnerPaths, skip?: ReadonlySet<string>): JobListing {
  const listing: JobListing = { jobs: [], invalid: [] };
  let names: string[];
  try {
    names = fs.readdirSync(paths.jobs);
  } catch (error: any) {
    if (error?.code === "ENOENT") return listing;
    throw error;
  }
  for (const id of names.sort()) {
    if (skip?.has(id)) continue;
    try {
      const job = JOB_ID.test(id) ? readJob(paths, id) : undefined;
      if (job) listing.jobs.push(job);
      else if (!JOB_ID.test(id)) listing.invalid.push({ id, error: "not a job directory" });
    } catch (error) {
      listing.invalid.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  listing.jobs.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return listing;
}

// ---------------------------------------------------------------- the runner's other files

/**
 * `inbox/<id>.json`: what a client asks of the runner. A start carries the whole submission and the operation spec;
 * the runner validates both again and is the only writer of the job record.
 */
export type RunnerRequest =
  | { format: "nexus-runner-request"; version: typeof RUNNER_FILE_VERSION; id: string; at: string; kind: "start"; job: JobSubmission; spec: Record<string, unknown> }
  | { format: "nexus-runner-request"; version: typeof RUNNER_FILE_VERSION; id: string; at: string; kind: "stop" | "resume"; jobId: string };

/** `runner.json`: who holds the runner lock. Informational: the lock itself is what says a runner is alive. */
export interface RunnerInfo {
  format: "nexus-runner";
  version: typeof RUNNER_FILE_VERSION;
  pid: number;
  startTicks: string;
  bootId: string;
  startedAt: string;
  nexusVersion: string;
  maxJobs: number;
}

/** `jobs/<id>/worker.json`: written by the worker once it holds `worker.guard`, which is what makes it ready. */
export interface WorkerInfo {
  format: "nexus-job-worker";
  version: typeof RUNNER_FILE_VERSION;
  jobId: string;
  attempt: number;
  pid: number;
  startTicks: string;
  bootId: string;
  startedAt: string;
}

/** `jobs/<id>/result.json`: the worker's last word before it exits. `error` is a failure outside the operation. */
export interface WorkerResult {
  format: "nexus-job-result";
  version: typeof RUNNER_FILE_VERSION;
  jobId: string;
  attempt: number;
  operationId: string;
  /** The operation's status when the worker stopped driving it; null when it never drove it. */
  operationStatus: string | null;
  exit: number;
  error?: { reason: string; message: string };
}

/** `jobs/<id>/spec.json`: the operation spec as submitted, frozen. */
export interface JobSpecFile {
  format: "nexus-job-spec";
  version: typeof RUNNER_FILE_VERSION;
  jobId: string;
  specSha256: string;
  spec: Record<string, unknown>;
}

/** The documents `docs/protocol/runner-files-v<N>.schema.json` describes. */
export type RunnerFileDocument = RunnerRequest | RunnerInfo | WorkerInfo | WorkerResult | JobSpecFile;

function header(label: string, o: Json, format: string): void {
  if (o.format !== format) throw new RunnerStoreError(`${label}: format must be ${format}.`);
  if (o.version !== 1 && o.version !== RUNNER_FILE_VERSION) throw new RunnerStoreError(`${label}: unsupported version ${JSON.stringify(o.version)} (this build reads version ${RUNNER_FILE_VERSION}).`);
}

function plainObject(label: string, value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RunnerStoreError(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function identityFields(label: string, o: Json): { pid: number; startTicks: string; bootId: string; startedAt: string } {
  return {
    pid: integer(`${label}.pid`, o.pid, 1, 2 ** 31 - 1),
    startTicks: text(`${label}.startTicks`, o.startTicks, 32, /^\d+$/),
    bootId: text(`${label}.bootId`, o.bootId, 64, /^[0-9A-Za-z-]+$/),
    startedAt: timestamp(`${label}.startedAt`, o.startedAt),
  };
}

export function parseRunnerRequest(value: unknown): RunnerRequest {
  const label = "request";
  const kind = oneOf(`${label}.kind`, (value as Json | null)?.kind, ["start", "stop", "resume"] as const);
  const o = strictObject(label, value, kind === "start" ? ["format", "version", "id", "at", "kind", "job", "spec"] : ["format", "version", "id", "at", "kind", "jobId"]);
  header(label, o, "nexus-runner-request");
  const base = { format: "nexus-runner-request" as const, version: RUNNER_FILE_VERSION as typeof RUNNER_FILE_VERSION, id: text(`${label}.id`, o.id, 20, REQUEST_ID), at: timestamp(`${label}.at`, o.at) };
  if (kind === "start") return { ...base, kind, job: parseJobSubmission(o.job, `${label}.job`), spec: plainObject(`${label}.spec`, o.spec) };
  return { ...base, kind, jobId: text(`${label}.jobId`, o.jobId, 16, JOB_ID) };
}

export function parseRunnerInfo(value: unknown): RunnerInfo {
  const label = "runner record";
  const o = strictObject(label, value, ["format", "version", "pid", "startTicks", "bootId", "startedAt", "nexusVersion", "maxJobs"]);
  header(label, o, "nexus-runner");
  return { format: "nexus-runner", version: RUNNER_FILE_VERSION, ...identityFields(label, o), nexusVersion: text(`${label}.nexusVersion`, o.nexusVersion, 80), maxJobs: integer(`${label}.maxJobs`, o.maxJobs, 1, 64) };
}

export function parseWorkerInfo(value: unknown): WorkerInfo {
  const label = "worker record";
  const o = strictObject(label, value, ["format", "version", "jobId", "attempt", "pid", "startTicks", "bootId", "startedAt"]);
  header(label, o, "nexus-job-worker");
  return { format: "nexus-job-worker", version: RUNNER_FILE_VERSION, jobId: text(`${label}.jobId`, o.jobId, 16, JOB_ID), attempt: integer(`${label}.attempt`, o.attempt, 1, MAX_JOB_ATTEMPTS), ...identityFields(label, o) };
}

export function parseWorkerResult(value: unknown): WorkerResult {
  const label = "worker result";
  const o = strictObject(label, value, ["format", "version", "jobId", "attempt", "operationId", "operationStatus", "exit"], ["error"]);
  header(label, o, "nexus-job-result");
  const result: WorkerResult = {
    format: "nexus-job-result",
    version: RUNNER_FILE_VERSION,
    jobId: text(`${label}.jobId`, o.jobId, 16, JOB_ID),
    attempt: integer(`${label}.attempt`, o.attempt, 1, MAX_JOB_ATTEMPTS),
    operationId: text(`${label}.operationId`, o.operationId, 15, OPERATION_ID),
    operationStatus: o.operationStatus === null ? null : text(`${label}.operationStatus`, o.operationStatus, 32, /^[A-Z_]+$/),
    exit: integer(`${label}.exit`, o.exit, 0, 255),
  };
  if (o.error !== undefined) {
    const e = strictObject(`${label}.error`, o.error, ["reason", "message"]);
    result.error = { reason: text(`${label}.error.reason`, e.reason, 64, /^[A-Z_]+$/), message: text(`${label}.error.message`, e.message, 2000) };
  }
  return result;
}

export function parseJobSpecFile(value: unknown): JobSpecFile {
  const label = "job spec";
  const o = strictObject(label, value, ["format", "version", "jobId", "specSha256", "spec"]);
  header(label, o, "nexus-job-spec");
  return { format: "nexus-job-spec", version: RUNNER_FILE_VERSION, jobId: text(`${label}.jobId`, o.jobId, 16, JOB_ID), specSha256: text(`${label}.specSha256`, o.specSha256, 64, SHA256), spec: plainObject(`${label}.spec`, o.spec) };
}
