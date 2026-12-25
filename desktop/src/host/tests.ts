import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import * as path from "node:path";
import { DesktopError } from "../contracts/protocol.js";
import type { StreamRegistry } from "../contracts/streams.js";
import type { Workspace } from "./workspace.js";
import type { Files } from "./files.js";
import { outputPump, stopTree } from "./terminals.js";

const exec = promisify(execFile);
const require = createRequire(typeof __filename === "string" ? __filename : path.join(process.cwd(), "package.json"));
export class Tests {
  private targets = new Map<string, { exe: string; args: string[] }>();
  constructor(private readonly workspace: Workspace, private readonly files: Files, private readonly streams: StreamRegistry) {}
  async discover(language: "typescript" | "rust") {
    const targets: { id: string; label: string }[] = []; let partial = false;
    this.targets.clear();
    const add = (label: string, exe: string, args: string[]) => {
      if (targets.length >= 1000) { partial = true; return; }
      const id = randomUUID(); this.targets.set(id, { exe, args }); targets.push({ id, label: label.slice(0, 500) });
    };
    if (language === "typescript") {
      const queue = [this.workspace.root]; let visited = 0;
      while (queue.length && visited++ < 10000 && targets.length < 1000) {
        try {
          const list = await this.files.list(queue.shift()!); partial ||= list.partial;
          for (const e of list.entries) {
            if (e.directory) { if (![".git", "node_modules", "target", "dist"].includes(e.name)) queue.push(e.uri); }
            else if (/\.(test|spec)\.[cm]?[jt]s$/.test(e.name)) {
              const file = await this.files.resolve(e.uri);
              add(e.uri.split("/").slice(3).map(decodeURIComponent).join("/"), process.execPath, ["--import", require.resolve("tsx"), "--test", file]);
            }
          }
        } catch { partial = true; }
      }
      partial ||= queue.length > 0;
    } else {
      try {
        const metadata = JSON.parse((await exec("cargo", ["metadata", "--no-deps", "--format-version", "1"],
          { cwd: this.workspace.displayPath, timeout: 30000, maxBuffer: 750000 })).stdout) as {
            packages: { name: string; targets: { name: string; kind: string[]; test: boolean }[] }[] };
        for (const pkg of metadata.packages) for (const target of pkg.targets) {
          if (!target.test) continue;
          const kind = target.kind.includes("bin") ? "--bin" : target.kind.includes("lib") ? "--lib" :
            target.kind.includes("test") ? "--test" : target.kind.includes("example") ? "--example" : target.kind.includes("bench") ? "--bench" : undefined;
          if (!kind) continue;
          const selector = kind === "--lib" ? [kind] : [kind, target.name];
          const { stdout } = await exec("cargo", ["test", "--package", pkg.name, ...selector, "--", "--list"],
            { cwd: this.workspace.displayPath, timeout: 30000, maxBuffer: 750000 });
          for (const line of stdout.split("\n")) {
            const match = /^(.+): test$/.exec(line);
            if (match) add(`${pkg.name}:${target.name}:${match[1]}`, "cargo",
              ["test", "--package", pkg.name, ...selector, match[1], "--", "--exact"]);
          }
        }
      } catch { throw new DesktopError("unavailable", "Cargo test discovery unavailable"); }
    }
    return { targets, partial };
  }
  run(id: string) {
    const target = this.targets.get(id);
    if (!target) throw new DesktopError("denied", "Unknown test target");
    const stream = this.streams.open(this.workspace.scope);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    let executable = target.exe, args = target.args;
    let detached = false;
    if (process.platform === "linux") {
      const guard = typeof __dirname === "string" ? path.join(__dirname, "pty-guard") : path.resolve("dist/pty-guard");
      args = ["--parent", String(process.pid), "--", executable, ...args]; executable = guard;
    } else if (process.platform === "darwin") detached = true;
    let child: ReturnType<typeof spawn>;
    try { child = spawn(executable, args, { env, cwd: this.workspace.displayPath, detached, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); }
    catch (e) { stream.end("failed"); throw e; }
    const stdout = child.stdout, stderr = child.stderr;
    if (!stdout || !stderr) { stream.end("failed"); throw new DesktopError("unavailable", "Test process streams unavailable"); }
    const stop = () => { if (child.pid && detached) stopTree(child.pid, () => child.kill()); else child.kill(); };
    const pump = outputPump(stream, stop, () => { stdout.pause(); stderr.pause(); }, () => { stdout.resume(); stderr.resume(); });
    let tail = "";
    stdout.on("data", (b: Buffer) => { tail = (tail + b.toString("utf8")).slice(-4096); pump.data(b); });
    stderr.on("data", (b: Buffer) => pump.data(b));
    child.on("error", () => pump.end(false));
    child.on("close", code => pump.end(code === 0 && !/# tests 0\b|ℹ tests 0\b|running 0 tests/.test(tail)));
    return { stream: stream.id };
  }
}
