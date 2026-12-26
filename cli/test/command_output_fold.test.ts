/**
 * What the model is shown of a long command result. The Rust core returns run_command as JSON, so the whole of stdout is
 * one line of it: folding by line has to work inside the streams, or the end of a test log (its failures) is cut off.
 */

import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { foldCommandResult, foldVoluminousOutput } from "../src/core/agent_support.js";
import { incompleteOutputNotice } from "../src/core/findings.js";
import { DEFAULT_CONTINUATION } from "../src/types.js";
import { startGateway, Reply } from "./helpers/fixtures.js";

const result = (stdout: string, stderr = "", exit_code = 1): string => JSON.stringify({ command: "npm test", exit_code, stderr, stdout }, null, 2);
const log = (lines: number): string => Array.from({ length: lines }, (_, i) => `ok ${i + 1} - case number ${i + 1} passes`).join("\n");

test("a failing command's last lines, middle errors and exit code reach the model", { timeout: 60_000 }, async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-fold-"));
  fs.writeFileSync(path.join(repo, "log.txt"), `${log(200)}\nsrc/a.ts:5:1 - error TS2322: mid-log\n${log(200)}\nSUMMARY: 1 of 400 broke`);
  const steps: Reply[] = [
    { kind: "tools", calls: [{ name: "run_command", args: { command: "cat log.txt; exit 3" } }] },
    { kind: "text", content: "done" },
  ];
  const gw = await startGateway((n) => steps[n - 1] ?? { kind: "text", content: "done" });
  const agent: any = new AutonomousAgent({ endpoint: gw.url, model: "m", maxSteps: 3, temperature: 0, workspace: repo, shell: "bash", sandbox: "none", continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 } } as any);
  agent.ui = new Proxy({}, { get: () => () => {} });
  try {
    await agent.runTurn("Run the log command.", async () => true);
    const shown = (gw.requests[1] as any).messages.filter((m: any) => m.role === "tool").at(-1).content as string;
    assert.match(shown, /SUMMARY: 1 of 400 broke/, "the last line");
    assert.match(shown, /error TS2322: mid-log/, "an error in the middle");
    assert.match(shown, /ok 1 - case/, "the first line");
    assert.match(shown, /"exit_code": 3/);
    assert.match(shown, /lines folded for local context optimization[^\]]*rerun/, "how to see the rest");
    assert.ok(shown.length < 6_000, `bounded: ${shown.length}`);
  } finally {
    agent.shutdown();
    await gw.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("a folded result stays JSON with its other fields, and the note says it is incomplete", () => {
  const folded = foldCommandResult(result(log(400)));
  const parsed = JSON.parse(folded);
  assert.equal(parsed.exit_code, 1);
  assert.equal(parsed.command, "npm test");
  assert.ok(parsed.stdout.startsWith("ok 1 - ") && parsed.stdout.endsWith("ok 400 - case number 400 passes"));
  assert.match(incompleteOutputNotice("run_command", { command: "npm test" }, folded)!, /its output was cut to fit/);
  assert.match(incompleteOutputNotice("run_command", { command: "npm test" }, `${folded}\n\n[Automated Diagnostic Hints]`)!, /cut to fit/, "also with text after the JSON");
  assert.equal(incompleteOutputNotice("run_command", { command: "npm test" }, result("fine")), undefined);
});

test("results that fit are untouched, and long lines or two long streams stay bounded with both ends kept", () => {
  const short = result(Array.from({ length: 100 }, (_, i) => `${i}`).join("\n"));
  assert.equal(foldCommandResult(short), short);

  const longLine = JSON.parse(foldCommandResult(result(`START${"x".repeat(50_000)}END`)));
  assert.ok(longLine.stdout.startsWith("START") && longLine.stdout.endsWith("END") && longLine.stdout.length <= 4_300, `${longLine.stdout.length}`);

  const wide = Array.from({ length: 300 }, (_, i) => `${i} ${"y".repeat(500)}`).join("\n");
  const both = JSON.parse(foldCommandResult(result(wide, `${wide}\nlast error`)));
  assert.ok(both.stdout.length + both.stderr.length <= 4_600, `${both.stdout.length + both.stderr.length}`);
  assert.ok(both.stderr.endsWith("last error"));
});

test("text that is not a command result folds as before", () => {
  const text = `Tests failed\n${log(400)}`;
  assert.equal(foldCommandResult(text), foldVoluminousOutput(text));
});
