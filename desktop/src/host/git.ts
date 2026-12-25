import { spawn } from "node:child_process";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { DesktopError } from "../contracts/protocol.js";
import { digest, type Files } from "./files.js";
import { hunks, selectedPatch } from "../contracts/patch.js";
import type { Workspace } from "./workspace.js";

export class Git {
  private busy = false;
  constructor(private readonly workspace: Workspace) {}
  private run(args: string[], input?: string | Buffer, extraEnv: Record<string, string> = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn("git", ["--literal-pathspecs", "-c", "core.quotepath=false", ...args], {
        cwd: this.workspace.displayPath, stdio: ["pipe", "pipe", "pipe"], shell: false, detached: process.platform !== "win32",
        env: { ...process.env, ...extraEnv, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      });
      const chunks: Buffer[] = []; let size = 0, overflow = false, settled = false;
      const timer = setTimeout(() => {
        if (settled) return; settled = true;
        try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill(); } catch { /* already exited */ }
        reject(new DesktopError("unavailable", "Git operation timed out"));
      }, 30000);
      const kill = () => { try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill(); } catch { /* already exited */ } };
      child.stdout.on("data", (b: Buffer) => { size += b.length; if (size > 750000) { overflow = true; kill(); } else chunks.push(b); });
      child.stderr.resume(); child.stdin.on("error", () => {});
      child.once("error", () => { if (settled) return; settled = true; clearTimeout(timer); reject(new DesktopError("unavailable", "Git unavailable")); });
      child.once("close", code => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (overflow) reject(new DesktopError("overflow", "Git output exceeds limit"));
        else if (code !== 0) reject(new DesktopError("conflict", "Git operation failed; check repository state"));
        else resolve(Buffer.concat(chunks).toString("utf8"));
      });
      child.stdin.end(input);
    });
  }
  private async root() {
    const root = (await this.run(["rev-parse", "--show-toplevel"])).trim();
    if (await fs.realpath(root) !== await fs.realpath(this.workspace.displayPath)) throw new DesktopError("denied", "Workspace must be repository root");
  }
  private async identity() {
    let head: string;
    try { head = (await this.run(["rev-parse", "--verify", "HEAD"])).trim(); }
    catch {
      const branch = (await this.run(["symbolic-ref", "-q", "HEAD"])).trim();
      if (!branch) throw new DesktopError("conflict", "Repository HEAD is unavailable");
      head = "unborn:" + digest(branch).slice(0, 56);
    }
    const indexPath = (await this.run(["rev-parse", "--git-path", "index"])).trim();
    let indexBytes: Buffer;
    try { indexBytes = await fs.readFile(path.resolve(this.workspace.displayPath, indexPath)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; indexBytes = Buffer.alloc(0); }
    return { head, index: digest(indexBytes) };
  }
  async inspect() {
    await this.root();
    const { head, index } = await this.identity();
    const raw = (await this.run(["status", "--porcelain=v1", "-z", "--untracked-files=all"])).split("\0");
    const changes: { path: string; status: string }[] = [];
    for (let i = 0; i < raw.length && raw[i]; i++) {
      const status = raw[i].slice(0, 2), name = raw[i].slice(3);
      changes.push({ path: name, status });
      if (/[RC]/.test(status)) i++;
    }
    const log = head.startsWith("unborn:") ? [] :
      (await this.run(["log", "-50", "--format=%H%x00%s%x00"])).split("\0");
    const history: { hash: string; subject: string }[] = [];
    for (let i = 0; i + 1 < log.length; i += 2) if (log[i].trim()) history.push({ hash: log[i].trim(), subject: log[i+1].slice(0, 500) });
    const worktrees = (await this.run(["worktree", "list", "--porcelain", "-z"])).split("\0").filter(s => s.startsWith("worktree ")).map(s => s.slice(9));
    return { head, index, changes: changes.slice(0, 2000), history, worktrees: worktrees.slice(0, 200), partial: changes.length > 2000 || worktrees.length > 200 };
  }
  async patch(name: string, staged: boolean) {
    if (path.isAbsolute(name) || name.split(/[\\/]/).some(s => !s || s === "." || s === ".." || s.toLowerCase() === ".git") || name.includes("\0")) throw new DesktopError("invalid", "Invalid Git path");
    await this.root(); const identity = await this.identity();
    const patch = await this.run(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--binary", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/", ...(staged ? ["--cached"] : []), "--", name]);
    return { ...identity, patch: patch.slice(0, 500000), patchDigest: digest(patch), partial: patch.length > 500000 };
  }
  private async mutate<T>(head: string, index: string, fn: () => Promise<T>) {
    if (this.busy) throw new DesktopError("conflict", "Git operation in progress");
    this.busy = true;
    try {
      await this.root(); const current = await this.identity();
      if (current.head !== head || current.index !== index) throw new DesktopError("conflict", "Repository changed; refresh review");
      return await fn();
    } finally { this.busy = false; }
  }
  async selection(name: string, hunk: number, lines: number[], head: string, index: string, patchDigest: string, reverse: boolean) {
    const diff = await this.patch(name, reverse);
    if (diff.partial || diff.head !== head || diff.index !== index || diff.patchDigest !== patchDigest)
      throw new DesktopError("conflict", "Review changed");
    const parsed = hunks(diff.patch), selected = parsed.hunks[hunk];
    if (!selected || lines.some(i => !/^[+-]/.test(selected.lines[i] ?? ""))) throw new DesktopError("invalid", "Invalid selection");
    const patch = selectedPatch(parsed.prefix, selected, new Set(lines), reverse);
    if (!patch) throw new DesktopError("invalid", "Empty selection");
    return this.stage(patch, head, index, reverse);
  }
  async stageFile(files: Files, uri: string, revision: string, head: string, index: string) {
    return this.mutate(head, index, async () => {
      const target = await files.resolve(uri);
      const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let bytes: Buffer;
      let stat: Awaited<ReturnType<typeof handle.stat>>;
      try {
        stat = await handle.stat();
        if (!stat.isFile() || stat.size > 512 * 1024) throw new DesktopError("overflow", "File is not a bounded regular file");
        const chunks: Buffer[] = []; let size = 0;
        for (;;) {
          const buffer = Buffer.alloc(Math.min(64 * 1024, 512 * 1024 + 1 - size));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          chunks.push(buffer.subarray(0, bytesRead)); size += bytesRead;
          if (size > 512 * 1024) throw new DesktopError("overflow", "File is too large to stage");
        }
        bytes = Buffer.concat(chunks, size);
      } finally { await handle.close(); }
      const current = await fs.lstat(target);
      if (digest(bytes) !== revision || !current.isFile() || current.dev !== stat!.dev || current.ino !== stat!.ino || await files.resolve(uri) !== target)
        throw new DesktopError("conflict", "File changed");
      const name = path.relative(this.workspace.displayPath, target);
      const entry = (await this.run(["ls-files", "--stage", "-z", "--", name])).split("\0")[0];
      const mode = entry ? entry.slice(0, 6) : stat!.mode & 0o111 ? "100755" : "100644";
      const object = (await this.run(["hash-object", "-w", "--stdin"], bytes)).trim();
      await this.run(["update-index", "--index-info"], `${mode} ${object}\t${name}\n`);
      return { done: true };
    });
  }
  async stage(patch: string, head: string, index: string, reverse: boolean) {
    return this.mutate(head, index, async () => {
      // Git validates paths and context; never use --unsafe-paths or modify the worktree.
      const args = ["apply", "--cached", ...(reverse ? ["--reverse"] : []), "--whitespace=nowarn"];
      await this.run([...args, "--check", "-"], patch);
      const now = await this.identity();
      if (now.head !== head || now.index !== index) throw new DesktopError("conflict", "Repository changed");
      await this.run([...args, "-"], patch); return { done: true };
    });
  }
  async commit(message: string, head: string, index: string) {
    return this.mutate(head, index, async () => {
      const indexPath = path.resolve(this.workspace.displayPath, (await this.run(["rev-parse", "--git-path", "index"])).trim());
      const snapshotPath = indexPath + ".nexus-commit-" + randomUUID();
      try {
        try { await fs.copyFile(indexPath, snapshotPath, constants.COPYFILE_EXCL); }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          await fs.writeFile(snapshotPath, Buffer.alloc(0), { flag: "wx", mode: 0o600 });
        }
        const snapshot = await fs.readFile(snapshotPath);
        if (digest(snapshot) !== index) throw new DesktopError("conflict", "Repository changed; refresh review");
        await this.run(["commit", "-m", message], undefined, { GIT_INDEX_FILE: snapshotPath });
        return { head: (await this.identity()).head };
      } finally {
        await fs.rm(snapshotPath, { force: true });
        await fs.rm(snapshotPath + ".lock", { force: true });
      }
    });
  }
}
