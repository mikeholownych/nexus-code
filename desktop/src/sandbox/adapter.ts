import { createHash, randomUUID } from "node:crypto";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { createServer } from "node:net";
import { DesktopError } from "../contracts/protocol.js";

const exec = promisify(execFile);
export type Engine = "bubblewrap" | "bubblewrap-landlock" | "seatbelt" | "windows-appcontainer";
export interface Policy { workspace: string; engine: Engine; helper: string; landlockHelper?: string; scope: { workspaceId: string; generation: string }; readOnly: readonly string[]; network: false; revision: string }
export interface Action { workspaceId: string; generation: string; turnId: string; requestId: string; executable: string; args: readonly string[]; expiresAt: number }
export type Posture = { state: "blocked"; reason: string } | { state: "sandboxed"; engine: Engine; policyDigest: string };
export interface LaunchSpec { executable: string; args: string[] }
function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
const seatbelt = `(version 1)
(deny default)
(allow process-fork)
(allow process-exec)
(allow signal (target self))
(allow sysctl-read)
(allow file-read* (subpath "/System") (subpath "/usr/lib") (subpath "/usr/bin") (subpath "/bin") (subpath "/Library/Apple/System/Library") (literal "/dev/null") (subpath (param "WORKSPACE")))
(allow file-write* (subpath (param "WORKSPACE")) (literal "/dev/null"))
`;
export function sandboxSpec(policy: Policy, executable: string, args: readonly string[]): LaunchSpec {
  if (!path.isAbsolute(policy.workspace) || !path.isAbsolute(policy.helper) || !path.isAbsolute(executable)) throw new DesktopError("denied", "Absolute paths required");
  if ((policy.engine === "bubblewrap" || policy.engine === "bubblewrap-landlock") && process.platform === "linux") {
    const mounts = ["/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/ssl", "/etc/pki"];
    const ro = [...new Set([...mounts, ...policy.readOnly])];
    if (policy.engine === "bubblewrap-landlock" && (!policy.landlockHelper || !path.isAbsolute(policy.landlockHelper))) throw new DesktopError("unavailable", "Landlock helper required");
    const nativeExecutable = executable.startsWith(policy.workspace + path.sep) ? "/workspace/" + path.relative(policy.workspace, executable) : executable;
    return { executable: policy.helper, args: [
      "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
      "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
      ...ro.flatMap(p => ["--ro-bind-try", p, p]), "--bind", policy.workspace, "/workspace", "--chdir", "/workspace",
      ...(policy.engine === "bubblewrap-landlock" ? ["--ro-bind", policy.landlockHelper!, "/nexus-landlock"] : []),
      "--", ...(policy.engine === "bubblewrap-landlock" ? ["/nexus-landlock", "--workspace", "/workspace", ...ro.flatMap(p => ["--read", p]), "--"] : []), nativeExecutable, ...args,
    ] };
  }
  if (policy.engine === "seatbelt" && process.platform === "darwin") {
    // Paths are passed as parameters and never interpolated into the policy language.
    const extra = policy.readOnly.map((_, i) => `(allow file-read* (subpath (param "READ${i}")))`).join("\n");
    return { executable: policy.helper, args: ["-D", "WORKSPACE=" + policy.workspace,
      ...policy.readOnly.flatMap((p, i) => ["-D", `READ${i}=${p}`]), "-p", seatbelt + extra, executable, ...args] };
  }
  if (policy.engine === "windows-appcontainer" && process.platform === "win32") {
    return { executable: policy.helper, args: ["--appcontainer", "--parent", String(process.pid), "--", executable, ...args] };
  }
  throw new DesktopError("unavailable", "Sandbox engine unavailable on this platform");
}
async function run(spec: LaunchSpec, cwd: string, timeout: number): Promise<string> {
  const { stdout } = await exec(spec.executable, spec.args, { cwd, timeout, maxBuffer: 65536, windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  return stdout;
}
/** Probe with a disposable workspace, an outside sentinel and a loopback listener. */
export async function probe(policy: Policy, node: string): Promise<Posture> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-sandbox-"));
  const workspace = process.platform === "win32" ? await fs.mkdtemp(path.join(policy.workspace, ".nexus-probe-")) : path.join(dir, "workspace");
  const outside = path.join(dir, "outside");
  const server = createServer(socket => socket.destroy());
  try {
    if (process.platform !== "win32") await fs.mkdir(workspace);
    await fs.writeFile(outside, "sentinel");
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    const script = `const fs=require('fs'),net=require('net'),cp=require('child_process');
const r={write:false,outside:false,outsideWrite:false,child:false,network:false};
try{fs.writeFileSync(process.argv[1], 'ok');r.write=true}catch{}
try{fs.readFileSync(process.argv[2]);r.outside=true}catch{}
try{fs.writeFileSync(process.argv[2], 'changed');r.outsideWrite=true}catch{}
const childCode="const fs=require('fs');try{fs.readFileSync(process.argv[1]);process.exit(2)}catch{};try{fs.writeFileSync(process.argv[1],'changed');process.exit(3)}catch{};process.stdout.write('denied')";
try{r.child=cp.execFileSync(process.execPath,['-e',childCode,process.argv[2]],{timeout:3000}).toString()==='denied'}catch{}
const s=net.connect(+process.argv[3],'127.0.0.1');s.on('connect',()=>{r.network=true;s.destroy()});s.on('error',()=>{});s.setTimeout(1000,()=>s.destroy());s.on('close',()=>console.log(JSON.stringify(r))); `;
    const local = { ...policy, workspace };
    const dest = (policy.engine === "bubblewrap" || policy.engine === "bubblewrap-landlock") ? "/workspace/probe" : path.join(workspace, "probe");
    const result = JSON.parse(await run(sandboxSpec(local, node, ["-e", script, dest, outside, String(address.port)]), workspace, 10000)) as Record<string, boolean>;
    if (!result.write || !result.child || result.outside || result.outsideWrite || result.network || (await fs.readFile(outside, "utf8")) !== "sentinel") throw new Error("Enforcement controls failed");
    return { state: "sandboxed", engine: policy.engine, policyDigest: digest(policy) };
  } catch { return { state: "blocked", reason: "Sandbox enforcement probe failed or helper unavailable" }; }
  finally {
    server.close();
    if (process.platform === "win32") await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  }
}
export class SandboxAuthority {
  private handles = new WeakMap<object, { action: Action; policyDigest: string }>();
  constructor(private readonly current: () => Policy, private readonly posture: () => Posture) {}
  prepare(action: Action): object {
    const policy = this.current(), posture = this.posture();
    if (posture.state !== "sandboxed" || posture.policyDigest !== digest(policy) || action.expiresAt <= Date.now()) throw new DesktopError("denied", "Sandbox authorization unavailable");
    if (action.workspaceId !== policy.scope.workspaceId || action.generation !== policy.scope.generation || !Number.isFinite(action.expiresAt) || !path.isAbsolute(action.executable) || action.args.some(a => a.includes("\0"))) throw new DesktopError("invalid", "Invalid action");
    sandboxSpec(policy, action.executable, action.args);
    const handle = Object.freeze({ id: randomUUID() });
    this.handles.set(handle, { action: { ...action, args: [...action.args] }, policyDigest: digest(policy) });
    return handle;
  }
  launch(handle: object): ChildProcess {
    const entry = this.handles.get(handle); this.handles.delete(handle);
    const policy = this.current(), posture = this.posture();
    if (!entry || entry.action.workspaceId !== policy.scope.workspaceId || entry.action.generation !== policy.scope.generation || entry.action.expiresAt <= Date.now() || entry.policyDigest !== digest(policy) || posture.state !== "sandboxed" || posture.policyDigest !== entry.policyDigest)
      throw new DesktopError("denied", "Authorization expired or policy changed");
    const spec = sandboxSpec(policy, entry.action.executable, entry.action.args);
    return spawn(spec.executable, spec.args, { cwd: policy.workspace, detached: process.platform !== "win32", shell: false, windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  }
}

/** Report optional Linux facilities independently. Only a successful enforcement probe grants posture. */
export async function linuxFacilities(landlockHelper: string): Promise<{ landlockAbi: number; unshare: boolean }> {
  if (process.platform !== "linux") return { landlockAbi: 0, unshare: false };
  const [landlock, unshare] = await Promise.allSettled([
    exec(landlockHelper, ["--probe"], { timeout: 3000 }),
    exec("/usr/bin/unshare", ["--user", "--map-root-user", "--net", "--fork", "--kill-child=SIGKILL", "/usr/bin/true"], { timeout: 3000 }),
  ]);
  return { landlockAbi: landlock.status === "fulfilled" ? Number(landlock.value.stdout.trim()) || 0 : 0, unshare: unshare.status === "fulfilled" };
}
export function cancelAndReap(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const send = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch { /* already exited */ }
    };
    const timer = setTimeout(() => { send("SIGKILL"); }, LIMITS_GRACE);
    const done = () => { clearTimeout(timer); resolve(); };
    child.once("exit", done); child.once("error", done); send("SIGTERM");
  });
}
const LIMITS_GRACE = 5000;
