import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspectGateAsync } from "../src/worktrunk/gate_async.js";
import { inspectGate } from "../src/worktrunk/verification.js";
import { processRunning } from "../src/core/process_identity.js";

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-async-"));
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "start"]);
  return dir;
}

test("the child-process inspection answers like the synchronous one", async () => {
  const dir = repo();
  try {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "gate-home-"));
    process.env.HOME = home;
    const { checked_at: a, ...sync } = inspectGate(dir, undefined, home);
    const { checked_at: b, ...async } = await inspectGateAsync(dir);
    assert.deepEqual(async, sync);
    assert.equal(async.reason, "not_a_worktree");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the event loop keeps running while the inspection is pending, and concurrent requests share one run", async () => {
  const dir = repo();
  try {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    const first = inspectGateAsync(dir);
    const second = inspectGateAsync(dir);
    assert.equal(first, second, "an in-flight request is shared");
    await first;
    clearInterval(timer);
    assert.ok(ticks >= 2, `the loop ran ${ticks} times during the inspection`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a fresh request does not reuse a probe that started before the change", async () => {
  const dir = repo();
  try {
    const running = inspectGateAsync(dir);
    const fresh = inspectGateAsync(dir, undefined, { fresh: true });
    assert.notEqual(fresh, running);
    assert.equal(inspectGateAsync(dir, undefined, { fresh: true }), fresh, "waiting fresh requests share one probe");
    const [before, after] = await Promise.all([running, fresh]);
    assert.ok(Date.parse(after.checked_at) >= Date.parse(before.checked_at));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a probe does not outlive the process that started it", { skip: process.platform === "win32" ? "needs SIGSTOP" : false }, async () => {
  const dir = repo();
  let probe = 0;
  try {
    // The probe is held still, so it cannot end by itself before its parent has gone.
    const parent = `
      import { inspectGateAsync } from "./src/worktrunk/gate_async.ts";
      import { descendants } from "./src/core/process_identity.ts";
      inspectGateAsync(${JSON.stringify(dir)}).catch(() => {});
      for (const pid of descendants([process.pid])) { try { process.kill(pid, "SIGSTOP"); console.log(pid); } catch { /* the listing's own ps */ } }
      process.exit(0);`;
    const cli = path.resolve(import.meta.dirname, "..");
    const printed = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", parent], { cwd: cli, encoding: "utf8" }).trim();
    assert.match(printed, /^\d+$/, "one probe was started");
    probe = Number(printed);
    for (const deadline = Date.now() + 5_000; processRunning(probe) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(processRunning(probe), false);
  } finally {
    if (probe && processRunning(probe)) process.kill(probe, "SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
