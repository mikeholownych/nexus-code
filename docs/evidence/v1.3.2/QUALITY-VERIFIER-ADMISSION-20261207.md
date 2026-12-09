# V132-09 operator verifier admission: root-cause correction

**Status:** PR #1187 merged at `c710e45e35c1d661bea4e690173a785f497fbc89`; post-merge CI run [47752459088](https://github.com/mikeholownych/nexus-code/actions/runs/47752459088) and CodeQL run [47752459158](https://github.com/mikeholownych/nexus-code/actions/runs/47752459158) passed on that exact release commit. This evidence covers one verifier-admission gap only and does not complete V132-09.

**Inspected base:** `release/v1.3.2` at `93c0ec862d194914f66c0bb173721fed70fe152e`.

## Root cause

At the inspected base, the generic `nexus operation run` route explicitly rejected user/spec-supplied typed `verificationChecks` (`cli/src/operation_cli.ts:462-464`). For isolated operations, that route created Git state with `newOperationGitState(plan)` and persisted it without a typed `verificationChecks` manifest (`cli/src/operation_cli.ts:475-481`). The raw isolated batch route did the same (`cli/src/batch.ts:219-225` at the worktree change point).

This conflicted with the existing frozen-candidate quality gate: isolated Git state requires that gate, and the gate needs persisted typed required checks. The configured authoritative verifier had a separate role in integration policy, but was not admitted into the typed candidate manifest. As a result, an operation could reach model/tool execution and then stop because no mandatory trusted typed candidate check was configured. This was not a provider or model failure. Retrying, relaxing the gate, or relying on a later integration verifier would preserve the missing precondition and turn recovery into a durable workaround.

## Correction

`isolatedOperatorVerificationChecks()` in `cli/src/operation_cli.ts:86-107` translates existing operator-owned `authoritativeVerifierCommand` and `batchVerifierCommands` into required typed checks, deduplicating configured commands. If no verifier is configured, it throws before an isolated worktree is planned. The `operation run` route stores this manifest in Git state before worktree creation (`cli/src/operation_cli.ts:475-481`). Raw isolated batches do the same before calling `ensureIntegrationWorktree()` and `driveOperation()` (`cli/src/batch.ts:219-230`).

The generic route still rejects verifier lists authored in the operation spec; verifier authority stays with operator configuration. Accepted batch plans retain their existing explicit plan/check validation path. No new policy store or parallel verifier mechanism is introduced. Existing persisted typed checks and frozen-candidate execution remain the enforcement path.

## Regression coverage

`cli/test/operation_verifier_admission.test.ts` verifies:

1. Raw isolated batch without operator verifier is rejected before executor dispatch, operation persistence, and worktree creation.
2. Raw isolated batch stores the operator-configured typed check before dispatch and runs it against the frozen candidate.
3. CLI isolated operation without verifier is rejected before provider POST, worktree creation, and operation persistence.
4. CLI isolated operation with configured verifier exposes the persisted check at the first provider request and does not report completion when its required verifier has not run.

An existing isolated-operation policy fixture now configures `--authoritative-verifier` so it satisfies the required operator contract.

## Verification performed

Worktree head before this slice: `93c0ec862d194914f66c0bb173721fed70fe152e`.

- `HOME=$(mktemp -d) node --import tsx --test test/operation_verifier_admission.test.ts` (from `cli/`, Node `v24.11.1`): **4 passed, 0 failed**.
- `HOME=$(mktemp -d) npx --yes node@22 --import tsx --test test/operation_verifier_admission.test.ts` (from `cli/`, Node `v22.23.5`): **4 passed, 0 failed**.
- On Node 24, with isolated `HOME`/`XDG_CONFIG_HOME` and worktree-built core: `node --import tsx --test test/operation_verifier_admission.test.ts test/batch_lifecycle.test.ts test/batch_plan_execution.test.ts test/operation_cli_policy.test.ts`: **27 passed, 0 failed**.
- On Node 22.23.5 with the same four files and isolated environment: **27 passed, 0 failed**.
- `npm run build` from `cli/`: **passed** (`tsc`, library typecheck, data copy, build info).
- `CARGO_TARGET_DIR="$PWD/core/target" make build` from the worktree: **passed** before the final TypeScript-only changes; final `npm run build` passed after those changes.
- `git diff --check`: **passed** before the documentation edits; rerun after final edits.

## Unresolved test observation

An earlier broader targeted run on Node 24 reported **26/27**, with the accepted-plan parallel worktree test observing one active workspace where it expected two. The isolated test was rerun directly and passed (1/1), then the four-file suite passed 27/27 on both supported Node versions. This establishes that the failure was not reproducible in those reruns; it does not establish the precise cause of the original observation. It is retained as a transient, unexplained test failure, not reclassified as an infrastructure failure or proof of correctness. The test shares operation admission and resource slots; any future recurrence should capture durable scheduler/admission events and the environment values at the failing assertion before changing implementation.

At the time of the original four-file reruns, another broad CLI suite was active in a separate worktree. It was not modified or stopped. The later exact-head PR and post-merge CI results provide separate validation for the merged change.

## PR CI failure and root cause

On PR #1187 head `d0716c26dfffc4d8fa189d24154de34cf083aa06`, Node 24 shard 4 failed after the 10-minute hang bound. The uploaded `test-shard-node24-4of4` artifact reports **958 tests, 957 passed, 1 failed**. The failed test was `test/durable_continuity.test.ts:1647`, “a durable unit without a transient worktree refuses a writable child before inference.” The failure was a direct admission error: expected CLI exit code 0, observed 2, with `isolated operations require an operator-configured verifier`.

Five-whys trace:

1. Why did the shard fail? The test process exited 2 instead of 0.
2. Why did the CLI exit 2? Isolated operation admission refused to start without an operator-configured verifier.
3. Why was no verifier available? This test's `cliProcess()` arguments did not provide one, and its per-test HOME deliberately clears inherited operator environment values.
4. Why did the missing fixture precondition go unnoticed? Before verifier admission became mandatory, the test only needed an isolated spec and gateway to reach the subagent behavior.
5. Why does this not indicate a subagent-containment regression? The refusal happened before provider inference and before the subagent path; the test never reached its assertions about writable child worktrees.

The fix adds `--authoritative-verifier true` to this test's CLI invocation, making the operator-owned verifier precondition explicit while retaining the intended assertion that a child cannot write without an admitted transient worktree. The exact test passed 1/1 on Node 24.11.1 and Node 22.23.5 after the fixture correction; `npm run build` and `git diff --check` also passed after the correction. The rest of the failed shard was green. The root cause of the earlier separate one-test parallel scheduling observation remains unknown.

**Resolution:** The corrected PR head was rerun and merged only after required checks passed. Post-merge release CI and CodeQL also passed on merge commit `c710e45e35c1d661bea4e690173a785f497fbc89` (runs linked above). The initial failed run remains recorded as a real fixture-precondition failure; the later green runs do not erase that evidence.

## Remaining limits

- No real local-provider task was run for this slice; the tests use a loopback provider fixture to prove admission ordering only.
- At this merge, existing saved isolated operations that lack `verificationChecks` still fail closed. PR #1187 does not silently rewrite them. The separate legacy-recovery follow-up adds an explicit, durable operator policy-adoption step; until that work lands, such records remain blocked and require manual recovery.
- This change does not prove verifier semantic quality, test independence, durable record tamper resistance, reviewer isolation, or live-provider reliability.
- V132-09 and the v1.3.2 local-provider qualification remain open.
