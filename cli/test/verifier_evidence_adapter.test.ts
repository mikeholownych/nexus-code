/**
 * DR70 (D137-D140): execution evidence survives every verifier adapter.
 * Executor responses are controlled; the shell path uses real short-lived commands in a throwaway workspace.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseExecution, runTestSuite, runTestSuiteWithExecutor } from "../src/tester.js";

const envelope = (over: Record<string, unknown>) =>
  JSON.stringify({ stdout: "partial out\n", stderr: "", exit_code: 0, timed_out: false, ...over });
const run = (res: Parameters<typeof runTestSuiteWithExecutor>[1] extends (c: string) => Promise<infer R> ? R : never) =>
  runTestSuiteWithExecutor(os.tmpdir(), async () => res, "node --test");

describe("D138 missing execution evidence", () => {
  test("malformed output from a successful transport is an executor failure", async () => {
    const r = await run({ success: true, output: "not json at all" });
    assert.equal(r.success, false);
    assert.equal(r.executorFailed, true);
  });
  test("a null exit without a timeout is an executor failure", async () => {
    const r = await run({ success: true, output: envelope({ exit_code: null }) });
    assert.equal(r.success, false);
    assert.equal(r.executorFailed, true);
    assert.equal(r.timedOut, undefined);
  });
  test("a real nonzero exit stays a candidate failure", async () => {
    const r = await run({ success: true, output: envelope({ exit_code: 5 }) });
    assert.equal(r.success, false);
    assert.equal(r.exitCode, 5);
    assert.equal(r.executorFailed, undefined);
  });
  test("a real timeout is distinct from an executor failure", async () => {
    const r = await run({ success: true, output: envelope({ exit_code: null, timed_out: true }) });
    assert.equal(r.timedOut, true);
    assert.equal(r.executorFailed, undefined);
  });
  test("a clean success carries neither flag", async () => {
    const r = await run({ success: true, output: envelope({}) });
    assert.equal(r.success, true);
    assert.equal(r.executorFailed, undefined);
    assert.equal(r.cancelled, undefined);
  });
});

describe("D139 timeout in either layer wins", () => {
  test("top-level timeout with a parsed zero exit is not a success", async () => {
    const r = await run({ success: true, timedOut: true, output: envelope({}) });
    assert.equal(r.success, false);
    assert.equal(r.timedOut, true);
    assert.equal(parseExecution({ success: true, timedOut: true, output: envelope({}) }).succeeded, false);
  });
  test("envelope timeout with a top-level false is not a success", async () => {
    const r = await run({ success: true, timedOut: false, output: envelope({ timed_out: true }) });
    assert.equal(r.success, false);
    assert.equal(r.timedOut, true);
  });
});

describe("D140 cancellation", () => {
  test("cancelled with a zero exit is not passing evidence and is not a timeout", async () => {
    const r = await run({ success: true, output: envelope({ cancelled: true }) });
    assert.equal(r.success, false);
    assert.equal(r.cancelled, true);
    assert.equal(r.timedOut, undefined);
    assert.equal(r.exitCode, undefined);
    assert.equal(r.executorFailed, true);
    assert.match(r.rawOutput, /partial out/);
  });
  test("the production shape: top-level cancelled:true on a successful transport is not a pass", async () => {
    const r = await run({ success: true, cancelled: true, output: envelope({}) });
    assert.equal(r.success, false);
    assert.equal(r.cancelled, true);
    assert.equal(r.timedOut, undefined);
    assert.equal(parseExecution({ success: true, cancelled: true, output: envelope({}) }).succeeded, false);
  });
  test("an interrupted run with no exit code is cancelled, not a timeout", async () => {
    const r = await run({ success: true, output: envelope({ cancelled: true, exit_code: null }) });
    assert.equal(r.cancelled, true);
    assert.equal(r.timedOut, undefined);
    assert.equal(r.success, false);
  });
});

describe("D137 shell path keeps the outcome", () => {
  const workspace = (script: string) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-dr70-")));
    fs.writeFileSync(path.join(dir, "Makefile"), `test:\n\t${script}\n`);
    return dir;
  };
  const withDeadline = <T>(secs: string, fn: () => T): T => {
    const saved = process.env.NEXUS_VERIFIER_TIMEOUT_SECS;
    process.env.NEXUS_VERIFIER_TIMEOUT_SECS = secs;
    try { return fn(); } finally {
      if (saved === undefined) delete process.env.NEXUS_VERIFIER_TIMEOUT_SECS; else process.env.NEXUS_VERIFIER_TIMEOUT_SECS = saved;
    }
  };
  test("a deadline expiry reports timedOut and keeps partial output", () => {
    const dir = workspace("echo started; sleep 30");
    try {
      const r = withDeadline("1", () => runTestSuite(dir));
      assert.equal(r.timedOut, true);
      assert.equal(r.success, false);
      assert.match(r.rawOutput, /started/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test("an ordinary nonzero exit reports the code without a timeout", () => {
    const dir = workspace("echo bad; exit 3");
    try {
      const r = runTestSuite(dir);
      assert.equal(r.success, false);
      assert.equal(r.exitCode, 2, "make reports a failed recipe as exit 2");
      assert.match(r.rawOutput, /bad/);
      assert.equal(r.timedOut, undefined);
      assert.equal(r.executorFailed, undefined);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test("success reports exit 0", () => {
    const dir = workspace("echo ok");
    try {
      const r = runTestSuite(dir);
      assert.equal(r.success, true);
      assert.equal(r.exitCode, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test("command not found keeps a numeric exit and partial output", () => {
    const dir = workspace("echo before; nexus_no_such_cmd_dr70");
    try {
      const r = runTestSuite(dir);
      assert.equal(r.success, false);
      assert.equal(typeof r.exitCode, "number");
      assert.notEqual(r.exitCode, 0);
      assert.equal(r.timedOut, undefined);
      assert.match(r.rawOutput, /before/);
      assert.match(r.rawOutput, /127|not found/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
