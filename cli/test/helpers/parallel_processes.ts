import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const cli = path.resolve(import.meta.dirname, "..", "..");

const LOAD_LIMIT_MS = 60_000;
/** How long the second process has to finish its change or to meet the lock. Less than the 30 seconds it waits for one. */
const MEET_LIMIT_MS = 20_000;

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
  // A bad exit is reported where it is awaited, which can be after another worker has failed.
  closed.catch((error) => { if (!(error instanceof assert.AssertionError)) throw error; });
  // A worker that dies or hangs while loading fails the test instead of leaving it waiting.
  const ready = Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(LOAD_LIMIT_MS) }),
    closed.then(() => assert.fail("a worker ended before it was ready")),
  ]);
  return { child, ready, closed, apply: (changes) => void child.send(changes as unknown as object) };
}

/** A process ended by a signal has no exit code. */
const ended = ({ child }: Worker<never>) => child.exitCode !== null || child.signalCode !== null;

const stop = <T>(workers: Worker<T>[]) => {
  for (const worker of workers) if (!ended(worker)) worker.child.kill("SIGKILL");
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
 * replace it, and the other makes its change meanwhile. The first goes on only when the second has finished its change
 * or has found the first's lock, as it should; the test fails when it does neither. Without a lock the first then
 * undoes the second's change.
 */
export async function whileHeldBeforeWriting<T>(home: string, source: string, store: string, held: T, meanwhile: T): Promise<void> {
  const [reached, met, go] = ["reached", "met", "go"].map((name) => path.join(home, name));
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
  const reporting = `
    import seenFs from "node:fs";
    import { dirname } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const exists = seenFs.existsSync;
    seenFs.existsSync = (file) => {
      const there = exists(file);
      if (there && String(file).endsWith(".lock") && dirname(String(file)) === ${JSON.stringify(path.dirname(store))}) seenFs.writeFileSync(${JSON.stringify(met)}, "");
      return there;
    };
    syncBuiltinESMExports();
  `;
  const first = startWorker<T>(home, holding + source);
  const second = startWorker<T>(home, reporting + source);
  try {
    await Promise.all([first.ready, second.ready]);
    first.apply([held]);
    while (!fs.existsSync(reached)) {
      assert.ok(!ended(first), "the first process ended without writing the store");
      await delay(5);
    }
    second.apply([meanwhile]);
    for (const limit = Date.now() + MEET_LIMIT_MS; !ended(second) && !fs.existsSync(met);) {
      assert.ok(Date.now() < limit, "the second process neither made its change nor met the first's lock");
      await delay(5);
    }
    fs.writeFileSync(go, "");
    await Promise.all([first.closed, second.closed]);
  } finally {
    stop([first, second]);
  }
}
