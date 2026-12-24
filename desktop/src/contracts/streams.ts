import { randomUUID } from "node:crypto";
import { DesktopError, LIMITS, sameScope, type Scope } from "./protocol.js";
import type { Send } from "./rpc.js";

/** Credit is consumed before sending. Producers wait without buffering output. */
export class StreamRegistry {
  private streams = new Map<string, Stream>();
  constructor(private readonly send: Send) {}
  open(scope: Scope): Stream {
    if (this.streams.size >= LIMITS.session / LIMITS.stream) throw new DesktopError("overflow", "Too many streams");
    const stream = new Stream(scope, this.send, () => this.streams.delete(stream.id));
    this.streams.set(stream.id, stream); return stream;
  }
  credit(scope: Scope, id: string, bytes: number): void {
    const stream = this.streams.get(id);
    if (!stream || !sameScope(scope, stream.scope)) throw new DesktopError("denied", "Foreign stream");
    stream.credit(bytes);
  }
  cancel(scope: Scope, id: string): void {
    const stream = this.streams.get(id);
    if (!stream || !sameScope(scope, stream.scope)) throw new DesktopError("denied", "Foreign stream");
    stream.end("cancelled");
  }
  close(): void { for (const s of [...this.streams.values()]) s.end("cancelled"); }
}
export class Stream {
  readonly id = randomUUID();
  private seq = 0;
  private outstanding = 0;
  private ended = false;
  private wake?: () => void;
  private writing = false;
  constructor(readonly scope: Scope, private readonly send: Send, private readonly remove: () => void) {}
  async write(data: Buffer, signal?: AbortSignal): Promise<void> {
    if (this.writing || data.length === 0 || data.length > LIMITS.chunk) throw new DesktopError("invalid", "Invalid stream write");
    this.writing = true;
    try {
      while (!this.ended && !signal?.aborted && this.outstanding + data.length > LIMITS.stream) {
        await new Promise<void>(resolve => {
          const wake = () => { signal?.removeEventListener("abort", wake); this.wake = undefined; resolve(); };
          this.wake = wake; signal?.addEventListener("abort", wake, { once: true });
        });
      }
      if (this.ended || signal?.aborted) throw new DesktopError("cancelled", "Stream cancelled");
      this.outstanding += data.length;
      this.send({ jsonrpc: "2.0", method: "stream.event", params: { ...this.scope, stream: this.id, seq: this.seq++, data: data.toString("base64") } });
    } finally { this.writing = false; }
  }
  credit(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > this.outstanding) throw new DesktopError("invalid", "Invalid credit");
    this.outstanding -= bytes; this.wake?.();
  }
  end(terminal: "complete" | "cancelled" | "failed"): void {
    if (this.ended) return;
    this.ended = true; this.wake?.(); this.remove();
    this.send({ jsonrpc: "2.0", method: "stream.event", params: { ...this.scope, stream: this.id, seq: this.seq++, terminal } });
  }
}
