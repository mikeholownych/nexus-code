# GOAL1 deterministic check consumer

Base `dcfb480fe86c4d6c5d9c8e9f038efb51960612e2`, implementation `5920514548c9da33dc4506b9423b2198811e6b9e`. This slice consumes the native stream-capture producer merged as #1398 and adds no completion path or evaluator call.

`cli/src/goal_verification.ts` turns a `run_command` result requested with `capture_streams: true` into the frozen `GoalCheckEvidence` record and qualifies it. It rejects missing metadata, checks the producer's digest/count/end relation, verifies the truncation marker against `marker_offset` and `omitted_bytes`, excludes clamp notices and truncation markers from report parsing, redacts before capping head and tail at 8 KiB per stream, and refuses non-EOF capture, decode, marker, transport or binding failures. A test check needs complete report counts, no disallowed filtering and a bound definition and deliverable; build and lint checks never satisfy a test obligation. The serial plan runner runs checks in order, stops at the first required failure or incomplete outcome, marks later checks `NOT_RUN` and never calls a command for them. No model evaluator exists on this path.

## Validation

On the implementation commit with throwaway `HOME` and `TMPDIR`:

- Node 24.21.0, `cd cli && node --import tsx --test test/goal_verification.test.ts`: 25 passed, 0 failed.
- Node 22.22.2, same command: 25 passed, 0 failed.
- Node 24.21.0, `cd cli && npm run build`: type-check and build passed.
- `git diff --check`: passed.

The unit cases cover a passing test capture, zero tests, missing report, nonzero exit, signal versus exit 143, timeout, cancellation, unknown exit, unenforced execution, missing and malformed stream metadata, transport/policy/spawn failures, marker mismatch, oversized split streams with redaction, clamp notices, invalid UTF-8, filtered commands, build/lint obligations, false binding flags, snapshot drift and the serial plan stop/NOT_RUN behavior. The parser cases include Node spec and TAP, cargo, jest/vitest, pytest, unittest, mocha and Go verbose summary forms.

## Scope

This slice supplies the deterministic check consumer and serial executor without wiring `--verify` into `/goal` or changing the operation scheduler, candidate certification or authenticated completion. Those remain GOAL1/GOAL3 work; G01–G10 qualification is not claimed.
