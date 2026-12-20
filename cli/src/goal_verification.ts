/*
 * Reference coding (XERJ, read-only inspiration; nothing copied):
 * - Terms: "command execution result stdout stderr exit_code test report counts parse", "command capture stdout stderr
 *   bytes sha256 truncated timeout". Corpora: opencode (MIT), anthropics-sandbox-runtime (Apache-2.0).
 * - opencode separates stdout and stderr in its process result; adopted the separate-stream requirement and rejected
 *   the merged-output envelope this repository's generic tool bridge already exposes.
 * - anthropics-sandbox-runtime's spawn result carries status null when no exit code was observed and keeps a
 *   spawn_failed/error classification; adopted "unknown exit is never zero" and a distinct setup/spawn failure.
 * - Structure follows cli/src/goal_check_evidence.ts (closed schema and qualification) and the Rust producer in
 *   core/src/runner.rs (StreamCapture/CommandStreams). No dependency or license was added.
 */
import { createHash, randomUUID } from "node:crypto";
import * as os from "node:os";
import {
  compareSerialPlan,
  qualifyCheck,
  validateGoalCheckEvidence,
  type CheckExpectation,
  type CheckKind,
  type FailureKind,
  type GoalCheckEvidence,
  type PlanItem,
  type PlanOutcome,
  type Qualification,
  type SerialPlanResult,
  type StreamEvidence,
} from "./goal_check_evidence.js";
import { isFilteredVerifierCommand } from "./tester.js";
import { redactSecrets } from "./ui.js";
import type { ExecutionResult } from "./types.js";

const EXCERPT_BYTES = 8192;
const MAX_CHECKS = 256;
const MAX_REQUIREMENT_IDS = 64;
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMAND_CONTROL_RE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;
const PATH_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const STREAM_ENDS = new Set(["eof", "read_error", "drain_timeout"]);

export interface GoalCheckDefinition {
  readonly id: string;
  readonly requirement: "required" | "advisory";
  readonly kind: CheckKind;
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly requirementIds: readonly string[];
  readonly definitionDigest: string;
  /** Optional trusted definition binding used to replay the canonical digest during qualification. */
  readonly authority?: "operator" | "approved-profile";
  readonly profileDigest?: string | null;
}

export interface GoalVerificationSnapshot {
  readonly repoId: string;
  readonly branch: string;
  readonly head: string;
  readonly tree: string;
  readonly materialHash: string;
  readonly candidateId: string;
  readonly scopeRevision: number;
  readonly worktreeRoot: string;
}

export interface GoalCheckTarget {
  readonly goalId: string;
  readonly sessionId: string;
  readonly attemptId: string;
  readonly turn: number;
  readonly ordinal: number;
  readonly planDigest: string;
  readonly policyDigest: string;
  readonly executor: string;
  readonly enforcement: "enforced" | "unenforced";
  readonly definitionBound: boolean;
  /** Defaults to the observed snapshot being unchanged and matching the admitted snapshot. */
  readonly deliverableBound?: boolean;
  readonly maxSkipped?: number;
  readonly expected: GoalVerificationSnapshot;
  readonly now?: () => number;
}

export interface GoalRunCommandRequest {
  readonly command: string;
  readonly cwd?: string;
  readonly timeout_secs: number;
  readonly capture_streams: true;
}

export interface GoalCheckExecutionOptions {
  readonly check: GoalCheckDefinition;
  readonly target: GoalCheckTarget;
  readonly observe: () => Promise<GoalVerificationSnapshot>;
  readonly runCommand: (request: GoalRunCommandRequest) => Promise<ExecutionResult>;
}

export type GoalAdapterFailure =
  | "TRANSPORT_FAILURE"
  | "POLICY_REFUSAL"
  | "SPAWN_ERROR"
  | "INVALID_RESULT"
  | "STREAMS_MISSING"
  | "INVALID_CAPTURE"
  | "MARKER_MISMATCH"
  | "INVALID_EVIDENCE";

export interface GoalCheckResult {
  readonly checkId: string;
  readonly ordinal: number;
  readonly outcome: PlanOutcome;
  readonly evidence: GoalCheckEvidence | null;
  readonly qualification: Qualification;
  readonly adapterFailure: GoalAdapterFailure | null;
}

export interface GoalVerificationPlanContext {
  readonly goalId: string;
  readonly sessionId: string;
  readonly attemptId: string;
  readonly turn: number;
  readonly planDigest: string;
  readonly policyDigest: string;
  readonly executor: string;
  readonly enforcement: "enforced" | "unenforced";
  readonly definitionBound: boolean;
  readonly deliverableBound?: boolean;
  readonly maxSkipped?: number;
  readonly expected: GoalVerificationSnapshot;
  readonly now?: () => number;
}

export interface GoalVerificationPlanOptions {
  readonly checks: readonly GoalCheckDefinition[];
  readonly context: GoalVerificationPlanContext;
  readonly observe: () => Promise<GoalVerificationSnapshot>;
  readonly runCommand: (request: GoalRunCommandRequest) => Promise<ExecutionResult>;
}

export interface GoalVerificationPlanEntry {
  readonly checkId: string;
  readonly ordinal: number;
  readonly requirement: "required" | "advisory";
  readonly outcome: PlanOutcome;
  readonly result: GoalCheckResult | null;
}

export interface GoalVerificationPlanResult {
  readonly entries: readonly GoalVerificationPlanEntry[];
  readonly items: readonly PlanItem[];
  readonly plan: SerialPlanResult;
  readonly commandCalls: number;
}

// ------------------------------------------------------------------ runner contract

interface RawStreamCapture {
  readonly byte_count: number;
  readonly sha256: string;
  readonly end: "eof" | "read_error" | "drain_timeout";
  readonly capture_truncated: boolean;
  readonly omitted_bytes: number;
  readonly marker_offset: number | null;
  readonly decode_error: boolean;
}

interface RawRunCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exit_code: number | null;
  readonly signal: number | null;
  readonly duration_ms: number;
  readonly timed_out: boolean;
  readonly cancelled: boolean;
  readonly streams: {
    readonly stdout: RawStreamCapture;
    readonly stderr: RawStreamCapture;
    readonly clamp_notice?: string | null;
  };
}

interface ReportCounts {
  readonly executed: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

interface ReportRegion {
  readonly stream: "stdout" | "stderr";
  readonly text: string;
  readonly gapped: boolean;
}

interface ExtractedStream {
  readonly evidence: StreamEvidence;
  /** Contiguous regions only: never splice across an omitted middle or across stdout/stderr. */
  readonly parseRegions: readonly ReportRegion[];
}

class MarkerMismatch extends Error {}
class CaptureMismatch extends Error {}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const isText = (value: unknown): value is string => typeof value === "string" && !COMMAND_CONTROL_RE.test(value);

function validCapture(raw: unknown): RawStreamCapture | null {
  if (!plainObject(raw)) return null;
  const byteCount = raw["byte_count"];
  const sha256 = raw["sha256"];
  const end = raw["end"];
  const captureTruncated = raw["capture_truncated"];
  const omitted = raw["omitted_bytes"];
  const markerOffset = raw["marker_offset"];
  const decodeError = raw["decode_error"];
  if (!isCount(byteCount) || typeof sha256 !== "string" || !SHA256_RE.test(sha256)) return null;
  if (typeof end !== "string" || !STREAM_ENDS.has(end)) return null;
  if (typeof captureTruncated !== "boolean" || captureTruncated !== (end !== "eof")) return null;
  if (!isCount(omitted) || omitted > byteCount) return null;
  if (markerOffset !== null && !isCount(markerOffset)) return null;
  if ((omitted > 0) !== (markerOffset !== null)) return null;
  if (typeof decodeError !== "boolean") return null;
  if ((byteCount === 0) !== (sha256 === EMPTY_SHA256)) return null;
  return {
    byte_count: byteCount,
    sha256,
    end: end as RawStreamCapture["end"],
    capture_truncated: captureTruncated,
    omitted_bytes: omitted,
    marker_offset: markerOffset,
    decode_error: decodeError,
  };
}

function decodeExecution(result: unknown): RawRunCommandResult | GoalAdapterFailure {
  if (!plainObject(result)) return "INVALID_RESULT";
  if (result["success"] !== true) {
    if (result["denialReason"] !== undefined || result["sandboxDenial"] !== undefined) return "POLICY_REFUSAL";
    const error = typeof result["error"] === "string" ? result["error"] : "";
    if (/Failed to execute|failed to spawn|spawn(?:ing)? (?:failed|error)|ENOENT/i.test(error)) return "SPAWN_ERROR";
    return "TRANSPORT_FAILURE";
  }
  if (result["outcomeUnknown"] === true) return "TRANSPORT_FAILURE";
  if (typeof result["output"] !== "string") return "INVALID_RESULT";
  // The bridge clamps an over-policy timeout and prepends this notice outside the runner's JSON.
  const rawOutput = result["output"].replace(/^\[Notice: timeout_secs clamped from \d+ to \d+ \([A-Z0-9_]+\)\]\n/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return "INVALID_RESULT";
  }
  if (!plainObject(parsed)) return "INVALID_RESULT";
  const stdout = parsed["stdout"];
  const stderr = parsed["stderr"];
  const exitCode = parsed["exit_code"];
  const signalRaw = parsed["signal"];
  const duration = parsed["duration_ms"];
  const timedOutRaw = parsed["timed_out"];
  const cancelledRaw = parsed["cancelled"];
  if (typeof stdout !== "string" || typeof stderr !== "string") return "INVALID_RESULT";
  if (exitCode !== null && !(typeof exitCode === "number" && Number.isSafeInteger(exitCode))) return "INVALID_RESULT";
  if (signalRaw !== undefined && signalRaw !== null && !(isCount(signalRaw) && signalRaw > 0)) return "INVALID_RESULT";
  if (!isCount(duration)) return "INVALID_RESULT";
  if (timedOutRaw !== undefined && typeof timedOutRaw !== "boolean") return "INVALID_RESULT";
  if (cancelledRaw !== undefined && typeof cancelledRaw !== "boolean") return "INVALID_RESULT";
  const streams = parsed["streams"];
  if (streams === undefined || streams === null) return "STREAMS_MISSING";
  if (!plainObject(streams)) return "INVALID_CAPTURE";
  const stdoutCapture = validCapture(streams["stdout"]);
  const stderrCapture = validCapture(streams["stderr"]);
  if (!stdoutCapture || !stderrCapture) return "INVALID_CAPTURE";
  const notice = streams["clamp_notice"];
  if (notice !== undefined && notice !== null && typeof notice !== "string") return "INVALID_CAPTURE";
  return {
    stdout,
    stderr,
    exit_code: exitCode as number | null,
    signal: (signalRaw ?? null) as number | null,
    duration_ms: duration,
    timed_out: timedOutRaw === true || result["timedOut"] === true,
    cancelled: cancelledRaw === true || result["cancelled"] === true,
    streams: {
      stdout: stdoutCapture,
      stderr: stderrCapture,
      ...(typeof notice === "string" ? { clamp_notice: notice } : {}),
    },
  };
}

// ------------------------------------------------------------------ UTF-8 and stream excerpts

function utf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function utf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

const markerText = (omitted: number): string => `\n\n... [TRUNCATED ${omitted} BYTES] ...\n\n`;

function verifyCaptureText(display: string, capture: RawStreamCapture): void {
  // With complete EOF capture and no display gap or replacement decoding, the producer's count and digest must
  // describe exactly these bytes. Rejects a count/digest computed from a display excerpt or another stream.
  if (capture.end !== "eof" || capture.omitted_bytes !== 0 || capture.decode_error || capture.capture_truncated) return;
  const bytes = Buffer.from(display, "utf8");
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== capture.byte_count || digest !== capture.sha256) {
    throw new CaptureMismatch("complete stream count or digest does not match the captured bytes");
  }
}

function extractStream(
  stream: "stdout" | "stderr",
  display: string,
  capture: RawStreamCapture,
  clampNotice?: string | null,
): ExtractedStream {
  verifyCaptureText(display, capture);
  let rawHead: string;
  let rawTail: string;
  let parseRegions: ReportRegion[];
  if (capture.omitted_bytes > 0) {
    const bytes = Buffer.from(display, "utf8");
    const offset = capture.marker_offset!;
    const marker = Buffer.from(markerText(capture.omitted_bytes), "utf8");
    if (offset + marker.length > bytes.length || !bytes.subarray(offset, offset + marker.length).equals(marker)) {
      throw new MarkerMismatch("stream truncation marker does not match the reported marker offset and omitted byte count");
    }
    rawHead = bytes.subarray(0, offset).toString("utf8");
    rawTail = bytes.subarray(offset + marker.length).toString("utf8");
    if (clampNotice && rawHead.startsWith(clampNotice)) rawHead = rawHead.slice(clampNotice.length);
    // Never splice the two regions: a report block split by the gap must not become complete evidence.
    parseRegions = [
      { stream, text: rawHead, gapped: true },
      { stream, text: rawTail, gapped: true },
    ];
  } else {
    rawHead = display;
    rawTail = "";
    if (clampNotice && rawHead.startsWith(clampNotice)) rawHead = rawHead.slice(clampNotice.length);
    parseRegions = [{ stream, text: rawHead, gapped: false }];
  }

  let redactedHead: string;
  let redactedTail: string;
  if (capture.omitted_bytes > 0) {
    redactedHead = utf8Head(redactSecrets(rawHead), EXCERPT_BYTES);
    redactedTail = utf8Tail(redactSecrets(rawTail), EXCERPT_BYTES);
  } else {
    // Redact the whole contiguous stream before splitting: otherwise a secret crossing the excerpt boundary
    // survives as fragments in both head and tail.
    const redactedFull = redactSecrets(rawHead);
    const fullBytes = Buffer.byteLength(redactedFull, "utf8");
    if (fullBytes <= EXCERPT_BYTES) {
      redactedHead = redactedFull;
      redactedTail = "";
    } else {
      redactedHead = utf8Head(redactedFull, EXCERPT_BYTES);
      const tailBudget = Math.max(0, Math.min(EXCERPT_BYTES, fullBytes - Buffer.byteLength(redactedHead, "utf8")));
      redactedTail = tailBudget > 0 ? utf8Tail(redactedFull, tailBudget) : "";
    }
  }
  // Redaction can change excerpt byte length. The schema's gap is the raw byte count minus the persisted excerpt
  // bytes, so a shortened redaction shows as a gap and a clipped expansion still marks the excerpt truncated.
  const budget = capture.byte_count;
  let clipped = false;
  let headBytes = Buffer.byteLength(redactedHead, "utf8");
  if (headBytes > budget) {
    redactedHead = utf8Head(redactedHead, budget);
    headBytes = Buffer.byteLength(redactedHead, "utf8");
    clipped = true;
  }
  const maxTail = Math.max(0, budget - headBytes);
  let tailBytes = Buffer.byteLength(redactedTail, "utf8");
  if (tailBytes > maxTail) {
    redactedTail = maxTail > 0 ? utf8Tail(redactedTail, maxTail) : "";
    tailBytes = Buffer.byteLength(redactedTail, "utf8");
    clipped = true;
  }
  const used = headBytes + tailBytes;
  const truncated = used < budget || clipped;
  const evidence: StreamEvidence = {
    byteCount: budget,
    sha256: capture.sha256,
    redactedHead,
    redactedTail,
    truncated,
    captureTruncated: capture.capture_truncated,
    decodeError: capture.decode_error,
    gapBytes: budget - used,
  };
  return { evidence, parseRegions };
}

// ------------------------------------------------------------------ report parsing

function parseNodeBlocks(text: string, prefix: string): ReportCounts | null {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(?:^|\\n)[ \\t]*${escaped} tests (\\d+)\\r?\\n` +
      `${escaped} suites \\d+\\r?\\n` +
      `${escaped} pass (\\d+)\\r?\\n` +
      `${escaped} fail (\\d+)\\r?\\n` +
      `${escaped} cancelled (\\d+)\\r?\\n` +
      `${escaped} skipped (\\d+)\\r?\\n` +
      `${escaped} todo (\\d+)(?:\\r?\\n${escaped} duration_ms [\\d.]+)?(?=\\r?\\n|$)`,
    "g",
  );
  let found = false;
  let executed = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const match of text.matchAll(pattern)) {
    found = true;
    const tests = Number(match[1]);
    const pass = Number(match[2]);
    const fail = Number(match[3]);
    const cancelled = Number(match[4]);
    const skip = Number(match[5]);
    const todo = Number(match[6]);
    if (tests !== pass + fail + cancelled + skip + todo) return null;
    executed += tests;
    passed += pass;
    failed += fail + cancelled;
    skipped += skip + todo;
  }
  return found ? { executed, passed, failed, skipped } : null;
}

interface ParsedReport {
  readonly counts: ReportCounts;
  readonly node: boolean;
}

/**
 * Node's reporter counts a file with no matching tests as one passing "test" wrapper. The detector extends
 * cli/src/tester.ts's hasExecutedTests shape to file paths containing whitespace. Wrapper passes are not
 * executed tests and must not mint proof.
 */
function nodeFileWrappers(text: string): number {
  let wrappers = 0;
  for (const line of text.split(/\r?\n/)) {
    if (/^(?:✔\s+|ok \d+ - )(.+\.(?:[cm]?[jt]sx?))(?: \([\d.]+ms\))?$/.test(line)) wrappers++;
  }
  return wrappers;
}

function parsedReport(counts: ReportCounts | null, node = false): ParsedReport | null {
  return counts ? { counts, node } : null;
}

function combineCounts(parts: Array<{ passed: number; failed: number; skipped: number }>): ReportCounts | null {
  if (!parts.length) return null;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const part of parts) {
    if (!isCount(part.passed) || !isCount(part.failed) || !isCount(part.skipped)) return null;
    passed += part.passed;
    failed += part.failed;
    skipped += part.skipped;
  }
  const executed = passed + failed + skipped;
  return isCount(executed) ? { executed, passed, failed, skipped } : null;
}

/** Counts only complete runner summary lines. A marker-cut or prose summary is not evidence. */
function parseTestReport(text: string): ParsedReport | null {
  if (!text) return null;
  const nodeSpec = parseNodeBlocks(text, "ℹ");
  if (nodeSpec) return parsedReport(nodeSpec, true);
  const nodeTap = parseNodeBlocks(text, "#");
  if (nodeTap) return parsedReport(nodeTap, true);

  const cargo: Array<{ passed: number; failed: number; skipped: number }> = [];
  for (const match of text.matchAll(
    /(?:^|\n)[ \t]*test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; \d+ measured; \d+ filtered out(?:; [^\r\n]*)?(?=\r?\n|$)/g,
  )) {
    cargo.push({ passed: Number(match[1]), failed: Number(match[2]), skipped: Number(match[3]) });
  }
  if (cargo.length) return parsedReport(combineCounts(cargo));

  const jest: Array<{ passed: number; failed: number; skipped: number }> = [];
  for (const match of text.matchAll(/(?:^|\n)[ \t]*Tests:\s+([^\r\n]+)/g)) {
    const line = match[1]!;
    const totalMatch = line.match(/(\d+)\s+total\b/);
    if (!totalMatch) continue;
    const count = (label: string): number => {
      const hit = line.match(new RegExp(`(\\d+)\\s+${label}\\b`));
      return hit ? Number(hit[1]) : 0;
    };
    const passed = count("passed");
    const failed = count("failed");
    const skipped = count("skipped") + count("todo");
    if (passed + failed + skipped !== Number(totalMatch[1])) return null;
    jest.push({ passed, failed, skipped });
  }
  if (jest.length) return parsedReport(combineCounts(jest));

  const vitest: Array<{ passed: number; failed: number; skipped: number }> = [];
  for (const match of vitestSummaryLines(text)) {
    if (!/\b(?:passed|failed|skipped|todo)\b/.test(match[1]!)) continue;
    const counts = { passed: 0, failed: 0, skipped: 0 };
    let recognized = false;
    for (const token of match[1]!.matchAll(/(\d+)\s+(passed|failed|skipped|todo)/g)) {
      recognized = true;
      const n = Number(token[1]);
      if (token[2] === "passed") counts.passed += n;
      else if (token[2] === "failed") counts.failed += n;
      else counts.skipped += n;
    }
    if (!recognized) continue;
    if (counts.passed + counts.failed + counts.skipped !== Number(match[2])) return null;
    vitest.push(counts);
  }
  if (vitest.length) return parsedReport(combineCounts(vitest));

  const pytest: Array<{ passed: number; failed: number; skipped: number }> = [];
  const pytestLine = /^[ \t]*(?:=+ )?(\d+ (?:passed|failed|skipped|deselected|xfailed|xpassed|errors?|warnings?)(?:, \d+ (?:passed|failed|skipped|deselected|xfailed|xpassed|errors?|warnings?))*?) in \d+(?:\.\d+)?s(?: \([\d:]+\))?(?: =+)?[ \t]*$/gm;
  for (const match of text.matchAll(pytestLine)) {
    const summary = match[1]!;
    if (!/\b(?:passed|failed|skipped|deselected|xfailed|xpassed|errors?)\b/.test(summary)) continue;
    const counts = { passed: 0, failed: 0, skipped: 0 };
    for (const token of summary.matchAll(/(\d+) (passed|failed|skipped|deselected|xfailed|xpassed|errors?|warnings?)/g)) {
      const n = Number(token[1]);
      const kind = token[2];
      if (kind === "passed" || kind === "xpassed") counts.passed += n;
      else if (kind === "failed" || kind === "error" || kind === "errors") counts.failed += n;
      else if (kind === "skipped" || kind === "deselected" || kind === "xfailed") counts.skipped += n;
    }
    pytest.push(counts);
  }
  if (pytest.length) return parsedReport(combineCounts(pytest));

  const unittest: Array<{ passed: number; failed: number; skipped: number }> = [];
  const unittestLine = /^Ran (\d+) tests? in [\d.]+s\r?\n(?:\r?\n)*(OK|FAILED)(?: \(([^)\r\n]*)\))?$/gm;
  for (const match of text.matchAll(unittestLine)) {
    const total = Number(match[1]);
    const detail = match[3] ?? "";
    const failures = Number(detail.match(/\bfailures=(\d+)/)?.[1] ?? 0);
    const errors = Number(detail.match(/\berrors=(\d+)/)?.[1] ?? 0);
    const skipped = Number(detail.match(/\bskipped=(\d+)/)?.[1] ?? 0);
    const failed = failures + errors;
    const passed = total - failed - skipped;
    if (passed < 0) return null;
    unittest.push({ passed, failed, skipped });
  }
  if (unittest.length) return parsedReport(combineCounts(unittest));

  const mochaPassed = [...text.matchAll(/^[ \t]*(\d+)\s+passing(?: \([^)\r\n]+\))?[ \t]*$/gm)].reduce((sum, m) => sum + Number(m[1]), 0);
  const mochaFailed = [...text.matchAll(/^[ \t]*(\d+)\s+failing(?: \([^)\r\n]+\))?[ \t]*$/gm)].reduce((sum, m) => sum + Number(m[1]), 0);
  const mochaPending = [...text.matchAll(/^[ \t]*(\d+)\s+pending(?: \([^)\r\n]+\))?[ \t]*$/gm)].reduce((sum, m) => sum + Number(m[1]), 0);
  if (mochaPassed || mochaFailed || mochaPending) {
    return parsedReport(combineCounts([{ passed: mochaPassed, failed: mochaFailed, skipped: mochaPending }]));
  }

  const go: Array<{ passed: number; failed: number; skipped: number }> = [];
  for (const match of text.matchAll(/^[ \t]*--- (PASS|FAIL|SKIP): /gm)) {
    go.push({
      passed: match[1] === "PASS" ? 1 : 0,
      failed: match[1] === "FAIL" ? 1 : 0,
      skipped: match[1] === "SKIP" ? 1 : 0,
    });
  }
  if (go.length) return parsedReport(combineCounts(go));
  return null;
}

/**
 * Counts from contiguous regions only; stdout and stderr and the two sides of a display gap stay separate.
 * Node wrapper passes are subtracted across every available region of their stream, and a Node report in a
 * stream with a display gap fails closed because wrappers hidden in the omitted middle cannot be counted.
 */
function parseTestReportRegions(regions: readonly ReportRegion[]): ReportCounts | null {
  let node = { executed: 0, passed: 0, failed: 0, skipped: 0 };
  let other = { executed: 0, passed: 0, failed: 0, skipped: 0 };
  let nodeFound = false;
  let otherFound = false;
  for (const region of regions) {
    const parsed = parseTestReport(region.text);
    if (!parsed) continue;
    const target = parsed.node ? node : other;
    if (parsed.node) {
      if (regions.some((candidate) => candidate.stream === region.stream && candidate.gapped)) return null;
      nodeFound = true;
    } else {
      otherFound = true;
    }
    target.executed += parsed.counts.executed;
    target.passed += parsed.counts.passed;
    target.failed += parsed.counts.failed;
    target.skipped += parsed.counts.skipped;
  }
  if (!nodeFound && !otherFound) return null;
  if (nodeFound) {
    const wrappers = regions.reduce((sum, region) => sum + nodeFileWrappers(region.text), 0);
    if (node.passed < wrappers || node.executed < wrappers) return null;
    node = { ...node, executed: node.executed - wrappers, passed: node.passed - wrappers };
  }
  const totals = otherFound ? {
    executed: node.executed + other.executed,
    passed: node.passed + other.passed,
    failed: node.failed + other.failed,
    skipped: node.skipped + other.skipped,
  } : node;
  return isCount(totals.executed) && isCount(totals.passed) && isCount(totals.failed) && isCount(totals.skipped)
    ? totals
    : null;
}

// ------------------------------------------------------------------ evidence construction

let signalNames: Map<number, string> | undefined;
function signalName(number: number): string {
  if (!signalNames) {
    signalNames = new Map();
    for (const [name, value] of Object.entries(os.constants.signals)) {
      if (typeof value === "number" && !signalNames.has(value)) signalNames.set(value, name);
    }
  }
  return signalNames.get(number) ?? `SIG${number}`;
}

function utcTimestamp(ms: number): string | undefined {
  if (!Number.isFinite(ms)) return undefined;
  try {
    const iso = new Date(ms).toISOString();
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(iso) ? iso : undefined;
  } catch {
    return undefined;
  }
}

function normalizedAbsolute(pathText: string): boolean {
  if (pathText.length > 4096 || !pathText.startsWith("/") || pathText.includes("\\") || PATH_CONTROL_RE.test(pathText)) return false;
  return pathText === "/" || pathText.slice(1).split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function insideWorktree(cwd: string, root: string): boolean {
  return cwd === root || root === "/" || cwd.startsWith(`${root}/`);
}

function relativeCheckPath(value: unknown): value is string {
  if (value === ".") return true;
  if (typeof value !== "string" || value.length > 512 || /[\\:]/.test(value) || PATH_CONTROL_RE.test(value)) return false;
  return value.split("/").every((part) => part.length > 0 && part !== "." && part !== ".." && part !== ".git" && part !== ".nexus");
}

function validateChecks(checks: readonly GoalCheckDefinition[], requireRequired = true): void {
  if (!Array.isArray(checks) || checks.length < 1 || checks.length > MAX_CHECKS) {
    throw new Error(`goal verification plan must contain 1-${MAX_CHECKS} checks`);
  }
  const ids = new Set<string>();
  let required = 0;
  for (const [index, check] of checks.entries()) {
    if (!plainObject(check)) throw new Error(`goal verification check ${index} must be an object`);
    if (typeof check.id !== "string" || !ID_RE.test(check.id)) throw new Error(`goal verification check ${index} has an invalid check id`);
    if (ids.has(check.id)) throw new Error(`goal verification plan has a duplicate check id '${check.id}'`);
    ids.add(check.id);
    if (check.requirement !== "required" && check.requirement !== "advisory") {
      throw new Error(`goal verification check ${check.id} has an invalid requirement`);
    }
    if (check.requirement === "required") required++;
    if (check.kind !== "test" && check.kind !== "build" && check.kind !== "lint") {
      throw new Error(`goal verification check ${check.id} has an invalid kind`);
    }
    if (
      typeof check.command !== "string"
      || !check.command.trim()
      || Buffer.byteLength(check.command, "utf8") > 4096
      || COMMAND_CONTROL_RE.test(check.command)
    ) {
      throw new Error(`goal verification check ${check.id} needs a bounded single-line command`);
    }
    if (check.authority !== undefined) {
      if (check.authority !== "operator" && check.authority !== "approved-profile") {
        throw new Error(`goal verification check ${check.id} has an invalid authority`);
      }
      if (check.authority === "approved-profile" && (typeof check.profileDigest !== "string" || !SHA256_RE.test(check.profileDigest))) {
        throw new Error(`goal verification check ${check.id} needs a profileDigest`);
      }
      if (check.authority === "operator" && check.profileDigest !== undefined && check.profileDigest !== null) {
        throw new Error(`goal verification check ${check.id} cannot carry a profileDigest`);
      }
    }
    if (!relativeCheckPath(check.cwd)) throw new Error(`goal verification check ${check.id} has an unsafe or invalid cwd`);
    if (!isCount(check.timeoutMs) || check.timeoutMs < 1 || check.timeoutMs > 3_600_000) {
      throw new Error(`goal verification check ${check.id} needs a timeoutMs from 1 to 3600000`);
    }
    if (!Array.isArray(check.requirementIds) || check.requirementIds.length < 1 || check.requirementIds.length > MAX_REQUIREMENT_IDS) {
      throw new Error(`goal verification check ${check.id} needs 1-${MAX_REQUIREMENT_IDS} requirementIds`);
    }
    const requirementIds = new Set<string>();
    for (const id of check.requirementIds) {
      if (typeof id !== "string" || !ID_RE.test(id) || requirementIds.has(id)) {
        throw new Error(`goal verification check ${check.id} has invalid or duplicate requirementIds`);
      }
      requirementIds.add(id);
    }
    if (typeof check.definitionDigest !== "string" || !SHA256_RE.test(check.definitionDigest)) {
      throw new Error(`goal verification check ${check.id} has an invalid definitionDigest`);
    }
  }
  if (requireRequired && required === 0) throw new Error("goal verification plan must contain at least one required check");
}

function resolveCwd(check: GoalCheckDefinition, target: GoalCheckTarget): string {
  const root = target.expected.worktreeRoot;
  if (!normalizedAbsolute(root)) throw new Error(`goal verification worktreeRoot is not an absolute normalized path`);
  const cwd = check.cwd === "." ? root : root === "/" ? `/${check.cwd}` : `${root}/${check.cwd}`;
  if (!normalizedAbsolute(cwd) || !insideWorktree(cwd, root)) throw new Error(`goal verification check cwd escapes the worktree`);
  return cwd;
}

function expectationFor(check: GoalCheckDefinition, target: GoalCheckTarget): CheckExpectation {
  const expected = target.expected;
  const cwd = resolveCwd(check, target);
  const display = utf8Head(redactSecrets(check.command), 4096);
  const definition = check.authority === undefined
    ? undefined
    : {
        id: check.id,
        kind: check.kind,
        command: check.command,
        cwd: check.cwd,
        requirement: check.requirement,
        requirementIds: [...check.requirementIds],
        timeoutMs: check.timeoutMs,
        authority: check.authority,
        profileDigest: check.profileDigest ?? null,
      };
  return {
    kind: check.kind,
    definitionDigest: check.definitionDigest,
    currentTreeHash: expected.tree,
    currentMaterialHash: expected.materialHash,
    candidateId: expected.candidateId,
    requirementIds: [...check.requirementIds],
    scopeRevision: expected.scopeRevision,
    goalId: target.goalId,
    attemptId: target.attemptId,
    planDigest: target.planDigest,
    policyDigest: target.policyDigest,
    repoId: expected.repoId,
    head: expected.head,
    worktreeRoot: expected.worktreeRoot,
    maxSkipped: target.maxSkipped ?? 0,
    checkId: check.id,
    cwd,
    display,
    branch: expected.branch,
    sessionId: target.sessionId,
    turn: target.turn,
    ...(definition ? { definition } : {}),
  };
}

function sameSnapshot(left: GoalVerificationSnapshot, right: GoalVerificationSnapshot): boolean {
  return left.repoId === right.repoId
    && left.branch === right.branch
    && left.head === right.head
    && left.tree === right.tree
    && left.materialHash === right.materialHash
    && left.candidateId === right.candidateId
    && left.scopeRevision === right.scopeRevision
    && left.worktreeRoot === right.worktreeRoot;
}

function noEvidenceResult(check: GoalCheckDefinition, target: GoalCheckTarget, failure: GoalAdapterFailure): GoalCheckResult {
  return {
    checkId: check.id,
    ordinal: target.ordinal,
    outcome: "INCOMPLETE",
    evidence: null,
    qualification: qualifyCheck(null, expectationFor(check, target)),
    adapterFailure: failure,
  };
}

function verdictFor(
  check: GoalCheckDefinition,
  raw: RawRunCommandResult,
  counts: ReportCounts | null,
): { status: "PASSED" | "FAILED" | "INCOMPLETE"; failureKind: FailureKind | null; filtering: boolean | null } {
  const incompleteCapture = raw.streams.stdout.end !== "eof" || raw.streams.stderr.end !== "eof";
  const decodeError = raw.streams.stdout.decode_error || raw.streams.stderr.decode_error;
  const filtered = check.kind === "test" ? isFilteredVerifierCommand(check.command) : null;
  let status: "PASSED" | "FAILED" | "INCOMPLETE";
  let failureKind: FailureKind | null;
  if (raw.cancelled) {
    status = "FAILED";
    failureKind = "CANCELLED";
  } else if (raw.timed_out) {
    status = "FAILED";
    failureKind = "TIMEOUT";
  } else if (raw.signal !== null) {
    status = "FAILED";
    failureKind = "SIGNAL";
  } else if (raw.exit_code === null) {
    status = "FAILED";
    failureKind = "UNKNOWN_EXIT";
  } else if (raw.exit_code !== 0) {
    status = "FAILED";
    failureKind = "PRODUCT_FAILURE";
  } else if (incompleteCapture || decodeError) {
    status = "INCOMPLETE";
    failureKind = "EVIDENCE_INCOMPLETE";
  } else if (check.kind === "test") {
    if (!counts || counts.executed === 0) {
      status = "INCOMPLETE";
      failureKind = "EVIDENCE_INCOMPLETE";
    } else if (counts.failed > 0) {
      status = "FAILED";
      failureKind = "PRODUCT_FAILURE";
    } else {
      // Process success stays visible; qualification rejects unbound checks separately.
      status = "PASSED";
      failureKind = null;
    }
  } else {
    status = "PASSED";
    failureKind = null;
  }
  if ((status === "PASSED") !== (failureKind === null)) {
    throw new Error("goal verification verdict status and failure kind disagree");
  }
  return { status, failureKind, filtering: filtered };
}

function reproducibleProductFailure(evidence: GoalCheckEvidence, target: GoalCheckTarget): boolean {
  return evidence.verdict.status === "FAILED"
    && evidence.verdict.failureKind === "PRODUCT_FAILURE"
    && evidence.process.cleanup === "complete"
    && !evidence.streams.stdout.captureTruncated
    && !evidence.streams.stderr.captureTruncated
    && !evidence.streams.stdout.decodeError
    && !evidence.streams.stderr.decodeError
    && evidence.verdict.definitionBound
    && evidence.verdict.deliverableBound
    && evidence.candidate.treeBefore === evidence.candidate.treeAfter
    && evidence.candidate.materialHashBefore === evidence.candidate.materialHashAfter
    && evidence.candidate.treeAfter === target.expected.tree
    && evidence.candidate.materialHashAfter === target.expected.materialHash
    && evidence.candidate.head === target.expected.head
    && evidence.candidate.repoId === target.expected.repoId
    && evidence.candidate.candidateId === target.expected.candidateId
    && evidence.candidate.scopeRevision === target.expected.scopeRevision;
}

async function executeValidated(
  check: GoalCheckDefinition,
  target: GoalCheckTarget,
  observe: () => Promise<GoalVerificationSnapshot>,
  runCommand: (request: GoalRunCommandRequest) => Promise<ExecutionResult>,
): Promise<GoalCheckResult> {
  const cwd = resolveCwd(check, target);
  const display = utf8Head(redactSecrets(check.command), 4096);
  const before = await observe();
  const request: GoalRunCommandRequest = {
    command: check.command,
    ...(check.cwd === "." ? {} : { cwd: check.cwd }),
    timeout_secs: Math.max(1, Math.ceil(check.timeoutMs / 1000)),
    capture_streams: true,
  };
  let result: ExecutionResult;
  try {
    result = await runCommand(request);
  } catch {
    return noEvidenceResult(check, target, "TRANSPORT_FAILURE");
  }
  const endMs = (target.now ?? Date.now)();
  const after = await observe();

  const decoded = decodeExecution(result);
  if (typeof decoded === "string") return noEvidenceResult(check, target, decoded);
  const raw = decoded;

  let stdoutExtracted: ExtractedStream;
  let stderrExtracted: ExtractedStream;
  try {
    stdoutExtracted = extractStream("stdout", raw.stdout, raw.streams.stdout, raw.streams.clamp_notice);
    stderrExtracted = extractStream("stderr", raw.stderr, raw.streams.stderr, raw.streams.clamp_notice);
  } catch (error) {
    if (error instanceof MarkerMismatch) return noEvidenceResult(check, target, "MARKER_MISMATCH");
    if (error instanceof CaptureMismatch) return noEvidenceResult(check, target, "INVALID_CAPTURE");
    throw error;
  }

  const captureIncomplete = raw.streams.stdout.end !== "eof" || raw.streams.stderr.end !== "eof";
  const counts = check.kind === "test" && !captureIncomplete
    ? parseTestReportRegions([...stdoutExtracted.parseRegions, ...stderrExtracted.parseRegions])
    : null;
  const definitionBound = target.definitionBound === true;
  const deliverableBound = (target.deliverableBound ?? true)
    && sameSnapshot(before, after)
    && sameSnapshot(after, target.expected);
  const verdict = verdictFor(check, raw, counts);
  const mappedSignal = raw.signal === null ? null : signalName(raw.signal);
  const cleanup = raw.timed_out || raw.cancelled || (raw.exit_code === null && mappedSignal === null) ? "incomplete" : "complete";
  const startUtc = utcTimestamp(endMs - raw.duration_ms);
  const endUtc = utcTimestamp(endMs);
  if (startUtc === undefined || endUtc === undefined) return noEvidenceResult(check, target, "INVALID_RESULT");
  const evidenceInput: GoalCheckEvidence = {
    identity: {
      schema: 1,
      goalId: target.goalId,
      sessionId: target.sessionId,
      attemptId: target.attemptId,
      turn: target.turn,
      ordinal: target.ordinal,
      checkId: check.id,
      requirementIds: [...check.requirementIds],
      planDigest: target.planDigest,
      definitionDigest: check.definitionDigest,
      display,
      cwd,
      executor: target.executor,
      policyDigest: target.policyDigest,
    },
    candidate: {
      repoId: after.repoId,
      branch: after.branch,
      head: after.head,
      treeBefore: before.tree,
      treeAfter: after.tree,
      materialHashBefore: before.materialHash,
      materialHashAfter: after.materialHash,
      candidateId: after.candidateId,
      scopeRevision: after.scopeRevision,
    },
    process: {
      intentId: `intent-${randomUUID()}`,
      startUtc,
      endUtc,
      monotonicMs: raw.duration_ms,
      exitCode: raw.exit_code,
      signal: mappedSignal,
      timedOut: raw.timed_out,
      cancelled: raw.cancelled,
      spawnError: null,
      enforcement: target.enforcement,
      cleanup,
    },
    streams: { stdout: stdoutExtracted.evidence, stderr: stderrExtracted.evidence },
    verdict: {
      status: verdict.status,
      failureKind: verdict.failureKind,
      executed: counts?.executed ?? null,
      passed: counts?.passed ?? null,
      failed: counts?.failed ?? null,
      skipped: counts?.skipped ?? null,
      filtering: verdict.filtering,
      definitionBound,
      deliverableBound,
      diagnosticSignature: null,
    },
  };
  const validated = validateGoalCheckEvidence(evidenceInput);
  if (!validated.ok) return noEvidenceResult(check, target, "INVALID_EVIDENCE");
  const evidence = validated.evidence;
  const qualification = qualifyCheck(evidence, expectationFor(check, target));
  const outcome: PlanOutcome = qualification.qualified
    ? "PASSED"
    : reproducibleProductFailure(evidence, target) ? "FAILED" : "INCOMPLETE";
  return { checkId: check.id, ordinal: target.ordinal, outcome, evidence, qualification, adapterFailure: null };
}

/** A real Vitest summary line is short; a longer line is never one, and is not scanned. */
const MAX_SUMMARY_LINE_CHARS = 1024;

/**
 * The `Tests  <counts> (<total>)` lines of a Vitest report as [line, counts, total]. Linear in the input: one pass over
 * the lines, no backtracking pattern, so output that is hostile (very long whitespace runs) costs time proportional to
 * its size only.
 */
function vitestSummaryLines(text: string): Array<[string, string, string]> {
  const found: Array<[string, string, string]> = [];
  for (const raw of text.split("\n")) {
    if (raw.length > MAX_SUMMARY_LINE_CHARS) continue;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const trimmed = line.trim();
    if (!trimmed.startsWith("Tests") || !/^[ \t]/.test(trimmed.slice(5)) || !trimmed.endsWith(")")) continue;
    const open = trimmed.lastIndexOf("(");
    if (open < 6) continue;
    const total = trimmed.slice(open + 1, -1);
    if (!/^\d+$/.test(total)) continue;
    const counts = trimmed.slice(5, open).trim();
    if (counts === "") continue;
    found.push([line, counts, total]);
  }
  return found;
}

export async function executeGoalCheck(options: GoalCheckExecutionOptions): Promise<GoalCheckResult> {
  validateChecks([options.check], false);
  return executeValidated(options.check, options.target, options.observe, options.runCommand);
}

export async function runGoalVerificationPlan(options: GoalVerificationPlanOptions): Promise<GoalVerificationPlanResult> {
  validateChecks(options.checks);
  const entries: GoalVerificationPlanEntry[] = [];
  const items: PlanItem[] = [];
  let commandCalls = 0;
  let stopped = false;
  for (const [ordinal, check] of options.checks.entries()) {
    if (stopped) {
      entries.push({ checkId: check.id, ordinal, requirement: check.requirement, outcome: "NOT_RUN", result: null });
      items.push({ ordinal, checkId: check.id, requirement: check.requirement, outcome: "NOT_RUN" });
      continue;
    }
    const target: GoalCheckTarget = {
      goalId: options.context.goalId,
      sessionId: options.context.sessionId,
      attemptId: options.context.attemptId,
      turn: options.context.turn,
      ordinal,
      planDigest: options.context.planDigest,
      policyDigest: options.context.policyDigest,
      executor: options.context.executor,
      enforcement: options.context.enforcement,
      definitionBound: options.context.definitionBound,
      ...(options.context.deliverableBound !== undefined ? { deliverableBound: options.context.deliverableBound } : {}),
      ...(options.context.maxSkipped !== undefined ? { maxSkipped: options.context.maxSkipped } : {}),
      expected: options.context.expected,
      ...(options.context.now !== undefined ? { now: options.context.now } : {}),
    };
    const result = await executeValidated(check, target, options.observe, async (request) => {
      commandCalls++;
      return options.runCommand(request);
    });
    entries.push({ checkId: check.id, ordinal, requirement: check.requirement, outcome: result.outcome, result });
    items.push({ ordinal, checkId: check.id, requirement: check.requirement, outcome: result.outcome });
    if (check.requirement === "required" && result.outcome !== "PASSED") stopped = true;
  }
  const plan = compareSerialPlan(items);
  return { entries, items, plan, commandCalls };
}
