/**
 * DR243 / D476: the validation worker's retained log. Stored bytes, the full-stream digest and the omitted count are
 * separate facts and must stay consistent when a write is short or fails. The real worker script runs in a child
 * process with a preload that interferes with writes to its log file only.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { SUPERVISOR_SCRIPT, ValidationCommandManager } from "../src/core/validation_commands.js";
import { darwinProcessIdentity, identityOf, sameProcess } from "../src/core/process_identity.js";
import { execFileSync } from "node:child_process";

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

const PRELOAD = `
const fs = require("node:fs");
const watched = new Set();
let calls = 0;
const realOpen = fs.openSync, realWrite = fs.writeSync;
fs.openSync = function (file, ...rest) {
  const fd = realOpen.call(this, file, ...rest);
  if (file === process.env.FAULT_FILE) watched.add(fd);
  return fd;
};
fs.writeSync = function (fd, data, ...rest) {
  if (!watched.has(fd)) return realWrite.call(this, fd, data, ...rest);
  const index = calls++;
  const chunk = Number(process.env.FAULT_CHUNK || 0);
  const failAfter = process.env.FAULT_FAIL_AFTER === undefined ? -1 : Number(process.env.FAULT_FAIL_AFTER);
  if (failAfter >= 0 && index >= failAfter) { const e = new Error("EIO: i/o error, write"); e.code = "EIO"; throw e; }
  const offset = rest[0] === undefined ? 0 : rest[0];
  const length = rest[1] === undefined ? data.length - offset : rest[1];
  if (chunk > 0 && length > chunk) return realWrite.call(this, fd, data, offset, chunk);
  return realWrite.call(this, fd, data, offset, length);
};
`;

interface Outcome { stored: Buffer; receipt: Record<string, any> }

function runWorker(output: number, cap: number, fault: { chunk?: number; failAfter?: number }): Outcome {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-validation-log-"));
  roots.push(root);
  const logPath = path.join(root, "check.log");
  const cfgPath = path.join(root, "launch.json");
  const preload = path.join(root, "preload.cjs");
  fs.writeFileSync(preload, PRELOAD);
  fs.writeFileSync(cfgPath, JSON.stringify({
    checkId: "check-1",
    command: `head -c ${output} /dev/zero | tr '\\0' x`,
    cwd: root,
    shell: "/bin/sh",
    timeoutMs: 20_000,
    logPath,
    readyPath: path.join(root, "ready.json"),
    exitReceiptPath: path.join(root, "exit.json"),
    maxLogBytes: cap,
  }));
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, FAULT_FILE: logPath };
  if (fault.chunk !== undefined) env.FAULT_CHUNK = String(fault.chunk);
  if (fault.failAfter !== undefined) env.FAULT_FAIL_AFTER = String(fault.failAfter);
  const run = spawnSync(process.execPath, ["--require", preload, "-e", SUPERVISOR_SCRIPT, cfgPath], { env, timeout: 30_000, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return { stored: fs.readFileSync(logPath), receipt: JSON.parse(fs.readFileSync(path.join(root, "exit.json"), "utf8")) };
}

const digest = (bytes: number): string => createHash("sha256").update(Buffer.alloc(bytes, "x")).digest("hex");

for (const [label, output, cap] of [["below the cap", 40, 64], ["at the cap", 64, 64], ["above the cap", 100, 64]] as const) {
  test(`a short-writing log completes its slice: ${label} (D476)`, () => {
    const { stored, receipt } = runWorker(output, cap, { chunk: 7 });
    const kept = Math.min(output, cap);
    assert.equal(stored.length, kept, "stored bytes");
    assert.equal(stored.toString(), "x".repeat(kept));
    assert.equal(receipt.outputSha256, digest(output), "the digest covers the whole stream");
    assert.equal(receipt.truncatedBytes ?? 0, output - kept, "omitted count");
    assert.equal(receipt.logCaptureFailed, undefined);
  });
}

test("a log write that fails reports the capture failure and accounts for every byte (D476)", () => {
  const { stored, receipt } = runWorker(100, 64, { chunk: 7, failAfter: 3 });
  assert.equal(stored.length, 21, "three seven-byte writes reached the log");
  assert.equal(receipt.outputSha256, digest(100), "the digest still covers the whole stream");
  assert.equal(receipt.logCaptureFailed, true);
  assert.equal(receipt.lostBytes, 64 - 21, "bytes that fit under the cap but could not be stored");
  assert.equal(receipt.truncatedBytes, 36, "bytes above the cap");
  assert.equal(stored.length + receipt.lostBytes + receipt.truncatedBytes, 100);
});

// Host side: a worker that reported a lossy log must not read as a clean check.
function gitWorkspace(): { dir: string; state: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-validation-host-"));
  roots.push(dir);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["-c", "user.email=t@nexus.local", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: dir });
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-validation-state-"));
  roots.push(state);
  fs.chmodSync(state, 0o700);
  return { dir, state };
}

/** A pid this test may signal: never anything but a positive integer above 1. */
function ownPid(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 1) throw new Error(`ready.json has no usable ${name}: ${String(value)}`);
  return value as number;
}

/** Starts a check whose worker is stopped, so no receipt and no terminal record can appear until the test says so. */
async function heldCheck(taskId: string) {
  const ws = gitWorkspace();
  const mgr = new ValidationCommandManager({ baseDir: path.join(ws.state, "val-cmds") });
  const pids: { supervisor?: number; group?: number } = {};
  // Own pids only: the supervisor and the command group it recorded. Safe to call at any point, also after a failure.
  const release = (): void => {
    for (const kill of [() => pids.group && process.kill(-pids.group, "SIGKILL"), () => pids.supervisor && process.kill(pids.supervisor, "SIGKILL")]) { try { kill(); } catch { /* already gone */ } }
  };
  try {
    const started = await mgr.startCheck({ taskId, workspace: ws.dir, command: "echo partial; sleep 30", waitMs: 0, authorize: async () => ({ allowed: true }) });
    assert.equal(started.record.outcome, "running");
    // The supervisor writes ready.json, with both pids on every platform, before it can be stopped safely.
    const readyPath = path.join(path.dirname(started.record.exitReceiptPath!), "ready.json");
    for (let i = 0; i < 400 && !fs.existsSync(readyPath); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    const ready = JSON.parse(fs.readFileSync(readyPath, "utf8")) as { supervisorPid?: unknown; childPgid?: unknown };
    pids.supervisor = ownPid(ready.supervisorPid, "supervisorPid");
    pids.group = ownPid(ready.childPgid, "childPgid");
    assert.equal(started.record.processIdentity?.pid, pids.supervisor, "the check records who its worker is on this platform");
    process.kill(pids.supervisor, "SIGSTOP");
    assert.equal(mgr.pollCheck(taskId, started.record.checkId, { workspace: ws.dir }).record.outcome, "running", "a live worker without a receipt is not `unknown`");
    const receipt = (extra: Record<string, unknown>): void => {
      fs.writeFileSync(started.record.exitReceiptPath!, JSON.stringify({ version: 1, checkId: started.record.checkId, exitCode: 0, signal: null, timedOut: false, cancelled: false, endedAt: new Date().toISOString(), durationMs: 1, outputSha256: "0".repeat(64), ...extra }));
    };
    return { mgr, ws, checkId: started.record.checkId, receipt, release };
  } catch (error) {
    release();
    throw error;
  }
}

test("a check whose worker reported a lossy log says so on the record and in the excerpt (D476)", async () => {
  const held = await heldCheck("t1");
  try {
    held.receipt({ logCaptureFailed: true, lostBytes: 43 });
    const polled = held.mgr.pollCheck("t1", held.checkId, { workspace: held.ws.dir });
    assert.equal(polled.record.outcome, "passed");
    assert.equal(polled.record.logCaptureFailed, true);
    assert.equal(polled.record.lostLogBytes, 43);
    assert.match(polled.record.outputExcerpt ?? "", /log capture failed: 43 byte\(s\) of output are not in this log/);
    assert.equal(held.mgr.loadCheck("t1", held.checkId)?.lostLogBytes, 43, "the persisted record carries it");
  } finally { held.release(); }
});

test("a clean capture shows nothing extra (D476 control)", async () => {
  const held = await heldCheck("t1c");
  try {
    held.receipt({});
    const polled = held.mgr.pollCheck("t1c", held.checkId, { workspace: held.ws.dir });
    assert.equal(polled.record.outcome, "passed");
    assert.equal(polled.record.logCaptureFailed, undefined);
    assert.equal(polled.record.lostLogBytes, undefined);
    assert.doesNotMatch(polled.record.outputExcerpt ?? "", /log capture failed/);
  } finally { held.release(); }
});

test("the cancel path reports a lossy log from a receipt that appears after the first reconcile (D476)", async () => {
  const held = await heldCheck("t2");
  try {
    // cancelCheck reconciles synchronously on entry (no receipt yet, still running), then signals and waits out the
    // grace period; the receipt lands during that wait and is read by the cancel path's own later read.
    const pending = held.mgr.cancelCheck("t2", held.checkId, { workspace: held.ws.dir, graceMs: 300 });
    held.receipt({ exitCode: null, signal: "SIGTERM", cancelled: true, logCaptureFailed: true, lostBytes: 9 });
    const cancelled = await pending;
    assert.equal(cancelled.alreadyTerminal, false, "the first reconcile did not see the receipt");
    assert.equal(cancelled.record.outcome, "cancelled");
    assert.equal(cancelled.record.logCaptureFailed, true);
    assert.equal(cancelled.record.lostLogBytes, 9);
    assert.match(cancelled.record.outputExcerpt ?? "", /log capture failed: 9 byte\(s\)/);
  } finally { held.release(); }
});

// macOS has no /proc: without an identity a running check reconciles as `unknown` and cancel signals nothing.
// The reader is exercised here through its command runner, so it is checked on every platform.
test("the darwin identity reader identifies a live process by boot session and start time", () => {
  const table = new Map<number, string>([[4242, "S    Sat Dec 19 10:00:00 2026"], [4243, "Z    Sat Dec 19 10:00:01 2026"]]);
  let boot = "BOOT-A\n";
  const reader = darwinProcessIdentity((command, args) => command.endsWith("sysctl") ? boot : table.get(Number(args.at(-1))));
  const identity = identityOf(4242, reader)!;
  assert.deepEqual(identity, { pid: 4242, startTicks: "Sat Dec 19 10:00:00 2026", bootId: "BOOT-A" });
  assert.equal(sameProcess(identity, reader), true);
  assert.equal(identityOf(4243, reader), undefined, "a zombie runs nothing");
  assert.equal(identityOf(9999, reader), undefined, "a process ps cannot find");
  assert.equal(identityOf(-1, reader), undefined);
  table.set(4242, "S    Sat Dec 19 11:30:00 2026");
  assert.equal(sameProcess(identity, reader), false, "a reused pid started at another time");
  table.set(4242, "S    Sat Dec 19 10:00:00 2026");
  boot = "BOOT-B\n";
  assert.equal(sameProcess(identity, darwinProcessIdentity((command, args) => command.endsWith("sysctl") ? boot : table.get(Number(args.at(-1))))), false, "another boot");
});
