# V132-01–04 Workstream A Acceptance Closure Evidence

Date: 2026-12-08

Base: `origin/release/v1.3.2` (`b9fc813bdd342c3562bac8cf6bca52de16e05aeb`, tree `15d64ceaa5c489d190f03f53230e400b07fcf1b8`)

Branch: `v1/v132-ws-a-acceptance-closure`

## Production Hardening Changes

1. `cli/src/core/operation_runner.ts` (`OperationPolicyReadbackMismatchError`, `verifyPersistedOperationPolicy`, `driveOperation`): enforces fail-closed policy readback verification immediately after `entry === "new"` admission save (`store.load(state.id)`) before `prepare` or any provider dispatch, aborting with zero provider requests if `maxInferenceCalls`, `maxTotalTokens`, `maxTotalActiveMs`, or `maxToolInvocationsPerUnit` mismatches.
2. `cli/src/team.ts` (`TeamOrchestrator.run`, `TeamOrchestrator.drive`): passes `entry: "new"` to `driveOperation`, aligning `/team` with the unowned atomic admission barrier and policy-readback verification used by `operation run`, `/goal`, `/batch`, and detached jobs.

## New Deterministic Acceptance Test Slices

- `cli/test/v132_01_acceptance_closure.test.ts` (5 tests):
  - `/team` admission `SIGKILL` + resume with widened env policy (original saved caps govern provider dispatch).
  - Policy-readback mismatch negative fault-injection (`OperationPolicyReadbackMismatchError`, 0 `prepare` calls, 0 provider dispatches).
  - `SIGKILL` during `PAUSED`/`CANCELLED` transition persistence for `/goal`, `/batch`, and detached-job operations (0 auto-resumed dispatches on restart).
  - `SIGKILL` after candidate verifier command exits `0` and before `PASSED` receipt persistence (candidate remains `PENDING`, 0 integrations, integration worktree untouched).
  - Directory-fsync durability-scope characterization (`fsyncDirectoryDurably` fail-closed on missing dir; `writeFileDurably` atomic rename under `withDurableSync`).
- `cli/test/v132_02_acceptance_closure.test.ts` (3 tests):
  - Real `SIGKILL` after durable dispatch-marker save (`pendingInferenceCalls: [1]`) and before `fetch()` reaches the network (`0` HTTP requests sent, recovers `BLOCKED` with `inferenceOutcomeUnknowns: 1`).
  - Real `SIGKILL` after durable inference settlement (`inferenceCalls: 1, pendingInferenceCalls: []`) and before `saveTaskState` in an `AutonomousAgent` turn (preserves settled count, `0` unknowns, `0` duplicate POSTs on restart).
  - Real mid-stream `SIGKILL` across all 4 native streaming adapters (`openai-responses`, `anthropic-messages`, `gemini-generate-content`, `bedrock-converse`), verifying partial tokens are never accepted as success and recovery blocks as unknown with `0` replays.
- `cli/test/v132_03_acceptance_closure.test.ts` (3 tests):
  - MCP HTTP lost acknowledgement (socket drop after remote acceptance) and mid-call operator cancellation without killing CLI (`outcomeUnknown: true`, `status: "outcome_unknown"`, `1` call, follow-up mutation blocked).
  - Plugin worker mid-call operator cancellation without killing CLI (`outcomeUnknown: true`, `status: "outcome_unknown"`, `1` effect, no replay).
  - `SIGKILL` immediately before tool body (post `recordOperationStart`) and immediately after receipt persistence (`recordOperationEnd`) across all 4 selected tool families (`read_file`, `write_file`, `run_command`, `mcp__demo__ping_effect`).
- `cli/test/v132_04_packed_tarball_ca.test.ts` (1 test):
  - Runs `npm pack` into a disposable directory, unpacks into a disposable install prefix, verifies `package.json#bin.nexus` resolves to `./bin/nexus.js`, and runs the installed `nexus` command against a private-CA HTTPS server (`0` HTTP requests without CA; exit `0` with `~/.config/nexus/config.env` `NODE_EXTRA_CA_CERTS`).

## Remaining Cross-Gate Dependency

- `V132-04-C` (live local-provider run recorded in `V132-05`) remains governed by Workstream C (`V132-05` exact-candidate live qualification) and is intentionally not claimed from deterministic fixtures.
