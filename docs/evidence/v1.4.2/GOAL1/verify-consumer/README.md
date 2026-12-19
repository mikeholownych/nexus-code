# GOAL1 deterministic check consumer

Base `dcfb480fe86c4d6c5d9c8e9f038efb51960612e2`, implementation `48566084bc49dff3c3fd30406211931bb0df8205`, unit-tier registration `fc3a3fc30a243be8f4af541baba0b4eed990e05d`. This slice consumes the native stream-capture producer merged as #1398 and adds no completion path or evaluator call.

`cli/src/goal_verification.ts` turns a `run_command` result requested with `capture_streams: true` into the frozen `GoalCheckEvidence` record and qualifies it. It rejects missing metadata, checks the producer's digest/count/end relation including recomputing a complete capture's byte count and SHA-256, verifies the truncation marker against `marker_offset` and `omitted_bytes`, excludes clamp notices and truncation markers from report parsing, redacts the whole contiguous stream before splitting and capping head and tail at 8 KiB per stream, and refuses non-EOF capture, decode, marker, transport or binding failures. Reports are parsed only within contiguous regions, never across a display gap or stdout/stderr; Node empty-file wrappers (including paths with spaces) are excluded from executed counts across regions, and a Node report in a stream with a display gap fails closed because hidden wrappers cannot be counted. Bridge timeout-clamp notices, cancellation/timeout flags and bounded timestamp metadata are handled fail-closed. A test check needs complete report counts, no disallowed filtering and a bound definition and deliverable; build and lint checks never satisfy a test obligation. The serial plan runner runs checks in order, stops at the first required failure or incomplete outcome, marks later checks `NOT_RUN` and never calls a command for them. No model evaluator exists on this path.

## Validation

On the implementation commit with throwaway `HOME` and `TMPDIR`:

- Node 24.21.0, `cd cli && node --import tsx --test test/goal_verification.test.ts`: 34 passed, 0 failed.
- Node 22.22.2, same command: 34 passed, 0 failed.
- Node 24.21.0, `cd cli && npm run build`: type-check and build passed.
- The suite is registered in `cli/scripts/test_tiers.mjs` `UNIT_FILES`; a local c8 run of only `test/goal_verification.test.ts` against `cli/src/goal_verification.ts` measured 965 of 995 coverable added lines (96.98%) on the diff-coverage script.
- `git diff --check`: passed.

The unit cases cover a passing test capture, zero tests, empty Node file wrappers, missing report, nonzero exit, signal versus exit 143, timeout, cancellation, unknown exit, unenforced execution, missing and malformed stream metadata, digest/count mismatch, transport/policy/spawn failures, marker mismatch, oversized split streams with redaction across the excerpt boundary, bridge timeout-clamp notices, out-of-range durations, display-gap and cross-stream report splicing, clamp notices, invalid UTF-8, filtered commands, build/lint obligations, false binding flags, snapshot drift, standalone advisory checks and the serial plan stop/NOT_RUN behavior. The parser cases include Node spec and TAP, cargo, jest/vitest, pytest, unittest, mocha and Go verbose summary forms, including a mocha near-miss negative.

## Scope

This slice supplies the deterministic check consumer and serial executor without wiring `--verify` into `/goal` or changing the operation scheduler, candidate certification or authenticated completion. Those remain GOAL1/GOAL3 work; G01–G10 qualification is not claimed.
