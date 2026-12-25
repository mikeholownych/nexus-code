import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DesktopError, LIMITS, sameScope, type Scope } from "../contracts/protocol.js";
import { nativeSegments, parseWorkspaceUri, workspaceUri } from "../contracts/uri.js";

export class Workspace {
  private constructor(readonly scope: Scope, private readonly rootPath: string, readonly identity: { dev: number; ino: number }) {}
  static async open(root: string, trusted: boolean): Promise<Workspace> {
    if (!trusted) throw new DesktopError("denied", "Workspace trust required");
    if (!path.isAbsolute(root)) throw new DesktopError("invalid", "Absolute root required");
    const resolved = await fs.realpath(root);
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) throw new DesktopError("invalid", "Directory required");
    return new Workspace({ workspaceId: randomUUID(), generation: randomUUID() }, resolved, { dev: stat.dev, ino: stat.ino });
  }
  get root(): string { return workspaceUri(this.scope.workspaceId); }
  get displayPath(): string { return this.rootPath; }
  check(scope: Scope): void {
    if (!sameScope(this.scope, scope)) throw new DesktopError("denied", "Foreign workspace");
  }
  async read(scope: Scope, uri: string): Promise<{ uri: string; revision: string; text: string }> {
    this.check(scope);
    const parts = nativeSegments(parseWorkspaceUri(uri, this.scope.workspaceId), process.platform);
    if (!parts.length) throw new DesktopError("invalid", "File required");
    let target = this.rootPath;
    for (const part of parts) {
      target = path.join(target, part);
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink()) throw new DesktopError("denied", "Links are not permitted");
    }
    const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const st = await handle.stat();
      const real = await fs.realpath(target);
      const relative = path.relative(this.rootPath, real);
      if (!relative || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) throw new DesktopError("denied", "Outside workspace");
      const current = await fs.stat(real);
      if (!st.isFile() || st.dev !== current.dev || st.ino !== current.ino) throw new DesktopError("denied", "File changed");
      if (st.size > LIMITS.chunk * 10) throw new DesktopError("overflow", "File too large");
      const buf = Buffer.alloc(Math.min(st.size + 1, LIMITS.chunk * 10 + 1));
      let bytesRead = 0;
      while (bytesRead < st.size) {
        const part = await handle.read(buf, bytesRead, st.size - bytesRead, bytesRead);
        if (!part.bytesRead) throw new DesktopError("conflict", "File changed");
        bytesRead += part.bytesRead;
      }
      const after = await handle.stat();
      if (after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs)
        throw new DesktopError("conflict", "File changed");
      const bytes = buf.subarray(0, bytesRead);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return { uri, revision: createHash("sha256").update(bytes).digest("hex"), text };
    } finally { await handle.close(); }
  }
}
