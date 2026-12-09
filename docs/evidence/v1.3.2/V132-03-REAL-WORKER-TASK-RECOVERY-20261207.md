# V132-03: real Rust worker acknowledgement loss through task recovery

Date: 2026-12-07

Release baseline: `064a8449d00348a41312fb5f3c8c3fdd693a9ed1`

Test: `cli/test/p10_real_worker_operation_recovery.test.ts`

Test SHA-256: `2c45b7a3daeb461b84201c7d54167658d02b0e4e6d0af1dd20a9bfea7f4f5069`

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
- In both failing runtimes, the new recovery scenario reached the second `write_file` response from the real Rust worker (the test's response counter was 2), but `recoveredAgent.lastToolReceipts.at(-1)?.success` was `false` at test line 129. Earlier assertions, including the operator gate and one approved retry reaching the worker, passed.
- Root cause in the test fixture: the initial and approved retry calls omitted `overwrite: true`. `WriteFileArgs.overwrite` defaults to false (`core/src/file_ops.rs:33-41`), and `write_file` rejects an existing target without that flag (`core/src/file_ops.rs:593-598`). The proxy's counter recorded worker responses, including error responses; it did not prove the second mutation succeeded. The fixture now sends the same `overwrite: true` argument on the initial call and exact retry, and labels the counter as a response count. No production behavior or assertion expectation was changed.
- This exact-head PR check is failing and PR #1200 is not ready to merge.

## Corrected-fixture CI result

- PR #1200 run `47917662933`, head `822c1c9a4404ce8ed1dac9df80416ee5eb4d2a88`, Node 22 shard 4 of 4 and Node 24 shard 4 of 4 — **FAIL** at the final cleanup assertion (test line 142). Assertions through successful retry receipt and durable task reconciliation passed in both runs.
- The cleanup probe reported PID `68506` (Node 22) and PID `69756` (Node 24) still present immediately after shutdown. It used `process.kill(pid, 0)`, which identifies only a currently existing PID and cannot establish whether it is the original Rust worker or a reused PID. Therefore these results do not establish a worker leak.
- The test now records the `close` event from each exact Rust child handle and compares those exit events with the spawned worker instances, with a bounded wait. This distinguishes child exit from PID reuse while still failing if a worker does not exit.

## Final passing CI result

- PR #1200 final commit `994cb51cb08e7c330fcb5e36a63fa1559486629c` merged into `release/v1.3.2` at `cde52879c`.
- Verified passing on `origin/release/v1.3.2` tip `b9fc813bdd342c3562bac8cf6bca52de16e05aeb` in exact-head CI run `47941512465` (`2026-12-07T23:22:59Z`; `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64`, and all 8 CLI shards green).

## Scope limits

This is process-level local workspace evidence, not host/power-loss testing, remote-service reconciliation, or proof of exactly-once effects. The test changes no production code. Existing fake-worker coverage remains useful for deterministic protocol fault injection; this test adds evidence across the real Rust worker boundary.
