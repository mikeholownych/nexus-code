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
let position = 0;

const configuredTimeoutSecs = Number(process.env.NEXUS_TEST_FILE_TIMEOUT_SECS);
const hasExplicitTimeout = configuredTimeoutSecs > 0;
const defaultTimeoutSecs = hasExplicitTimeout ? configuredTimeoutSecs : 300;
const report = (message) => fs.writeSync(3, `${JSON.stringify(message)}\n`);

// Nested fixture runners may deliberately fail. Only the outer driver owns
// the job's failure records. Its test processes inherit this marker.
const outerDriver = !process.env.NEXUS_TEST_DRIVER_ACTIVE;
process.env.NEXUS_TEST_DRIVER_ACTIVE = "1";

let timer;
let tail = [];
let activeTest;
const lastLines = (text) => { tail = [...tail, ...String(text).split("\n").filter(Boolean)].slice(-20); };
const watch = (file) => {
  clearTimeout(timer);
  tail = [];
  const timeoutSecs = timeoutSecondsForTestFile(file, cwd, defaultTimeoutSecs, hasExplicitTimeout);
  timer = setTimeout(() => report({ timeout: file, position, timeoutSecs, activeTest, tail }), timeoutSecs * 1000);
};
// Arm before discovery. A module can block before registering its first test.
let current;
let startedAt = 0;
const secondsSinceStart = () => (Date.now() - startedAt) / 1000;
const reportDuration = (file) => {
  if (!file || !startedAt) return;
  const canonicalFile = fs.realpathSync(file);
  report({ duration: { file: path.relative(cwd, canonicalFile).split(path.sep).join("/"), secs: Math.round(secondsSinceStart() * 100) / 100 } });
};
// Files run serially. Helper locations never own the deadline. Node emits a
// file summary for registered tests and a wrapper result for bare scripts.
// A registered test can use its own filename as its name. Only a bare
// script finishes with the file wrapper as its sole dequeue.
let dequeues;
let summarized;
let outstanding;
let missingSummary;
const begin = (file) => {
  dequeues = 0;
  outstanding = 0;
  summarized = false;
  current = file;
  activeTest = undefined;
  startedAt = Date.now();
  watch(file);
};
if (requested.length) begin(requested[0]);
const complete = (file) => {
  if (!file || requested[position] !== path.resolve(file)) return;
  const next = requested[++position];
  if (next) {
    reportDuration(current);
    begin(next);
  }
};
// Node 22 can dequeue the first file before run() returns. Attach the
// listener in setup so even the first bare script owns its wrapper.
const stream = run({
  files: requested, concurrency: 1, isolation: "process", execArgv: ["--import", "tsx", "--import", new URL("./test_exit_guard.mjs", import.meta.url).href],
  setup(reporter) {
    reporter.on("test:dequeue", (e) => {
      dequeues++;
      if (e.nesting === 0) outstanding++;
      if (e.file) activeTest = { name: String(e.name).replace(/\s+/g, " ").slice(0, 240), nesting: e.nesting };
    });
  },
});
for (const type of ["test:pass", "test:fail"]) {
  stream.on(type, (e) => {
    if (dequeues === 1 && e.nesting === 0 && e.name === e.file) complete(e.file);
  });
}
stream.on("test:stdout", (e) => lastLines(e.message));
stream.on("test:stderr", (e) => lastLines(e.message));
stream.on("test:pass", (e) => lastLines(`ok ${e.name}`));
let sawFailure = false;
stream.on("test:fail", (e) => {
  if (!e.todo && !e.skip) sawFailure = true;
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
  else if (path.resolve(e.file) === current) summarized = true;
});
// The child can still be in its exit handlers after its summary. Only
// the subsequent wrapper completion releases the serial file slot.
stream.on("test:complete", (e) => {
  // A crashed worker may have emitted tests but no summary. Only its
  // process wrapper has exit metadata. Bare files advance on pass/fail.
  const error = e.details?.error;
  const crashed = dequeues > 1 && (Number.isInteger(error?.exitCode) || !!error?.signal);
  if (e.nesting !== 0) return;
  outstanding--;
  if (e.name !== e.file || e.file !== current) return;
  // A guard-detected zero exit is still an incomplete file. Preserve
  // the parent diagnostic even when the guard delivered a failed wrapper.
  if (!summarized && error?.exitCode === 86) missingSummary ??= current;
  if (summarized || crashed) complete(e.file);
  else if (dequeues > 1 && outstanding === 0 && e.details?.passed) {
    // Even process.exit(0) can truncate a registered suite. The outer
    // wrapper is the last outstanding top-level dequeue. A same-name
    // test still has the wrapper outstanding when that test completes.
    missingSummary ??= current;
    complete(e.file);
  }
});
const output = stream.compose(new spec());
output.pipe(process.stdout, { end: false });
output.on("end", () => {
  clearTimeout(timer);
  reportDuration(current);
  if (!counts || position !== requested.length || missingSummary) {
    process.exitCode = 1;
    process.stderr.write(`missing test result: ${!counts ? "aggregate summary" : missingSummary ?? requested.slice(position).join(", ")}\n`);
    return;
  }
  // Suite definition and cleanup errors can emit test:fail without a
  // failed leaf test. Keep those failures visible to the parent as well.
  const fail = counts.failed + counts.cancelled || Number(sawFailure);
  report({ done: true, tests: counts.tests, fail });
  process.stdout.write("", () => process.exit(fail ? 1 : 0));
});
