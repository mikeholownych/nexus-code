# V132-03: real worker side effect before CLI receives acknowledgement

Date: 2026-12-08

Merged PR: [#1241](https://github.com/mikeholownych/nexus-code/pull/1241), merge commit `600871916e89b72053600aeccac17029f555a080`

Test: `cli/test/p10_real_worker_process_crash_recovery.test.ts`

Test SHA-256: `4b8c496517f8eb08172fdacc746cb94da54e5258c9935de4241c9acb38a5dc15`

## Question

If the real Rust worker completes a workspace mutation and returns its RPC response, but the CLI process is killed before receiving that response, does a fresh Nexus process restore the unknown result and prevent automatic replay of the same non-idempotent call?

## Setup and expected behavior

The test starts the built `harness-core` behind a test-only JSON-RPC proxy. The real worker performs `write_file` and returns its response. The proxy records the response and withholds it from the CLI. The test then sends `SIGKILL` to the CLI process, waits for the proxy and Rust worker to exit, and restores the task in a new `AutonomousAgent`.

Expected: the new process surfaces the interrupted `write_file` result before its next model request; an exact repeat of that tool call is held for operator approval; approval allows one explicit retry; and every spawned worker and proxy exits during cleanup.

## Results

- The real worker changed the workspace file and returned the first RPC response before the CLI was killed.
- The fresh agent reported an interrupted task and restored an unknown/interrupted tool receipt.
- The model's exact repeated `write_file` call did not reach the worker without operator approval.
- After approval, exactly one retry reached the worker and the task completed without any automatic replay.
- All worker and proxy processes exited during cleanup.

## Verification

- Rust worker build from repository root: `CARGO_TARGET_DIR="$PWD/core/target" cargo build --locked --release --manifest-path core/Cargo.toml --bin harness-core` — **PASS**.
- TypeScript checks from `cli/`: `npm run typecheck` and `npm run build` — **PASS**.
- Focused Node 24 test from `cli/` — **PASS, 1/1**:

  ```sh
  test_home=$(mktemp -d)
  HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" NEXUS_CORE_BIN="$PWD/../core/target/release/harness-core" node --import tsx --test test/p10_real_worker_process_crash_recovery.test.ts
  rm -rf "$test_home"
  ```

- Focused Node 22 test from `cli/` — **PASS, 1/1**, same isolated environment with `npx --yes node@22 --import tsx --test test/p10_real_worker_process_crash_recovery.test.ts` replacing the final command above.
- Exact PR head `ec2dd39ff71e522ed222251a1f0cc61c12a582f4`: all required CI checks passed, including both runtime gate checks, TypeScript, Linux, all eight Node 22/24 test shards, and CodeQL. CI run [48171899863](https://github.com/mikeholownych/nexus-code/actions/runs/48171899863); CodeQL check [147853535235](https://github.com/mikeholownych/nexus-code/runs/147853535235).
- Post-merge CI run [48174561436](https://github.com/mikeholownych/nexus-code/actions/runs/48174561436) and CodeQL run [48174561511](https://github.com/mikeholownych/nexus-code/actions/runs/48174561511) — **PASS** on exact merge head `600871916e89b72053600aeccac17029f555a080`. CI passed both Node runtime gates, Linux, TypeScript, and all eight CLI shards.

## Scope limits

This is same-host process-death evidence for the local workspace and real Rust worker boundary. It does not establish host or power-loss durability, remote-service reconciliation, exactly-once external effects, or recovery behavior on every operating system. It adds test coverage only; no production implementation changed.
