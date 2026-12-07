# V132-03: real Rust worker acknowledgement loss through task recovery

Date: 2026-12-07

Release baseline: `064a8449d00348a41312fb5f3c8c3fdd693a9ed1`

Test: `cli/test/p10_real_worker_operation_recovery.test.ts`

Test SHA-256: `8e959abd6ee081f5cfbf936053a248a47a1f902e1863ff84af46a81fe663d22b`

## Question

When the real Rust worker performs a workspace mutation but its RPC response is withheld, does the CLI persist an unknown result, restore it in a fresh agent, prevent both unrelated and exact automatic retries, and allow one exact retry only after an operator decision?

## Setup and expected behavior

The test runs the real `harness-core` behind a temporary test-only JSON-RPC proxy. The proxy observes the worker's `write_file` response after the filesystem mutation, withholds the first response, and retires that worker. The normal `AutonomousAgent` and task-state recovery path then run against a loopback model fixture.

Expected behavior: the first turn reports a failed/unknown mutating result; a fresh agent restores that result before its next model request; unrelated effects and an exact repeat remain blocked; an explicit decision bound to the exact repeat allows one retry; and all real Rust workers exit during cleanup.

## Evidence recorded before CI

- `npm ci --prefix cli` — PASS, 31 packages installed, 0 audit vulnerabilities. The environment withheld esbuild's install script; TypeScript tooling was available.
- Focused TypeScript check for the new test — PASS after correcting private-member access in the test harness.
- `CARGO_TARGET_DIR="$PWD/core/target" cargo build --locked --release --manifest-path core/Cargo.toml --bin harness-core` — PASS.
- `git diff --check` — PASS.
- Focused runtime test — **NOT RUN locally**. A separate 20-file test batch in `/home/mike/nexus-wt/v132-durable-execution/cli` has remained alive since 2026-12-06 07:16 UTC, including child processes running `inference_transport.test.ts`, `loop_lifecycle.test.ts`, `operation_release_review.test.ts`, and `operation_semantic_conflict.test.ts`. This checkout and its processes were left untouched. Exact-head PR CI is required to provide the runtime result.

## First exact-head CI result

- PR #1200 run `47913207170`, merge ref `4985f235b995e32dc2fe4e5c3bd70d248c3a5339` — **FAIL** in Node 22 shard 3 of 4 and Node 24 shard 3 of 4. Each failing shard reported 1,020 passed, 1 failed, and 1 skipped. The other completed shards passed; at report time Node 22 shard 2 was still running.
- In both failing runtimes, the new recovery scenario reached the second real Rust worker write (the test's side-effect counter was 2), but `recoveredAgent.lastToolReceipts.at(-1)?.success` was `false` at test line 129. Earlier assertions, including the operator gate and one approved retry reaching the worker, passed.
- Root cause in the test fixture: the initial and approved retry calls omitted `overwrite: true`. `WriteFileArgs.overwrite` defaults to false (`core/src/file_ops.rs:33-41`), and `write_file` rejects an existing target without that flag (`core/src/file_ops.rs:593-598`). The proxy's counter recorded worker responses, including error responses; it did not prove the second mutation succeeded. The fixture now sends the same `overwrite: true` argument on the initial call and exact retry, and labels the counter as a response count. No production behavior or assertion expectation was changed.
- This exact-head PR check is failing and PR #1200 is not ready to merge.

## Scope limits

This is process-level local workspace evidence, not host/power-loss testing, remote-service reconciliation, or proof of exactly-once effects. The test changes no production code. Existing fake-worker coverage remains useful for deterministic protocol fault injection; this test adds evidence across the real Rust worker boundary.
