# V132-03: real Rust worker acknowledgement loss through task recovery

Date: 2026-12-07

Release baseline: `064a8449d00348a41312fb5f3c8c3fdd693a9ed1`

Test: `cli/test/p10_real_worker_operation_recovery.test.ts`

Test SHA-256: `8b7229456faa714068bebd8121daeb52a69c218c985d14cc2ed66a9a5efb62f6`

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

## Scope limits

This is process-level local workspace evidence, not host/power-loss testing, remote-service reconciliation, or proof of exactly-once effects. The test changes no production code. Existing fake-worker coverage remains useful for deterministic protocol fault injection; this test adds evidence across the real Rust worker boundary.
