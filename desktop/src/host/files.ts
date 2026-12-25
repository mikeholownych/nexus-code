import * as fs from "node:fs/promises";
import * as path from "node:path";
import { constants, watch, type FSWatcher } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { DesktopError, LIMITS } from "../contracts/protocol.js";
import { DOCUMENT_TEXT_LIMIT } from "../contracts/features.js";
import { nativeSegments, parseWorkspaceUri, workspaceUri } from "../contracts/uri.js";
import type { Workspace } from "./workspace.js";

export const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
type Encoding = "utf8" | "utf16le" | "utf16be" | "latin1";
function decode(bytes: Buffer): { text: string; encoding: Encoding; bom: boolean } {
  let encoding: Encoding = "utf8", offset = 0;
  if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) offset = 3;
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) { encoding = "utf16le"; offset = 2; }
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) { encoding = "utf16be"; offset = 2; }
  try {
    const text = new TextDecoder(encoding === "utf16le" ? "utf-16le" : encoding === "utf16be" ? "utf-16be" : "utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(offset));
    if (text.includes("\0")) throw new DesktopError("invalid", "Binary file");
    return { text, encoding, bom: offset > 0 };
  } catch (e) {
    if (offset || e instanceof DesktopError || bytes.includes(0)) throw new DesktopError("invalid", "Unsupported file encoding");
    return { text: bytes.toString("latin1"), encoding: "latin1", bom: false };
  }
}
function encode(text: string, encoding: Encoding, bom: boolean): Buffer {
  if (encoding === "latin1" && [...text].some(c => c.codePointAt(0)! > 255)) throw new DesktopError("invalid", "Text cannot be represented in this encoding");
  let bytes = Buffer.from(text, encoding === "utf8" ? "utf8" : encoding === "latin1" ? "latin1" : "utf16le");
  if (encoding === "utf16be") bytes = bytes.swap16();
  if (!bom) return bytes;
  return Buffer.concat([Buffer.from(encoding === "utf8" ? [0xef, 0xbb, 0xbf] : encoding === "utf16le" ? [0xff, 0xfe] : [0xfe, 0xff]), bytes]);
}

export class Files {
  private writes = new Set<string>();
  private watchers = new Set<FSWatcher>();
  constructor(private readonly workspace: Workspace) {}
  async resolve(uri: string): Promise<string> {
    const parts = nativeSegments(parseWorkspaceUri(uri, this.workspace.scope.workspaceId), process.platform);
    let target = this.workspace.displayPath;
    for (const part of parts) {
      target = path.join(target, part);
      if ((await fs.lstat(target)).isSymbolicLink()) throw new DesktopError("denied", "Links are not permitted");
    }
    const real = await fs.realpath(target), rel = path.relative(this.workspace.displayPath, real);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new DesktopError("denied", "Outside workspace");
    return real;
  }
  async document(uri: string) {
    const target = await this.resolve(uri);
    const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat(), current = await fs.stat(await this.resolve(uri));
      if (!stat.isFile() || stat.dev !== current.dev || stat.ino !== current.ino) throw new DesktopError("conflict", "File changed");
      if (stat.size > LIMITS.chunk * 10) throw new DesktopError("overflow", "File too large");
      const limit = LIMITS.chunk * 10;
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const buffer = Buffer.alloc(Math.min(64 * 1024, limit + 1 - size));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        chunks.push(buffer.subarray(0, bytesRead));
        size += bytesRead;
        if (size > limit) throw new DesktopError("overflow", "File too large");
      }
      const bytes = Buffer.concat(chunks, size);
      const after = await handle.stat();
      if (bytes.length !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new DesktopError("conflict", "File changed");
      const decoded = decode(bytes);
      if (decoded.text.length > DOCUMENT_TEXT_LIMIT) throw new DesktopError("overflow", "Document exceeds the bounded text limit");
      return { uri, revision: digest(bytes), ...decoded };
    } finally { await handle.close(); }
  }
  async write(uri: string, revision: string, text: string) {
    if (this.writes.has(uri)) throw new DesktopError("conflict", "Write in progress");
    this.writes.add(uri);
    let temp: string | undefined;
    try {
      const doc = await this.document(uri);
      if (doc.revision !== revision) throw new DesktopError("conflict", "File changed externally");
      const target = await this.resolve(uri), st = await fs.stat(target);
      const bytes = encode(text, doc.encoding, doc.bom);
      if (bytes.length > LIMITS.chunk * 10) throw new DesktopError("overflow", "File too large");
      temp = path.join(path.dirname(target), ".nexus-save-" + randomUUID());
      const handle = await fs.open(temp, "wx", st.mode & 0o777);
      try { await handle.writeFile(bytes); await handle.chmod(st.mode & 0o777); await handle.sync(); } finally { await handle.close(); }
      if ((await this.document(uri)).revision !== revision || await this.resolve(uri) !== target) throw new DesktopError("conflict", "File changed externally");
      await fs.rename(temp, target); temp = undefined;
      return { uri, revision: digest(bytes) };
    } finally {
      this.writes.delete(uri);
      if (temp) await fs.unlink(temp).catch(() => {});
    }
  }
  private async destination(uri: string) {
    const parts = nativeSegments(parseWorkspaceUri(uri, this.workspace.scope.workspaceId), process.platform);
    const name = parts.pop();
    if (!name) throw new DesktopError("denied", "Workspace root cannot be changed");
    const parent = await this.resolve(workspaceUri(this.workspace.scope.workspaceId, parts));
    return path.join(parent, name);
  }
  async create(uri: string, directory: boolean) {
    const target = await this.destination(uri);
    if (directory) await fs.mkdir(target);
    else { const handle = await fs.open(target, "wx"); await handle.close(); }
    return { uri };
  }
  async move(uri: string, destination: string, revision: string) {
    const source = await this.resolve(uri), target = await this.destination(destination);
    if ((await this.document(uri)).revision !== revision) throw new DesktopError("conflict", "File changed");
    // Link exclusively before removing the original. Unsupported filesystems fail closed.
    await fs.link(source, target);
    try { await fs.unlink(source); } catch { throw new DesktopError("unknown", "Both names may exist; inspect the workspace"); }
    return { uri: destination, revision };
  }
  async remove(uri: string, revision: string) {
    const target = await this.resolve(uri);
    if ((await this.document(uri)).revision !== revision) throw new DesktopError("conflict", "File changed");
    await fs.unlink(target); return { removed: true };
  }
  async list(uri: string) {
    const target = await this.resolve(uri);
    const entries = await fs.readdir(target, { withFileTypes: true });
    const parts = parseWorkspaceUri(uri, this.workspace.scope.workspaceId);
    let partial = entries.length > 2000;
    const result: { uri: string; name: string; directory: boolean }[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (result.length >= 2000) break;
      try {
        result.push({ uri: workspaceUri(this.workspace.scope.workspaceId, [...parts, entry.name]), name: entry.name, directory: entry.isDirectory() });
      } catch {
        partial = true;
      }
    }
    return { entries: result, partial };
  }
  async find(query: string) {
    const entries: { uri: string; name: string; directory: boolean }[] = [];
    const queue = [this.workspace.root]; let partial = false, visited = 0;
    while (queue.length && entries.length < 200 && visited++ < 10000) {
      try {
        const list = await this.list(queue.shift()!); partial ||= list.partial;
        for (const e of list.entries) {
          if (e.directory) { if (![".git", "node_modules", "target", "dist"].includes(e.name)) queue.push(e.uri); }
          else if (decodeURIComponent(e.uri).toLowerCase().includes(query.toLowerCase())) {
            if (entries.length < 200) entries.push(e); else partial = true;
          }
        }
      } catch { partial = true; }
    }
    return { entries, partial: partial || queue.length > 0 };
  }
  async search(root: string, query: string, includeIgnored = false, signal?: AbortSignal) {
    const hits: { uri: string; revision: string; line: number; column: number; preview: string }[] = [];
    const queue = [root]; let partial = false, visited = 0;
    while (queue.length && hits.length < 500 && visited < 10000 && !signal?.aborted) {
      const uri = queue.shift()!; visited++;
      try {
        const listing = await this.list(uri); partial ||= listing.partial;
        for (const e of listing.entries) {
          if (signal?.aborted) { partial = true; break; }
          if (e.directory) { if (e.name !== ".git" && (includeIgnored || !["node_modules", "target", "dist"].includes(e.name))) queue.push(e.uri); continue; }
          try {
            const doc = await this.document(e.uri);
            const lines = doc.text.split(/\r?\n/);
            for (let line = 0; line < lines.length; line++) {
              let column = lines[line].indexOf(query);
              while (column !== -1 && hits.length < 500) {
                hits.push({ uri: e.uri, revision: doc.revision, line, column, preview: lines[line].slice(0, 500) });
                column = lines[line].indexOf(query, column + query.length);
              }
            }
          } catch { partial = true; }
          if (hits.length >= 500) { partial = true; break; }
        }
      } catch { partial = true; }
    }
    return { hits, partial: partial || queue.length > 0 || visited >= 10000 };
  }
  watch(notify: () => void) {
    let timer: NodeJS.Timeout | undefined;
    const watcher = watch(this.workspace.displayPath, { recursive: true }, () => {
      clearTimeout(timer); timer = setTimeout(notify, 150);
    });
    watcher.on("error", () => { clearTimeout(timer); notify(); });
    this.watchers.add(watcher);
    return () => { clearTimeout(timer); watcher.close(); this.watchers.delete(watcher); };
  }
  close() { for (const w of this.watchers) w.close(); this.watchers.clear(); }
}
