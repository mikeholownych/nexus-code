import { z } from "zod";
import type { Stream } from "../contracts/streams.js";
import { safe } from "./redact.js";

export type ChildKey = { session: string; parent: string; child: string };
const field = z.string().min(1).max(160).refine(s => Buffer.byteLength(s) <= 160);
const key = { session: field, parent: field, child: field };
const kind = z.enum(["progress", "tool", "rules", "inputs", "gate", "waiver", "approval", "status"]);
const entry = z.object({ ...key, seq: z.number().int().positive(), kind, text: z.string().max(2048) });
const snapshot = z.object({ ...key, seq: z.number().int().nonnegative(), lost: z.boolean(),
  events: z.array(entry).max(128), decisions: z.record(z.string(), z.string().max(2048)) });
const matches = (a: ChildKey, b: ChildKey) => a.session === b.session && a.parent === b.parent && a.child === b.child;

/** A display only subscription. Missing sequence numbers require a fresh bounded snapshot. */
export class ChildWatch {
  private seq: number | null = null;
  private queue: Buffer[] = [];
  private bytes = 0;
  private writing = false;
  private ended = false;
  private waiting = true;
  constructor(readonly key: ChildKey, private readonly stream: Stream,
    private readonly send: (type: "child.subscribe" | "child.unsubscribe", key: ChildKey) => void,
    private readonly release: () => void) {
    stream.whenEnded(() => this.close());
  }
  open() { this.send("child.subscribe", this.key); }
  private push(value: object) {
    const b = Buffer.from(JSON.stringify(value));
    if (b.length > 12000 || this.queue.length >= 128 || this.bytes + b.length > 65536) {
      this.refresh(); return;
    }
    this.queue.push(b); this.bytes += b.length; void this.drain();
  }
  private async drain() {
    if (this.writing) return;
    this.writing = true;
    try {
      while (!this.ended && this.queue.length) {
        const b = this.queue.shift()!; this.bytes -= b.length; await this.stream.write(b);
      }
    } catch { this.stream.end("failed"); }
    finally { this.writing = false; }
  }
  private refresh() {
    if (this.ended || this.waiting) return;
    this.waiting = true; this.seq = null; this.queue = []; this.bytes = 0;
    this.queue.push(Buffer.from(JSON.stringify({ type: "gap" }))); this.bytes = this.queue[0].length;
    try { this.send("child.unsubscribe", this.key); this.send("child.subscribe", this.key); }
    catch { this.stream.end("failed"); return; }
    void this.drain();
  }
  accept(type: string, value: unknown) {
    if (this.ended) return;
    if (type === "child.snapshot") {
      const p = snapshot.safeParse(value);
      if (!p.success || !matches(p.data, this.key) || Buffer.byteLength(JSON.stringify(value)) > 65536) return;
      if (!this.waiting && this.seq !== null && p.data.seq < this.seq) return;
      if (p.data.events.some(e => !matches(e, this.key) || e.seq > p.data.seq)) return;
      this.waiting = false; this.seq = p.data.seq;
      const decisions = Object.fromEntries(Object.entries(p.data.decisions)
        .filter(([k]) => ["rules", "inputs", "gate", "waiver", "approval", "status"].includes(k))
        .map(([k, v]) => [k, safe(v, 2048)]));
      let last = 0, lost = p.data.lost;
      const events = p.data.events.filter(e => {
        if (e.seq <= last) { lost = true; return false; }
        if (last && e.seq !== last + 1) lost = true;
        last = e.seq; return true;
      });
      this.push({ type: "snapshot", lost, seq: p.data.seq, decisions });
      for (const e of events) { if (this.waiting) break; this.push({ type: "event", kind: e.kind, seq: e.seq, text: safe(e.text, 2048) }); }
    } else if (type === "child.detail") {
      const p = entry.safeParse(value);
      if (!p.success || !matches(p.data, this.key) || this.waiting || this.seq === null || p.data.seq <= this.seq) return;
      if (p.data.seq !== this.seq + 1) { this.refresh(); return; }
      this.seq = p.data.seq; this.push({ type: "event", kind: p.data.kind, seq: p.data.seq, text: safe(p.data.text, 2048) });
    }
  }
  close() {
    if (this.ended) return;
    this.ended = true; this.queue = []; this.bytes = 0;
    try { this.send("child.unsubscribe", this.key); } catch { /* transport closed */ }
    this.release(); this.stream.end("cancelled");
  }
}
