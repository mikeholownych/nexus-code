// One node:test run over the given files (one file at a time) with a per-file watchdog. Started by run_tests.mjs in its
// own process group; reports to the parent on fd 3 as JSON lines: {"timeout":file,"tail":[...]} when the file under test
// exceeds NEXUS_TEST_FILE_TIMEOUT_SECS (the parent then kills the group and restarts with the remaining files), and
// {"done":true,"tests":n,"fail":n} when the run ends. Output keeps the spec reporter format, with colour on a TTY.
import fs from "node:fs";
import path from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { timeoutSecondsForTestFile } from "./test_file_timeout_policy.mjs";

const files = process.argv.slice(2);
const cwd = fs.realpathSync(process.cwd());
// A test registered by a shared helper reports the helper as its source. Only
// requested files own watchdogs, durations and parent restart positions.
const requested = files.map(file => path.resolve(file));
const remaining = new Set(requested);
let nextFile = 0;
const configuredTimeoutSecs = Number(process.env.NEXUS_TEST_FILE_TIMEOUT_SECS);
const hasExplicitTimeout = configuredTimeoutSecs > 0;
const defaultTimeoutSecs = hasExplicitTimeout ? configuredTimeoutSecs : 300;
const report = (message) => fs.writeSync(3, `${JSON.stringify(message)}\n`);

// Nested fixture runners may deliberately fail. Only the outer driver owns
// the job's failure records. Its test processes inherit this marker.
const outerDriver = !process.env.NEXUS_TEST_DRIVER_ACTIVE;
process.env.NEXUS_TEST_DRIVER_ACTIVE = "1";
const stream = run({ files, concurrency: 1, isolation: "process", execArgv: ["--import", "tsx"] });
let timer;
let tail = [];
let activeTest;
const lastLines = (text) => { tail = [...tail, ...String(text).split("\n").filter(Boolean)].slice(-20); };
const watch = (file) => {
  clearTimeout(timer);
  tail = [];
  const timeoutSecs = timeoutSecondsForTestFile(file, cwd, defaultTimeoutSecs, hasExplicitTimeout);
  timer = setTimeout(() => report({ timeout: file, timeoutSecs, activeTest, tail }), timeoutSecs * 1000);
};
// The watchdog is armed by the first top-level event of each file. Node 24 emits one named after the file itself; Node 22
// (process isolation) emits only the file's own top-level tests, so keying on a file-named event never armed it there.
let current;
let startedAt = 0;
const secondsSinceStart = () => (Date.now() - startedAt) / 1000;
const reportDuration = (file) => {
  if (!file || !startedAt) return;
  const canonicalFile = fs.realpathSync(file);
  report({ duration: { file: path.relative(cwd, canonicalFile).split(path.sep).join("/"), secs: Math.round(secondsSinceStart() * 100) / 100 } });
};
stream.on("test:dequeue", (e) => {
  if (e.file) {
    // Preserve the last test Node started so a file-level timeout identifies the blocked test, not only its file.
    // This state is emitted only if the watchdog fires; successful runs remain silent.
    activeTest = { name: String(e.name).replace(/\s+/g, " ").slice(0, 240), nesting: e.nesting };
  }
  // Concurrency is one. Node 22 may report only the helper's location,
  // so fall back to the next requested file after the prior file summary.
  if (e.nesting !== 0 || !e.file) return;
  const reported = path.resolve(e.file);
  const owner = requested.includes(reported) ? reported : requested[nextFile];
  if (owner && owner !== current) {
    reportDuration(current);
    remaining.delete(owner);
    current = owner;
    startedAt = Date.now();
    watch(owner);
  }
});
stream.on("test:stdout", (e) => lastLines(e.message));
stream.on("test:stderr", (e) => lastLines(e.message));
stream.on("test:pass", (e) => lastLines(`ok ${e.name}`));
stream.on("test:fail", (e) => {
  lastLines(`not ok ${e.name}`);
  if (e.details?.error?.failureType === "subtestsFailed") return;
  // The spec reporter buffers details until the final summary, which a later
  // watchdog kill can prevent. Emit the reason while the segment is alive.
  const reason = e.details?.error?.cause?.message ?? e.details?.error?.message;
  if (reason) process.stdout.write(`test failure: ${JSON.stringify({ name: e.name, reason })}\n`);
  if (!outerDriver) return;
  // One write per event keeps workers independent of spec summary ordering.
  const worker = Number(process.env.NEXUS_TEST_SHARD) || 1;
  process.stdout.write(`\n[nexus-test-failure-v1] ${JSON.stringify({ worker, name: e.name })}\n`);
});
let counts;
stream.on("test:summary", (e) => {
  if (!e.file) counts = e.counts;
  else if (path.resolve(e.file) === current) nextFile = requested.indexOf(current) + 1;
});
const output = stream.compose(new spec());
output.pipe(process.stdout, { end: false });
output.on("end", () => {
  clearTimeout(timer);
  reportDuration(current);
  if (!counts || remaining.size) {
    process.exitCode = 1;
    process.stderr.write(`missing test result: ${!counts ? "aggregate summary" : [...remaining].join(", ")}\n`);
    return;
  }
  const fail = counts.failed + counts.cancelled;
  report({ done: true, tests: counts.tests, fail });
  process.stdout.write("", () => process.exit(fail ? 1 : 0));
});
