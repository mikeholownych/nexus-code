import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

export type WriteFault = (call: number, requested: number) => number | Error;

/** Intercepts writes to one file only (other descriptors are untouched), so the fault cannot leak into the runner. */
export function withFileWriteFault<T>(target: string | ((file: string) => boolean), fault: WriteFault, run: () => T): T {
  const originalOpen = fs.openSync;
  const originalWrite = fs.writeSync;
  const originalClose = fs.closeSync;
  const watched = new Set<number>();
  let call = 0;
  (fs as any).openSync = (file: fs.PathLike, ...args: unknown[]) => {
    const fd = (originalOpen as any)(file, ...args);
    if (typeof file === "string" && (typeof target === "string" ? path.resolve(file) === path.resolve(target) : target(path.resolve(file)))) watched.add(fd);
    return fd;
  };
  (fs as any).closeSync = (fd: number) => { watched.delete(fd); return originalClose(fd); };
  (fs as any).writeSync = (fd: number, data: string | NodeJS.ArrayBufferView, ...args: unknown[]) => {
    if (!watched.has(fd)) return (originalWrite as any)(fd, data, ...args);
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const offset = typeof data === "string" ? 0 : ((args[0] as number | undefined) ?? 0);
    const length = typeof data === "string" ? bytes.length : ((args[1] as number | undefined) ?? bytes.length - offset);
    const outcome = fault(call++, length);
    if (outcome instanceof Error) throw outcome;
    if (outcome <= 0) return 0;
    return originalWrite(fd, bytes, offset, Math.min(outcome, length), null);
  };
  syncBuiltinESMExports();
  try { return run(); }
  finally {
    (fs as any).openSync = originalOpen;
    (fs as any).writeSync = originalWrite;
    (fs as any).closeSync = originalClose;
    syncBuiltinESMExports();
  }
}
