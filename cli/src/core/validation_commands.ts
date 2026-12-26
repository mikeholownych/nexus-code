/**
 * Durable, Observable, Recoverable Long-Running Validation Command Lifecycle (V132-13).
 *
 * Provides durable operation identity, streaming/polling output without duplicating
 * execution, clean cancellation distinct from success, kernel-identity liveness checks
 * (`pid + startTicks + bootId` via process_identity.ts), atomic exit receipts, and
 * crash/restart/provider-switch reconciliation.
 *
 * Security & policy boundary:
 * - Every command launch MUST pass an `authorizeCommand` gate (wired through ExecutionSpine,
 *   AuthorityAdmissionEngine, ApprovalPolicy, managed_policy, command_rules, CS-8 egress
 *   quarantine, and `--read-only` denial). Privileges are NEVER expanded.
 * - Child environment is scrubbed via `buildCommandEnvironment()`.
 * - All command strings, logs, and excerpts are secret-redacted before durable storage.
 * - Durable artifacts live strictly inside Nexus private state storage (`0o700` / `0o600`),
 *   never inside the user's workspace.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildCommandEnvironment } from "../command_env.js";
import { quoteForShell, wrapSandboxedCommand, type SandboxMode } from "../sandbox.js";
import { ensurePrivateDir, writePrivateFile } from "./durable_file.js";
import {
  identityOf,
  sameProcess,
  hostProcessIdentity,
  type ProcessIdentity,
  type ProcessIdentityReader,
} from "./process_identity.js";
import {
  buildEnvironmentProfile,
  computeValidationFingerprint,
  recordValidationCheck,
  recordValidationFailureAndPlanCorrection,
  sanitizeDiagnosticText,
  isOutsideWorkspace,
  validationCommandKey,
  validationExecutionContext,
  activeValidationChecks,
  type ValidationCheckRecord,
  type ValidationFailureClassification,
} from "./task_contract.js";
import { attemptEvidence, failedCheckFrom, type ObjectiveLedger } from "./objective.js";
import { CandidateTracker } from "./candidate.js";
import { stateRoot } from "./state_restore.js";
import { redactDiagnosticForOutput } from "./persistence_protection.js";
import { safeTerminal } from "../ui.js";

const MAX_LOG_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap per validation command log
const DEFAULT_POLL_CHUNK_BYTES = 64 * 1024;
const DEFAULT_CANCEL_GRACE_MS = 3_000;
const DEFAULT_START_READY_WAIT_MS = 2_000;
const SAFE_ID = /^[A-Za-z0-9._-]{1,96}$/;

export function runWithSandboxCleanupOnFailure<T>(cleanup: (() => void) | undefined, operation: () => T): T {
  try { return operation(); } catch (error) {
    try { cleanup?.(); } catch { /* preserve the setup error */ }
    throw error;
  }
}

export function shellCommandForSandboxArgv(argv: readonly string[]): string {
  if (argv.length === 0) throw new Error("A sandbox launch requires an executable argument.");
  return argv.map(quoteForShell).join(" ");
}

export interface CommandAuthorizationRequest {
  command: string;
  cwd: string;
  workspace: string;
  shell: string;
  timeoutSecs: number;
  required: boolean;
}

export interface CommandAuthorizationDecision {
  allowed: boolean;
  reason?: string;
}

export type CommandAuthorizer = (
  req: CommandAuthorizationRequest,
) => Promise<CommandAuthorizationDecision> | CommandAuthorizationDecision;

export interface ValidationCommandExitReceipt {
  version: 1;
  checkId: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  endedAt: string;
  durationMs: number;
  outputSha256: string;
  truncatedBytes?: number;
  /** The retained log could not be written in full: `lostBytes` fit under the cap but are not in the log. The digest still covers the whole stream. */
  logCaptureFailed?: true;
  lostBytes?: number;
}

function validExitReceipt(value: unknown, checkId: string): value is ValidationCommandExitReceipt {
  if (!value || typeof value !== "object") return false;
  const r = value as ValidationCommandExitReceipt;
  return r.version === 1 && r.checkId === checkId &&
    (r.exitCode === null || Number.isSafeInteger(r.exitCode)) &&
    (r.signal === null || (typeof r.signal === "string" && /^SIG[A-Z0-9]+$/.test(r.signal))) &&
    typeof r.timedOut === "boolean" && typeof r.cancelled === "boolean" &&
    typeof r.endedAt === "string" && Number.isFinite(Date.parse(r.endedAt)) &&
    Number.isSafeInteger(r.durationMs) && r.durationMs >= 0 &&
    typeof r.outputSha256 === "string" && /^[a-f0-9]{64}$/.test(r.outputSha256) &&
    !(r.cancelled && r.timedOut) &&
    !(r.exitCode !== null && (r.exitCode < 0 || r.signal !== null)) &&
    (r.exitCode !== null || r.signal !== null || r.timedOut || r.cancelled);
}

export interface StartValidationCommandOptions {
  taskId: string;
  sessionId?: string;
  workspace: string;
  command: string;
  cwd?: string;
  shell?: string;
  timeoutSecs?: number;
  required?: boolean;
  plannedCheckId?: string;
  criteriaIds?: string[];
  relevantFiles?: string[];
  sandbox?: boolean | string;
  /** Optional synchronous wait window (ms) before returning a `running` handle. Default: 0 (immediate async return once spawned). */
  waitMs?: number;
  /** Must be explicitly set after inspecting an `unknown` prior outcome before retrying. */
  allowRetryAfterUnknown?: boolean;
  retryCheckId?: string;
  /** Force rerun even when the exact same command already failed deterministically on the same diff. */
  forceRerun?: boolean;
  /** Optional ledger to keep automatically synchronized with check records and correction plans. */
  ledger?: ObjectiveLedger;
  /** Mandatory policy/spine authorization check (read-only, approval, command rules, egress). */
  authorize: CommandAuthorizer;
}

export interface StartValidationCommandResult {
  record: ValidationCheckRecord;
  deduplicated: boolean;
  blockedReason?: string;
}

export interface PollValidationCommandResult {
  record: ValidationCheckRecord;
  chunk: string;
  nextOffset: number;
  eof: boolean;
  alive: boolean;
}

export interface CancelValidationCommandResult {
  record: ValidationCheckRecord;
  cancelled: boolean;
  alreadyTerminal: boolean;
}

export interface RecoverValidationCommandsResult {
  checks: ValidationCheckRecord[];
  stillRunning: string[];
  settled: string[];
  unknown: string[];
  invalidatedStale: string[];
}

interface SupervisorStartInfo {
  version: 1;
  checkId: string;
  supervisorPid: number;
  childPgid: number;
  startedAt: string;
}

/**
 * Tiny self-contained Node supervisor script executed in a detached child process group.
 * Holds child process group lifetime, enforces timeout, handles SIGTERM cancellation cleanly,
 * streams output to `output.log` with bounded size, and writes `exit.json` atomically.
 * Zero external dependencies; works identically on Node 22 and Node 24.
 */
export const SUPERVISOR_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const startMs = Date.now();
const hash = crypto.createHash("sha256");
let writtenBytes = 0;
let truncatedBytes = 0;
let lostBytes = 0;
let logCaptureFailed = false;
let timedOut = false;
let cancelled = false;
let settled = false;

const logFd = fs.openSync(cfg.logPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, 0o600);

function appendLog(buf) {
  hash.update(buf);
  // Every byte of the stream is one of: stored, lost (it fit under the cap but could not be written), or above the cap.
  const remain = cfg.maxLogBytes - writtenBytes - lostBytes;
  if (remain <= 0) {
    truncatedBytes += buf.length;
    return;
  }
  const slice = buf.length <= remain ? buf : buf.subarray(0, remain);
  if (buf.length > remain) truncatedBytes += buf.length - remain;
  let offset = 0;
  if (!logCaptureFailed) {
    try {
      while (offset < slice.length) {
        const written = fs.writeSync(logFd, slice, offset, slice.length - offset);
        if (written <= 0) throw new Error("the log write made no progress");
        offset += written;
        writtenBytes += written;
      }
    } catch {
      logCaptureFailed = true;
    }
  }
  lostBytes += slice.length - offset;
}

function writeAtomicJson(targetPath, obj) {
  const tmp = targetPath + "." + process.pid + ".tmp";
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(obj, null, 2), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, targetPath);
}

const child = spawn(cfg.shell, ["-c", cfg.command], {
  cwd: cfg.cwd,
  detached: true,
  stdio: cfg.seccompFd ? ["ignore", "pipe", "pipe", 3] : ["ignore", "pipe", "pipe"],
  env: process.env,
});

writeAtomicJson(cfg.readyPath, {
  version: 1,
  checkId: cfg.checkId,
  supervisorPid: process.pid,
  childPgid: child.pid || process.pid,
  startedAt: new Date(startMs).toISOString(),
});

child.stdout.on("data", appendLog);
child.stderr.on("data", appendLog);

function terminateGroup(graceMs) {
  const pgid = child.pid;
  if (!pgid) return;
  try { process.kill(-pgid, "SIGTERM"); } catch {}
  const killer = setTimeout(() => {
    try { process.kill(-pgid, "SIGKILL"); } catch {}
  }, graceMs);
  killer.unref();
}

const timer = cfg.timeoutMs > 0 ? setTimeout(() => {
  if (settled) return;
  timedOut = true;
  terminateGroup(1500);
}, cfg.timeoutMs) : null;
if (timer) timer.unref();

process.on("SIGTERM", () => {
  if (settled) return;
  cancelled = true;
  terminateGroup(1500);
});
process.on("SIGINT", () => {
  if (settled) return;
  cancelled = true;
  terminateGroup(1500);
});

function finalize(exitCode, signal) {
  if (settled) return;
  settled = true;
  if (timer) clearTimeout(timer);
  try { fs.fsyncSync(logFd); } catch {}
  try { fs.closeSync(logFd); } catch {}
  writeAtomicJson(cfg.exitReceiptPath, {
    version: 1,
    checkId: cfg.checkId,
    exitCode: typeof exitCode === "number" ? exitCode : null,
    signal: signal || null,
    timedOut,
    cancelled,
    endedAt: new Date().toISOString(),
    durationMs: Math.max(0, Date.now() - startMs),
    outputSha256: hash.digest("hex"),
    ...(truncatedBytes > 0 ? { truncatedBytes } : {}),
    ...(logCaptureFailed ? { logCaptureFailed: true, lostBytes } : {}),
  });
  if (cfg.sandboxCleanupPath) {
    try { fs.rmSync(cfg.sandboxCleanupPath, { recursive: true, force: true }); } catch {}
  }
  try { fs.unlinkSync(process.argv[1]); } catch {}
  process.exit(0);
}

child.on("error", (err) => {
  appendLog(Buffer.from("spawn error: " + String(err && err.message || err) + "\\n", "utf8"));
  finalize(127, null);
});
child.on("close", (code, sig) => finalize(code, sig));
`;

/** A worker that could not store its whole log says so on the record and at the head of the excerpt, never silently. */
function noteLogCapture(record: ValidationCheckRecord, receipt: ValidationCommandExitReceipt): void {
  if (receipt.logCaptureFailed !== true) return;
  const lost = Number.isSafeInteger(receipt.lostBytes) && (receipt.lostBytes as number) >= 0 ? (receipt.lostBytes as number) : 0;
  record.logCaptureFailed = true;
  record.lostLogBytes = lost;
  const notice = `[log capture failed: ${lost} byte(s) of output are not in this log]`;
  record.outputExcerpt = record.outputExcerpt ? `${notice}\n${record.outputExcerpt}` : notice;
}

function sanitizeId(raw: string, label: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
  if (!cleaned || !SAFE_ID.test(cleaned) || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid ${label}: ${raw}`);
  }
  return cleaned;
}

function readJsonIfExists<T>(filePath: string): T | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** Recover a generated Seatbelt or Bubblewrap-proxy temp directory when its durable supervisor was SIGKILLed. */
export function cleanupSandboxFromLaunchConfig(configPath: string): boolean {
  const config = readJsonIfExists<{ sandboxCleanupPath?: unknown }>(configPath);
  const candidate = config?.sandboxCleanupPath;
  if (typeof candidate !== "string") return false;
  // Seatbelt: /private/tmp/nexus-sandbox-*. Bubblewrap network proxy: <tmpdir>/nexus-sandbox-proxy-*.
  const seatbelt = candidate.startsWith("/private/tmp/nexus-sandbox-");
  const proxy = path.basename(candidate).startsWith("nexus-sandbox-proxy-");
  if (!seatbelt && !proxy) return false;
  try {
    const absolute = path.resolve(candidate);
    if (absolute !== candidate) return false;
    if (seatbelt ? path.dirname(absolute) !== "/private/tmp" : path.dirname(absolute) !== fs.realpathSync(os.tmpdir())) return false;
    const stat = fs.lstatSync(absolute);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) return false;
    if (fs.realpathSync(absolute) !== absolute) return false;
    fs.rmSync(absolute, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}


function isTerminalOutcome(outcome: ValidationCheckRecord["outcome"]): boolean {
  return outcome !== "planned" && outcome !== "starting" && outcome !== "running";
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ValidationCommandManagerOptions {
  /** Base state directory (defaults to `<stateRoot(HOME)>/validation-commands`). */
  baseDir?: string;
  identityReader?: ProcessIdentityReader;
  tracker?: CandidateTracker;
  now?: () => Date;
}

/**
 * Manages durable, observable, recoverable validation commands bound to task state
 * and exact workspace diff fingerprints.
 */
export class ValidationCommandManager {
  readonly baseDir: string;
  private readonly identityReader: ProcessIdentityReader;
  private readonly tracker: CandidateTracker;
  private readonly now: () => Date;

  constructor(options: ValidationCommandManagerOptions = {}) {
    this.baseDir = path.resolve(
      options.baseDir ?? path.join(stateRoot(process.env.HOME || os.homedir()), "validation-commands"),
    );
    this.identityReader = options.identityReader ?? hostProcessIdentity;
    this.tracker = options.tracker ?? new CandidateTracker();
    this.now = options.now ?? (() => new Date());
  }

  private taskDir(taskId: string): string {
    return path.join(this.baseDir, sanitizeId(taskId, "taskId"));
  }

  private checkDir(taskId: string, checkId: string): string {
    return path.join(this.taskDir(taskId), sanitizeId(checkId, "checkId"));
  }

  private recordPath(taskId: string, checkId: string): string {
    return path.join(this.checkDir(taskId, checkId), "record.json");
  }

  private persistRecord(taskId: string, record: ValidationCheckRecord, ledger?: ObjectiveLedger): ValidationCheckRecord {
    const dir = this.checkDir(taskId, record.checkId);
    ensurePrivateDir(dir);
    const saved = ledger ? recordValidationCheck(ledger, { ...record, commandKey: record.commandKey ?? `legacy-unverified:${record.checkId}` }) : {
      ...record,
      command: sanitizeDiagnosticText(record.command, 600),
      ...(record.outputExcerpt !== undefined ? { outputExcerpt: sanitizeDiagnosticText(record.outputExcerpt) } : {}),
    };
    writePrivateFile(this.recordPath(taskId, record.checkId), JSON.stringify(saved, null, 2));
    return saved;
  }

  public loadCheck(taskId: string, checkId: string): ValidationCheckRecord | undefined {
    return readJsonIfExists<ValidationCheckRecord>(this.recordPath(taskId, checkId));
  }

  public listChecks(taskId: string): ValidationCheckRecord[] {
    const dir = this.taskDir(taskId);
    if (!fs.existsSync(dir)) return [];
    const results: ValidationCheckRecord[] = [];
    for (const entry of fs.readdirSync(dir)) {
      if (!SAFE_ID.test(entry)) continue;
      const rec = this.loadCheck(taskId, entry);
      if (rec) results.push(rec);
    }
    return results.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  /**
   * Starts a validation command through the required authorization gate, with durable intent
   * persistence before spawn, duplicate-execution prevention, and unknown-outcome guardrails.
   */
  public async startCheck(options: StartValidationCommandOptions): Promise<StartValidationCommandResult> {
    const workspace = path.resolve(options.workspace);
    const cwd = options.cwd ? path.resolve(workspace, options.cwd) : workspace;
    const relCwd = path.relative(workspace, cwd);
    if (isOutsideWorkspace(relCwd)) {
      throw new Error(`Validation command cwd escapes workspace: ${options.cwd}`);
    }
    const realWorkspace = (() => {
      try { return fs.realpathSync(workspace); } catch { return workspace; }
    })();
    let cwdAncestor = cwd;
    while (!fs.existsSync(cwdAncestor)) {
      const parent = path.dirname(cwdAncestor);
      if (parent === cwdAncestor) break;
      cwdAncestor = parent;
    }
    if (fs.existsSync(cwdAncestor)) {
      const realCwd = fs.realpathSync(cwdAncestor);
      const realRel = path.relative(realWorkspace, realCwd);
      if (isOutsideWorkspace(realRel)) {
        throw new Error(`Validation command cwd traverses a symlink outside workspace: ${options.cwd}`);
      }
    }
    const shell = options.shell || "bash";
    const timeoutSecs = Math.max(1, Math.min(86_400, Math.floor(options.timeoutSecs ?? 300)));
    const required = options.required ?? true;

    // 1. Reconcile existing checks FIRST before starting anything (prevents duplicate execution
    //    and prevents blind retries after unknown outcomes!).
    const existing = await this.recoverChecks(options.taskId, workspace, options.ledger);
    const fingerprint = computeValidationFingerprint(workspace, options.relevantFiles, this.tracker);
    if (!fingerprint.available) throw new Error("Validation workspace fingerprint is unavailable; inspect the workspace before running checks.");
    const commandKey = validationCommandKey(options.command);
    const executionContextKey = validationExecutionContext(shell, options.sandbox);
    const cleanCommand = sanitizeDiagnosticText(options.command, 600);

    const matchingChecks = existing.checks.filter(
      (c) => c.commandKey === commandKey && c.executionContextKey === executionContextKey && path.resolve(c.cwd) === cwd,
    );
    const uncertainOrLive = activeValidationChecks(existing.checks).find((c) =>
      path.resolve(c.cwd) === cwd &&
      (!c.commandKey || c.commandKey.startsWith("legacy-unverified:") || c.commandKey === commandKey) &&
      (c.outcome === "starting" || c.outcome === "running" ||
        (c.outcome === "unknown" && (!c.commandKey || c.commandKey.startsWith("legacy-unverified:") || !options.allowRetryAfterUnknown || options.retryCheckId !== c.checkId))));
    if (uncertainOrLive) {
      return {
        record: uncertainOrLive,
        deduplicated: true,
        blockedReason: `Check ${uncertainOrLive.checkId} is live or has an UNKNOWN outcome; inspect it before retrying.`,
      };
    }

    // 1a. If an identical check is currently running (still alive), deduplicate — never spawn twice.
    const alreadyRunning = matchingChecks.find(
      (c) => c.outcome === "running" || c.outcome === "starting",
    );
    if (alreadyRunning) {
      return {
        record: alreadyRunning,
        deduplicated: true,
        blockedReason: `Check ${alreadyRunning.checkId} is already running for this command; poll it instead of starting a duplicate.`,
      };
    }

    // 1b. If the latest run ended in `unknown`, block blind retry unless operator explicitly authorized retry after inspection.
    const latestMatch = matchingChecks.at(-1);
    if (options.retryCheckId && (!latestMatch || latestMatch.checkId !== options.retryCheckId)) {
      throw new Error("The inspected check no longer matches this command and execution context; inspect it again.");
    }
    if (options.retryCheckId && latestMatch &&
        (latestMatch.required !== required || latestMatch.plannedCheckId !== options.plannedCheckId ||
         JSON.stringify([...(latestMatch.criteriaIds ?? [])].sort()) !== JSON.stringify([...(options.criteriaIds ?? [])].sort()) ||
         JSON.stringify([...(latestMatch.relevantFiles ?? [])].sort()) !== JSON.stringify([...(options.relevantFiles ?? [])].sort()))) {
      throw new Error("The inspected check scope differs from the requested retry.");
    }
    if (latestMatch && latestMatch.outcome === "unknown" &&
        (!options.allowRetryAfterUnknown || (options.retryCheckId && options.retryCheckId !== latestMatch.checkId))) {
      return {
        record: latestMatch,
        deduplicated: true,
        blockedReason: `Prior check ${latestMatch.checkId} ended with UNKNOWN outcome; inspect state and pass allowRetryAfterUnknown=true before retrying.`,
      };
    }

    // 1c. Bounded retry guard: refuse repeating an identical deterministic failure on the exact same diffFingerprint.
    if (
      latestMatch &&
      latestMatch.outcome === "failed" &&
      latestMatch.failureClassification === "candidate_failed" &&
      latestMatch.diffFingerprint === fingerprint.diffFingerprint &&
      !options.forceRerun
    ) {
      return {
        record: latestMatch,
        deduplicated: true,
        blockedReason: `Check ${latestMatch.checkId} already failed deterministically on this exact diff (${fingerprint.diffFingerprint.slice(0, 12)}); modify files or forceRerun before retrying.`,
      };
    }

    const checkId = `chk-${this.now().getTime().toString(36)}-${randomBytes(4).toString("hex")}`;
    const dir = this.checkDir(options.taskId, checkId);
    ensurePrivateDir(dir);
    const logPath = path.join(dir, "output.log");
    const readyPath = path.join(dir, "ready.json");
    const exitReceiptPath = path.join(dir, "exit.json");
    const cfgPath = path.join(dir, "launch-config.json");
    const startedAt = this.now().toISOString();

    const rawSandboxMode = typeof options.sandbox === "string" ? options.sandbox.trim().toLowerCase() : undefined;
    const validSandboxModes: readonly string[] = ["auto", "bwrap", "docker", "seatbelt", "none"];
    const sandboxMode: SandboxMode = options.sandbox === true
      ? "auto"
      : rawSandboxMode === "off"
        ? "none"
        : rawSandboxMode && validSandboxModes.includes(rawSandboxMode)
          ? rawSandboxMode as SandboxMode
          : "none";
    const sandboxRequested = sandboxMode !== "none";
    let executionCommand = options.command;
    let sandboxCleanupPath: string | undefined;
    let sandboxCleanup: (() => void) | undefined;
    let seccompFd: number | undefined;
    let releaseSeccompFd: (() => void) | undefined;
    let sandboxRefusal: string | undefined = rawSandboxMode && rawSandboxMode !== "off" && !validSandboxModes.includes(rawSandboxMode)
      ? `Unsupported sandbox mode '${rawSandboxMode}'.`
      : undefined;
    let effectiveSandbox = sandboxRefusal
      ? `${rawSandboxMode}:denied`
      : sandboxRequested
        ? sandboxMode
        : "none";
    if (sandboxRequested && !sandboxRefusal) {
      const commandFromCwd = cwd === workspace
        ? options.command
        : `cd -- ${quoteForShell(cwd)} && ${options.command}`;
      const wrapped = wrapSandboxedCommand(commandFromCwd, workspace, { mode: sandboxMode, shell });
      // The Bubblewrap proxy directory must outlive this call: the supervisor binds the proxy socket in it when it launches.
      sandboxCleanupPath = wrapped.cleanupPath ?? wrapped.networkProxyDirectory;
      releaseSeccompFd = wrapped.releaseSeccompFd;
      sandboxCleanup = wrapped.cleanup;
      seccompFd = wrapped.seccompFd;
      if (!wrapped.sandboxed) {
        sandboxRefusal = wrapped.denial?.reason ?? wrapped.warning ?? `Requested ${sandboxMode} sandbox could not be applied.`;
        effectiveSandbox = `${sandboxMode}:denied`;
      } else {
        executionCommand = runWithSandboxCleanupOnFailure(sandboxCleanup, () => wrapped.argv?.length ? shellCommandForSandboxArgv(wrapped.argv) : wrapped.command);
        effectiveSandbox = wrapped.engine;
      }
    }
    const effectiveEnvironmentProfile = runWithSandboxCleanupOnFailure(sandboxCleanup, () => buildEnvironmentProfile({
      shell,
      sandbox: effectiveSandbox,
      externalFingerprint: fingerprint.externalFingerprint,
    }));

    // 2. Mandatory ExecutionSpine / Policy / Approval / Read-Only authorization BEFORE spawn.
    let auth: CommandAuthorizationDecision;
    try {
      auth = sandboxRefusal
        ? { allowed: false, reason: sandboxRefusal }
        : await options.authorize({
          command: options.command,
          cwd,
          workspace,
          shell,
          timeoutSecs,
          required,
        });
    } catch (error) {
      sandboxCleanup?.();
      throw error;
    }
    if (!auth.allowed) {
      sandboxCleanup?.();
      const deniedRecord: ValidationCheckRecord = {
        checkId,
        ...(options.plannedCheckId ? { plannedCheckId: options.plannedCheckId } : {}),
        taskId: options.taskId,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        command: cleanCommand,
        commandKey,
        executionContextKey,
        cwd,
        environmentProfile: effectiveEnvironmentProfile,
        startedAt,
        endedAt: this.now().toISOString(),
        durationMs: 0,
        outcome: required ? "failed" : "skipped",
        required,
        ...(options.criteriaIds?.length ? { criteriaIds: [...options.criteriaIds] } : {}),
        repositoryId: fingerprint.repositoryId,
        worktreePath: fingerprint.workspacePath,
        ...(fingerprint.branch ? { branch: fingerprint.branch } : {}),
        ...(fingerprint.headSha ? { headSha: fingerprint.headSha } : {}),
        diffFingerprint: fingerprint.diffFingerprint,
        ...(options.relevantFiles?.length ? { relevantFiles: [...options.relevantFiles] } : {}),
        ...(fingerprint.relevantFileHashes ? { relevantFileHashes: fingerprint.relevantFileHashes } : {}),
        stale: false,
        failureClassification: "policy_denied",
        failedCheck: sanitizeDiagnosticText(auth.reason || "Denied by execution policy", 300),
        attemptNumber: matchingChecks.length + 1,
        ...(latestMatch ? { retryOf: latestMatch.checkId } : {}),
      };
      const saved = this.persistRecord(options.taskId, deniedRecord, options.ledger);
      if (options.ledger && required) {
        recordValidationFailureAndPlanCorrection(options.ledger, saved, { workspace });
      }
      return { record: saved, deduplicated: false, blockedReason: auth.reason || "Denied by policy" };
    }

    // 3. Persist durable `starting` intent BEFORE spawning child process.
    const initialRecord: ValidationCheckRecord = {
      checkId,
      ...(options.plannedCheckId ? { plannedCheckId: options.plannedCheckId } : {}),
      taskId: options.taskId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      command: cleanCommand,
      commandKey,
      executionContextKey,
      cwd,
      environmentProfile: effectiveEnvironmentProfile,
      startedAt,
      outcome: "starting",
      required,
      ...(options.criteriaIds?.length ? { criteriaIds: [...options.criteriaIds] } : {}),
      repositoryId: fingerprint.repositoryId,
      worktreePath: fingerprint.workspacePath,
      ...(fingerprint.branch ? { branch: fingerprint.branch } : {}),
      ...(fingerprint.headSha ? { headSha: fingerprint.headSha } : {}),
      diffFingerprint: fingerprint.diffFingerprint,
      ...(options.relevantFiles?.length ? { relevantFiles: [...options.relevantFiles] } : {}),
      ...(fingerprint.relevantFileHashes ? { relevantFileHashes: fingerprint.relevantFileHashes } : {}),
      stale: false,
      logRef: logPath,
      exitReceiptPath,
      attemptNumber: matchingChecks.length + 1,
      ...(latestMatch ? { retryOf: latestMatch.checkId } : {}),
    };
    runWithSandboxCleanupOnFailure(sandboxCleanup, () => this.persistRecord(options.taskId, initialRecord, options.ledger));

    // 4. Write private launch config & spawn detached supervisor with scrubbed environment.
    runWithSandboxCleanupOnFailure(sandboxCleanup, () => writePrivateFile(
      cfgPath,
      JSON.stringify({
        checkId,
        command: executionCommand,
        cwd,
        shell,
        timeoutMs: timeoutSecs * 1000,
        logPath,
        readyPath,
        exitReceiptPath,
        maxLogBytes: MAX_LOG_BYTES,
        ...(sandboxCleanupPath ? { sandboxCleanupPath } : {}),
        ...(seccompFd === undefined ? {} : { seccompFd: true }),
      }),
    ));

    const scrubbedEnv = buildCommandEnvironment();
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, ["-e", SUPERVISOR_SCRIPT, cfgPath], {
        cwd,
        detached: true,
        stdio: seccompFd === undefined ? "ignore" : ["ignore", "ignore", "ignore", seccompFd],
        env: scrubbedEnv,
      });
    } catch (error) {
      sandboxCleanup?.();
      throw error;
    }
    // spawn() has synchronously inherited this descriptor into the supervisor. Release the manager's copy now.
    // sandboxCleanupPath (Seatbelt directory, Bubblewrap proxy directory) is a separate durable resource, recorded in the
    // launch config, that the supervisor removes when the command exits.
    if (seccompFd !== undefined) {
      (releaseSeccompFd ?? sandboxCleanup)?.();
      sandboxCleanup = undefined;
    }
    child.unref();

    // Wait briefly for supervisor ready handshake (or immediate exit) to capture ProcessIdentity.
    const readyDeadline = Date.now() + DEFAULT_START_READY_WAIT_MS;
    let readyInfo: SupervisorStartInfo | undefined;
    while (Date.now() < readyDeadline) {
      readyInfo = readJsonIfExists<SupervisorStartInfo>(readyPath);
      if (readyInfo?.version === 1 && readyInfo.checkId === checkId && Number.isSafeInteger(readyInfo.childPgid) && readyInfo.childPgid > 1) break;
      readyInfo = undefined;
      if (fs.existsSync(exitReceiptPath)) break;
      await sleepMs(20);
    }

    const supervisorPid = readyInfo?.supervisorPid ?? child.pid;
    const processIdentity = supervisorPid ? identityOf(supervisorPid, this.identityReader) : undefined;
    const validChildPgid =
      readyInfo && Number.isSafeInteger(readyInfo.childPgid) && readyInfo.childPgid > 1 && readyInfo.childPgid !== supervisorPid
        ? readyInfo.childPgid
        : undefined;
    const childProcessIdentity = validChildPgid !== undefined ? identityOf(validChildPgid, this.identityReader) : undefined;

    initialRecord.outcome = "running";
    if (processIdentity) initialRecord.processIdentity = processIdentity;
    if (validChildPgid !== undefined) initialRecord.childPgid = validChildPgid;
    if (childProcessIdentity) initialRecord.childProcessIdentity = childProcessIdentity;
    let currentRecord = this.persistRecord(options.taskId, initialRecord, options.ledger);

    // Optional bounded synchronous wait window (returns `running` if still alive when window elapses).
    const waitMs = Math.max(0, options.waitMs ?? 0);
    if (waitMs > 0) {
      const waitDeadline = Date.now() + waitMs;
      while (Date.now() < waitDeadline) {
        const polled = this.pollCheck(options.taskId, checkId, {
          workspace,
          ledger: options.ledger,
          fromOffset: 0,
        });
        currentRecord = polled.record;
        if (isTerminalOutcome(currentRecord.outcome)) break;
        await sleepMs(35);
      }
    } else if (fs.existsSync(exitReceiptPath)) {
      currentRecord = this.pollCheck(options.taskId, checkId, {
        workspace,
        ledger: options.ledger,
        fromOffset: 0,
      }).record;
    }

    return { record: currentRecord, deduplicated: false };
  }

  /**
   * Polls a validation command's incremental redacted output and reconciles its live/terminal state.
   * Never spawns or duplicates execution.
   */
  public pollCheck(
    taskId: string,
    checkId: string,
    opts: {
      workspace?: string;
      fromOffset?: number;
      maxBytes?: number;
      ledger?: ObjectiveLedger;
    } = {},
  ): PollValidationCommandResult {
    const existing = this.loadCheck(taskId, checkId);
    if (!existing) {
      throw new Error(`Validation check '${checkId}' not found for task '${taskId}'.`);
    }
    const workspace = opts.workspace ?? existing.worktreePath;
    const record = this.reconcileSingleCheck(taskId, existing, workspace, opts.ledger);
    const { chunk, nextOffset, drained } = this.readRedactedLogChunk(
      record.logRef,
      opts.fromOffset ?? 0,
      opts.maxBytes ?? DEFAULT_POLL_CHUNK_BYTES,
      isTerminalOutcome(record.outcome),
    );
    const alive =
      !isTerminalOutcome(record.outcome) &&
      Boolean(record.processIdentity && sameProcess(record.processIdentity, this.identityReader));
    return {
      record,
      chunk,
      nextOffset,
      eof: isTerminalOutcome(record.outcome) && drained,
      alive,
    };
  }

  /**
   * Cancels a running validation command safely using verified kernel ProcessIdentity.
   * Explicitly records `cancelled` (never `passed`).
   */
  public async cancelCheck(
    taskId: string,
    checkId: string,
    opts: {
      workspace?: string;
      graceMs?: number;
      ledger?: ObjectiveLedger;
    } = {},
  ): Promise<CancelValidationCommandResult> {
    const existing = this.loadCheck(taskId, checkId);
    if (!existing) {
      throw new Error(`Validation check '${checkId}' not found for task '${taskId}'.`);
    }
    const workspace = opts.workspace ?? existing.worktreePath;
    const reconciled = this.reconcileSingleCheck(taskId, existing, workspace, opts.ledger);
    if (isTerminalOutcome(reconciled.outcome)) {
      return { record: reconciled, cancelled: reconciled.outcome === "cancelled", alreadyTerminal: true };
    }

    const identity = reconciled.processIdentity;
    const readyPath = reconciled.logRef ? path.join(path.dirname(reconciled.logRef), "ready.json") : undefined;
    const readyInfo = readyPath ? readJsonIfExists<SupervisorStartInfo>(readyPath) : undefined;
    const rawChildPgid = reconciled.childPgid ?? readyInfo?.childPgid;
    const childPgid =
      identity && Number.isSafeInteger(rawChildPgid) && rawChildPgid! > 1 && rawChildPgid !== identity.pid
        ? rawChildPgid!
        : undefined;
    // Prefer kernel identity recorded at start time so a reused PID is never signalled; fall back to
    // live lookup only for legacy records that predate childProcessIdentity.
    const childIdentity =
      reconciled.childProcessIdentity ??
      (childPgid !== undefined ? identityOf(childPgid, this.identityReader) : undefined);
    const isChildAlive = (): boolean =>
      Boolean(childPgid !== undefined && childIdentity && sameProcess(childIdentity, this.identityReader));
    const hasExitReceipt = (): boolean =>
      Boolean(reconciled.exitReceiptPath && fs.existsSync(reconciled.exitReceiptPath));

    if (identity && sameProcess(identity, this.identityReader)) {
      try {
        process.kill(identity.pid, "SIGTERM");
      } catch {}
      if (isChildAlive()) {
        try {
          process.kill(-childPgid!, "SIGTERM");
        } catch {}
      }
      const graceMs = Math.max(100, opts.graceMs ?? DEFAULT_CANCEL_GRACE_MS);
      const deadline = Date.now() + graceMs;
      let exitedCleanly = false;
      while (Date.now() < deadline) {
        if (hasExitReceipt()) {
          exitedCleanly = true;
          break;
        }
        if (!sameProcess(identity, this.identityReader) && !isChildAlive()) {
          exitedCleanly = true;
          break;
        }
        await sleepMs(30);
      }
      if (!exitedCleanly && hasExitReceipt()) {
        exitedCleanly = true;
      }
      if (!exitedCleanly) {
        const supervisorAlive = sameProcess(identity, this.identityReader);
        const childAlive = isChildAlive();
        if (childAlive) {
          // The supervisor normally kills its detached child group itself. If it was stopped or
          // could not finish its handler, kill that group before escalating against the supervisor.
          try {
            process.kill(-childPgid!, "SIGKILL");
          } catch {
            try { process.kill(childPgid!, "SIGKILL"); } catch {}
          }
        }
        if (supervisorAlive) {
          try {
            process.kill(-identity.pid, "SIGKILL");
          } catch {
            try { process.kill(identity.pid, "SIGKILL"); } catch {}
          }
        }
      }
    }

    // Re-check exit receipt; if supervisor didn't write one (e.g. SIGKILL), persist explicit `cancelled`.
    const exitReceipt = reconciled.exitReceiptPath
      ? readJsonIfExists<ValidationCommandExitReceipt>(reconciled.exitReceiptPath)
      : undefined;
    if (reconciled.logRef) {
      cleanupSandboxFromLaunchConfig(path.join(path.dirname(reconciled.logRef), "launch-config.json"));
    }
    const rawLog = this.readRedactedLogTail(reconciled.logRef);
    reconciled.outcome = "cancelled";
    reconciled.failureClassification = "cancelled";
    reconciled.endedAt = exitReceipt?.endedAt ?? this.now().toISOString();
    reconciled.durationMs = exitReceipt?.durationMs ?? Math.max(0, Date.parse(reconciled.endedAt) - Date.parse(reconciled.startedAt));
    reconciled.exitCode = exitReceipt?.exitCode ?? null;
    reconciled.signal = exitReceipt?.signal ?? "SIGTERM";
    if (rawLog) reconciled.outputExcerpt = rawLog;
    if (exitReceipt) noteLogCapture(reconciled, exitReceipt);
    if (exitReceipt?.outputSha256) reconciled.outputSha256 = exitReceipt.outputSha256;
    const saved = this.persistRecord(taskId, reconciled, opts.ledger);
    return { record: saved, cancelled: true, alreadyTerminal: false };
  }

  /**
   * Recovers and reconciles all durable validation checks for a task after CLI restart,
   * crash, model interruption, rate limit, compaction, or provider switch.
   */
  public async recoverChecks(
    taskId: string,
    workspace: string,
    ledger?: ObjectiveLedger,
  ): Promise<RecoverValidationCommandsResult> {
    const stored = this.listChecks(taskId);
    const checks: ValidationCheckRecord[] = [];
    const stillRunning: string[] = [];
    const settled: string[] = [];
    const unknown: string[] = [];
    const invalidatedStale: string[] = [];

    const liveFingerprint = computeValidationFingerprint(workspace, undefined, this.tracker);

    for (const item of stored) {
      const wasActive = !isTerminalOutcome(item.outcome);
      const wasStale = item.stale;
      const updated = this.reconcileSingleCheck(taskId, item, workspace, ledger, liveFingerprint.diffFingerprint);
      checks.push(updated);
      if (updated.outcome === "running" || updated.outcome === "starting") {
        stillRunning.push(updated.checkId);
      } else if (updated.outcome === "unknown") {
        unknown.push(updated.checkId);
      } else if (wasActive && isTerminalOutcome(updated.outcome)) {
        settled.push(updated.checkId);
      }
      if (!wasStale && updated.stale) {
        invalidatedStale.push(updated.checkId);
      }
    }

    return { checks, stillRunning, settled, unknown, invalidatedStale };
  }

  private reconcileSingleCheck(
    taskId: string,
    record: ValidationCheckRecord,
    workspace: string,
    ledger?: ObjectiveLedger,
    knownLiveDiffFingerprint?: string,
  ): ValidationCheckRecord {
    let dirty = false;

    if (!isTerminalOutcome(record.outcome)) {
      const exitReceipt = record.exitReceiptPath
        ? readJsonIfExists<ValidationCommandExitReceipt>(record.exitReceiptPath)
        : undefined;

      if (record.exitReceiptPath && fs.existsSync(record.exitReceiptPath) && !validExitReceipt(exitReceipt, record.checkId)) {
        record.outcome = "unknown";
        record.failureClassification = "unknown";
        record.failedCheck = "Invalid or mismatched validation exit receipt; inspect before retrying.";
        record.endedAt = this.now().toISOString();
        dirty = true;
      } else if (exitReceipt) {
        const rawLog = this.readRedactedLogTail(record.logRef);
        const endFp = computeValidationFingerprint(workspace, record.relevantFiles, this.tracker);
        const mutatedDuringRun = endFp.diffFingerprint !== record.diffFingerprint;

        record.endedAt = exitReceipt.endedAt;
        record.durationMs = exitReceipt.durationMs;
        record.exitCode = exitReceipt.exitCode;
        record.signal = exitReceipt.signal;
        record.outputSha256 = exitReceipt.outputSha256;
        if (rawLog) record.outputExcerpt = rawLog;
        noteLogCapture(record, exitReceipt);
        record.endDiffFingerprint = endFp.diffFingerprint;
        record.mutatedDuringRun = mutatedDuringRun;

        if (exitReceipt.cancelled) {
          record.outcome = "cancelled";
          record.failureClassification = "cancelled";
        } else if (exitReceipt.timedOut) {
          record.outcome = "timed_out";
          record.failureClassification = "timeout";
          record.failedCheck = `Timed out after ${Math.round(exitReceipt.durationMs / 1000)}s`;
        } else if (exitReceipt.signal) {
          record.outcome = "unknown";
          record.failureClassification = "unknown";
          record.failedCheck = `Validation interrupted by ${exitReceipt.signal}; inspect before retrying.`;
        } else if (exitReceipt.exitCode === 0) {
          record.outcome = "passed";
          if (mutatedDuringRun || !endFp.available) {
            record.stale = true;
            record.staleReason = `Workspace diff mutated during validation execution (start ${record.diffFingerprint.slice(0, 12)}, end ${endFp.diffFingerprint.slice(0, 12)}).`;
            record.invalidatedAt = this.now().toISOString();
          }
        } else {
          record.outcome = "failed";
          const ev = attemptEvidence(rawLog, exitReceipt.exitCode, { timedOut: false });
          record.failureClassification = ev.classification === "ENVIRONMENT" ? "environment" : "candidate_failed";
          record.failedCheck = failedCheckFrom(rawLog) ?? `Exited with code ${exitReceipt.exitCode ?? "?"}`;
          if (ev.failingTests?.length) record.failingTests = ev.failingTests;
        }
        dirty = true;
      } else {
        const alive = Boolean(
          record.processIdentity && sameProcess(record.processIdentity, this.identityReader),
        );
        if (!alive) {
          // The supervisor writes its receipt and then exits, which can happen between the two reads above. Now that
          // it is gone the receipt is final, so look once more before calling the outcome unknown.
          if (record.exitReceiptPath && fs.existsSync(record.exitReceiptPath)) {
            return this.reconcileSingleCheck(taskId, record, workspace, ledger, knownLiveDiffFingerprint);
          }
          // Process is gone and wrote no exit receipt (e.g., SIGKILL / crash / reboot / reused PID).
          const rawLog = this.readRedactedLogTail(record.logRef);
          record.outcome = "unknown";
          record.failureClassification = "unknown";
          record.endedAt = this.now().toISOString();
          record.failedCheck = "Process exited or vanished without an exit receipt; outcome is unknown.";
          if (rawLog) record.outputExcerpt = rawLog;
          dirty = true;
        }
      }
    }

    // If the supervisor died after recording the result it may have left its sandbox
    // directory behind. Retry even when a prior reconciliation saved the terminal outcome.
    if (isTerminalOutcome(record.outcome) && record.logRef) {
      cleanupSandboxFromLaunchConfig(path.join(this.checkDir(taskId, record.checkId), "launch-config.json"));
    }

    // Reconcile staleness for already-passed checks against current workspace diff.
    if (record.outcome === "passed" && !record.stale) {
      const currentFp =
        record.relevantFiles && record.relevantFiles.length > 0
          ? computeValidationFingerprint(workspace, record.relevantFiles, this.tracker).diffFingerprint
          : knownLiveDiffFingerprint ?? computeValidationFingerprint(workspace, undefined, this.tracker).diffFingerprint;
      if (currentFp === "unavailable" || currentFp !== record.diffFingerprint) {
        record.stale = true;
        record.staleReason = `Workspace diff changed after validation passed (validated ${record.diffFingerprint.slice(0, 12)}, current ${currentFp.slice(0, 12)}).`;
        record.invalidatedAt = this.now().toISOString();
        dirty = true;
      }
    }

    if (dirty || ledger) {
      const saved = this.persistRecord(taskId, record, ledger);
      if (
        dirty &&
        ledger &&
        (saved.outcome === "failed" ||
          saved.outcome === "timed_out" ||
          saved.outcome === "cancelled" ||
          saved.outcome === "unknown")
      ) {
        // Record failure-to-correction entry once per failed checkId.
        const alreadyPlanned = ledger.correctionAttempts?.some((a) => a.checkId === saved.checkId);
        if (!alreadyPlanned) {
          recordValidationFailureAndPlanCorrection(ledger, saved, { workspace });
        }
      }
      return saved;
    }
    return record;
  }

  private readRedactedLogChunk(
    logRef: string | undefined,
    fromOffset: number,
    maxBytes: number,
    terminal: boolean,
  ): { chunk: string; nextOffset: number; drained: boolean } {
    const offset = Number.isSafeInteger(fromOffset) ? Math.max(0, fromOffset) : 0;
    if (!logRef || !fs.existsSync(logRef)) return { chunk: "", nextOffset: offset, drained: true };
    // Redact the entire bounded log before slicing. The cursor addresses the UTF-8
    // bytes of that safe view, so secrets split across pages cannot be exposed.
    const bytes = this.safeLogBytes(logRef, terminal);
    let start = Math.min(offset, bytes.length);
    // An externally supplied cursor in the middle of a character advances to
    // the next character boundary. Returned cursors always land on boundaries.
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
    let end = Math.min(bytes.length, start + Math.max(1, Math.floor(maxBytes) || 1));
    while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    if (end === start && start < bytes.length) {
      end++;
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end++;
    }
    return { chunk: bytes.subarray(start, end).toString("utf8"), nextOffset: end, drained: end >= bytes.length };
  }

  private safeLogBytes(logRef: string, terminal: boolean): Buffer {
    if (fs.statSync(logRef).size > MAX_LOG_BYTES) return Buffer.from("[validation log exceeds storage limit]");
    let raw = fs.readFileSync(logRef).toString("utf8");
    if (!terminal) {
      raw = raw.slice(0, raw.lastIndexOf("\n") + 1);
      // Only an unfinished multiline construct can change the redaction of an
      // already complete line. Keep that suffix private until it is resolved.
      const tail = raw.trimEnd();
      const pending = [
        /Bearer$/i,
        /(?:authorization|password|passwd|secret|token|api[_-]?key|access_key)["']?$/i,
        /(?:authorization|password|passwd|secret|token|api[_-]?key|access_key)["']?\s*[:=]\s*["']?$/i,
        /(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:basic|bearer|token)$/i,
      ];
      let hold = tail.length;
      for (const pattern of pending) {
        const match = pattern.exec(tail);
        if (match) hold = Math.min(hold, match.index);
      }
      const pem = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----|-----END (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g;
      let open = -1;
      for (const match of raw.matchAll(pem)) {
        if (match[0].startsWith("-----BEGIN")) open = match.index!;
        else open = -1;
      }
      if (open >= 0) hold = Math.min(hold, open);
      if (hold < tail.length) raw = raw.slice(0, raw.lastIndexOf("\n", hold) + 1);
    }
    raw = raw.replace(/-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----|$)/g,
      "[REDACTED_PRIVATE_KEY]");
    return Buffer.from(safeTerminal(redactDiagnosticForOutput(raw)), "utf8");
  }

  private readRedactedLogTail(logRef: string | undefined, maxBytes = 8192): string {
    if (!logRef || !fs.existsSync(logRef)) return "";
    try {
      const bytes = this.safeLogBytes(logRef, true);
      let start = Math.max(0, bytes.length - maxBytes);
      while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
      return sanitizeDiagnosticText(bytes.subarray(start).toString("utf8"));
    } catch {
      return "";
    }
  }
}

/** Convenience helper to compute output SHA-256 consistently for non-detached validation records. */
export function hashValidationOutput(output: string): string {
  return createHash("sha256").update(output, "utf8").digest("hex");
}
