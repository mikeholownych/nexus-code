import * as fs from "node:fs/promises";
import * as path from "node:path";
import { constants, existsSync, watch, type FSWatcher } from "node:fs";
import { spawn } from "node:child_process";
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
  private directoryPaths = new WeakMap<fs.FileHandle, string>();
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
  private childPath(parent: fs.FileHandle, name?: string): string {
    if (process.platform === "linux") return `/proc/self/fd/${parent.fd}${name === undefined ? "" : "/" + name}`;
    if (process.platform === "darwin") return `/dev/fd/${parent.fd}${name === undefined ? "" : "/" + name}`;
    const directory = this.directoryPaths.get(parent);
    if (!directory) throw new DesktopError("unavailable", "Directory descriptor path is unavailable");
    return name === undefined ? directory : path.join(directory, name);
  }
  private sameFile(left: { dev: number | bigint; ino: number | bigint }, right: { dev: number | bigint; ino: number | bigint }): boolean {
    return String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino);
  }
  private async verifyDirectory(parent: fs.FileHandle): Promise<void> {
    if (process.platform !== "win32") return;
    const directory = this.directoryPaths.get(parent);
    if (!directory) throw new DesktopError("unavailable", "Directory path is unavailable");
    const root = await fs.realpath(this.workspace.displayPath);
    const canonical = await fs.realpath(directory);
    const relative = path.relative(root, canonical);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
      throw new DesktopError("denied", "Outside workspace");
    let current = root;
    const parts = relative ? relative.split(path.sep) : [];
    for (const part of parts) {
      current = path.join(current, part);
      if ((await fs.lstat(current)).isSymbolicLink()) throw new DesktopError("denied", "Links are not permitted");
    }
    const onDisk = await fs.stat(canonical), opened = await parent.stat();
    if (!onDisk.isDirectory() || !opened.isDirectory() || !this.sameFile(onDisk, opened))
      throw new DesktopError("conflict", "Workspace directory changed");
  }
  private async verifyEntry(parent: fs.FileHandle, name: string, handle?: fs.FileHandle, allowMissing = false): Promise<void> {
    if (process.platform !== "win32") return;
    await this.verifyDirectory(parent);
    const target = this.childPath(parent, name);
    let link;
    try { link = await fs.lstat(target); }
    catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (link.isSymbolicLink()) throw new DesktopError("denied", "Links are not permitted");
    const root = await fs.realpath(this.workspace.displayPath);
    const canonical = await fs.realpath(target);
    const relative = path.relative(root, canonical);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
      throw new DesktopError("denied", "Outside workspace");
    if (handle && !this.sameFile(await fs.stat(canonical), await handle.stat()))
      throw new DesktopError("conflict", "File changed while opening");
    await this.verifyDirectory(parent);
  }
  private async openChild(parent: fs.FileHandle, name: string, flags: number | string, mode?: number): Promise<fs.FileHandle> {
    await this.verifyDirectory(parent);
    await this.verifyEntry(parent, name, undefined, typeof flags === "string" && flags.includes("x"));
    const handle = await fs.open(this.childPath(parent, name), flags, mode);
    try {
      await this.verifyEntry(parent, name, handle);
      return handle;
    } catch (error) { await handle.close(); throw error; }
  }
  private async renameChild(parent: fs.FileHandle, source: string, destination: string): Promise<void> {
    await this.verifyEntry(parent, source);
    await this.verifyEntry(parent, destination, undefined, true);
    await fs.rename(this.childPath(parent, source), this.childPath(parent, destination));
    await this.verifyDirectory(parent);
    await this.verifyEntry(parent, destination);
  }
  private async linkChild(sourceParent: fs.FileHandle, source: string, targetParent: fs.FileHandle, target: string): Promise<void> {
    await this.verifyEntry(sourceParent, source);
    await this.verifyEntry(targetParent, target, undefined, true);
    await fs.link(this.childPath(sourceParent, source), this.childPath(targetParent, target));
    await this.verifyEntry(targetParent, target);
  }
  private async unlinkChild(parent: fs.FileHandle, name: string): Promise<void> {
    await this.verifyEntry(parent, name);
    await fs.unlink(this.childPath(parent, name));
    await this.verifyDirectory(parent);
    await this.verifyEntry(parent, name, undefined, true);
  }
  private async openDirectory(parts: readonly string[]): Promise<fs.FileHandle> {
    const dirFlags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
    let current = await fs.open(this.workspace.displayPath, dirFlags);
    this.directoryPaths.set(current, this.workspace.displayPath);
    try {
      const root = await current.stat();
      if (!root.isDirectory() || root.dev !== this.workspace.identity.dev || root.ino !== this.workspace.identity.ino)
        throw new DesktopError("conflict", "Workspace root changed");
      for (const part of parts) {
        const nextPath = this.childPath(current, part);
        await this.verifyDirectory(current);
        await this.verifyEntry(current, part);
        const next = await fs.open(nextPath, dirFlags);
        this.directoryPaths.set(next, nextPath);
        await this.verifyEntry(current, part, next);
        await current.close(); current = next;
        if (!(await current.stat()).isDirectory()) throw new DesktopError("denied", "Directory required");
      }
      return current;
    } catch (error) { await current.close().catch(() => {}); throw error; }
  }
  private async openParent(uri: string): Promise<{ parent: fs.FileHandle; name: string }> {
    const parts = nativeSegments(parseWorkspaceUri(uri, this.workspace.scope.workspaceId), process.platform);
    const name = parts.pop();
    if (!name) throw new DesktopError("denied", "Workspace root cannot be changed");
    return { parent: await this.openDirectory(parts), name };
  }
  private async readHandle(uri: string, handle: fs.FileHandle) {
    const stat = await handle.stat(), identity = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new DesktopError("invalid", "File required");
    if (stat.size > LIMITS.chunk * 10) throw new DesktopError("overflow", "File too large");
    const limit = LIMITS.chunk * 10, chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const buffer = Buffer.alloc(Math.min(64 * 1024, limit + 1 - size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead)); size += bytesRead;
      if (size > limit) throw new DesktopError("overflow", "File too large");
    }
    const bytes = Buffer.concat(chunks, size), after = await handle.stat(), afterIdentity = await handle.stat({ bigint: true });
    if (bytes.length !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs ||
        identity.dev !== afterIdentity.dev || identity.ino !== afterIdentity.ino || identity.mtimeNs !== afterIdentity.mtimeNs || identity.ctimeNs !== afterIdentity.ctimeNs)
      throw new DesktopError("conflict", "File changed");
    const decoded = decode(bytes);
    if (decoded.text.length > DOCUMENT_TEXT_LIMIT) throw new DesktopError("overflow", "Document exceeds the bounded text limit");
    return { document: { uri, revision: digest(bytes), ...decoded }, token: {
      dev: identity.dev.toString(), ino: identity.ino.toString(), size: identity.size.toString(),
      mtimeNs: identity.mtimeNs.toString(), ctimeNs: identity.ctimeNs.toString(),
    } };
  }
  async document(uri: string) {
    const { parent, name } = await this.openParent(uri);
    try {
      const handle = await this.openChild(parent, name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        await this.verifyEntry(parent, name, handle);
        const document = (await this.readHandle(uri, handle)).document;
        await this.verifyEntry(parent, name, handle);
        return document;
      }
      finally { await handle.close(); }
    } finally { await parent.close(); }
  }
  private async exchangeSave(parent: fs.FileHandle, target: string, temp: string, token: { dev: string; ino: string; size: string; mtimeNs: string; ctimeNs: string }, revision: string): Promise<void> {
    if (process.platform !== "linux") {
      const backup = ".nexus-conflict-" + randomUUID();
      await this.verifyEntry(parent, target);
      await this.verifyEntry(parent, temp);
      await this.renameChild(parent, target, backup);
      await this.verifyEntry(parent, backup);
      const backupFile = await this.openChild(parent, backup, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let matches = false;
      try { matches = JSON.stringify((await this.readHandle("", backupFile)).token) === JSON.stringify(token); }
      finally { await backupFile.close(); }
      if (!matches) {
        try {
          await this.verifyEntry(parent, target, undefined, true);
          await this.linkChild(parent, backup, parent, target);
          await this.unlinkChild(parent, backup);
        }
        catch { /* Keep the displaced version if another writer occupied the original name. */ }
        throw new DesktopError("conflict", `File changed during save and was preserved as ${backup}`);
      }
      try {
        await this.verifyEntry(parent, target, undefined, true);
        await this.verifyEntry(parent, temp);
        await this.linkChild(parent, temp, parent, target);
        await this.unlinkChild(parent, temp);
        const verify = await this.openChild(parent, backup, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          if (JSON.stringify((await this.readHandle("", verify)).token) !== JSON.stringify(token))
            throw new DesktopError("conflict", `File changed during save and was preserved as ${backup}`);
        } finally { await verify.close(); }
        await this.unlinkChild(parent, backup);
      } catch (error) {
        if (error instanceof DesktopError && error.reason === "conflict") throw error;
        throw new DesktopError("conflict", `File changed during save and was preserved as ${backup}`);
      }
      return;
    }
    const argvPath = process.argv[1] ?? "";
    const base = path.dirname(path.resolve(argvPath));
    const asarPath = (value: string) => value.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
    const candidates = [asarPath(path.join(base, "file-replace")), asarPath(path.resolve("dist/file-replace"))];
    const helper = candidates.find(existsSync);
    if (!helper) throw new DesktopError("unavailable", "Conflict-safe file replacement helper is missing");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(helper, [target, temp, token.dev, token.ino], {
        shell: false, stdio: ["ignore", "ignore", "pipe", parent.fd], windowsHide: true,
      });
      let stderr = "";
      child.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-2048); });
      child.once("error", reject);
      child.once("close", code => {
        if (code === 0) resolve();
        else if (code === 3) reject(new DesktopError("conflict", `File changed during save and was preserved as ${temp}`));
        else reject(new DesktopError("unknown", `Atomic file replacement failed${stderr ? `: ${stderr.trim()}` : ""}`));
      });
    });
    try {
      const displaced = await this.openChild(parent, temp, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if ((await this.readHandle("", displaced)).document.revision !== revision)
          throw new DesktopError("conflict", `File changed during save and was preserved as ${temp}`);
      } finally { await displaced.close(); }
      await this.unlinkChild(parent, temp);
    } catch (error) {
      if (error instanceof DesktopError && error.reason === "conflict") throw error;
      throw new DesktopError("conflict", `Displaced file could not be validated and was preserved as ${temp}`);
    }
  }
  async write(uri: string, revision: string, text: string) {
    if (this.writes.has(uri)) throw new DesktopError("conflict", "Write in progress");
    this.writes.add(uri);
    let parent: fs.FileHandle | undefined, temp: string | undefined, preserve = false;
    try {
      const opened = await this.openParent(uri); parent = opened.parent;
      const handle = await this.openChild(parent, opened.name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const initial = await this.readHandle(uri, handle);
        if (initial.document.revision !== revision) throw new DesktopError("conflict", "File changed externally");
        const bytes = encode(text, initial.document.encoding, initial.document.bom);
        if (bytes.length > LIMITS.chunk * 10) throw new DesktopError("overflow", "File too large");
        const stat = await handle.stat();
        temp = ".nexus-conflict-" + randomUUID();
        const staged = await this.openChild(parent, temp, "wx", stat.mode & 0o777);
        try {
          await staged.writeFile(bytes);
          await this.verifyEntry(parent, temp, staged);
          await staged.chmod(stat.mode & 0o777);
          await staged.sync();
          await this.verifyEntry(parent, temp, staged);
        }
        finally { await staged.close(); }
        const current = await this.readHandle(uri, handle);
        if (current.document.revision !== revision || JSON.stringify(current.token) !== JSON.stringify(initial.token))
          throw new DesktopError("conflict", "File changed externally");
        await this.verifyEntry(parent, opened.name, handle);
        preserve = true;
        await this.exchangeSave(parent, opened.name, temp, initial.token, revision);
        temp = undefined;
        preserve = false;
        return { uri, revision: digest(bytes) };
      } finally { await handle.close(); }
    } finally {
      this.writes.delete(uri);
      if (parent) {
        if (temp && !preserve) await this.unlinkChild(parent, temp).catch(() => {});
        await parent.close();
      }
    }
  }
  private async destination(uri: string) { return this.openParent(uri); }
  async create(uri: string, directory: boolean) {
    const { parent, name } = await this.destination(uri);
    try {
      if (directory) {
        await this.verifyEntry(parent, name, undefined, true);
        await fs.mkdir(this.childPath(parent, name));
        await this.verifyEntry(parent, name);
      }
      else { const handle = await this.openChild(parent, name, "wx"); await handle.close(); }
      return { uri };
    } finally { await parent.close(); }
  }
  async move(uri: string, destination: string, revision: string) {
    const source = await this.openParent(uri);
    let target: { parent: fs.FileHandle; name: string } | undefined;
    const hold = ".nexus-conflict-" + randomUUID();
    try {
      target = await this.destination(destination);
      const sourceHandle = await this.openChild(source.parent, source.name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if ((await this.readHandle(uri, sourceHandle)).document.revision !== revision) throw new DesktopError("conflict", "File changed");
        await this.verifyEntry(source.parent, source.name, sourceHandle);
        await this.renameChild(source.parent, source.name, hold);
        await this.verifyEntry(source.parent, hold);
        const staged = await this.openChild(source.parent, hold, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          if ((await this.readHandle(uri, staged)).document.revision !== revision)
            throw new DesktopError("conflict", `File changed during move and was preserved as ${hold}`);
        } finally { await staged.close(); }
        try {
          await this.verifyEntry(target.parent, target.name, undefined, true);
          await this.linkChild(source.parent, hold, target.parent, target.name);
          await this.unlinkChild(source.parent, hold);
        } catch (error) {
          try {
            await this.verifyEntry(source.parent, source.name, undefined, true);
            await this.linkChild(source.parent, hold, source.parent, source.name);
            await this.unlinkChild(source.parent, hold);
          }
          catch { /* Keep the staged file when another writer occupied the original name. */ }
          throw error;
        }
        return { uri: destination, revision };
      } finally { await sourceHandle.close(); }
    } finally { await source.parent.close(); await target?.parent.close(); }
  }
  async remove(uri: string, revision: string) {
    const { parent, name } = await this.openParent(uri), hold = ".nexus-conflict-" + randomUUID();
    try {
      const handle = await this.openChild(parent, name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if ((await this.readHandle(uri, handle)).document.revision !== revision) throw new DesktopError("conflict", "File changed");
        await this.verifyEntry(parent, name, handle);
        await this.renameChild(parent, name, hold);
        await this.verifyEntry(parent, hold);
        const staged = await this.openChild(parent, hold, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          if ((await this.readHandle(uri, staged)).document.revision !== revision)
            throw new DesktopError("conflict", `File changed during removal and was preserved as ${hold}`);
        } finally { await staged.close(); }
        await this.verifyEntry(parent, hold);
        await this.unlinkChild(parent, hold);
        return { removed: true };
      } finally { await handle.close(); }
    } finally { await parent.close(); }
  }
  async list(uri: string) {
    const parts = nativeSegments(parseWorkspaceUri(uri, this.workspace.scope.workspaceId), process.platform);
    const target = await this.openDirectory(parts);
    try {
      await this.verifyDirectory(target);
      const entries = await fs.readdir(this.childPath(target), { withFileTypes: true });
      await this.verifyDirectory(target);
      let partial = entries.length > 2000;
      const result: { uri: string; name: string; directory: boolean }[] = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (result.length >= 2000) break;
        try {
          result.push({ uri: workspaceUri(this.workspace.scope.workspaceId, [...parts, entry.name]), name: entry.name, directory: entry.isDirectory() });
        } catch { partial = true; }
      }
      return { entries: result, partial };
    } finally { await target.close(); }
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
