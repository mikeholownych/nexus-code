/**
 * Nexus sidecar protocol v1: newline-delimited JSON between the Ratatui client (parent) and the
 * Node agent sidecar (child). The sidecar projects agent state; it never asks the client to decide outcomes.
 */
import { delegateProfile } from "./core/specialist_profiles.js";
import type { ProviderRecoveryRecord, TurnResult } from "./core/turn.js";
import { redactSecrets, safeTerminal } from "./ui.js";
import { persistableEndpoint, scrubUrls } from "./core/endpoint_identity.js";
import type { ApprovalReview } from "./approval_review.js";
import type { SlashSpec } from "./slash/catalog.js";
import type { EvidenceStatus, ReceiptSection } from "./evidence.js";
import type { Catalog } from "./model_catalog.js";
import type { GateStatus } from "./worktrunk/verification.js";
import type { ChainVerdict } from "./core/hash_chain.js";

export const PROTOCOL_VERSION = 1;
/** Maximum ACP history pages emitted for one session/load replay. */
export const SIDECAR_MAX_HISTORY_PAGES = 1024;
/**
 * The inclusive range of protocol versions this sidecar can speak: `hello` announces it, `initialize` negotiates
 * inside it, and `parseCommand` accepts a message whose `v` lies in it. A version bump changes this pair (and
 * `PROTOCOL_VERSION`, the version the sidecar speaks by default) and nothing else in the negotiation.
 */
export const PROTOCOL_MIN = 1;
export const PROTOCOL_MAX = PROTOCOL_VERSION;
/** Largest protocol version number `initialize` accepts in a client's range (a bound on the field, not a version that exists). */
export const MAX_PROTOCOL_NUMBER = 65_535;
/** Longest `client.name` and `client.version` that `initialize` accepts. */
export const MAX_CLIENT_FIELD = 100;

/**
 * Stable features of this sidecar, announced in `hello` and `initialized`. Most names are command types a client
 * may send beyond the minimal set every sidecar handles (`prompt.submit`, `cancel`, `approve`, `deny`, `shutdown`).
 * `goal.progress`, `memory_v1` and `rules.summary` instead advertise optional snapshots on `session.state`. Names are sorted; a name is
 * never removed or given a new meaning within a protocol version.
 */
export const SIDECAR_CAPABILITIES = [
  /** `answer`: the operator's decision on a question a turn ended BLOCKED / NEEDS_INPUT with. */
  "answer",
  /** `attachment.store`: text that later `steer` and `child.steer` commands name by id; answered with `attachment.stored`. */
  "attachment.store",
  /** `checkpoint.choice`: the answer to a `checkpoint.choice.request` event. */
  "checkpoint.choice",
  /** `child.steer`: guidance for a running delegated child; answered with `steer.ack`. */
  "child.steer",
  "child.subscribe",
  "child.unsubscribe",
  "gate.status",
  /** Optional negotiated goal snapshots on `session.state`; this is event data, not a client command. */
  "goal.progress",
  /** Optional negotiated memory usage counts on `session.state`; event data, not a client command. */
  "memory_v1",
  /** `model.select`: switch model between turns; answered with `model.result`. */
  "model.select",
  /** `models.list`: providers and models; answered with `models.catalog`. */
  "models.list",
  /** `provider.connect`, with `provider.cancel` and `provider.local-cancel` for the same request; answered with `provider.auth` and `provider.result`. */
  "provider.connect",
  /** `provider.disconnect`: answered with `provider.result`. */
  "provider.disconnect",
  /** `receipt`: the evidence receipt of the last turn; answered with the `receipt` event. */
  "receipt",
  /** Optional negotiated rules counts on `session.state`; event data, not a client command. */
  "rules.summary",
  /** `slash`: run a command of the catalogue `hello` carries; answered with `slash.result`. */
  "slash",
  /** `steer`: guidance for the work in progress; answered with `steer.ack`. */
  "steer",
  /** `tool.detail`: the full record of one tool call; answered with the `tool.detail` event. */
  "tool.detail",
] as const;

/**
 * Experimental features this sidecar offers. A new method sits here, refused with
 * `EXPERIMENTAL_DISABLED` unless the client sent `initialize` with `experimental: true`, until a conformance suite
 * has run against two real clients (docs/v1.3.0/PLAN.md, principle 8); then its name moves to SIDECAR_CAPABILITIES.
 */
export const EXPERIMENTAL_FEATURES: readonly string[] = ["receipt.verify", "session.resume"];
export const MAX_TEXT_FIELD = 8000;
/**
 * Longest clipboard text `/paste` puts into the composer, and the limit of the `slash.result` composer field. It keeps
 * the escaped `slash.result` line under the TUI's 1 MiB protocol line cap.
 */
export const MAX_PASTE = 100_000;
export const MAX_SUMMARY = 160;
export const MAX_SLASH_OUTPUT = 32_000;

/**
 * `UNSUPPORTED_PROTOCOL`: `initialize` named a version range that shares no version with the sidecar's.
 * `EXPERIMENTAL_DISABLED`: an experimental feature was used on a connection that did not enable it at `initialize`.
 * Socket transport only (docs/PROTOCOL.md, "Socket transport"): `UNAUTHORIZED`: the attach was refused (the reason is never given);
 * `NOT_CONTROLLER`: an observer sent a command; `NOT_PERMITTED`: the controller sent a command a socket client may not send.
 */
export type ErrorCode = "BAD_REQUEST" | "BUSY" | "NO_PENDING_APPROVAL" | "NOT_FOUND" | "INTERNAL" | "NO_PROVIDER" | "UNSUPPORTED_PROTOCOL" | "EXPERIMENTAL_DISABLED" | "UNAUTHORIZED" | "NOT_CONTROLLER" | "NOT_PERMITTED";

/** Lines of a file diff shown in the transcript; the full diff is in the tool call's detail record. */
export const DIFF_PREVIEW_LINES = 40;
export const DIFF_PREVIEW_CHARS = 6000;

/**
 * What became of operator steering sent while work was running. `queued`: held for the next step boundary.
 * `applied`: given to the agent (at a step boundary, or as a follow-up turn). `deferred`: the turn was finishing; it
 * starts a follow-up turn. `cancelled`: the turn ended first; `text` is returned to the operator. `rejected`: nothing
 * it could steer (a command is running); `text` is returned. `duplicate`: this id was already received. `held`: the
 * steering negates a requirement and waits for the operator's decision; the outcome follows as `applied` or `cancelled`.
 */
export type SteerStatus = "held" | "queued" | "applied" | "deferred" | "cancelled" | "rejected" | "duplicate";

/** One entry of a resumed conversation: a message, a tool the agent called, or the last turn's outcome. */
export interface HistoryEntry {
  display_title?: string;
  role: "user" | "assistant" | "steering" | "tool" | "tool_result" | "outcome";
  text: string;
  tool?: string;
  toolCallId?: string;
  status?: "pending" | "completed" | "failed" | "denied";
  approvalId?: string;
  heading?: string;
  turn?: TurnResult;
}

export interface ModelSummary {
  summary: string;
  notes?: string;
}

/** Provider-reported usage for requests recorded during one sidecar turn. */
export interface TurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  /** Present only when every provider receipt in the turn window reported a cost. */
  costUsd?: number;
}

export type ChildKey = { session: string; parent: string; child: string };
export type ChildKind = "progress" | "tool" | "rules" | "inputs" | "gate" | "waiver" | "approval" | "status";
export type ChildEvent = ChildKey & { seq: number; kind: ChildKind; text: string };
export type ChildSnapshot = ChildKey & {
  seq: number;
  lost: boolean;
  events: ChildEvent[];
  decisions: { rules?: string; inputs?: string; gate?: string; waiver?: string; approval?: string; status?: string };
};

export type SidecarEvent =
  | { type: "child.detail"; event: ChildEvent }
  | { type: "child.snapshot"; snapshot: ChildSnapshot }
  | { type: "child.status"; key: ChildKey; child_id?: string; profile: string; status: "running" | "needs_input" | "blocked" | "completed" | "cancelled" | "deadline" | "failed" }
  | {
      type: "hello";
      /** The version the sidecar speaks by default. */
      protocol: number;
      pid: number;
      commands: Array<Pick<SlashSpec, "name" | "usage" | "summary">>;
      /** The inclusive range of protocol versions this sidecar can speak. Absent from a sidecar older than capability negotiation: it speaks exactly `protocol`. */
      protocol_min?: number;
      protocol_max?: number;
      /** Stable features the sidecar supports (SIDECAR_CAPABILITIES), sorted. */
      capabilities?: string[];
      /** Experimental features the sidecar offers; each stays off until `initialize` asks with `experimental: true`. */
      experimental?: string[];
    }
  /**
   * Answer to `initialize`. `protocol`: the highest version both ranges contain. `experimental`: the experimental
   * features now enabled for this connection (empty unless the client asked for them).
   */
  | { type: "initialized"; id: string; protocol: number; capabilities: string[]; experimental: string[] }
  | { type: "session.resumed"; id: string; session: string }
  | { type: "gate.status.result"; id: string; waiver?: { branch: string; head: string; reason: string; recorded_at: string }; status: GateStatus }
  | { type: "receipt.verify.result"; id: string; verdict: ChainVerdict }
  | {
      type: "session.state";
      workspace: string;
      workspace_name: string;
      gate_status?: boolean;
      goal?: import("./goal_projection.js").GoalProgressSnapshot | null;
      /** Counts for the rules in effect; null while they cannot be determined, which is not zero rules. */
      rules?: import("./session_summaries.js").RulesSummary | null;
      /** Memory carried by the last request; null before the first one or when it is unknown. */
      memory?: import("./session_summaries.js").MemorySummary | null;
      settled_turns?: number;
      session_files?: {
        total: number; added: number | null; removed: number | null;
        files: {path: string; added: number | null; removed: number | null}[];
      };
      plan?: { name: string; status: string }[];
      model: string;
      mode: "auto" | "review" | "read-only";
      git: { branch: string; dirty: number } | null;
      busy: boolean;
      /** The id the session is saved under (shown so it can be resumed or referred to). */
      session?: string;
      /** The same facts the REPL /status reports (gate I-3). */
      read_only?: boolean;
      context_tokens?: number;
      context_limit?: number;
      endpoint_kind?: "local" | "cloud";
      /** Credential-free configured role routes (older sidecars omit this field). */
      role_routes?: Array<{ role: "planning" | "coding" | "search" | "memory" | "shell_summary" | "goal_review"; provider?: string; model: string; revision?: string }>;
      posture?: {
        mode: "auto" | "review" | "read-only";
        sandbox: string;
        trusted: boolean;
        /** The effective sandbox profile (`:workspace`, `:read-only`, `:network` or `unconfined`); additive (SB-1). */
        profile?: string;
        sandbox_mode?: "dangerously_bypassed";
        approvals_bypassed?: boolean;
      };
    }
  | { type: "assistant.delta"; turn_id: string; text: string }
  /** The provider's stream has sent nothing for `silent_secs` (`stalled`), or sent data again. */
  | { type: "stream.stall"; turn_id: string; stalled: boolean; silent_secs: number }
  /** What the running turn is doing; sent on every phase change, independent of model output. */
  | {
      type: "activity";
      profile?: string;
      turn_id: string;
      phase: string;
      step: number;
      segment: number;
      tool?: string;
      subject?: string;
      /** The turn's budget: total steps across segments, and the wall-clock limit in minutes (when continuation is on). */
      max_steps?: number;
      max_minutes?: number;
    }
  /** A file-edit tool changed a file: that operation's own diff (bounded preview; `evidence` opens the full one). */
  | {
      type: "file.diff";
      turn_id: string;
      call_id: string;
      evidence: string;
      path: string;
      kind: "added" | "modified" | "deleted";
      added: number;
      removed: number;
      preview: string;
      truncated: boolean;
      total_lines: number;
      /** Changed and context lines in the whole diff (what "N more lines" counts), and its hunks. */
      diff_lines: number;
      hunks: number;
      /** The complete diff on disk (redacted), kept for the session whatever the in-memory limits. */
      full_path?: string;
      note?: string;
    }
  | { type: "steer.ack"; id: string; status: SteerStatus; message: string; text?: string; attachment_ids?: string[]; child_id?: string }
  | { type: "attachment.stored"; id: string; attachment_id: string }
  | { type: "tool.start"; profile?: string; child_id?: string; display_title?: string; turn_id: string; call_id: string; tool: string; subject: string; evidence: string }
  | {
      type: "tool.end";
      profile?: string;
      outcome?: string;
      effects_unknown?: boolean;
      turn_id: string;
      call_id: string;
      tool: string;
      success: boolean;
      summary: string;
      lines: number;
      evidence: string;
      /** Commands: the trailing lines of their output (stdout, then stderr), redacted, controls made visible. */
      detail_capped?: boolean;
      preview?: string;
      exit_code?: number | null;
      duration_ms?: number;
      timed_out?: boolean;
      /** The operator declined the call at its approval prompt (never set for a policy refusal). The call did not run. */
      denied?: true;
    }
  | { type: "approval.request"; id: string; turn_id: string; tool: string; subject: string; preview: string; review: ApprovalReview }
  | { type: "checkpoint.choice.request"; id: string; turn_id: string; message: string }
  | {
      type: "turn.result";
      turn_id: string;
      heading: string;
      line: string;
      turn: TurnResult;
      model_summary: ModelSummary | null;
      saved: boolean;
      /** Present only for a PASSED turn bound to its non-invalidated validation receipt. */
      receipt_id?: string;
      /** Provider-reported usage for this turn's request window; omitted when incomplete. */
      usage?: TurnUsage;
      /** Observe-only events the registered integrator missed this turn (full queue or unreachable). Absent means none. */
      integrator_events_dropped?: number;
    }
  | {
      type: "slash.result";
      id: string;
      command: string;
      success: boolean;
      output: string;
      /** "diff": colour unified-diff lines. "diff_truncated": the same, cut at the output limit. */
      format?: "diff" | "diff_truncated";
      /** Text for the client to put into the composer. */
      composer?: string;
      /** Text for the client to write to the terminal clipboard with OSC 52 (the client encodes it; at most OSC52_MAX_BYTES). */
      clipboard?: string;
      /** The command started a turn with this prompt; the turn's events follow under the same id. */
      prompt?: string;
    }
  /**
   * `key`: a later notice with the same key replaces this one on screen (a live status, not a log line).
   * `detail`: the raw cause, redacted, for the operator to inspect on request. Both are optional, so an older
   * client shows `text` as it always did.
   */
  | { type: "notice"; text: string; key?: string; detail?: string }
  /** A resumed session's retained transcript, oldest first. ACP requests use bounded pages; terminal clients retain one window. */
  | { type: "history"; session: string; total: number; page?: number; pages?: number; messages: HistoryEntry[]; error?: string }
  | {
      type: "tool.detail";
      profile?: string;
      outcome?: string;
      effects_unknown?: boolean;
      id: string;
      evidence: string;
      tool: string;
      subject: string;
      status: EvidenceStatus;
      args: string;
      output: string;
      duration_ms: number | null;
      /** Full unified diff of the change this call made, when it changed a file (at most MAX_DIFF_DETAIL chars). */
      diff?: string;
      /** Characters in the complete diff; more than `diff` holds when it was cut to the in-memory limit. */
      diff_chars?: number;
      /** The complete diff on disk. */
      diff_path?: string;
    }
  | { type: "receipt"; id: string; sections: ReceiptSection[] }
  | { type: "error"; id?: string; code: ErrorCode; message: string }
  /** Answer to models.list: providers (with connection source, never a credential), models, current and recent. */
  | ({ type: "models.catalog"; id: string } & Catalog)
  /** A sign-in needs the operator: open `url` (and type `user_code` for a device flow). */
  | { type: "provider.auth"; id: string; provider: string; url: string; user_code?: string; instructions: string }
  /** Outcome of provider.connect / provider.disconnect. */
  | { type: "provider.result"; id: string; provider: string; success: boolean; message: string }
  /** Outcome of model.select. */
  | { type: "model.result"; id: string; success: boolean; message: string };

export type SidecarCommand =
  | { type: "attachment.store"; id: string; attachment_id: string; text: string }
  | { type: "child.steer"; id: string; key?: ChildKey; child_id: string; text: string; attachment_ids?: string[] }
  | { type: "child.subscribe"; key: ChildKey }
  | { type: "child.unsubscribe"; key: ChildKey }
  /**
   * Optional negotiation, answered with `initialized` (or `error` / `UNSUPPORTED_PROTOCOL` when the ranges share no
   * version). A client that never sends it gets the behaviour of protocol 1 as first published. `protocol_min` and
   * `protocol_max` (inclusive, given together) are the versions the client can speak; omitted, they are this
   * message's `v`. `experimental: true` enables the experimental features `hello` listed.
   */
  | { type: "initialize"; id: string; client: { name: string; version: string }; protocol_min?: number; protocol_max?: number; experimental?: boolean }
  | { type: "session.resume"; id: string; session: string }
  | { type: "gate.status"; id: string; cwd: string; branch?: string }
  | { type: "receipt.verify"; id: string }
  | { type: "prompt.submit"; id: string; text: string }
  /** Operator guidance for the work in progress (see SteerStatus). */
  | { type: "steer"; id: string; text: string; attachment_ids?: string[] }
  | { type: "cancel" }
  | { type: "approve"; id: string; always: boolean }
  | { type: "deny"; id: string }
  /**
   * VC-9: the operator's decision on a question a turn ended BLOCKED / NEEDS_INPUT with (`turn.needsInput.id`), for a
   * client with no live approval prompt. It is recorded now and applied when the next turn reaches that decision.
   */
  | { type: "answer"; id: string; question: string; option: "approve" | "decline" }
  | { type: "checkpoint.choice"; id: string; choice: "read_only" | "without_checkpoint" | "retry" | "allow_sensitive" | "cancel" | "other" }
  | { type: "slash"; id: string; command: string; args: string }
  | { type: "tool.detail"; id: string; evidence: string }
  | { type: "receipt"; id: string }
  | { type: "models.list"; id: string }
  /** For a provisional local endpoint, id is the originating provider.connect request ID. */
  | { type: "model.select"; id: string; provider: string; model: string }
  /** `key` only for method "api-key"; it is never echoed back or logged. */
  | { type: "provider.connect"; id: string; provider: string; method: string; key?: string; endpoint?: string }
  | { type: "provider.cancel"; id: string }
  /** Clear a completed local endpoint setup associated with this exact provider.connect request. */
  | { type: "provider.local-cancel"; id: string }
  | { type: "provider.disconnect"; id: string; provider: string }
  | { type: "shutdown" };

export class ProtocolError extends Error {
  constructor(message: string, public readonly id?: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

export function validAttachmentId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function attachmentIds(value: unknown, id: string): string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 8 || !value.every(validAttachmentId) || new Set(value).size !== value.length)
    throw new ProtocolError("attachment_ids requires up to 8 distinct attachment ids", id);
  return value;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Truncation can split a surrogate pair; a lone surrogate would serialize as JSON the client cannot decode. */
export function encodeEvent(event: SidecarEvent): string {
  const wellFormed = (_key: string, value: unknown) => (typeof value === "string" ? value.replace(LONE_SURROGATE, "\uFFFD") : value);
  return JSON.stringify({ v: PROTOCOL_VERSION, ...event }, wellFormed) + "\n";
}

export function parseCommand(line: string): SidecarCommand {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new ProtocolError("line is not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ProtocolError("message must be a JSON object");
  const msg = raw as Record<string, unknown>;
  const id = typeof msg.id === "string" && msg.id ? msg.id : undefined;
  const version = msg.v;
  if (typeof version !== "number" || !Number.isInteger(version) || version < PROTOCOL_MIN || version > PROTOCOL_MAX) {
    throw new ProtocolError(`unsupported protocol version: ${String(msg.v)}`, id);
  }
  const requireId = (type: string): string => {
    if (!id) throw new ProtocolError(`${type} requires id`);
    return id;
  };
  switch (msg.type) {
    case "attachment.store": {
      const requestId = requireId("attachment.store");
      if (!validAttachmentId(msg.attachment_id) || typeof msg.text !== "string" || Buffer.byteLength(msg.text) > 65536)
        throw new ProtocolError("attachment.store requires an id and text of at most 65536 bytes", requestId);
      return { type: "attachment.store", id: requestId, attachment_id: msg.attachment_id, text: msg.text };
    }
    case "child.steer": {
      const requestId = requireId("child.steer");
      const key = msg.key as Partial<ChildKey> | undefined;
      const childId = typeof msg.child_id === "string" && msg.child_id.length > 0 && Buffer.byteLength(msg.child_id) <= 160 ? msg.child_id : undefined;
      const validKey = key && [key.session, key.parent, key.child].every(v => typeof v === "string" && v.length > 0 && Buffer.byteLength(v) <= 160);
      if (!childId || typeof msg.text !== "string" || !msg.text.trim())
        throw new ProtocolError("child.steer requires a child id and text", requestId);
      if (msg.key !== undefined && !validKey) throw new ProtocolError("child.steer key is invalid", requestId);
      const attachments = attachmentIds(msg.attachment_ids, requestId);
      return { type: "child.steer", id: requestId, ...(validKey ? { key: key as ChildKey } : {}), child_id: childId, text: msg.text,
        ...(attachments ? { attachment_ids: attachments } : {}) };
    }
    case "initialize": {
      const requestId = requireId("initialize");
      const client = msg.client;
      if (!client || typeof client !== "object" || Array.isArray(client)) throw new ProtocolError("initialize requires client: { name, version }", requestId);
      const { name, version: clientVersion } = client as Record<string, unknown>;
      for (const [field, value] of [["name", name], ["version", clientVersion]] as const) {
        if (typeof value !== "string" || !value.trim()) throw new ProtocolError(`initialize requires client.${field}: a non-empty string`, requestId);
        if (value.length > MAX_CLIENT_FIELD) throw new ProtocolError(`initialize client.${field} is longer than ${MAX_CLIENT_FIELD} characters`, requestId);
      }
      const bound = (field: "protocol_min" | "protocol_max"): number | undefined => {
        const value = msg[field];
        if (value === undefined) return undefined;
        if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_PROTOCOL_NUMBER) {
          throw new ProtocolError(`initialize ${field} must be an integer from 1 to ${MAX_PROTOCOL_NUMBER}`, requestId);
        }
        return value;
      };
      const min = bound("protocol_min");
      const max = bound("protocol_max");
      if ((min === undefined) !== (max === undefined)) throw new ProtocolError("initialize requires protocol_min and protocol_max together", requestId);
      if (min !== undefined && max !== undefined && min > max) throw new ProtocolError(`initialize protocol_min (${min}) is greater than protocol_max (${max})`, requestId);
      if (msg.experimental !== undefined && typeof msg.experimental !== "boolean") throw new ProtocolError("initialize experimental must be a boolean", requestId);
      // A client that names no range speaks the version it wrote this message in.
      return {
        type: "initialize", id: requestId, client: { name: name as string, version: clientVersion as string },
        protocol_min: min ?? version, protocol_max: max ?? version, experimental: msg.experimental === true,
      };
    }
    case "prompt.submit": {
      const requestId = requireId("prompt.submit");
      const text = msg.text;
      if (typeof text !== "string" || !text.trim()) throw new ProtocolError("prompt.submit requires non-empty text", requestId);
      return { type: "prompt.submit", id: requestId, text };
    }
    case "session.resume": {
      const requestId = requireId("session.resume");
      if (requestId.length > 160) throw new ProtocolError("session.resume id must be at most 160 characters");
      const session = msg.session;
      if (typeof session !== "string" || !/^[A-Za-z0-9._-]{1,160}$/.test(session) || session === "." || session === "..") {
        throw new ProtocolError("session.resume requires a safe session id", requestId);
      }
      return { type: "session.resume", id: requestId, session };
    }
    case "gate.status": {
      const requestId = requireId("gate.status");
      const { cwd, branch } = msg;
      if (Object.keys(msg).some(key => !["v", "type", "id", "cwd", "branch"].includes(key))
          || typeof cwd !== "string" || !cwd.trim() || cwd.includes("\0")
          || (branch !== undefined && (typeof branch !== "string" || !branch.trim() || branch.includes("\0")))) {
        throw new ProtocolError("gate.status requires a workspace and optional branch", requestId);
      }
      return { type: "gate.status", id: requestId, cwd, ...(branch === undefined ? {} : { branch }) };
    }
    case "receipt.verify": {
      const requestId = requireId("receipt.verify");
      if (Object.keys(msg).some((key) => !["v", "type", "id"].includes(key))) throw new ProtocolError("receipt.verify does not accept additional fields", requestId);
      return { type: "receipt.verify", id: requestId };
    }
    case "steer": {
      const requestId = requireId("steer");
      const text = msg.text;
      if (typeof text !== "string" || !text.trim()) throw new ProtocolError("steer requires non-empty text", requestId);
      const attachments = attachmentIds(msg.attachment_ids, requestId);
      return { type: "steer", id: requestId, text, ...(attachments ? { attachment_ids: attachments } : {}) };
    }
    case "cancel":
      return { type: "cancel" };
    case "approve":
      return { type: "approve", id: requireId("approve"), always: msg.always === true };
    case "deny":
      return { type: "deny", id: requireId("deny") };
    case "answer": {
      const requestId = requireId("answer");
      if (typeof msg.question !== "string" || !/^[0-9a-f]{12}$/.test(msg.question)) throw new ProtocolError("answer requires question: the 12-character needsInput.id", requestId);
      if (msg.option !== "approve" && msg.option !== "decline") throw new ProtocolError("answer requires option: approve or decline", requestId);
      return { type: "answer", id: requestId, question: msg.question, option: msg.option };
    }
    case "checkpoint.choice": {
      const requestId = requireId("checkpoint.choice");
      const choices = ["read_only", "without_checkpoint", "retry", "allow_sensitive", "cancel", "other"] as const;
      if (!choices.includes(msg.choice as typeof choices[number])) throw new ProtocolError("checkpoint.choice requires a supported choice", requestId);
      return { type: "checkpoint.choice", id: requestId, choice: msg.choice as typeof choices[number] };
    }
    case "slash": {
      const requestId = requireId("slash");
      const command = msg.command;
      if (typeof command !== "string" || !command.trim()) throw new ProtocolError("slash requires command", requestId);
      return { type: "slash", id: requestId, command, args: typeof msg.args === "string" ? msg.args : "" };
    }
    case "child.subscribe":
    case "child.unsubscribe": {
      const key = msg.key as Record<string, unknown> | undefined;
      if (!key || ![key.session, key.parent, key.child].every(v => typeof v === "string" && v.length > 0 && Buffer.byteLength(v) <= 160))
        throw new ProtocolError("Child detail requires a bounded session, parent and child key");
      return { type: msg.type, key: { session: key.session as string, parent: key.parent as string, child: key.child as string } };
    }
    case "tool.detail": {
      const requestId = requireId("tool.detail");
      const evidence = msg.evidence;
      if (typeof evidence !== "string" || !evidence) throw new ProtocolError("tool.detail requires evidence", requestId);
      return { type: "tool.detail", id: requestId, evidence };
    }
    case "receipt":
      return { type: "receipt", id: requireId("receipt") };
    case "models.list":
      return { type: "models.list", id: requireId("models.list") };
    case "model.select": {
      const requestId = requireId("model.select");
      if (typeof msg.provider !== "string" || !msg.provider || typeof msg.model !== "string" || !msg.model.trim()) {
        throw new ProtocolError("model.select requires provider and model", requestId);
      }
      return { type: "model.select", id: requestId, provider: msg.provider, model: msg.model };
    }
    case "provider.connect": {
      const requestId = requireId("provider.connect");
      if (typeof msg.provider !== "string" || !msg.provider || typeof msg.method !== "string" || !msg.method) {
        throw new ProtocolError("provider.connect requires provider and method", requestId);
      }
      if (msg.key !== undefined && typeof msg.key !== "string") throw new ProtocolError("provider.connect key must be a string", requestId);
      if (msg.endpoint !== undefined && (typeof msg.endpoint !== "string" || !msg.endpoint || msg.endpoint.length > 2048 || /[\r\n\0]/.test(msg.endpoint))) {
        throw new ProtocolError("provider.connect endpoint must be a valid single-line URL", requestId);
      }
      return {
        type: "provider.connect", id: requestId, provider: msg.provider, method: msg.method,
        ...(typeof msg.key === "string" ? { key: msg.key } : {}),
        ...(typeof msg.endpoint === "string" ? { endpoint: msg.endpoint } : {}),
      };
    }
    case "provider.cancel":
      return { type: "provider.cancel", id: requireId("provider.cancel") };
    case "provider.local-cancel":
      return { type: "provider.local-cancel", id: requireId("provider.local-cancel") };
    case "provider.disconnect": {
      const requestId = requireId("provider.disconnect");
      if (typeof msg.provider !== "string" || !msg.provider) throw new ProtocolError("provider.disconnect requires provider", requestId);
      return { type: "provider.disconnect", id: requestId, provider: msg.provider };
    }
    case "shutdown":
      return { type: "shutdown" };
    default:
      throw new ProtocolError(`unknown message type: ${String(msg.type)}`, id);
  }
}

export function capText(text: string, max: number = MAX_TEXT_FIELD): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

/** CSI sequences, OSC sequences (BEL or ST terminated), then the remaining two-character escapes. */
const TERMINAL_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g;

export function stripEscapes(text: string): string {
  return text.replace(TERMINAL_ESCAPE, "");
}

/** Secrets redacted from text with terminal escape sequences removed: the shared first step of every operator-facing one-line projection. */
export function redactPlain(text: string): string {
  return redactSecrets(stripEscapes(text));
}

/** Operator-supplied text as shown to an operator or written to a record: escapes and control characters gone, secrets redacted, one line, capped. */
export function safeOperatorText(text: string, max = 300): string {
  return redactSecrets(stripEscapes(String(text)).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")).replace(/\s+/g, " ").trim().slice(0, max);
}

// Display only. No expansion, execution, or approval decisions. Reject partial matches.
export function shellTitle(args: Record<string, unknown>): string {
  const fallback = "Run shell command";
  const literalPath = (value: string) => value.length <= 100 && !value.startsWith("-")
    && /^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*\/?$/.test(value) && !value.split("/").includes("..");
  if (typeof args.command !== "string" || args.command.length > 4096 || /[^\x20-\x7e]/.test(args.command)) return fallback;
  // The only allowed redirection is a trailing literal /tmp filename and optional stderr merge.
  const redirect = / >>? *\/tmp\/[\w-][\w.-]*(?: 2>&1)?(?: &)?$/;
  let cwd = args.cwd ?? "";
  if (typeof cwd !== "string" || (cwd && !literalPath(cwd))) return fallback;
  const tokens = (text: string): string[] | undefined => {
    const parts: string[] = [];
    for (const token of text.trim().split(/ +/)) {
      if (!token || parts.length >= 64 || !/^[\w./:+-]+$/.test(token)) return;
      parts.push(token);
    }
    return parts;
  };
  let source = args.command.trim().replace(redirect, "");
  const cd = /^cd +(["']?)([\w./-]+)\1 +&& +/.exec(source);
  if (cd) {
    if (!literalPath(cd[2])) return fallback;
    cwd = cwd ? cwd + "/" + cd[2] : cd[2];
    source = source.slice(cd[0].length);
  }
  source = source.replace(/^nohup +/, "");
  // The 64-token bound covers the whole request (wrapper and `cd` prefix included), the body inside a wrapper before its
  // redirect is removed, and the command that remains, counting a quoted operand once.
  const count = (text: string) => (text.match(/'[^']*'|"[^"]*"|[^\s'"]+/g) ?? []).length;
  const shell = /^(?:ba)?sh +-c +(["'])(.*)\1$/.exec(source);
  if (shell) {
    if (shell[2].includes(shell[1])) return fallback;
    if (count(shell[2]) > 64) return fallback;
    // Inside double quotes the outer shell still expands these before the inner shell sees the text.
    if (shell[1] === '"' && /[$`\\]/.test(shell[2])) return fallback;
    source = shell[2].replace(redirect, "");
  }
  if (count(args.command) > 64 || count(source) > 64) return fallback;
  // Discovery commands. Each form is anchored and closed over a small allowlist, so a mutating predicate (find -delete,
  // -exec), a glob, an absolute or parent path, or a second path falls back. The title never echoes a pattern.
  const target = (value?: string) => {
    const dir = value && value !== "." && value !== "./" ? (cwd && cwd !== "." ? cwd + "/" + value.replace(/^\.\//, "") : value) : cwd;
    return dir && dir !== "." && dir !== "./" ? dir : undefined;
  };
  const titled = (bare: string, named: string, value?: string) => { const dir = target(value); return dir ? safeOperatorText(named + " · " + dir, 140) : bare; };
  const pathOk = (value?: string) => value === undefined || value === "." || literalPath(value);
  const globValue = "(?:'[\\w*?.\\[\\]/-]{1,60}'|\"[\\w*?.\\[\\]/-]{1,60}\"|[\\w.-]+)";
  const find = new RegExp(`^find(?: +([\\w./-]+))?((?: +(?:-(?:name|iname|path) +${globValue}|-type +[fdl]|-(?:maxdepth|mindepth) +\\d{1,2}|-print))*)$`).exec(source);
  if (find) return pathOk(find[1]) ? titled("Find files", "Find files", find[1]) : fallback;
  const listing = /^(?:ls(?: +-[aAdfFghHlpRrSstuUx1]{1,8})*|tree(?: +-[aAdfFghlpsSrtuUCnx1]{1,8}| +-L +\d{1,2})*)(?: +([\w./-]+))?$/.exec(source);
  if (listing) return pathOk(listing[1]) ? titled("List files", "List", listing[1]) : fallback;
  // Only argument-free options are accepted, per tool: `rg -E enc` and `rg -r text` take a value, so they fall back.
  const operand = "(?:'(?!-)[^'\\n]{1,80}'|\"(?!-)[^\"$`\\\\\\n]{1,80}\"|[\\w.:/+][\\w.:/+-]*)";
  const search = new RegExp(`^(?:rg(?: +-[nilwsvcHFaP]{1,8}){0,3}|grep(?: +-[rRnilEFwHhsIcvaP]{1,8}){0,3}) +${operand}(?: +([\\w./-]+))?$`).exec(source);
  if (search) return pathOk(search[1]) ? titled("Search repository", "Search", search[1]) : fallback;
  const words = tokens(source.replace(/(^| +)(["'])([\w./:+-]+)\2(?= |$)/g, "$1$3"));
  if (!words) return fallback;
  const action = words.join(" ");
  const label = (name: string, dir = cwd) => dir && dir !== "." ? safeOperatorText(name + " · " + dir, 140) : name;
  if (action === "npm run typecheck") return label("Typecheck");
  if (action === "npm test" || action === "npm run test") return label("Tests");
  const cargo = /^cargo (clippy|test)(?: --locked)?(?: --manifest-path ([\w./-]+)\/Cargo\.toml)?(?: --all-targets| --bin ([\w-]+))?(?: -- -D warnings)?$/.exec(action);
  if (cargo && (!cargo[2] || literalPath(cargo[2]))) return label(cargo[1] === "test" ? "Tests" : "Clippy", cargo[3] || cargo[2] || cwd);
  if (action === "git diff" || action === "git status" || action === "git log") return label("Git " + words[1]);
  return fallback;
}

export function toolSubject(args: Record<string, any>, tool?: string): string {
  if (tool === "spawn_subagent") return delegateProfile(args);
  if (tool === "steering_conflict" && Array.isArray(args.negates)) {
    const ids = args.negates.map((n: any) => safeOperatorText(String(n?.id ?? ""), 12)).join(", ");
    return safeOperatorText(`steering ${args.steering} negates ${ids}: ${args.text}`, 200);
  }
  const subject = args.path ?? args.file_path ?? args.command ?? args.url ?? args.query ?? args.name ?? "";
  return redactPlain(String(subject)).replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Copy of a turn with secrets redacted from its free-text fields; enums, counts, ids and hashes are left as-is. */
export function projectTurn(turn: TurnResult): TurnResult {
  const redactOptional = (text: string | undefined) => (text === undefined ? undefined : redactSecrets(text));
  return {
    ...turn,
    detail: redactOptional(turn.detail),
    verification: turn.verification ? { ...turn.verification, command: redactOptional(turn.verification.command) } : null,
    interruption: turn.interruption ? { ...turn.interruption, outstandingTool: redactOptional(turn.interruption.outstandingTool) } : null,
    inferenceFailure: turn.inferenceFailure ? { ...turn.inferenceFailure, message: redactSecrets(turn.inferenceFailure.message) } : null,
    ...(turn.convergence
      ? {
          convergence: {
            ...turn.convergence,
            evidence: redactSecrets(turn.convergence.evidence),
            attempts: turn.convergence.attempts.map((a) => ({
              ...a,
              command: redactSecrets(a.command),
              ...(a.failedCheck ? { failedCheck: redactSecrets(a.failedCheck) } : {}),
              ...(a.failingTests ? { failingTests: a.failingTests.map((t) => redactSecrets(t)) } : {}),
            })),
          },
        }
      : {}),
    ...(turn.turnEvidence
      ? { turnEvidence: { ...turn.turnEvidence, verifierRuns: turn.turnEvidence.verifierRuns.map((r) => ({ ...r, command: redactSecrets(r.command) })) } }
      : {}),
    ...(turn.providerRecovery
      ? {
          providerRecovery: turn.providerRecovery.map((r) => ({
            ...r,
            reason: redactOptional(r.reason),
            submissions: r.submissions.map((s) => ({ ...s, message: redactSecrets(s.message) })),
          })),
        }
      : {}),
  };
}

/** The notice key of every provider-wait line: one live row that each transition replaces. */
export const PROVIDER_STATUS_KEY = "provider.recovery";
export const STARTUP_PROVIDER_KEY = "provider.startup";

export interface StatusNotice {
  text: string;
  key: string;
  /** The raw cause (redacted); never part of `text`. */
  detail?: string;
}

/** What went wrong, in words an operator can act on. */
function providerProblemWords(record: ProviderRecoveryRecord): string {
  const last = record.submissions[record.submissions.length - 1];
  const status = last?.httpStatus;
  if (record.condition === "AUTH_FAILURE" || status === 401 || status === 403) return "the provider rejected the credentials";
  if (record.condition === "QUOTA_EXHAUSTED" || status === 402) return "the provider account is out of quota";
  if (record.condition === "RATE_LIMITED" || status === 429) return "the provider is rate limiting requests";
  if (record.condition === "OVERLOADED" || status === 503 || status === 529) return "the provider is overloaded";
  if (record.condition === "DRAINING") return "the provider is restarting";
  if (last?.kind === "timeout") return "the provider did not answer in time";
  if (last?.kind === "network_error" || record.condition === "TEMPORARILY_UNAVAILABLE") return "the provider cannot be reached";
  return "the provider returned an error";
}

function minutesWords(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 1 ? "under a minute" : `about ${minutes} min`;
}

function rawProviderCause(record: ProviderRecoveryRecord): string {
  const last = record.submissions[record.submissions.length - 1];
  const parts = [
    `condition ${record.condition}${last?.httpStatus ? `, HTTP ${last.httpStatus}` : ""}${last ? `, ${last.kind}, execution ${last.execution}` : ""}`,
    last?.message,
    record.reason ? `recovery: ${record.reason}` : undefined,
    last?.requestId ? `request ${last.requestId}` : undefined,
  ];
  return redactSecrets(scrubUrls(parts.filter(Boolean).join("\n")));
}

/**
 * The provider-wait status line for one recovery transition (PROBING produces none). Every transition carries the
 * same `key`, so the client shows one row that changes instead of a line per attempt (D-06).
 */
export function providerRecoveryStatus(record: ProviderRecoveryRecord, discardedPartialOutput: boolean): StatusNotice | undefined {
  if (record.state === "PROBING") return undefined;
  const detail = rawProviderCause(record);
  const where = record.endpoint ? ` at ${persistableEndpoint(record.endpoint)}` : "";
  const problem = providerProblemWords(record);
  switch (record.state) {
    case "WAITING": {
      const secs = record.nextAttemptAt ? Math.max(0, Math.round((Date.parse(record.nextAttemptAt) - Date.parse(record.updatedAt)) / 1000)) : 0;
      const left = minutesWords(Math.max(0, record.policy.deadlineMs - record.waitedMs));
      const discarded = discardedPartialOutput ? " The partial response was discarded." : "";
      const text = `Waiting for the model provider${where}: ${problem}. Retry ${record.submissions.length}, next attempt in ${secs}s; gives up in ${left}. Your work is kept. /details shows the raw error; esc cancels.${discarded}`;
      return { text: redactSecrets(text), key: PROVIDER_STATUS_KEY, detail };
    }
    case "RESUMED":
      return { text: `The model provider recovered after ${Math.round(record.waitedMs / 1000)}s; step ${record.step} resumed.`, key: PROVIDER_STATUS_KEY, detail: `Recovered; the earlier error was:\n${detail}` };
    case "CANCELLED":
      return { text: "Stopped waiting for the model provider.", key: PROVIDER_STATUS_KEY, detail };
    default:
      return {
        text: redactSecrets(`Nexus stopped retrying the model provider${where}: ${problem}. Check the connection or use /connect, then send your message again. /details shows the raw error.`),
        key: PROVIDER_STATUS_KEY,
        detail,
      };
  }
}

/** The answer to a prompt sent while the provider is still down: short, because the start-up notice already gave the steps. */
export function noProviderRefusal(problem: { endpoint: string; endpoints?: string[]; nothingThere?: boolean }): string {
  const named = problem.endpoints?.join(", ") ?? problem.endpoint;
  const why = problem.nothingThere === false ? `could not connect to ${named}` : `nothing answers at ${named}`;
  return redactSecrets(`Not sent: no model is connected (${why}). Use /connect or start a local model server, then send it again.`);
}

/** First run with nothing to talk to: what is missing, what to do next, where to read more. The raw cause goes in `detail`. */
export function noProviderNotice(problem: { kind: "unreachable" | "rejected"; endpoint: string; endpoints?: string[]; detail: string; blocking?: boolean; nothingThere?: boolean }): StatusNotice {
  if (problem.kind === "rejected" || problem.blocking === false) {
    // Only a warning: the start-up check can be refused where chat is not (a token not yet refreshed, a key limited to chat).
    // With several endpoints that failed, each is named and the wording does not say how each failed (the detail does).
    const many = (problem.endpoints?.length ?? 0) > 1;
    const verb = many ? "did not pass" : problem.kind === "rejected" ? "rejected the credentials on" : "did not answer";
    return {
      text: redactSecrets(
        `${many ? problem.endpoints!.join(", ") : problem.endpoint} ${verb} the start-up check. Nexus will still try your messages; ` +
          `if they fail, type /connect to sign in again or check the API key and the server. \`nexus doctor\` checks the setup.`,
      ),
      key: STARTUP_PROVIDER_KEY,
      detail: redactSecrets(problem.detail),
    };
  }
  const named = problem.endpoints?.join(", ") ?? problem.endpoint;
  const missing = problem.nothingThere === false ? `No model is connected: Nexus could not connect to ${named}.` : `No model is connected: nothing answers at ${named}.`;
  const text =
    `${missing} Next: type /connect to sign in or add an API key, or start a local model server (LM Studio, Ollama, llama.cpp) ` +
    `and send your message again. \`nexus doctor\` checks the setup; docs/CLOUD_PROVIDERS.md lists providers.`;
  return { text: redactSecrets(text), key: STARTUP_PROVIDER_KEY, detail: redactSecrets(problem.detail) };
}

/** Lines of a command's output carried in `tool.end` for the transcript preview. */
export const TOOL_PREVIEW_LINES = 8;

export interface ToolSummary {
  summary: string;
  lines: number;
  preview?: string;
  exit_code?: number | null;
  duration_ms?: number;
  timed_out?: boolean;
}

/**
 * What the transcript shows for a finished tool. A command's JSON result (`stdout`, `stderr`, `exit_code`) becomes a
 * real summary (`exit 0 · 122 lines`, or `no output`), the count of its output lines and a bounded preview of them;
 * other tools keep the first line of their output (or error) as the summary.
 */
export function toolSummary(success: boolean, output: string, error?: string): ToolSummary {
  const command = commandResult(output);
  if (command) {
    const body = [command.stdout.trimEnd(), command.stderr.trimEnd()].filter(Boolean).join("\n");
    const rows = body ? body.split(/\r?\n/) : [];
    const exit = command.timed_out ? "timed out" : command.exit_code === null ? "no exit code" : `exit ${command.exit_code}`;
    const failure = success ? "" : (error ?? "").split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
    const summary = failure && !failure.startsWith("{") ? failure : `${exit} · ${rows.length ? `${rows.length} line${rows.length === 1 ? "" : "s"}` : "no output"}`;
    return {
      summary: redactPlain(summary).replace(/\s+/g, " ").slice(0, MAX_SUMMARY),
      lines: rows.length,
      preview: (rows.length > TOOL_PREVIEW_LINES ? rows.slice(-TOOL_PREVIEW_LINES) : rows).map((row) => safeTerminal(row).slice(0, 400)).join("\n"),
      exit_code: command.exit_code,
      ...(command.duration_ms !== undefined ? { duration_ms: command.duration_ms } : {}),
      ...(command.timed_out ? { timed_out: true } : {}),
    };
  }
  const text = redactPlain(success ? output || "" : error || output || "").trim();
  const first = text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? (success ? "Completed" : "Tool failed");
  return { summary: first.replace(/\s+/g, " ").slice(0, MAX_SUMMARY), lines: text ? text.split(/\r?\n/).length : 0 };
}

/** The structured result of a shell command tool, when `output` is one. */
function commandResult(output: string): { stdout: string; stderr: string; exit_code: number | null; duration_ms?: number; timed_out?: boolean } | undefined {
  if (!output || output.trimStart()[0] !== "{") return undefined;
  try {
    const parsed = JSON.parse(output);
    if (parsed && typeof parsed === "object" && typeof parsed.stdout === "string" && "exit_code" in parsed) {
      return {
        stdout: parsed.stdout,
        stderr: typeof parsed.stderr === "string" ? parsed.stderr : "",
        exit_code: typeof parsed.exit_code === "number" ? parsed.exit_code : null,
        ...(typeof parsed.duration_ms === "number" ? { duration_ms: parsed.duration_ms } : {}),
        ...(parsed.timed_out === true ? { timed_out: true } : {}),
      };
    }
  } catch {}
  return undefined;
}
