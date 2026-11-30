import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { trustedSystemTool } from "../../trusted_system_tool.js";

const KILL_GRACE_MS = 500;
const OUTPUT_LIMIT = 1024 * 1024;

export type ProbeProcessExecutable = "bash" | "bwrap" | "docker" | "node";

function resolveProbeProcessExecutable(executable: ProbeProcessExecutable): string | undefined {
  switch (executable) {
    case "bash": return process.platform === "win32" ? trustedSystemTool("bash") : "/bin/bash";
    case "bwrap": return trustedSystemTool("bwrap");
    case "docker": return trustedSystemTool("docker");
    case "node": return process.execPath;
    default: throw new Error("unsupported probe process executable");
  }
}

export function scrubProbeEnv(): NodeJS.ProcessEnv {
  const allow = new Set(["PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "TMP", "TEMP", "NODE_ENV"]);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (allow.has(key)) env[key] = value;
  }
  env.NEXUS_HIR_PROBE = "1";
  env.NEXUS_HIR_LIVE_MUTATION = "0";
  return env;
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
      const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 1_000,
        env: { PATH: process.env.PATH },
      });
      if (!result.error && result.status === 0) return;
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
  options: { cwd: string; timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; dockerContainerName?: string; maxCombinedOutputBytes?: number; stdinScript?: string },
): Promise<ProbeProcessResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ status: null, signal: null, timedOut: false, cancelled: true, stdout: "", stderr: "" });
  }

  return new Promise((resolve) => {
    let child: ChildProcess;
    const resolvedExecutable = resolveProbeProcessExecutable(executable);
    if (!resolvedExecutable) {
      resolve({ status: null, signal: null, error: `${executable} is not available as a trusted system executable`, timedOut: false, cancelled: false, stdout: "", stderr: "" });
      return;
    }
    try {
      child = spawn(resolvedExecutable, args, {
        cwd: options.cwd,
        detached: process.platform !== "win32",
        env: options.env ?? scrubProbeEnv(),
        stdio: [options.stdinScript === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        // The executable is an explicit allowlist and args stay an argv vector. Never ask Node to quote these values
        // into a shell command; callers that need bash -c opt into that interpreter as an explicit executable.
        shell: false,
      });
    } catch (error) {
      resolve({ status: null, signal: null, error: error instanceof Error ? error.message : String(error), timedOut: false, cancelled: false, stdout: "", stderr: "" });
      return;
    }
    if (options.stdinScript !== undefined && child.stdin) {
      // Keep verifier source out of the process argv; it is an intentional shell script only for the explicit
      // unsandboxed override, and bash reads it from stdin instead of interpreting an environment-derived argument.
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
      // A shell can exit on SIGTERM while leaving descendants alive. Sweep the owned tree
      // before settling, even when the leader closed before the grace timer fired.
      if (termination) signalProcessTree(child, "SIGKILL");
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (options.dockerContainerName && (termination || result.error || result.status === null)) {
        // Killing the Docker CLI does not stop its container. Name it at launch and remove it on abort/deadline.
        const docker = trustedSystemTool("docker");
        if (docker) spawnSync(docker, ["rm", "--force", options.dockerContainerName], { stdio: "ignore", timeout: 5_000, env: scrubProbeEnv() });
      }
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
    child.once("close", (status, signal) => finish({ status, signal }));
    // Close the abort race between the initial check and listener registration.
    if (options.signal?.aborted) onAbort();
  });
}
