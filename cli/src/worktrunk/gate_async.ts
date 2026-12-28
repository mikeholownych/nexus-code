import { execFile, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { inspectGate } from "./verification.js";

type Inspected = ReturnType<typeof inspectGate>;

const TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT = 1024 * 1024;
const here = fileURLToPath(import.meta.url);
const probe = path.join(path.dirname(here), "gate_probe" + path.extname(here));
const inFlight = new Map<string, Promise<Inspected>>();
const queued = new Map<string, Promise<Inspected>>();
const probes = new Set<ChildProcess>();

/** A probe left running would write its lock into the state directory after this process, such as a job worker, has ended. */
function stopProbes(): void {
  for (const child of probes) child.kill("SIGKILL");
}

/** Only the module loaders, so a child started under `tsx` can read TypeScript; test-runner flags stay behind. */
function loaderArgs(): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i];
    if (["--import", "--require", "-r", "--loader", "--experimental-loader"].includes(arg) && i + 1 < process.execArgv.length) {
      out.push(arg, process.execArgv[++i]);
    }
  }
  return out;
}

/** Resolves once no probe is running or waiting to run. A probe's failure belongs to the caller that asked for it. */
export async function gateProbesSettled(): Promise<void> {
  while (inFlight.size || queued.size) await Promise.allSettled([...inFlight.values(), ...queued.values()]);
}

/**
 * `inspectGate` in a child process. Reading the verification state runs Git several times, and on a large or dirty
 * checkout that is seconds of synchronous work, which must not stall a sidecar that is streaming a turn. Requests for
 * the same checkout and branch that arrive while one runs share its answer. A `fresh` request follows a change to the
 * checkout, which the running probe may have read before: it shares one probe that starts after the running one ends.
 */
export function inspectGateAsync(cwd: string, branch?: string, options: { fresh?: boolean } = {}): Promise<Inspected> {
  const key = JSON.stringify([cwd, branch ?? null]);
  const running = inFlight.get(key);
  if (running) {
    if (!options.fresh) return running;
    const waiting = queued.get(key);
    if (waiting) return waiting;
    const restart = () => { queued.delete(key); return inspectGateAsync(cwd, branch); };
    const next = running.then(restart, restart);
    queued.set(key, next);
    return next;
  }
  const started = new Promise<Inspected>((resolve, reject) => {
    if (probes.size === 0) process.once("exit", stopProbes);
    const child = execFile(process.execPath, [...loaderArgs(), probe, cwd, branch ?? ""], {
      timeout: TIMEOUT_MS, maxBuffer: OUTPUT_LIMIT, windowsHide: true, env: process.env,
    }, (error, stdout) => {
      probes.delete(child);
      if (probes.size === 0) process.off("exit", stopProbes);
      if (error) return reject(error);
      try { resolve(JSON.parse(stdout) as Inspected); } catch (parseError) { reject(parseError); }
    });
    probes.add(child);
  }).finally(() => { inFlight.delete(key); });
  inFlight.set(key, started);
  return started;
}
