import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { shellQuote } from "./profiles.js";
import { BOOTSTRAP } from "./bootstrap.js";
import { signedManifest, sha256 } from "../host/runtime.js";
import { DesktopError } from "../contracts/protocol.js";
import type { Launch } from "../host/supervisor.js";

export interface RemoteRuntime { manifest: string; signature: string; archive: string; publicKey: string }
export async function remoteCommand(launch: Launch, archive?: string, signal?: AbortSignal): Promise<{ ok: boolean; state?: string; reason?: string; generation?: string }> {
  if (signal?.aborted) throw new DesktopError("cancelled", "Cancelled");
  const child = spawn(launch.executable, launch.args, { stdio: "pipe", shell: false, windowsHide: true, env: launch.env });
  let stdout = "", overflow = false;
  child.stdout.on("data", (b: Buffer) => { if (stdout.length + b.length > 4096) { overflow = true; child.kill(); } else stdout += b.toString(); });
  child.stderr.resume();
  const abort = () => child.kill();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => child.kill(), 120000);
  const exited = new Promise<number>((resolve, reject) => { child.once("error", reject); child.once("close", code => resolve(code ?? 1)); });
  try {
    let inputError: unknown;
    const input = (archive ? pipeline(createReadStream(archive), child.stdin) : new Promise<void>((resolve, reject) => {
      child.stdin.once("error", reject); child.stdin.end(resolve);
    })).catch(error => { inputError = error; });
    const [code] = await Promise.all([exited, input]);
    if (inputError && code !== 0) throw inputError;
    if (overflow) throw new Error("Output limit");
    const value = JSON.parse(stdout) as { ok: boolean; state?: string; reason?: string; generation?: string };
    if (code !== 0 && value.ok) throw new Error("Invalid status");
    return value;
  } catch { throw new DesktopError(signal?.aborted ? "cancelled" : "disconnected", "Remote provisioning interrupted"); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); if (child.exitCode === null) child.kill(); }
}
export async function provisionRemote(
  runtime: RemoteRuntime,
  makeLaunch: (command: string) => Promise<{ launch: Launch; cleanup: () => Promise<void> }>,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = await fs.readFile(runtime.manifest), sig = await fs.readFile(runtime.signature);
  const manifest = signedManifest(bytes, sig, runtime.publicKey);
  if (manifest.platform !== "linux") throw new DesktopError("incompatible", "Linux runtime required");
  const digest = sha256(bytes), key = Buffer.from(runtime.publicKey).toString("base64");
  async function invoke(mode: "check" | "install" | "activate") {
    const command = ["python3", "-c", BOOTSTRAP, mode, digest, key].map(shellQuote).join(" ");
    const { launch, cleanup } = await makeLaunch(command);
    try { return await remoteCommand(launch, mode === "install" ? runtime.archive : undefined, signal); }
    finally { await cleanup(); }
  }
  const status = await invoke("check");
  if (!status.ok) throw new DesktopError("unavailable", "Remote runtime check failed");
  let generation = status.generation;
  if (status.state !== "match") {
    const installed = await invoke("install");
    if (!installed.ok) throw new DesktopError(installed.reason === "space" ? "unavailable" : "denied", "Remote installation failed");
    generation = installed.generation;
  }
  if (!generation || !new RegExp("^" + digest + "-[a-f0-9]{32}$").test(generation)) throw new DesktopError("invalid", "Invalid remote generation");
  // Activation is separate and occurs only after the caller has negotiated a host.
  return generation;
}
export function remoteHostCommand(digest: string): string {
  if (!/^[a-f0-9]{64}-[a-f0-9]{32}$/.test(digest)) throw new DesktopError("invalid", "Invalid runtime digest");
  return `"\$HOME/.nexus/desktop-runtime/${digest}/node" "\$HOME/.nexus/desktop-runtime/${digest}/host.cjs"`;
}
export async function activateRemote(digest: string, publicKey: string, makeLaunch: (command: string) => Promise<{ launch: Launch; cleanup: () => Promise<void> }>, signal?: AbortSignal): Promise<void> {
  if (!/^[a-f0-9]{64}-[a-f0-9]{32}$/.test(digest)) throw new DesktopError("invalid", "Invalid runtime digest");
  const command = ["python3", "-c", BOOTSTRAP, "activate", digest, Buffer.from(publicKey).toString("base64")].map(shellQuote).join(" ");
  const { launch, cleanup } = await makeLaunch(command);
  try { if (!(await remoteCommand(launch, undefined, signal)).ok) throw new DesktopError("denied", "Activation failed"); }
  finally { await cleanup(); }
}

/** Resolve a verified previous generation. The caller must negotiate it before activation. */
export async function previousRemote(generation: string, publicKey: string,
  makeLaunch: (command: string) => Promise<{ launch: Launch; cleanup: () => Promise<void> }>, signal?: AbortSignal): Promise<string> {
  if (!/^[a-f0-9]{64}-[a-f0-9]{32}$/.test(generation)) throw new DesktopError("invalid", "Invalid runtime generation");
  const command = ["python3", "-c", BOOTSTRAP, "previous", generation, Buffer.from(publicKey).toString("base64")].map(shellQuote).join(" ");
  const { launch, cleanup } = await makeLaunch(command);
  try {
    const result = await remoteCommand(launch, undefined, signal);
    if (!result.ok || !result.generation || !/^[a-f0-9]{64}-[a-f0-9]{32}$/.test(result.generation))
      throw new DesktopError("unavailable", "Previous runtime unavailable");
    return result.generation;
  } finally { await cleanup(); }
}
