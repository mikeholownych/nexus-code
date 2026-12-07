# V132-03: real Rust worker lost-acknowledgement evidence

Date: 2026-12-07

Release baseline: `release/v1.3.2` at `4fbeef7604fce0432c0806e577a15070ae9d3d22`

Test: `cli/test/p10_real_worker_lost_ack.test.ts`

Test SHA-256: `ed0b1ac845995fb59c6399b956f14559827e9b60c2455153f62d528f2ec43057`

## Question

When the actual Rust RPC worker completes a workspace mutation but its response is lost, does the CLI return an unknown result on cancellation and retire the worker without leaving a pending request or child process?

## Setup and expected behavior

The test builds and runs the real `harness-core` binary in a temporary workspace. A small test-only protocol proxy forwards the handshake and `write_file` request to that binary. It observes the actual Rust worker's response after the file mutation, records that boundary, and withholds only the response line from the CLI. The test then cancels the pending call.

Expected: the file contains the requested content, the CLI reports failure with `cancelled` and `outcomeUnknown`, its RPC pending map is empty, and both the bridge worker and the wrapped Rust process exit. The test makes no second write request.

## Observed result

All assertions passed. The file was written by the Rust worker before its response was withheld. Cancellation returned `success=false`, `cancelled=true`, and `outcomeUnknown=true`; the bridge had zero pending RPCs afterward. The bridge process exited normally and the child Rust worker PID no longer existed.

This is a local process-boundary and cancellation result. It does not by itself prove durable operation-store recovery, host or power-loss behavior, or reconciliation of remote side effects. Those remain separate V132-03 acceptance evidence.

## Verification

- `CARGO_TARGET_DIR="$PWD/core/target" cargo build --release --manifest-path core/Cargo.toml` — PASS, exit 0.
- Node 24.11.1, from `cli/`: `NEXUS_TEST_HOME=$(mktemp -d); HOME="$NEXUS_TEST_HOME" XDG_CONFIG_HOME="$NEXUS_TEST_HOME/.config" NEXUS_CORE_BIN="$PWD/../core/target/release/harness-core" node --import tsx --test test/p10_real_worker_lost_ack.test.ts` — PASS, 1/1.
- Node 22.23.5, same isolated-HOME setup with `npx --yes node@22 --import tsx --test test/p10_real_worker_lost_ack.test.ts` — PASS, 1/1.
- Focused test typecheck: `./node_modules/.bin/tsc --ignoreConfig --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext --esModuleInterop --skipLibCheck --types node test/p10_real_worker_lost_ack.test.ts` from `cli/` — PASS, exit 0.
- `git diff --check` — PASS, exit 0.

The test exercises the existing bridge retirement and cancellation path (`cli/src/tools.ts:1132-1143,1394-1398`) and the real worker's RPC dispatch and `write_file` implementation (`core/src/main.rs:96-99,231-300`). No production code changed.
