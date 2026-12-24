import { DesktopError, LIMITS } from "./protocol.js";

export function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length > LIMITS.frame) throw new DesktopError("overflow", "Frame too large");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}
/** Incremental parser. At most one bounded header and one bounded body are retained. */
export class FrameDecoder {
  private header: number[] = [];
  private body?: Buffer;
  private offset = 0;
  push(chunk: Buffer): unknown[] {
    const messages: unknown[] = [];
    for (let i = 0; i < chunk.length;) {
      if (!this.body) {
        this.header.push(chunk[i++]);
        if (this.header.length > 64) throw new DesktopError("invalid", "Invalid frame header");
        const n = this.header.length;
        if (n < 4 || this.header.slice(n - 4).join(",") !== "13,10,13,10") continue;
        const match = /^Content-Length: ([1-9][0-9]*)\r\n\r\n$/.exec(Buffer.from(this.header).toString("ascii"));
        const length = match ? Number(match[1]) : 0;
        if (!length || length > LIMITS.frame) throw new DesktopError("invalid", "Invalid frame length");
        this.body = Buffer.allocUnsafe(length); this.header = []; this.offset = 0;
      } else {
        const count = Math.min(this.body.length - this.offset, chunk.length - i);
        chunk.copy(this.body, this.offset, i, i + count); i += count; this.offset += count;
        if (this.offset === this.body.length) {
          try { messages.push(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(this.body))); }
          catch { throw new DesktopError("invalid", "Invalid frame body"); }
          this.body = undefined; this.offset = 0;
        }
      }
    }
    return messages;
  }
  finish(): void {
    if (this.body || this.header.length) throw new DesktopError("invalid", "Truncated frame");
  }
}
