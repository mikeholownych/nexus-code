import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Socket } from "node:net";
import { getBuildIdentity } from "../build_identity.js";
import { buildMcpEnvironment } from "../mcp.js";
import { redactSecrets } from "../ui.js";
import type { IntegratorLoad } from "./hooks.js";
import { decodeStrictUtf8, parseStrictJson } from "./strict_json.js";

export type Registration = Extract<IntegratorLoad, { state: "registered" }>;
export type SessionKind = "agent" | "subagent" | "operation_unit" | "sidecar" | "acp" | "serve_mcp" | "bang_command";
export type Failure = "UNAVAILABLE" | "TIMEOUT" | "MALFORMED" | "CANCELLED";
export type Answer = { decision: "none" | "deny" | "escalate"; reason: string } | { failure: Failure };
const LIMIT = 1024 * 1024;
export const EVENT_QUEUE_LIMIT = 1024;
export const ANNOTATIONS_PER_CALL = 16;
/** What an integrator may hand back about a call. Nexus stores it by id and hash and never reads it again. */
export interface Annotation { call_id: string; id: string; sha256: string }
const active = new Set<IntegratorTransport>();
let listening = false;

/** A process owns its pending requests. A late reply cannot satisfy a request on its replacement. */
export class IntegratorTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, { line: string; resolve: (reply: Answer) => void }>();
  private partial = Buffer.alloc(0);
  private stderr = Buffer.alloc(0);
  private readonly events: string[] = [];
  /** Calls the caller gave up on while the peer was still deciding. Their late answers are ignored, not malformed. */
  private readonly cancelled = new Set<string>();
  private accepted: string[] = [];
  private finishHello!: (ok: boolean) => void;
  readonly handshake = new Promise<boolean>(resolve => { this.finishHello = resolve; });
  version = "";
  closed = false;
  /** Observe-only events lost to a full queue, a closed process or a peer that does not take events. */
  dropped = 0;
  onAnnotation?: (annotation: Annotation) => void;

  constructor(private readonly loaded: Registration, cwd: string, kind: SessionKind) {
    const env = buildMcpEnvironment();
    delete env.NODE_PATH;
    const child = this.child = spawn(loaded.program, loaded.registration.command.slice(1), {
      cwd, env, detached: process.platform !== "win32", windowsHide: true,
    });
    active.add(this);
    if (!listening) {
      listening = true;
      process.once("exit", () => { for (const peer of active) peer.close(); });
    }
    child.unref();
    for (const pipe of [child.stdin, child.stdout, child.stderr]) {
      (pipe as Socket).unref?.();
      pipe.on("error", () => this.close());
    }
    child.on("error", () => this.close());
    child.on("close", () => this.close());
    child.stdout.on("end", () => this.close());
    child.stdin.on("drain", () => this.flush());
    child.stderr.on("data", (chunk: Buffer) => {
      const space = 65536 - this.stderr.length;
      if (space > 0) this.stderr = Buffer.concat([this.stderr, chunk.subarray(0, space)]);
    });
    child.stdout.on("data", (data: Buffer) => this.receive(data));
    child.stdin.write(JSON.stringify({ type: "hello", schema_version: 1, nexus_version: getBuildIdentity().version,
      platform: process.platform, session_kind: kind }) + "\n");
  }

  close(failure: Failure = "UNAVAILABLE"): void {
    if (this.closed) return;
    this.closed = true;
    this.finishHello(false);
    active.delete(this);
    for (const item of this.pending.values()) item.resolve({ failure });
    this.pending.clear();
    this.dropped += this.events.length;
    this.events.length = 0;
    const child = this.child;
    try {
      // Never signal a recycled process group after observing the child exit.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      }
    } catch { /* already gone */ }
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.destroy();
    // Diagnostics are never forwarded to the model or the operator.
    this.stderr = Buffer.from(redactSecrets(this.stderr.toString())).subarray(0, 65536);
  }

  decide(message: { call_id: string }, signal?: AbortSignal): Promise<Answer> {
    const id = message.call_id;
    const line = JSON.stringify(message) + "\n";
    if (signal?.aborted) return Promise.resolve({ failure: "CANCELLED" });
    if (this.closed) return Promise.resolve({ failure: "UNAVAILABLE" });
    if (Buffer.byteLength(line) > LIMIT || this.pending.has(id)) return Promise.resolve({ failure: "MALFORMED" });
    return new Promise(resolve => {
      // Cancelling one call must not take down the process the other pending calls share.
      const cancel = () => {
        const item = this.pending.get(id);
        if (!item) return;
        this.cancelled.add(id);
        if (this.cancelled.size > 64) this.cancelled.delete(this.cancelled.values().next().value!);
        item.resolve({ failure: "CANCELLED" });
      };
      const timer = setTimeout(() => this.close("TIMEOUT"), this.loaded.registration.decision_deadline_ms);
      signal?.addEventListener("abort", cancel, { once: true });
      this.pending.set(id, { line, resolve: reply => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        this.pending.delete(id);
        resolve(reply);
      } });
      if (this.version) this.child.stdin.write(line);
    });
  }

  /**
   * Queue one observe-only event. It never waits and never fails the caller: a full queue drops the oldest event and
   * counts it. Events are written only while the pipe has room, so a decision request is never stuck behind them.
   */
  observe(line: string): void {
    if (this.closed) { this.dropped++; return; }
    if (this.events.length >= EVENT_QUEUE_LIMIT) { this.events.shift(); this.dropped++; }
    this.events.push(line);
    this.flush();
  }

  private flush(): void {
    if (this.closed || !this.version) return;
    if (!this.accepted.includes("event")) { this.dropped += this.events.length; this.events.length = 0; return; }
    while (this.events.length && !this.child.stdin.writableNeedDrain) this.child.stdin.write(this.events.shift()!);
  }

  private receive(chunk: Buffer): void {
    while (chunk.length && !this.closed) {
      const end = chunk.indexOf(10);
      const piece = end < 0 ? chunk : chunk.subarray(0, end);
      if (piece.length + this.partial.length >= LIMIT) return this.close("MALFORMED");
      this.partial = Buffer.concat([this.partial, piece]);
      if (end < 0) return;
      try {
        this.accept(parseStrictJson(decodeStrictUtf8(this.partial)));
      } catch { return this.close(this.version ? "MALFORMED" : "UNAVAILABLE"); }
      this.partial = Buffer.alloc(0);
      chunk = chunk.subarray(end + 1);
    }
  }

  private accept(value: unknown): void {
    if (!value || typeof value !== "object") throw new Error("Invalid response");
    const reply = value as Record<string, unknown>;
    if (this.version && reply.type === "annotation") return this.annotate(reply);
    if (!this.version) {
      if (reply.type !== "hello" || reply.schema_version !== 1 || reply.name !== this.loaded.registration.name ||
          typeof reply.version !== "string" || !/^[\w.+-]{1,64}$/.test(reply.version) ||
          !Array.isArray(reply.accepts) || !reply.accepts.includes("decide")) return this.close();
      this.version = reply.version;
      this.finishHello(true);
      this.accepted = reply.accepts.filter((item): item is string => typeof item === "string");
      for (const request of this.pending.values()) this.child.stdin.write(request.line);
      this.flush();
      return;
    }
    const { call_id, decision, reason } = reply;
    if (reply.type === "decision" && typeof call_id === "string" && this.cancelled.delete(call_id)) return;
    const request = typeof call_id === "string" && this.pending.get(call_id);
    if (!request || reply.type !== "decision" || typeof reason !== "string" || reason.length > 500 ||
        (decision !== "none" && decision !== "deny" && decision !== "escalate")) return this.close("MALFORMED");
    request.resolve({ decision, reason });
  }

  /** An annotation is untrusted data about a call. A malformed one is dropped; it never ends the session or alters a decision. */
  private annotate(reply: Record<string, unknown>): void {
    const { call_id, id, sha256 } = reply;
    if (Object.keys(reply).some(key => !["type", "call_id", "id", "sha256"].includes(key))) return;
    if (typeof call_id !== "string" || typeof id !== "string" || typeof sha256 !== "string") return;
    if (!/^[\w.:-]{1,128}$/.test(id) || !/^[0-9a-f]{64}$/.test(sha256) || call_id.length > 128) return;
    this.onAnnotation?.({ call_id, id, sha256 });
  }
}
