import * as fs from "node:fs/promises";
import { HostSupervisor } from "../host/supervisor.js";
import { DesktopError, type Scope, type Output } from "../contracts/protocol.js";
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
  private epoch = 0;
  private remoteState?: { profile: Profile; jump?: Profile; ssh: string; tempRoot: string; generation: string; publicKey: string };
  constructor(private readonly disconnected: () => void = () => {}) {}
  async local(root: string): Promise<{ display: string; posture: Output<"workspace.open">["posture"] }> {
    if (this.connecting) throw new DesktopError("denied", "Connection in progress");
    const epoch = this.epoch;
    const launch = await resolveLocal();
    if (epoch !== this.epoch) throw new DesktopError("cancelled", "Connection cancelled");
    return this.open(launch, root);
  }
  async remote(profile: Profile, jump: Profile | undefined, ssh: string, tempRoot: string): Promise<{ display: string; posture: Output<"workspace.open">["posture"] }> {
    if (this.connecting || this.host || this.opening) throw new DesktopError("denied", "Window already owns a workspace");
    this.connecting = true;
    const cancellation = new AbortController(); this.cancellation = cancellation;
    const epoch = this.epoch;
    const check = () => { if (epoch !== this.epoch) throw new DesktopError("cancelled", "Connection cancelled"); };
    try {
    await fs.mkdir(tempRoot, { recursive: true, mode: 0o700 });
    const tempStat = await fs.lstat(tempRoot);
    if (!tempStat.isDirectory() || tempStat.isSymbolicLink() || (process.platform !== "win32" && (tempStat.mode & 0o077) !== 0))
      throw new DesktopError("denied", "Private SSH configuration directory required");
    check();
    const make = (command: string) => sshLaunch(ssh, profile, jump, command, tempRoot);
    const detect = await make(`python3 -c 'import json,platform,sys; print(json.dumps(dict(ok=True,state=sys.platform+"-"+platform.machine())))'`);
    let target;
    try { target = await remoteCommand(detect.launch, undefined, cancellation.signal); } finally { await detect.cleanup(); }
    if (!target.ok || !["linux-x86_64", "linux-aarch64", "linux-arm64"].includes(target.state ?? ""))
      throw new DesktopError("incompatible", "Unsupported remote platform");
    check();
    const runtime = await resolveRemote(target.state === "linux-x86_64" ? "x64" : "arm64");
    const generation = await provisionRemote(runtime, make, cancellation.signal); check();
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
  private async open(launch: ConstructorParameters<typeof HostSupervisor>[0], root: string): Promise<{ display: string; posture: Output<"workspace.open">["posture"] }> {
    if (this.host || this.opening) throw new DesktopError("denied", "Window already owns a workspace");
    this.opening = true;
    try {
      const host = new HostSupervisor(launch);
      this.host = host;
      const opened = await host.open(root, true);
      this.scope = { workspaceId: opened.workspaceId, generation: opened.generation };
      const known = ["fs.read", "health.heartbeat", "workspace.close", "runtime.check"] as const;
      this.controller = new WorkspaceSession(host.rpc, this.scope, new Set(known.filter(m => opened.hello.capabilities.includes(m))));
      void host.whenExited().then(() => {
        if (this.host === host) { void this.close(); this.disconnected(); }
      });
      return { display: opened.displayPath, posture: opened.posture };
    } catch (e) { await this.close(); throw e; }
    finally { this.opening = false; }
  }
  async read(segments: string[]) {
    if (!this.controller || !this.scope) throw new DesktopError("denied", "No workspace");
    return this.controller.request("fs.read", { uri: workspaceUri(this.scope.workspaceId, segments) });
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
  async close(): Promise<void> {
    this.epoch++;
    this.cancellation?.abort();
    const host = this.host, cleanup = this.cleanup;
    this.controller?.close(); this.controller = undefined;
    this.host = undefined; this.scope = undefined; this.cleanup = undefined; this.remoteState = undefined;
    await host?.stop(); await cleanup?.();
  }
}
