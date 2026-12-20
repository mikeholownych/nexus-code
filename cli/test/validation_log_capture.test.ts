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

async function finishedWith(extra: Record<string, unknown>) {
  const ws = gitWorkspace();
  const mgr = new ValidationCommandManager({ baseDir: path.join(ws.state, "val-cmds") });
  const started = await mgr.startCheck({ taskId: "t1", workspace: ws.dir, command: "echo captured-output", waitMs: 0, authorize: async () => ({ allowed: true }) });
  const receipt = started.record.exitReceiptPath!;
  for (let i = 0; i < 200 && !fs.existsSync(receipt); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  const written = JSON.parse(fs.readFileSync(receipt, "utf8"));
  fs.writeFileSync(receipt, JSON.stringify({ ...written, ...extra }));
  return { mgr, ws, checkId: started.record.checkId };
}

test("a check whose worker reported a lossy log says so on the record and in the excerpt (D476)", async () => {
  const { mgr, ws, checkId } = await finishedWith({ logCaptureFailed: true, lostBytes: 43 });
  const polled = mgr.pollCheck("t1", checkId, { workspace: ws.dir });
  assert.equal(polled.record.outcome, "passed");
  assert.equal(polled.record.logCaptureFailed, true);
  assert.equal(polled.record.lostLogBytes, 43);
  assert.match(polled.record.outputExcerpt ?? "", /log capture failed: 43 byte\(s\) of output are not in this log/);
  assert.deepEqual(mgr.loadCheck("t1", checkId)?.lostLogBytes, 43, "the persisted record carries it");
});

test("a clean capture shows nothing extra (D476 control)", async () => {
  const { mgr, ws, checkId } = await finishedWith({});
  const polled = mgr.pollCheck("t1", checkId, { workspace: ws.dir });
  assert.equal(polled.record.outcome, "passed");
  assert.equal(polled.record.logCaptureFailed, undefined);
  assert.equal(polled.record.lostLogBytes, undefined);
  assert.doesNotMatch(polled.record.outputExcerpt ?? "", /log capture failed/);
});

test("the cancel path also reports a lossy log (D476)", async () => {
  const ws = gitWorkspace();
  const mgr = new ValidationCommandManager({ baseDir: path.join(ws.state, "val-cmds") });
  const started = await mgr.startCheck({ taskId: "t2", workspace: ws.dir, command: "echo partial; sleep 30", waitMs: 0, authorize: async () => ({ allowed: true }) });
  const receipt = started.record.exitReceiptPath!;
  // The stopped worker cannot finish, so the receipt it would have written is put in place for the host to read.
  process.kill(started.record.processIdentity!.pid, "SIGSTOP");
  fs.writeFileSync(receipt, JSON.stringify({ version: 1, checkId: started.record.checkId, exitCode: null, signal: "SIGTERM", timedOut: false, cancelled: true, endedAt: new Date().toISOString(), durationMs: 1, outputSha256: "0".repeat(64), logCaptureFailed: true, lostBytes: 9 }));
  const cancelled = await mgr.cancelCheck("t2", started.record.checkId, { workspace: ws.dir, graceMs: 100 });
  assert.equal(cancelled.record.outcome, "cancelled");
  assert.equal(cancelled.record.logCaptureFailed, true);
  assert.equal(cancelled.record.lostLogBytes, 9);
  assert.match(cancelled.record.outputExcerpt ?? "", /log capture failed: 9 byte\(s\)/);
});
