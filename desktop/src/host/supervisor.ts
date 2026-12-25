import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { FrameDecoder, frame } from "../contracts/framing.js";
import { RpcClient } from "../contracts/rpc.js";
import { DesktopError, LIMITS, negotiate, type Scope } from "../contracts/protocol.js";

export interface Launch { executable: string; args: string[]; env?: NodeJS.ProcessEnv; windowsJobHelper?: string }
export class HostSupervisor {
  readonly rpc: RpcClient;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private heartbeat?: NodeJS.Timeout;
  private scope?: Scope;
  private stopped = false;
  private stopPromise?: Promise<void>;
  private failure?: Error;
  constructor(launch: Launch) {
    if (process.platform === "win32" && !launch.windowsJobHelper) throw new DesktopError("unavailable", "Windows job helper required");
    const executable = process.platform === "win32" ? launch.windowsJobHelper! : launch.executable;
    const args = process.platform === "win32" ? ["--job", "--parent", String(process.pid), "--", launch.executable, ...launch.args] : launch.args;
    this.child = spawn(executable, args, {
      stdio: "pipe", detached: process.platform !== "win32", windowsHide: true,
      shell: false, env: launch.env ?? { ...process.env },
    });
    this.rpc = new RpcClient(msg => {
      if (!this.child.stdin.writable || this.child.stdin.writableLength > LIMITS.session) throw new Error("Transport unavailable");
      this.child.stdin.write(frame(msg));
    });
    const decoder = new FrameDecoder();
    this.child.stdout.on("data", (data: Buffer) => {
      try { for (const msg of decoder.push(data)) this.rpc.receive(msg); }
      catch (e) { this.failure = e as Error; void this.stop(); }
    });
    // Remote diagnostics can contain credentials or project data. Discard by default.
    this.child.stderr.resume();
    this.child.stdin.on("error", () => this.rpc.close());
    this.exited = new Promise(resolve => {
      const done = () => {
        // A detached process group belongs exclusively to this host.
        if (process.platform !== "win32" && this.child.pid) {
          try { process.kill(-this.child.pid, "SIGKILL"); } catch { /* group already gone */ }
        }
        this.stopped = true; clearInterval(this.heartbeat); this.rpc.close(); resolve();
      };
      this.child.once("exit", done);
      this.child.once("error", done);
    });
  }
  whenExited(): Promise<void> { return this.exited; }
  async open(root: string, trusted: boolean, signal?: AbortSignal) {
    if (!trusted) throw new DesktopError("denied", "Workspace trust required");
    try {
      const hello = negotiate(await this.rpc.request("host.hello", {}, signal));
      const opened = await this.rpc.request("workspace.open", { root, trusted }, signal);
      this.scope = { workspaceId: opened.workspaceId, generation: opened.generation };
      this.heartbeat = setInterval(() => {
        if (this.scope) void this.rpc.request("health.heartbeat", this.scope).catch(() => { void this.stop(); });
      }, LIMITS.heartbeatMs);
      this.heartbeat.unref();
      return { hello, ...opened };
    } catch (e) { await this.stop(); throw e; }
  }
  stop(): Promise<void> {
    if (!this.stopPromise) this.stopPromise = this.stopHost();
    return this.stopPromise;
  }
  private async stopHost(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true; clearInterval(this.heartbeat);
    if (this.scope && !this.failure) {
      await Promise.race([
        this.rpc.request("workspace.close", this.scope).catch(() => undefined),
        new Promise(resolve => setTimeout(resolve, 500)),
      ]);
    }
    this.rpc.close(); this.child.stdin.end();
    const wait = (ms: number) => Promise.race([this.exited.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), ms))]);
    if (await wait(500)) return;
    this.signal("SIGTERM");
    if (await wait(1000)) return;
    this.signal("SIGKILL"); await wait(1000);
  }
  private signal(signal: NodeJS.Signals): void {
    if (!this.child.pid || this.child.exitCode !== null) return;
    try {
      if (process.platform !== "win32") process.kill(-this.child.pid, signal);
      else this.child.kill(signal);
    } catch { /* already exited */ }
  }
}
