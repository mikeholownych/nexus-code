import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const cli = path.resolve(import.meta.dirname, "..", "..");

const LOAD_LIMIT_MS = 60_000;

interface Worker<T> {
  child: ChildProcess;
  /** Resolves once the process is loaded and waiting for its changes. Rejects when it dies first or takes too long. */
  ready: Promise<unknown>;
  /** Resolves when the process has ended well; rejects with its stderr otherwise. */
  closed: Promise<void>;
  apply(changes: T[]): void;
}

/**
 * A Nexus process with `home` as the operator's home directory. `source` is module text that defines `apply(change)`;
 * its imports are relative to `cli/`.
 */
function startWorker<T>(home: string, source: string): Worker<T> {
  const script = `${source}
    process.once("message", (changes) => {
      for (const change of changes) apply(change);
      process.disconnect();
    });
    process.send("ready");
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: cli,
    env: { ...process.env, HOME: home },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const closed = once(child, "close").then(([code]) => assert.equal(code, 0, stderr));
  closed.catch(() => {}); // Reported where it is awaited, which can be after another worker has failed.
  // A worker that dies or hangs while loading fails the test instead of leaving it waiting.
  const ready = Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(LOAD_LIMIT_MS) }),
    closed.then(() => assert.fail("a worker ended before it was ready")),
  ]);
  return { child, ready, closed, apply: (changes) => void child.send(changes as unknown as object) };
}

const stop = <T>(workers: Worker<T>[]) => {
  for (const { child } of workers) if (child.exitCode === null) child.kill("SIGKILL");
};

/**
 * Applies each list of changes in a process of its own. Every process is loaded and waiting before the first one gets
 * its changes. Rejects when a process fails.
 */
export async function inParallel<T>(home: string, source: string, work: T[][]): Promise<void> {
  const workers = work.map(() => startWorker<T>(home, source));
  try {
    await Promise.all(workers.map((worker) => worker.ready));
    workers.forEach((worker, index) => worker.apply(work[index]));
    await Promise.all(workers.map((worker) => worker.closed));
  } finally {
    stop(workers);
  }
}

/**
 * Makes two changes overlap, whatever the scheduler does: one process is held when it has read `store` and is about to
 * replace it, and the other makes its change meanwhile. The first goes on when the second has finished, or after a
 * second when the second is waiting for it, as it should. Without a lock the first then undoes the second's change.
 */
export async function whileHeldBeforeWriting<T>(home: string, source: string, store: string, held: T, meanwhile: T): Promise<void> {
  const [reached, go] = [path.join(home, "reached"), path.join(home, "go")];
  const holding = `
    import heldFs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const rename = heldFs.renameSync;
    heldFs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(store)}) {
        heldFs.writeFileSync(${JSON.stringify(reached)}, "");
        while (!heldFs.existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `;
  const first = startWorker<T>(home, holding + source);
  const second = startWorker<T>(home, source);
  try {
    await Promise.all([first.ready, second.ready]);
    first.apply([held]);
    while (!fs.existsSync(reached)) {
      assert.equal(first.child.exitCode, null, "the first process ended without writing the store");
      await delay(5);
    }
    second.apply([meanwhile]);
    await Promise.race([second.closed, delay(1_000)]);
    fs.writeFileSync(go, "");
    await Promise.all([first.closed, second.closed]);
  } finally {
    stop([first, second]);
  }
}
