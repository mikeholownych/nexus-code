import * as fs from "node:fs/promises";
import { HostSupervisor } from "../host/supervisor.js";
import { agentOperations } from "../contracts/agent.js";
import { DesktopError, type Scope, type Output, type Input, type Method } from "../contracts/protocol.js";
import { WorkspaceSession } from "../contracts/session.js";
import { workspaceUri } from "../contracts/uri.js";
import { sshLaunch } from "../ssh/transport.js";
import { activateRemote, provisionRemote, remoteHostCommand, remoteCommand, previousRemote } from "../ssh/provision.js";
import type { Profile } from "../ssh/profiles.js";
import { resolveLocal, resolveRemote } from "./runtime.js";

export class Session {
  private host?: HostSupervisor;
  private scope?: Scope;
  private controller?: WorkspaceSession;
  private cleanup?: () => Promise<void>;
  private opening = false;
  private connecting = false;
  private cancellation?: AbortController;
  private remoteOperation?: Promise<void>;
  private epoch = 0;
  private closePromise?: Promise<void>;
  private remoteState?: { profile: Profile; jump?: Profile; ssh: string; tempRoot: string; generation: string; publicKey: string };
  private streams = new Set<string>();
  private worktrees = new Set<string>();
  constructor(private readonly disconnected: () => void = () => {},
    private readonly event: (stream: string, data: string | null, terminal?: string) => void = () => {}) {}
  async local(root: string): Promise<{ display: string; root: string; posture: Output<"workspace.open">["posture"] }> {
    if (this.connecting) throw new DesktopError("denied", "Connection in progress");
    const epoch = this.epoch;
    const launch = await resolveLocal();
    if (epoch !== this.epoch) throw new DesktopError("cancelled", "Connection cancelled");
    return this.open(launch, root);
  }
  async remote(profile: Profile, jump: Profile | undefined, ssh: string, tempRoot: string): Promise<{ display: string; root: string; posture: Output<"workspace.open">["posture"] }> {
    if (this.connecting || this.host || this.opening) throw new DesktopError("denied", "Window already owns a workspace");
    this.connecting = true;
    const cancellation = new AbortController(); this.cancellation = cancellation;
    const epoch = this.epoch;
    const check = () => { if (epoch !== this.epoch) throw new DesktopError("cancelled", "Connection cancelled"); };
    const make = (command: string) => sshLaunch(ssh, profile, jump, command, tempRoot);
    try {
      const preparation = (async () => {
        await fs.mkdir(tempRoot, { recursive: true, mode: 0o700 });
        const tempStat = await fs.lstat(tempRoot);
        if (!tempStat.isDirectory() || tempStat.isSymbolicLink() || (process.platform !== "win32" && (tempStat.mode & 0o077) !== 0))
          throw new DesktopError("denied", "Private SSH configuration directory required");
        check();
        const detect = await make(`python3 -c 'import json,platform,sys; print(json.dumps(dict(ok=True,state=sys.platform+"-"+platform.machine())))'`);
        let target;
        try { target = await remoteCommand(detect.launch, undefined, cancellation.signal); } finally { await detect.cleanup(); }
        if (!target.ok || !["linux-x86_64", "linux-aarch64", "linux-arm64"].includes(target.state ?? ""))
          throw new DesktopError("incompatible", "Unsupported remote platform");
        check();
        const runtime = await resolveRemote(target.state === "linux-x86_64" ? "x64" : "arm64");
        const generation = await provisionRemote(runtime, make, cancellation.signal);
        check();
        return { runtime, generation };
      })();
      const remoteOperation = preparation.then(() => {}, () => {});
      this.remoteOperation = remoteOperation;
      let prepared: Awaited<typeof preparation>;
      try { prepared = await preparation; }
      finally { if (this.remoteOperation === remoteOperation) this.remoteOperation = undefined; }
      const { runtime, generation } = prepared;
      check();
      const connection = await make(remoteHostCommand(generation));
      try {
        check();
        const display = await this.open(connection.launch, profile.directory);
        this.cleanup = connection.cleanup;
        try { await activateRemote(generation, runtime.publicKey, make, cancellation.signal); }
        catch (e) { await this.close(); throw e; }
        check();
        this.remoteState = { profile, jump, ssh, tempRoot, generation, publicKey: runtime.publicKey };
        return display;
      } catch (e) { await connection.cleanup(); throw e; }
    } finally { this.connecting = false; if (this.cancellation === cancellation) this.cancellation = undefined; }
  }
  private async open(launch: ConstructorParameters<typeof HostSupervisor>[0], root: string): Promise<{ display: string; root: string; posture: Output<"workspace.open">["posture"] }> {
    if (this.host || this.opening) throw new DesktopError("denied", "Window already owns a workspace");
    this.opening = true;
    try {
      const host = new HostSupervisor(launch);
      this.host = host;
      const opened = await host.open(root, true);
      this.scope = { workspaceId: opened.workspaceId, generation: opened.generation };
      const known = [...Object.keys(agentOperations) as (keyof typeof agentOperations)[], "fs.read", "health.heartbeat", "workspace.close", "runtime.check",
        "fs.document", "fs.write", "fs.create", "fs.move", "fs.remove", "fs.list", "fs.find", "fs.observe", "search.preview", "search.cancel", "search.apply",
        "git.inspect", "git.patch", "git.stage", "git.stageFile", "git.commit", "git.resolve", "pty.start", "pty.input", "pty.resize",
        "language.start", "language.call", "debug.start", "debug.call", "tests.discover", "tests.run"] as const;
      this.controller = new WorkspaceSession(host.rpc, this.scope, new Set(known.filter(m => opened.hello.capabilities.includes(m))));
      void host.whenExited().then(() => {
        if (this.host === host) { void this.close(); this.disconnected(); }
      });
      return { display: opened.displayPath, root: opened.root, posture: opened.posture };
    } catch (e) { await this.close(); throw e; }
    finally { this.opening = false; }
  }
  async read(segments: string[]) {
    if (!this.controller || !this.scope) throw new DesktopError("denied", "No workspace");
    return this.controller.request("fs.read", { uri: workspaceUri(this.scope.workspaceId, segments) });
  }
  async feature<M extends Exclude<Method, "host.hello" | "workspace.open">>(method: M, input: Omit<Input<M>, keyof Scope>) {
    const controller = this.controller, scope = this.scope, host = this.host;
    if (!controller || !scope || !host) throw new DesktopError("denied", "No workspace");
    const result = await controller.request(method, input);
    if (controller !== this.controller || scope !== this.scope || host !== this.host)
      throw new DesktopError("cancelled", "Workspace closed during request");
    if (method === "git.inspect") this.worktrees = new Set((result as unknown as { worktrees: string[] }).worktrees);
    const stream = (result as unknown as { stream?: string }).stream;
    if (stream) {
      this.streams.add(stream);
      controller.stream(stream, scope, (data, terminal) => {
        if (terminal) this.streams.delete(stream);
        this.event(stream, data?.toString("base64") ?? null, terminal);
      });
    }
    return result;
  }
  async switchWorktree(root: string) {
    if (!this.worktrees.has(root)) throw new DesktopError("denied", "Unknown worktree");
    const remote = this.remoteState;
    await this.close();
    try {
      if (remote) return await this.remote({ ...remote.profile, directory: root }, remote.jump, remote.ssh, remote.tempRoot);
      return await this.local(root);
    } catch (e) { this.disconnected(); throw e; }
  }
  acknowledge(stream: string, bytes: number) {
    if (!this.host || !this.streams.has(stream)) return;
    this.host.rpc.acknowledge(stream, bytes);
  }
  cancel(stream: string) {
    if (!this.host || !this.streams.has(stream)) return;
    this.host.rpc.cancelStream(stream);
  }
  async rollback() {
    const state = this.remoteState;
    if (!state || this.connecting) throw new DesktopError("denied", "No remote runtime to roll back");
    this.connecting = true;
    const initial = this.epoch;
    const make = (command: string) => sshLaunch(state.ssh, state.profile, state.jump, command, state.tempRoot);
    try {
      const generation = await previousRemote(state.generation, state.publicKey, make);
      if (initial !== this.epoch) throw new DesktopError("cancelled", "Connection cancelled");
      await this.close();
      const epoch = this.epoch;
      const connection = await make(remoteHostCommand(generation));
      try {
        if (epoch !== this.epoch) throw new DesktopError("cancelled", "Connection cancelled");
        const opened = await this.open(connection.launch, state.profile.directory);
        this.cleanup = connection.cleanup;
        await activateRemote(generation, state.publicKey, make);
        if (epoch !== this.epoch) throw new DesktopError("cancelled", "Connection cancelled");
        this.remoteState = { ...state, generation };
        return opened;
      } catch (e) {
        if (epoch === this.epoch) await this.close();
        await connection.cleanup(); this.disconnected(); throw e;
      }
    } finally { this.connecting = false; }
  }
  async checkRuntime() {
    if (!this.controller) throw new DesktopError("denied", "No workspace");
    return this.controller.request("runtime.check", {});
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const pending = this.closeSession();
    this.closePromise = pending;
    void pending.then(() => { if (this.closePromise === pending) this.closePromise = undefined; },
      () => { if (this.closePromise === pending) this.closePromise = undefined; });
    return pending;
  }
  private async closeSession(): Promise<void> {
    this.epoch++;
    this.cancellation?.abort();
    const host = this.host, cleanup = this.cleanup, remoteOperation = this.remoteOperation;
    this.streams.clear(); this.worktrees.clear();
    this.controller?.close(); this.controller = undefined;
    this.host = undefined; this.scope = undefined; this.cleanup = undefined; this.remoteState = undefined;
    await host?.stop(); await cleanup?.(); await remoteOperation;
  }
}
