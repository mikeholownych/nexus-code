import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { inspectGate } from "./verification.js";

type Inspected = ReturnType<typeof inspectGate>;

const TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT = 1024 * 1024;
const here = fileURLToPath(import.meta.url);
const probe = path.join(path.dirname(here), "gate_probe" + path.extname(here));
const inFlight = new Map<string, Promise<Inspected>>();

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

/**
 * `inspectGate` in a child process. Reading the verification state runs Git several times, and on a large or dirty
 * checkout that is seconds of synchronous work, which must not stall a sidecar that is streaming a turn. Requests for
 * the same checkout and branch that arrive while one runs share its answer.
 */
export function inspectGateAsync(cwd: string, branch?: string): Promise<Inspected> {
  const key = JSON.stringify([cwd, branch ?? null]);
  const running = inFlight.get(key);
  if (running) return running;
  const started = new Promise<Inspected>((resolve, reject) => {
    execFile(process.execPath, [...loaderArgs(), probe, cwd, branch ?? ""], {
      timeout: TIMEOUT_MS, maxBuffer: OUTPUT_LIMIT, windowsHide: true, env: process.env,
    }, (error, stdout) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(stdout) as Inspected); } catch (parseError) { reject(parseError); }
    });
  }).finally(() => { inFlight.delete(key); });
  inFlight.set(key, started);
  return started;
}
