import { z } from "zod";
import { randomUUID } from "node:crypto";
import { DesktopError, LIMITS, operations, requestSchema, responseSchema, sameScope, eventSchema, validateInput, scopeSchema, id as wireId, type Method, type Input, type Output, type Scope } from "./protocol.js";

export type Send = (message: unknown) => void;
type Pending = { scope?: Scope; method: Method; resolve: (v: unknown) => void; reject: (e: Error) => void; cleanup: () => void };
export class RpcClient {
  private pending = new Map<string, Pending>();
  private streams = new Map<string, { scope: Scope; seq: number; bytes: number; receive: (data: Buffer | null, terminal?: string) => void }>();
  private closed = false;
  private early = new Map<string, { data: Buffer | null; terminal?: string }[]>();
  private retired = new Map<string, { scope?: Scope }>();
  private retire(id: string, scope?: Scope): void {
    if (this.retired.size >= 256) this.retired.delete(this.retired.keys().next().value!);
    this.retired.set(id, { scope });
  }
  constructor(private readonly send: Send) {}
  request<M extends Method>(method: M, params: Input<M>, signal?: AbortSignal): Promise<Output<M>> {
    validateInput(method, params);
    if (this.closed) return Promise.reject(new DesktopError("disconnected", "Connection closed"));
    if (signal?.aborted) return Promise.reject(new DesktopError("cancelled", "Cancelled"));
    if (this.pending.size >= 256) return Promise.reject(new DesktopError("overflow", "Too many requests"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const abort = () => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        this.retire(id, pending.scope);
        try { this.send({ jsonrpc: "2.0", method: "request.cancel", params: { id } }); } catch { /* disconnected */ }
        cleanup(); reject(new DesktopError("cancelled", "Cancelled"));
      };
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        this.retire(id, pending.scope);
        try { this.send({ jsonrpc: "2.0", method: "request.cancel", params: { id } }); } catch { /* disconnected */ }
        cleanup(); reject(new DesktopError("timeout", "Request timed out"));
      }, LIMITS.leaseMs);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
      this.pending.set(id, { scope: params as unknown as Scope, method, resolve: v => resolve(v as Output<M>), reject, cleanup });
      signal?.addEventListener("abort", abort, { once: true });
      try { this.send({ jsonrpc: "2.0", id, method, params }); }
      catch { this.pending.delete(id); cleanup(); reject(new DesktopError("disconnected", "Send failed")); }
    });
  }
  registerStream(stream: string, scope: Scope, receive: (data: Buffer | null, terminal?: string) => void): void {
    if (this.closed) throw new DesktopError("denied", "Invalid stream");
    const queued = this.early.get(stream);
    const existing = this.streams.get(stream);
    if (queued && !existing) { this.early.delete(stream); for (const event of queued) receive(event.data, event.terminal); return; }
    if (existing) {
      if (!this.early.has(stream) || !sameScope(existing.scope, scope)) throw new DesktopError("denied", "Invalid stream");
      existing.receive = receive;
      const queued = this.early.get(stream)!; this.early.delete(stream);
      for (const event of queued) receive(event.data, event.terminal);
      return;
    }
    if (this.streams.size >= LIMITS.session / LIMITS.stream) throw new DesktopError("denied", "Invalid stream");
    this.streams.set(stream, { scope, seq: 0, bytes: 0, receive });
  }
  receive(message: unknown): void {
    const event = eventSchema.safeParse(message);
    if (event.success) {
      const p = event.data.params, s = this.streams.get(p.stream);
      if (!s || !sameScope(s.scope, p) || p.seq !== s.seq) throw new DesktopError("denied", "Unexpected stream event");
      if (p.data !== undefined) {
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(p.data)) throw new DesktopError("invalid", "Invalid stream data");
        const data = Buffer.from(p.data, "base64");
        if (data.length > LIMITS.chunk || s.bytes + data.length > LIMITS.stream) throw new DesktopError("overflow", "Stream credit exceeded");
        s.seq++; s.bytes += data.length; s.receive(data);
      } else { this.streams.delete(p.stream); s.receive(null, p.terminal); }
      return;
    }
    const response = responseSchema.safeParse(message);
    if (!response.success) throw new DesktopError("invalid", "Invalid response");
    const r = response.data, pending = this.pending.get(r.id);
    if (!pending) {
      const retired = this.retired.get(r.id);
      if (!retired) throw new DesktopError("denied", "Unexpected response");
      this.retired.delete(r.id);
      const stream = "result" in r && r.result && typeof r.result === "object" ? (r.result as { stream?: unknown }).stream : undefined;
      if (typeof stream === "string" && retired.scope?.workspaceId && retired.scope.generation) {
        if (!this.streams.has(stream) && this.streams.size < 256) {
          const scope = retired.scope;
          this.streams.set(stream, { scope, seq: 0, bytes: 0, receive: data => {
            if (data) {
              try { this.acknowledge(stream, data.length); } catch { this.streams.delete(stream); }
            } else this.streams.delete(stream);
          } });
        }
        try { this.send({ jsonrpc: "2.0", method: "stream.cancel", params: { ...retired.scope, stream } }); } catch { /* disconnected */ }
      }
      return;
    }
    this.pending.delete(r.id); pending.cleanup();
    if ("error" in r) pending.reject(new DesktopError(r.error.reason, r.error.message));
    else {
      const result = operations[pending.method].output.safeParse(r.result);
      if (!result.success) { pending.reject(new DesktopError("invalid", "Invalid result")); throw new DesktopError("invalid", "Invalid result"); }
      const value = result.data as unknown as { stream?: string };
      if (value && typeof value.stream === "string" && pending.scope?.workspaceId && pending.scope?.generation) {
        const stream = value.stream;
        if (this.streams.has(stream) || this.streams.size >= LIMITS.session / LIMITS.stream) {
          pending.reject(new DesktopError("overflow", "Too many streams")); return;
        }
        const queue: { data: Buffer | null; terminal?: string }[] = [];
        this.early.set(stream, queue);
        this.streams.set(stream, { scope: pending.scope, seq: 0, bytes: 0, receive: (data, terminal) => { queue.push({ data, terminal }); } });
      }
      pending.resolve(result.data);
    }
  }
  cancelStream(stream: string): void {
    const s = this.streams.get(stream);
    if (!s) throw new DesktopError("denied", "Unknown stream");
    this.send({ jsonrpc: "2.0", method: "stream.cancel", params: { ...s.scope, stream } });
  }
  acknowledge(stream: string, bytes: number): void {
    const s = this.streams.get(stream);
    if (!s || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > s.bytes) throw new DesktopError("invalid", "Invalid credit");
    s.bytes -= bytes;
    this.send({ jsonrpc: "2.0", method: "stream.credit", params: { ...s.scope, stream, bytes } });
  }
  close(): void {
    this.closed = true;
    for (const p of this.pending.values()) { p.cleanup(); p.reject(new DesktopError("disconnected", "Connection closed")); }
    this.pending.clear(); this.retired.clear();
    for (const s of this.streams.values()) s.receive(null, "failed");
    this.streams.clear(); this.early.clear();
  }
}

export type Handler = (params: unknown, signal: AbortSignal) => Promise<unknown> | unknown;
const cancelNotice = z.object({ jsonrpc: z.literal("2.0"), method: z.literal("request.cancel"), params: z.object({ id: wireId }).strict() }).strict();
const creditNotice = z.object({ jsonrpc: z.literal("2.0"), method: z.literal("stream.credit"), params: scopeSchema.extend({ stream: wireId, bytes: z.number().int().positive().max(262144) }).strict() }).strict();
const streamCancelNotice = z.object({ jsonrpc: z.literal("2.0"), method: z.literal("stream.cancel"), params: scopeSchema.extend({ stream: wireId }).strict() }).strict();
interface StreamControls { activate?(stream: string): void; credit(scope: Scope, stream: string, bytes: number): void; cancel(scope: Scope, stream: string): void; close(): void }
export class RpcServer {
  private active = new Map<string, AbortController>();
  constructor(private readonly send: Send, private readonly handlers: Partial<Record<Method, Handler>>, private readonly streams?: StreamControls) {}
  async receive(message: unknown): Promise<void> {
    const cancel = cancelNotice.safeParse(message);
    if (cancel.success) { this.active.get(cancel.data.params.id)?.abort(); return; }
    const credit = creditNotice.safeParse(message);
    if (credit.success && this.streams) { this.streams.credit(credit.data.params, credit.data.params.stream, credit.data.params.bytes); return; }
    const stop = streamCancelNotice.safeParse(message);
    if (stop.success && this.streams) { this.streams.cancel(stop.data.params, stop.data.params.stream); return; }
    const parsed = requestSchema.safeParse(message);
    if (!parsed.success) throw new DesktopError("invalid", "Invalid request envelope");
    const { id, method, params } = parsed.data;
    const respondError = (reason: DesktopError["reason"], message: string) => this.send({ jsonrpc: "2.0", id, error: { reason, message } });
    if (!Object.hasOwn(operations, method) || !Object.hasOwn(this.handlers, method)) { respondError("denied", "Method unavailable"); return; }
    const m = method as Method;
    if (this.active.has(id) || this.active.size >= 256) { respondError("denied", "Request rejected"); return; }
    const input = operations[m].input.safeParse(params);
    if (!input.success) { respondError("invalid", "Invalid request"); return; }
    const controller = new AbortController(); this.active.set(id, controller);
    try {
      const result = await this.handlers[m]!(input.data, controller.signal);
      if (controller.signal.aborted) { respondError("cancelled", "Cancelled"); return; }
      const output = operations[m].output.parse(result);
      this.send({ jsonrpc: "2.0", id, result: output });
      if (output && typeof output === "object" && "stream" in output && typeof output.stream === "string") this.streams?.activate?.(output.stream);
    } catch (e) {
      respondError(e instanceof DesktopError ? e.reason : "unknown", e instanceof DesktopError ? e.message.slice(0, 240) : "Host operation failed");
    } finally { this.active.delete(id); }
  }
  close(): void { for (const c of this.active.values()) c.abort(); this.active.clear(); this.streams?.close(); }
}
