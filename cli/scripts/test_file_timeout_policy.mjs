import path from "node:path";

// The continuity test intentionally performs 310 real agent steps and sets a 15-minute node:test timeout.
// Keep the outer watchdog longer than that test-level limit so ordinary runner variance cannot truncate it.
const FILE_TIMEOUTS_SECS = new Map([
  ["test/compaction_continuity.test.ts", 960],
]);

export function timeoutSecondsForTestFile(file, cwd = process.cwd(), defaultSeconds = 300, explicitOverride = false) {
  if (explicitOverride) return defaultSeconds;
  const relative = path.relative(cwd, file).split(path.sep).join("/");
  return FILE_TIMEOUTS_SECS.get(relative) ?? defaultSeconds;
}
