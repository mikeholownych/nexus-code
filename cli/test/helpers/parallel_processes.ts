import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";

const cli = path.resolve(import.meta.dirname, "..", "..");

/**
 * Applies each list of changes in a Nexus process of its own, with `home` as the operator's home directory. `source`
 * is module text that defines `apply(change)`; its imports are relative to `cli/`. Every process is loaded and waiting
 * before the first one gets its changes. Rejects when a process fails.
 */
export async function inParallel<T>(home: string, source: string, work: T[][]): Promise<void> {
  const script = `${source}
    process.once("message", (changes) => {
      for (const change of changes) apply(change);
      process.disconnect();
    });
    process.send("ready");
  `;
  const workers = work.map(() => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: cli,
      env: { ...process.env, HOME: home },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    const closed = once(child, "close").then(([code]) => assert.equal(code, 0, stderr));
    // A worker that dies while loading fails the test instead of leaving it waiting.
    return { child, ready: Promise.race([once(child, "message"), closed.then(() => assert.fail("a worker ended before it was ready"))]), closed };
  });
  try {
    await Promise.all(workers.map((worker) => worker.ready));
    workers.forEach((worker, index) => worker.child.send(work[index]));
    await Promise.all(workers.map((worker) => worker.closed));
  } finally {
    for (const { child } of workers) if (child.exitCode === null) child.kill("SIGKILL");
  }
}
