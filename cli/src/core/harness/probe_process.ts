import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { trustedSystemTool } from "../../trusted_system_tool.js";

const KILL_GRACE_MS = 500;
const OUTPUT_LIMIT = 1024 * 1024;
const PROBE_PATH = process.platform === "win32"
  ? "C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem"
  : process.platform === "darwin"
    ? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/bin"
    : "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
// Do not use os.tmpdir() for probe workspaces: its result follows TMPDIR/TMP/TEMP from the
// parent environment and would make the verifier process working directory environment-controlled.
export const PROBE_TEMP_ROOT = process.platform === "win32" ? "C:\\Windows\\Temp" : "/tmp";

export type ProbeProcessExecutable = "bash" | "bwrap" | "docker" | "seatbelt" | "node";

/** Move the shell program from sandbox argv into stdin while preserving the engine's command shape. */
export function prepareSandboxedProbeCommand(
  engine: "bwrap" | "docker" | "seatbelt",
  sandboxArgv: readonly string[],
): { args: string[]; stdinScript: string } {
  const args = sandboxArgv.slice(1);
  const shellIndex = args.length - 3;
  const expectedShell = engine === "bwrap" ? "bash" : engine === "seatbelt" ? "/bin/sh" : "sh";
  if (args[shellIndex] !== expectedShell || args[shellIndex + 1] !== "-c" || typeof args[shellIndex + 2] !== "string") {
    throw new Error(`sandboxed ${engine} command must end with ${expectedShell} -c <script>`);
  }

  const stdinScript = args.pop()!;
  args[args.length - 1] = "-s";
  if (engine === "docker") {
    if (args[0] !== "run") throw new Error("sandboxed Docker command must begin with run");
    args.splice(1, 0, "--interactive");
  }
  return { args, stdinScript };
}

function resolveProbeProcessExecutable(executable: ProbeProcessExecutable): string | undefined {
  switch (executable) {
    case "bash": return process.platform === "win32" ? trustedSystemTool("bash") : "/bin/bash";
    case "bwrap": return trustedSystemTool("bwrap");
    case "docker": return trustedSystemTool("docker");
    case "seatbelt": return trustedSystemTool("sandbox-exec");
    case "node": return process.execPath;
    default: throw new Error("unsupported probe process executable");
  }
}

export function scrubProbeEnv(source: NodeJS.ProcessEnv = process.env, privateTemp = PROBE_TEMP_ROOT): NodeJS.ProcessEnv {
  // Never inherit executable or filesystem search locations from the operator's environment. These values affect
  // how a verifier shell resolves commands and files, including when the owner explicitly allows unsandboxed probes.
  const allow = new Set(["LANG", "LC_ALL", "TERM", "NODE_ENV"]);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (allow.has(key) && value !== undefined) env[key] = value;
  }
  env.PATH = PROBE_PATH;
  env.HOME = privateTemp;
  env.TMPDIR = privateTemp;
  env.TMP = privateTemp;
  env.TEMP = privateTemp;
  env.NEXUS_HIR_PROBE = "1";
  env.NEXUS_HIR_LIVE_MUTATION = "0";
  return env;
}

function removePrivateProbeTemp(directory: string | undefined): void {
  if (!directory) return;
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch {
    // Cleanup is best-effort; a filesystem error must not leave the process result promise unsettled.
  }
}

export interface ProbeProcessResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
  timedOut: boolean;
  cancelled: boolean;
  stdout: string;
  stderr: string;
  outputTruncated?: true;
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    if (signal === "SIGKILL" && child.pid !== undefined) {
      const taskkill = trustedSystemTool("taskkill");
      if (taskkill) {
        const result = spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          timeout: 1_000,
          windowsHide: true,
          env: { SystemRoot: "C:\\Windows" },
          shell: false,
        });
        if (!result.error && result.status === 0) return;
      }
    }
    child.kill(signal);
    return;
  }
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal);
      return;
    }
  }
  child.kill(signal);
}

/** Run a verifier in its own process group so cancellation and deadlines stop its shell descendants too. */
export function runProbeProcess(
  executable: ProbeProcessExecutable,
  args: string[],
  options: { cwd: string; timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; dockerContainerName?: string; maxCombinedOutputBytes?: number; stdinScript?: string; seccompFd?: number },
): Promise<ProbeProcessResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ status: null, signal: null, timedOut: false, cancelled: true, stdout: "", stderr: "" });
  }

  return new Promise((resolve) => {
    let child: ChildProcess;
    let privateTemp: string | undefined;
    const resolvedExecutable = resolveProbeProcessExecutable(executable);
    if (!resolvedExecutable) {
      resolve({ status: null, signal: null, error: `${executable} is not available as a trusted system executable`, timedOut: false, cancelled: false, stdout: "", stderr: "" });
      return;
    }
    try {
      privateTemp = fs.mkdtempSync(path.join(PROBE_TEMP_ROOT, "nexus-probe-env-"));
      child = spawn(resolvedExecutable, args, {
        cwd: options.cwd,
        detached: process.platform !== "win32",
        env: scrubProbeEnv(options.env, privateTemp),
        stdio: options.seccompFd === undefined
          ? [options.stdinScript === undefined ? "ignore" : "pipe", "pipe", "pipe"]
          : [options.stdinScript === undefined ? "ignore" : "pipe", "pipe", "pipe", options.seccompFd],
        // The executable is an explicit allowlist and args stay an argv vector. Never ask Node to quote them into a
        // shell command; verifier source is provided separately through stdin after sandbox policy succeeds.
        shell: false,
      });
    } catch (error) {
      removePrivateProbeTemp(privateTemp);
      resolve({ status: null, signal: null, error: error instanceof Error ? error.message : String(error), timedOut: false, cancelled: false, stdout: "", stderr: "" });
      return;
    }
    if (options.stdinScript !== undefined && child.stdin) {
      // Keep verifier source out of process argv. Sandboxed commands require an explicit OS boundary and read their
      // script from stdin, as does the separately owner-approved unsandboxed override.
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.stdinScript);
    }

    let outputTruncated = false;
    let combinedRemaining = options.maxCombinedOutputBytes;
    const capture = (stream: NodeJS.ReadableStream | null): (() => string) => {
      const chunks: Buffer[] = [];
      let length = 0;
      stream?.on("data", (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = combinedRemaining ?? OUTPUT_LIMIT - length;
        const kept = buffer.subarray(0, remaining);
        if (kept.length < buffer.length) outputTruncated = true;
        if (!kept.length) return;
        chunks.push(kept);
        length += kept.length;
        if (combinedRemaining !== undefined) combinedRemaining -= kept.length;
      });
      return () => Buffer.concat(chunks).toString("utf8");
    };
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);

    let termination: "timeout" | "cancelled" | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let settled = false;
    let timer: NodeJS.Timeout;

    const terminate = (reason: "timeout" | "cancelled") => {
      if (termination || settled) return;
      termination = reason;
      signalProcessTree(child, "SIGTERM");
      killTimer = setTimeout(() => signalProcessTree(child, "SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    };
    const onAbort = () => terminate("cancelled");
    timer = setTimeout(() => terminate("timeout"), Math.max(1, options.timeoutMs));
    timer.unref?.();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (result: { status: number | null; signal: NodeJS.Signals | null; error?: string }) => {
      if (settled) return;
      settled = true;
      // Spawn errors may arrive without an exit event.
      if (result.error && !drainTimer) signalProcessTree(child, "SIGKILL");
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (options.dockerContainerName && (termination || result.error || result.status === null)) {
        // Killing the Docker CLI does not stop its container. Name it at launch and remove it on abort/deadline.
        const docker = trustedSystemTool("docker");
        if (docker) spawnSync(docker, ["rm", "--force", options.dockerContainerName], {
          stdio: "ignore", timeout: 5_000, env: scrubProbeEnv(process.env, privateTemp ?? PROBE_TEMP_ROOT),
        });
      }
      removePrivateProbeTemp(privateTemp);
      resolve({
        ...result,
        timedOut: termination === "timeout",
        cancelled: termination === "cancelled",
        stdout: stdout(),
        stderr: stderr(),
        ...(outputTruncated ? { outputTruncated: true } : {}),
      });
    };

    child.once("error", (error) => finish({ status: null, signal: null, error: error.message }));
    child.once("exit", () => {
      if (settled) return;
      // A descendant can keep the pipes open after the leader exited. Sweep the owned group
      // immediately, then allow already-buffered output to reach the normal close handler.
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signalProcessTree(child, "SIGKILL");
      drainTimer = setTimeout(() => {
        outputTruncated = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, KILL_GRACE_MS);
      drainTimer.unref?.();
    });
    child.once("close", (status, signal) => finish({ status, signal }));
    // Close the abort race between the initial check and listener registration.
    if (options.signal?.aborted) onAbort();
  });
}
