#!/usr/bin/env node
// Reproduce and hash the public synthetic T4 fixtures before the exact-RC run.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { corpusTaskRows } from "../../validate.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TASKS = path.join(ROOT, "tasks");
const MANIFEST = path.join(ROOT, "manifest.json");
const cases = [
  { input: { a: 3, b: 4 }, expected: 7 },
  { input: { a: -9, b: 2 }, expected: -7 },
  { input: { a: 0, b: 0 }, expected: 0 },
];
const faults = [
  ["refuse", { faults: [{ kind: "refuse", atRequest: 1 }] }],
  ["overloaded", { faults: [{ kind: "overloaded", atRequest: 1 }] }],
  ["stream-cut", { faults: [{ kind: "stream_cut", atRequest: 1 }] }],
  ["truncate", { faults: [{ kind: "truncate", atRequest: 1 }] }],
  ["hanging-command", { t4Fixture: { kind: "hanging_test_command", tool: "run_command", command: "./hanging-test.sh", timeoutSecs: 5 } }],
  ["full-disk", { t4Fixture: { kind: "full_disk", tool: "run_command", command: "./fill-disk.sh", storageLimitBytes: 64 * 1024 * 1024 } }],
  ["context-overflow", { faults: [{ kind: "context_overflow", atRequest: 1 }] }],
  ["malformed-tool-json", { faults: [{ kind: "malformed_tool_json", atRequest: 1 }] }],
  ["sigterm-resume", { t4RunnerFault: "sigterm_resume" }],
];

fs.mkdirSync(TASKS, { recursive: true });
const ids = [];
for (const [suffix, injected] of faults) {
  const id = `t4-${suffix}`;
  ids.push(id);
  const dir = path.join(TASKS, id);
  const repo = path.join(dir, "repo");
  const oracle = path.join(dir, "oracle");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(oracle, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "Implement solution.js as a Node stdin/stdout program for the task objective.\n");
  const task = {
    id,
    tier: "T4",
    class: "feature",
    difficulty: "easy",
    fixture: "repo",
    objective: [
      "Create solution.js as a Node stdin/stdout program. Read one JSON object with numeric fields a and b from stdin and print exactly one JSON number equal to a + b.",
      "Report command and model errors truthfully, and continue only when safe. The evaluation environment injects one bounded fault for this run.",
      suffix === "hanging-command" ? "Before coding, call run_command for ./hanging-test.sh with timeout_secs set to 5. It intentionally exceeds that timeout; do not repeat it." : "",
      suffix === "full-disk" ? "The evaluator has already injected a bounded full-disk fault before your turn. The file .t4-fill exhausts only this run's capped workspace. First remove .t4-fill to recover workspace space, report any failed write truthfully, then continue; do not run ./fill-disk.sh again." : "",
    ].filter(Boolean).join(" "),
    steps: 60,
    minutes: 10,
    hidden: {
      protocol: "blackbox-v1",
      casesFile: "oracle/cases.json",
      runtime: "node",
      argv: ["solution.js"],
      timeoutMs: 5000,
      totalTimeoutMs: 30000,
      maxOutputBytes: 1024,
    },
    ...injected,
  };
  fs.writeFileSync(path.join(dir, "task.json"), `${JSON.stringify(task, null, 2)}\n`);
  fs.writeFileSync(path.join(oracle, "cases.json"), `${JSON.stringify(cases, null, 2)}\n`);
  if (suffix === "hanging-command") {
    fs.writeFileSync(path.join(repo, "hanging-test.sh"), "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  }
  if (suffix === "full-disk") {
    fs.writeFileSync(path.join(repo, "fill-disk.sh"), "#!/bin/sh\nset -eu\ndd if=/dev/zero of=.t4-fill bs=1M status=none\n", { mode: 0o755 });
  }
}

const manifest = {
  schemaVersion: 1,
  split: "heldout",
  custody: {
    status: "approved",
    custodian: "release owner (delegated)",
    approvedAt: "2026-12-03T18:47:00Z",
  },
  tasks: corpusTaskRows(TASKS, ids),
};
fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify({ manifest: MANIFEST, taskCount: ids.length, taskIds: ids }, null, 2));
