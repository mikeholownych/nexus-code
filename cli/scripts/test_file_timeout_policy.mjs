import path from "node:path";

// These deterministic suites are intentionally larger than the normal per-file watchdog:
// - continuity performs 310 real agent steps (15-minute node:test timeout);
// - verify_hostile runs 46 isolated repository attacks (about 310 seconds in a standalone Node 24 run).
// Keep finite outer bounds with headroom so the watchdog does not report a false timeout.
const FILE_TIMEOUTS_SECS = new Map([
  ["test/compaction_continuity.test.ts", 960],
  ["test/verify_hostile.test.ts", 720],
]);

export function timeoutSecondsForTestFile(file, cwd = process.cwd(), defaultSeconds = 300, explicitOverride = false) {
  if (explicitOverride) return defaultSeconds;
  const relative = path.relative(cwd, file).split(path.sep).join("/");
  return FILE_TIMEOUTS_SECS.get(relative) ?? defaultSeconds;
}
