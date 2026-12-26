import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { InformationFlowBoundary } from "./core/egress.js";
import { ensurePrivateDir, appendPrivateFile } from "./core/durable_file.js";
import { ensureGitExclude } from "./core/git_exclude.js";
import { persistableEndpoint } from "./core/endpoint_identity.js";
import { describeChain, linkRecord, verifyChain, type ChainLink, type ChainVerdict } from "./core/hash_chain.js";
import type { SandboxDenialEvent } from "./sandbox_events.js";
import type { HookRunSummary } from "./core/hooks.js";

export type FlightEventType =
  | "session_start"
  | "recording_gap"
  | "turn_start"
  | "thought"
  | "tool_call"
  | "tool_result"
  | "durable_state"
  | "file_diff"
  | "middleware_rewrite"
  | "hook_run"
  | "sandbox_denial"
  | "sandbox_violation"
  | "sandbox_unavailable"
  | "turn_end"
  | "session_end";

export interface FlightEvent {
  eventId: string;
  timestamp: string;
  type: FlightEventType;
  step?: number;
  payload: Record<string, any>;
  /** Link to the record before this one (GV-3). Absent in flight logs written before v1.3.0. */
  chain?: ChainLink;
}

/**
 * Whether a flight log reads back as it was written. `chain` is the record chain's verdict. `closed` says whether the
 * log ends with its `session_end` record: an intact chain that is not closed is still being recorded, belongs to a
 * process that stopped early, or lost records from its end (a chain alone cannot tell those apart).
 */
export interface FlightIntegrity {
  chain: ChainVerdict;
  closed: boolean;
  /** True when the recorder durably marked one or more events it could not record. */
  recordingSkipped: boolean;
}

export interface FlightManifest {
  flightId: string;
  recordedAt: string;
  workspace: string;
  model: string;
  endpoint: string;
  initialCommit?: string;
  initialBranch?: string;
  totalSteps?: number;
  taskPrompt?: string;
  status: "in_progress" | "completed" | "failed";
  summary?: string;
  integrityWarning?: string;
}

/** Per-flight byte limit; aggregate state-store retention remains governed by retention GC. */
export const DEFAULT_MAX_FLIGHT_LOG_BYTES = 64 * 1024 * 1024;
export const HARD_MAX_FLIGHT_LOG_BYTES = 512 * 1024 * 1024;
const MIN_FLIGHT_LOG_BYTES = 1024;
// Every successful event leaves room for one payload-free integrity marker if a later event cannot fit.
const RECORDING_GAP_RESERVE_BYTES = 512;

export function maxFlightLogBytes(value = process.env.NEXUS_MAX_FLIGHT_LOG_BYTES): number {
  if (value === undefined) return DEFAULT_MAX_FLIGHT_LOG_BYTES;
  if (!/^\d+$/.test(value)) return DEFAULT_MAX_FLIGHT_LOG_BYTES;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_FLIGHT_LOG_BYTES) return DEFAULT_MAX_FLIGHT_LOG_BYTES;
  return Math.min(parsed, HARD_MAX_FLIGHT_LOG_BYTES);
}

/**
 * Deterministic Flight Recorder for Agentic Code Execution
 * Records prompts, thoughts, tool calls, diffs, and durable state transitions into
 * append-only .flightlog archives for exact post-mortem replay and audit.
 * Recorded events are hash-chained to the one before them (core/hash_chain.ts), so a changed, removed or reordered
 * record is found when the log is read (FlightPlayer.loadFlight). A fixed, unchained gap marker makes a skipped event
 * visible without claiming the log is complete.
 */
export class FlightRecorder {
  private workspace: string;
  private flightId: string;
  private flightLogPath: string;
  private isRecording: boolean = false;
  private startTime: number = Date.now();
  /** Link of the last record written; undefined before the first. */
  private lastLink: ChainLink | undefined;
  /** False when continuing legacy, broken, or known-incomplete history; later records must not restore its integrity. */
  private chained = true;
  private recordingSkipped = false;
  private recordingLimitReached = false;
  private warnedAboutRecording = false;
  private readonly maxLogBytes: number;

  constructor(workspace: string, flightId?: string, maxLogBytes = maxFlightLogBytes()) {
    if (!Number.isSafeInteger(maxLogBytes) || maxLogBytes < MIN_FLIGHT_LOG_BYTES || maxLogBytes > HARD_MAX_FLIGHT_LOG_BYTES) {
      throw new RangeError(`Flight log byte limit must be between ${MIN_FLIGHT_LOG_BYTES} and ${HARD_MAX_FLIGHT_LOG_BYTES}`);
    }
    this.workspace = path.resolve(workspace);
    this.maxLogBytes = maxLogBytes;
    this.flightId = flightId || `flight-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 6)}`;
    ensureGitExclude(this.workspace);
    const flightsDir = path.join(this.workspace, ".nexus", "flights");
    ensurePrivateDir(flightsDir);
    this.flightLogPath = path.join(flightsDir, `${this.flightId}.flightlog`);
    this.resumeChain();
  }

  /**
   * Continue the chain of a log that already exists (a recorder given an earlier flight id). A log that is intact
   * continues from its last link. One written before chaining stays unchained. A broken one is left as it is and new
   * records are appended unchained after it, so the break stays visible and is not papered over by fresh links.
   */
  private resumeChain(): void {
    try {
      const stat = fs.statSync(this.flightLogPath, { throwIfNoEntry: false });
      if (stat && stat.size > this.maxLogBytes) {
        // Do not load a legacy or externally-grown oversized log into memory just to extend it.
        this.recordingSkipped = true;
        this.chained = false;
        this.warnRecordingDegraded();
        return;
      }
    } catch {
      this.recordingSkipped = true;
      this.chained = false;
      this.warnRecordingDegraded();
      return;
    }
    let text: string;
    try {
      text = fs.readFileSync(this.flightLogPath, "utf-8");
    } catch {
      return;
    }
    const records = parseFlightLines(text);
    this.recordingSkipped = records.some((record) => record?.type === "recording_gap" && record.payload?.recordingSkipped === true);
    this.recordingLimitReached = records.some((record) => record?.type === "recording_gap" && record.payload?.reason === "size_limit");
    const verdict = verifyChain(records);
    if (verdict.status === "intact") this.lastLink = verdict.head;
    if (verdict.status !== "intact" || this.recordingSkipped) this.chained = false;
    if (this.recordingSkipped) this.warnRecordingDegraded();
  }

  public getFlightId(): string {
    return this.flightId;
  }

  public getLogPath(): string {
    return this.flightLogPath;
  }

  public isSessionActive(): boolean {
    return this.isRecording;
  }

  private appendEvent(type: FlightEventType, step: number | undefined, payload: Record<string, any>): FlightEvent {
    // Flightlogs are durable telemetry. Sanitize the complete event before its
    // only write path; a classifier failure must not fall through to plaintext
    // or prevent the authorized local capability from executing.
    const eventId = `evt-${randomUUID().slice(0, 8)}`;
    const timestamp = new Date().toISOString();
    if (this.recordingLimitReached) {
      return { eventId, timestamp, type, step, payload: { recordingSkipped: true, reason: "size_limit" } };
    }
    let sanitizedPayload: Record<string, any>;
    try {
      sanitizedPayload = InformationFlowBoundary.getGlobalInstance().redactForTelemetry(payload);
    } catch {
      // Do not propagate classifier diagnostics that could echo inspected input.
      // A later event must not make a log with this missing record look complete.
      this.markRecordingSkipped("sanitization_failed", eventId, timestamp);
      return {
        eventId,
        timestamp,
        type,
        step,
        payload: { recordingSkipped: true, reason: "sanitization_failed" },
      };
    }
    const content: FlightEvent = {
      eventId,
      timestamp,
      type,
      step,
      payload: sanitizedPayload,
    };
    // The link is computed over the sanitized record, the one that is stored.
    const event: FlightEvent = this.chained ? linkRecord(content, this.lastLink) : content;
    const line = JSON.stringify(event) + "\n";
    try {
      const currentBytes = fs.statSync(this.flightLogPath, { throwIfNoEntry: false })?.size ?? 0;
      if (currentBytes > this.maxLogBytes || currentBytes + Buffer.byteLength(line) + RECORDING_GAP_RESERVE_BYTES > this.maxLogBytes) {
        this.recordingLimitReached = true;
        this.markRecordingSkipped("size_limit", eventId, timestamp);
        return { eventId, timestamp, type, step, payload: { recordingSkipped: true, reason: "size_limit" } };
      }
    } catch {
      this.markRecordingSkipped("append_failed", eventId, timestamp);
      return { eventId, timestamp, type, step, payload: { recordingSkipped: true, reason: "append_failed" } };
    }
    try {
      appendPrivateFile(this.flightLogPath, line);
      // Advance only once the record is on disk: a failed write must not leave a gap in the sequence.
      if (event.chain) this.lastLink = event.chain;
    } catch {
      // Flight recording is optional telemetry, so it must not block the authorized action. But continuing
      // the chain after a skipped event would make a later successful write look like complete evidence.
      this.markRecordingSkipped("append_failed", eventId, timestamp);
      return {
        eventId,
        timestamp,
        type,
        step,
        payload: { recordingSkipped: true, reason: "append_failed" },
      };
    }
    return event;
  }

  /** Persist a payload-free, unchained gap marker when the log is writable, then warn the operator once. */
  private markRecordingSkipped(reason: "sanitization_failed" | "append_failed" | "size_limit", eventId: string, timestamp: string): void {
    this.chained = false;
    this.recordingSkipped = true;
    if (reason === "size_limit") this.recordingLimitReached = true;
    try {
      const marker: FlightEvent = {
        eventId: `gap-${eventId}`,
        timestamp,
        type: "recording_gap",
        payload: { recordingSkipped: true, reason },
      };
      // This fixed payload contains no caller data and deliberately has no chain link: the log is incomplete.
      const markerLine = JSON.stringify(marker) + "\n";
      const currentBytes = fs.statSync(this.flightLogPath, { throwIfNoEntry: false })?.size ?? 0;
      // Existing oversized logs are left untouched. A marker must obey the same cap as normal records.
      if (currentBytes + Buffer.byteLength(markerLine) <= this.maxLogBytes) {
        appendPrivateFile(this.flightLogPath, markerLine);
      }
    } catch {
      // The warning remains useful if the same storage failure prevents a durable marker.
    }
    this.warnRecordingDegraded();
  }

  private warnRecordingDegraded(): void {
    if (this.warnedAboutRecording) return;
    this.warnedAboutRecording = true;
    process.emitWarning("Flight recording skipped one or more events; replay evidence is incomplete.", {
      code: "NEXUS_FLIGHT_RECORDING_DEGRADED",
    });
  }

  public startSession(config: {
    model: string;
    endpoint: string;
    taskPrompt?: string;
  }): FlightManifest {
    this.isRecording = true;
    this.startTime = Date.now();

    let initialCommit: string | undefined;
    let initialBranch: string | undefined;

    try {
      initialCommit = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: this.workspace,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      initialBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: this.workspace,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {}

    const manifest: FlightManifest = {
      flightId: this.flightId,
      recordedAt: new Date().toISOString(),
      workspace: this.workspace,
      model: config.model,
      endpoint: persistableEndpoint(config.endpoint),
      initialCommit,
      initialBranch,
      taskPrompt: config.taskPrompt,
      status: "in_progress",
    };

    this.appendEvent("session_start", 0, manifest);
    return manifest;
  }

  public recordTurnStart(step: number, taskPrompt: string): FlightEvent {
    return this.appendEvent("turn_start", step, { prompt: taskPrompt });
  }

  public recordThought(step: number, thoughtText: string, reasoningText?: string): FlightEvent {
    return this.appendEvent("thought", step, {
      thought: thoughtText,
      reasoning: reasoningText,
    });
  }

  public recordToolCall(step: number, callId: string, toolName: string, args: Record<string, any>): FlightEvent {
    return this.appendEvent("tool_call", step, {
      callId,
      toolName,
      arguments: args,
    });
  }

  public recordToolResult(
    step: number,
    callId: string,
    toolName: string,
    success: boolean,
    output: string,
    durationMs: number,
    error?: string,
  ): FlightEvent {
    return this.appendEvent("tool_result", step, {
      callId,
      toolName,
      success,
      outputLength: output.length,
      outputSnippet: output.slice(0, 1000),
      durationMs,
      error,
    });
  }

  /**
   * VR-3: a typed sandbox refusal. It is durable evidence for replay and export, never a verdict or an approval.
   * The event is sanitized and chained by `appendEvent` like every other flight record.
   */
  public recordSandboxDenial(step: number, event: SandboxDenialEvent): FlightEvent {
    const type: FlightEventType = event.kind === "violation"
      ? "sandbox_violation"
      : event.kind === "unavailable"
        ? "sandbox_unavailable"
        : "sandbox_denial";
    return this.appendEvent(type, step, event);
  }

  public recordDurableState(step: number, state: Record<string, any>): FlightEvent {
    return this.appendEvent("durable_state", step, { state });
  }

  public recordFileDiff(step: number, path: string, diff: string, replacements?: number): FlightEvent {
    return this.appendEvent("file_diff", step, {
      path,
      diffSnippet: diff.slice(0, 2000),
      replacements: replacements || 1,
    });
  }

  public recordSessionEnd(summary: string, success: boolean, tokenStats?: { prompt: number; completion: number; total: number }): FlightEvent {
    this.isRecording = false;
    const durationMs = Date.now() - this.startTime;
    return this.appendEvent("session_end", undefined, {
      summary,
      success,
      durationMs,
      tokenStats,
    });
  }

  public recordMiddlewareRewrite(
    step: number | undefined,
    payload: {
      kind: "middleware_rewrite";
      plugin: string;
      tool: string;
      phase: "pre" | "post";
      before_digest: string;
      after_digest: string;
    }
  ): FlightEvent {
    return this.appendEvent("middleware_rewrite", step, payload);
  }

  /** HK-1: one command hook run. The summary only: a hook's output can repeat tool arguments and is not kept. */
  public recordHookRun(step: number | undefined, callId: string, toolName: string, run: HookRunSummary): FlightEvent {
    return this.appendEvent("hook_run", step, { callId, toolName, ...run });
  }
}

/** The records of a flight log in file order; `null` marks a non-empty line that is not a JSON object. */
export function parseFlightLines(text: string): Array<FlightEvent | null> {
  const records: Array<FlightEvent | null> = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line);
      records.push(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as FlightEvent) : null);
    } catch {
      records.push(null);
    }
  }
  return records;
}

/** Verify one explicitly selected flight log. Missing, unreadable, empty and ambiguous selection are caller errors. */
export function verifyFlightLog(logPath: string): ChainVerdict {
  if (fs.statSync(logPath).size > HARD_MAX_FLIGHT_LOG_BYTES) throw new Error("flight log exceeds the supported size limit");
  const text = fs.readFileSync(logPath, "utf-8");
  const records = parseFlightLines(text);
  if (records.length === 0) throw new Error("flight log contains no records");
  return verifyChain(records);
}

function reconstructFlightManifest(records: Array<FlightEvent | null>, workspace: string, fileId: string, fallbackRecordedAt: string): FlightManifest {
  const starts = records.map((record, index) => ({ record, index }))
    .filter((entry): entry is { record: FlightEvent; index: number } => entry.record?.type === "session_start");
  const latestStart = starts.at(-1);
  const payload = latestStart?.record.payload;
  const end = records.slice((latestStart?.index ?? -1) + 1).filter((record): record is FlightEvent => record?.type === "session_end").at(-1);
  const validTimestamp = typeof payload?.recordedAt === "string" && !Number.isNaN(Date.parse(payload.recordedAt));
  const status: FlightManifest["status"] = end
    ? (end.payload?.success === true ? "completed" : "failed")
    : "in_progress";
  const warning = !latestStart
    ? "flight log has no valid session_start event"
    : (!validTimestamp || typeof payload?.flightId !== "string" || typeof payload?.model !== "string" || typeof payload?.workspace !== "string")
      ? "flight manifest is incomplete"
      : undefined;
  return {
    flightId: typeof payload?.flightId === "string" && payload.flightId ? payload.flightId : fileId,
    recordedAt: validTimestamp ? payload.recordedAt : fallbackRecordedAt,
    workspace: typeof payload?.workspace === "string" ? payload.workspace : path.resolve(workspace),
    model: typeof payload?.model === "string" ? payload.model : "unknown",
    endpoint: typeof payload?.endpoint === "string" ? payload.endpoint : "unknown",
    ...(typeof payload?.initialCommit === "string" ? { initialCommit: payload.initialCommit } : {}),
    ...(typeof payload?.initialBranch === "string" ? { initialBranch: payload.initialBranch } : {}),
    ...(typeof payload?.taskPrompt === "string" ? { taskPrompt: payload.taskPrompt } : {}),
    status,
    ...(end && typeof end.payload?.summary === "string" ? { summary: end.payload.summary } : {}),
    ...(warning ? { integrityWarning: warning } : {}),
  };
}

/**
 * Replay player for deterministic flight logs.
 */
export class FlightPlayer {
  public static listFlights(workspace: string): FlightManifest[] {
    const root = path.resolve(workspace);
    const flightsDir = path.join(root, ".nexus", "flights");
    if (!fs.existsSync(flightsDir)) return [];
    const manifests: FlightManifest[] = [];
    for (const file of fs.readdirSync(flightsDir).filter((name) => name.endsWith(".flightlog"))) {
      const fullPath = path.join(flightsDir, file);
      try {
        const stat = fs.lstatSync(fullPath);
        if (!stat.isFile()) continue;
        const records = parseFlightLines(fs.readFileSync(fullPath, "utf8"));
        manifests.push(reconstructFlightManifest(records, root, path.basename(file, ".flightlog"), stat.mtime.toISOString()));
      } catch {
        // One unreadable or malformed log is represented as an incomplete entry
        // so neighbouring recordings remain listable.
        const recordedAt = (() => { try { return fs.statSync(fullPath).mtime.toISOString(); } catch { return new Date(0).toISOString(); } })();
        manifests.push({ flightId: path.basename(file, ".flightlog"), recordedAt, workspace: root, model: "unknown", endpoint: "unknown", status: "in_progress", integrityWarning: "flight log could not be read" });
      }
    }
    return manifests.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  }

  public static loadFlight(workspace: string, flightIdOrPath: string): { manifest: FlightManifest; events: FlightEvent[]; integrity: FlightIntegrity } {
    let fullPath = flightIdOrPath;
    if (!fs.existsSync(fullPath)) {
      const candidate = path.join(path.resolve(workspace), ".nexus", "flights", flightIdOrPath.endsWith(".flightlog") ? flightIdOrPath : `${flightIdOrPath}.flightlog`);
      if (fs.existsSync(candidate)) {
        fullPath = candidate;
      } else {
        throw new Error(`Flight log not found: ${flightIdOrPath}`);
      }
    }

    const records = parseFlightLines(fs.readFileSync(fullPath, "utf-8"));
    const events: FlightEvent[] = [];
    for (const ev of records) {
      // An unreadable line is still left out of the replay, as before; the chain verdict reports it.
      if (ev) events.push(ev);
    }
    const manifest = reconstructFlightManifest(records, workspace, path.basename(fullPath, ".flightlog"), fs.statSync(fullPath).mtime.toISOString());
    const last = records[records.length - 1];
    const recordingSkipped = records.some((record) => record?.type === "recording_gap" && record.payload?.recordingSkipped === true);
    const integrity: FlightIntegrity = { chain: verifyChain(records), closed: Boolean(last && last.type === "session_end"), recordingSkipped };

    return { manifest, events, integrity };
  }

  /** One line for the operator: what reading the log back established about it. */
  public static describeIntegrity(integrity: FlightIntegrity): string {
    const chain = describeChain(integrity.chain);
    if (integrity.recordingSkipped) {
      const chainDetail = integrity.chain.status === "broken" ? ` (${chain})` : "";
      return `recording skipped one or more events; replay evidence is incomplete${chainDetail}`;
    }
    if (integrity.chain.status !== "intact" || integrity.chain.records === 0) return chain;
    return integrity.closed
      ? `${chain}, closed by its session end`
      : `${chain}, not closed: no session end (still recording, stopped early, or records are missing from the end)`;
  }

  public static async replay(
    events: FlightEvent[],
    onEvent?: (e: FlightEvent) => void,
    delayMs: number = 0,
  ): Promise<void> {
    for (const ev of events) {
      if (onEvent) {
        onEvent(ev);
      }
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
}
