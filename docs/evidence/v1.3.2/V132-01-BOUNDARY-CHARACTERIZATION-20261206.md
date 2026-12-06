# V132-01: accepted-baseline execution-boundary characterization

**Reviewed revision:** `d3f034f4c013dd0edb5d2e48efb77614a10ba928` (`release/v1.3.2`, accepted v1.3.1 baseline)
**Review date:** 2026-12-06 UTC
**Scope:** source trace and deterministic regression tests for operation creation, provider admission/settlement, tool side-effect journaling, recovery, verification, review, and terminal status. No production source was changed. No live inference was used.

## Result

The accepted baseline has substantive durable execution controls and passing deterministic coverage for the inspected `/goal`, `/loop`, `/batch`, operation, and process-crash paths. This establishes source and test behavior on the tested Node 24/Linux environment; it does not qualify host-loss durability, live-provider streaming, cross-host storage, or all side-effect adapters.

One reachable partial-start condition remains: `/goal` persists the operation and requirement ledger in two sequential writes before driving. If the second write fails, the caller receives an error while a goal operation record may already exist without its ledger. The code path has no rollback or quarantine at this boundary. This is source-confirmed sequencing; failure injection for this exact write pair was not performed. Treat it as a recovery and acceptance gap to close in the v1.3.2 plan.

**Candidate status, checked separately:** the active, dirty worktree `/home/mike/nexus-wt/v132-durable-execution` at HEAD `716a9385558d905a66eec46c542b31bdc437f91e` contains an uncommitted change to save the initial goal ledger in the same operation-state write (`cli/src/goal.ts:255`) and a regression named `the initial objective ledger and operation publish together before goal work is dispatched` (`cli/test/goal_lifecycle.test.ts:168`). This is not part of the accepted baseline reviewed below; its test result and integration are not established by this slice. Do not duplicate this fix if that candidate is validated and carried forward.

## Execution path observations

### Entry points and initial durable state

- `/goal` builds the existing team DAG, requires verify and review units, makes review depend on verification, saves the operation, saves the initial requirement ledger, and only then calls `driveOperation` (`cli/src/goal.ts:239-271`). The two saves are separate.
- `/loop` validates fixed iteration and duration bounds, writes loop and task state together, then starts its run loop (`cli/src/loop.ts:256-305`). It writes the current child operation ID and iteration before creating/driving that child (`cli/src/loop.ts:403-463`). Restart does not itself imply continuation; `/loop resume` is explicit (`cli/src/loop.ts:330-350`).
- `/batch` validates the specification, merges effective policy, defaults to sequential execution, and enters `driveOperation` as a new operation (`cli/src/batch.ts:205-235`). Accepted-plan execution checks workspace trust, exact draft digest, and operator-configured verifier commands before creating an operation (`cli/src/batch.ts:237-253`).
- Direct `nexus operation run` validates the spec, resolves policy and resources, constructs the durable operation, and calls `driveOperation(entry: "new")`; resume rereads the stored operation under its driver lock (`cli/src/operation_cli.ts:367-428`).
- `OperationStore.save` serializes the operation into the task-state record through `saveTaskState` (`cli/src/core/operation_runner_persistence.ts:70-92`). `saveTaskState` updates the message log before publishing the state cursor and uses `writeFileDurably` for the state record (`cli/src/core/state.ts:640-657`). That helper fsyncs the temporary file, renames it, and attempts a containing-directory fsync (`cli/src/core/durable_file.ts:120-162,205-207`). Directory fsync errors are swallowed by `fsyncDirectory` (`cli/src/core/durable_file.ts:36-45`), so the implementation provides atomic replacement and file sync, but does not prove persistence across every filesystem or host/power-loss condition.

### Provider request boundary

- A durable operation increments its admission count and reserves estimated token capacity, then synchronously saves before returning to request dispatch (`cli/src/core/operation_runner.ts:921-1000`). A failed save pauses/fails admission before a request is sent.
- Immediately before the provider boundary, the request lease records a pending call and saves it (`cli/src/core/operation_runner.ts:766-789`; shared lease semantics in `cli/src/core/inference_admission.ts:78-105`). A settled response clears that pending call and persists either a known response or an unknown outcome (`cli/src/core/operation_runner.ts:781-786`).
- Recovery of an operation with an abandoned driver converts pending provider requests into unknown outcomes, clears the pending set, and pauses rather than silently retrying (`cli/src/core/operation_runner.ts:1377-1396`).
- The direct durable turn path also reconciles interrupted inference accounting before continuing and refuses to proceed when that checkpoint cannot be persisted (`cli/src/core/run_turn.ts:231-236`).
- These controls distinguish admission reservations (estimated input/output) from token usage. They do not establish that every provider returns trustworthy usage, nor that a partially consumed raw stream is safe to replay.

### Tool intent, result, and unknown outcome

- Assistant tool-call messages are checkpointed before tools execute (`cli/src/core/run_turn.ts:1024-1034`). For mutating capabilities, the tool pipeline writes a per-operation start record before calling the execution spine; failure to write prevents the handler from running (`cli/src/core/tool_pipeline.ts:780-815,821-869`).
- After execution, the pipeline records the result. If the end record cannot be written, it marks the in-memory receipt unknown, blocks verified completion, and leaves the durable in-flight record for recovery (`cli/src/core/tool_pipeline.ts:872-907`).
- Task-state operation records use `in_flight`, `completed`, `failed`, and `outcome_unknown` states (`cli/src/core/state.ts:762-813`). They describe an invocation, not an idempotency key accepted by the external system; side effects with unknown outcomes require inspection/reconciliation before retry.
- A real-process crash suite checks no automatic replay for workspace writes/deletes, delegated effects, MCP/plugin effects, test execution, and screenshot output (`cli/test/p10_process_crash_recovery.test.ts`, named cases listed below). These are process-crash tests, not host-loss or power-cut experiments.

### Verification, review, and terminal state

- Goal construction explicitly requires verification and independent review and orders review after verification (`cli/src/goal.ts:254-260`). Goal lifecycle tests cover closed requirement ledger, passing verifier, independent ACCEPT, and pause/resume preserving the same goal and ledger (`cli/test/goal_lifecycle.test.ts`, tests named below).
- Loop completion requires its configured deterministic condition and independent review; elapsed-time exhaustion, stagnation, stop, and unknown child effects have explicit terminal states (`cli/src/loop.ts:484-556`; `cli/test/loop_lifecycle.test.ts`).
- Batch status remains partial when required work is blocked even if some work completed (`cli/test/batch_lifecycle.test.ts:181+`).
- Operation driver locking rereads existing state, records a driver identity, handles stale driver state before execution, and persists terminal/paused results before releasing the lock (`cli/src/core/operation_runner.ts:1444-1476`).

## Adversarial and regression evidence

All commands ran from this worktree with a temporary `HOME` and `XDG_CONFIG_HOME`. A worktree-local `harness-core` was built in an isolated Cargo target. No inference gateway was used.

1. Environment setup: `npm ci --prefix cli --ignore-scripts` — PASS, 31 packages installed, 0 reported vulnerabilities.
2. Core build: `cargo build --release --manifest-path core/Cargo.toml --bin harness-core --target-dir /home/mike/.cache/nexus-v13201-cargo-target` — PASS, release binary built from this reviewed source revision.
3. First lifecycle test attempt omitted `NEXUS_CORE_BIN` because this fresh worktree had no built core binary. Result: 28/29 passed; `a mutating tool result is not accepted when its durable end journal cannot be written` failed because the expected file side effect had not occurred. This was an invalid environment setup, not evidence of a code defect.
4. Isolated correction: reran `test/p10_operation_journal_fail_closed.test.ts` with `NEXUS_CORE_BIN=/home/mike/.cache/nexus-v13201-cargo-target/release/harness-core` — PASS, 2/2.
5. Full focused lifecycle set with that core binary (run from `cli/`, after `test_home=$(mktemp -d)`):

   `HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" NEXUS_CORE_BIN=/home/mike/.cache/nexus-v13201-cargo-target/release/harness-core node --import tsx --test test/goal_lifecycle.test.ts test/batch_lifecycle.test.ts test/loop_lifecycle.test.ts test/p10_operation_journal_fail_closed.test.ts`

   PASS, 29/29 tests, 0 failed (batch 7, goal 11, loop 9, journal 2; Node `v24.11.1`).

6. Process-crash recovery:

   `HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" NEXUS_CORE_BIN=/home/mike/.cache/nexus-v13201-cargo-target/release/harness-core node --import tsx --test test/p10_process_crash_recovery.test.ts`

   PASS, 13/13 tests, 0 failed (Node `v24.11.1`). Covered real process death after tool effects; delegated effects; a multi-tool response; `run_tests`; MCP and plugin effects; `write_file`, `edit_file`, `patch_file`, `delete_file`, `manage_knowledge` deletion; and `browser_screenshot`.

7. Cross-version focused lifecycle and process-crash set, run from `cli/` with Node `v22.22.2` and the same isolated HOME/XDG and core binary:

   `node --import tsx --test test/goal_lifecycle.test.ts test/batch_lifecycle.test.ts test/loop_lifecycle.test.ts test/p10_operation_journal_fail_closed.test.ts test/p10_process_crash_recovery.test.ts`

   PASS, 42/42 tests, 0 failed. The first attempt launched from the repository root and failed before test code ran because `tsx` resolves from `cli/node_modules`; it was rerun from `cli/` and passed. This was a test invocation setup error, not a product failure.

The test harness selected local fake inference endpoints. These test results are deterministic harness evidence, not a live local-provider qualification.

## Known limitations and follow-up

- Add failure injection at `/goal` initial operation save versus ledger save. Required safe result: no resumable incomplete goal can dispatch, or recovery explicitly repairs/rejects it before any model request. Preserve the two persisted objects' relationship atomically where existing state abstractions allow; do not introduce a parallel store.
- Add focused tests proving provider request intent, pending/dispatched marker, response settlement, and result checkpoint behavior at process death around each boundary. Existing crash tests cover tool-side effects; this review did not exhaustively fault-inject provider stream partial consumption or every checkpoint error.
- Test directory fsync error behavior and document supported durability semantics for the actual deployment filesystems. Process-crash tests do not demonstrate host-loss or storage-device guarantees.
- No host restart, power-loss, remote filesystem, storage corruption, live local-provider task, or live cloud-provider task was run in this slice.
- The checks above cover Node 22 and Node 24 on this Linux host. Other supported operating systems, host restart, power-loss, remote filesystem, storage corruption, live local-provider task, or live cloud-provider task were not exercised. No PR merge, push, or release action occurred.

## Evidence status

| Area | Result | What this establishes |
|---|---|---|
| Goal, batch, loop lifecycle tests | PASS on Node 22 and Node 24 (27 cases) | Deterministic workflow and pause/resume behavior on both tested runtimes |
| Tool journal fail-closed tests | PASS on Node 22 and Node 24 (2/2 each, after building the required core worker) | Start-journal failure blocks mutation; result-journal failure blocks accepted success and retains unknown state |
| Real-process crash recovery | PASS on Node 22 and Node 24 (13/13 each) | Tested process interruptions do not silently replay tested effects |
| `/goal` initial operation plus ledger failure boundary | SOURCE-CONFIRMED GAP; injection NOT TESTED | Separate writes leave a partial record possible before the first model request |
| Host/power loss and storage-failure durability | NOT TESTED | No claim beyond atomic write, file fsync, and best-effort directory fsync |
| Live-provider qualification | NOT RUN | Owned by the active V132-05 gateway work; not duplicated here |
