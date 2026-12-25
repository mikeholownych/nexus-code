import * as pty from "node-pty";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { DesktopError, LIMITS } from "../contracts/protocol.js";
import type { Stream, StreamRegistry } from "../contracts/streams.js";
import type { Workspace } from "./workspace.js";

export const tasks = {
  "typescript-test": ["npm", "test"],
  "typescript-build": ["npm", "run", "build"],
  "rust-test": ["cargo", "test"],
  "rust-check": ["cargo", "check"],
} as const;

export function stopTree(pid: number, kill: () => void) {
  if (process.platform === "win32") {
    const exe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    const child = spawn(exe, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    child.on("error", kill);
  } else {
    try { process.kill(-pid, "SIGKILL"); } catch { kill(); }
  }
}
/** Bound producer queues independently of transport credit. */
export function outputPump(stream: Stream, stop: () => void, pause?: () => void, resume?: () => void) {
  const queue: Buffer[] = []; let size = 0, pumping = false, ended: "complete" | "failed" | undefined;
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length) { const b = queue.shift()!; size -= b.length; await stream.write(b); }
      if (ended) stream.end(ended); else resume?.();
    } catch { stream.end("failed"); }
    finally { pumping = false; }
  };
  stream.whenEnded(stop);
  return {
    data(data: Buffer) {
      if (ended) return;
      if (size + data.length > LIMITS.stream) { stream.end("failed"); return; }
      pause?.();
      for (let i = 0; i < data.length; i += LIMITS.chunk) queue.push(data.subarray(i, i + LIMITS.chunk));
      size += data.length; void pump();
    },
    end(ok: boolean) { ended = ok ? "complete" : "failed"; void pump(); },
  };
}
export class Terminals {
  private sessions = new Map<string, { proc: pty.IPty; stream: Stream }>();
  constructor(private readonly workspace: Workspace, private readonly streams: StreamRegistry,
    private readonly windowsHelper = process.env.NEXUS_TEST_WINDOWS_HELPER) {}
  open(rows: number, cols: number, task?: keyof typeof tasks) {
    if (this.sessions.size >= 16) throw new DesktopError("overflow", "Too many terminals");
    const shell = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/sh";
    const command = task ? tasks[task] : [shell];
    let executable: string = command[0];
    let args: string[] = [...command.slice(1)];
    if (process.platform === "win32") {
      if (!this.windowsHelper || !path.isAbsolute(this.windowsHelper)) throw new DesktopError("unavailable", "Windows job helper required");
      if (task) {
        const cmd = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
        args = ["/d", "/s", "/c", executable, ...args]; executable = cmd;
      }
      args = ["--pty-job", "--parent", String(process.pid), "--", executable, ...args];
      executable = this.windowsHelper;
    }
    if (process.platform === "linux") {
      // The guard execs the shell after installing a parent-death signal.
      const guard = typeof __dirname === "string" ? path.join(__dirname, "pty-guard") : path.resolve("dist/pty-guard");
      args = ["--parent", String(process.pid), "--", executable, ...args];
      executable = guard;
    }
    const stream = this.streams.open(this.workspace.scope);
    let proc: pty.IPty;
    try { proc = pty.spawn(executable, args, { name: "xterm-256color", cols, rows, cwd: this.workspace.displayPath, env: { ...process.env }, useConpty: true }); }
    catch { stream.end("failed"); throw new DesktopError("unavailable", "Terminal or task executable unavailable"); }
    this.sessions.set(stream.id, { proc, stream });
    const stop = () => {
      if (!this.sessions.delete(stream.id)) return;
      if (process.platform === "win32") { try { proc.kill(); } catch { /* exited */ } }
      else stopTree(proc.pid, () => { try { proc.kill(); } catch { /* exited */ } });
    };
    const pump = outputPump(stream, stop, () => proc.pause(), () => proc.resume());
    proc.onData(data => pump.data(Buffer.from(data, "utf8")));
    proc.onExit(({ exitCode }) => {
      if (process.platform === "win32") this.sessions.delete(stream.id); else stop();
      pump.end(exitCode === 0);
    });
    return { stream: stream.id };
  }
  close(): void { for (const session of [...this.sessions.values()]) session.stream.end("cancelled"); }
  input(id: string, data: string) {
    const s = this.sessions.get(id);
    if (!s) throw new DesktopError("denied", "Foreign terminal");
    s.proc.write(data); return { done: true };
  }
  resize(id: string, rows: number, cols: number) {
    const s = this.sessions.get(id);
    if (!s) throw new DesktopError("denied", "Foreign terminal");
    s.proc.resize(cols, rows); return { done: true };
  }
}
