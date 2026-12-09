# V132-09 frozen candidate capture

**Status:** Implemented as a Git candidate-identity primitive with a durable runner checkpoint and stale-identity refusal in the ordinary isolated runner path. It is not yet a mandatory review lifecycle or merge gate.

**Inspected base:** `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf` (`codex/v132-quality-change-gate`). Changes below are uncommitted in that isolated worktree.

## Behavior

`OperationGit.freezeCandidate(unitId)` validates the recorded unit branch, builds a commit through the existing guarded private-index snapshot path, and returns the parent/candidate revisions, base/candidate trees, sorted changed paths, and SHA-256 of the binary patch between the exact commits. Unsupported snapshots fail closed; a regression configures a hostile clean filter and proves it is not executed and the branch/worktree are preserved. The candidate branch update uses compare-and-swap against the captured parent, and the owner checkout is not changed. Integration merges the exact commit it captures, rather than resolving a movable branch name at merge time. A caller may pass the frozen identity to integration; if the worktree has changed since capture, the newer work is retained on the unit branch and integration is refused before the operation branch moves. Existing callers that do not supply frozen identity retain prior behavior, so this is not yet a mandatory quality gate.

The returned identity pins content, but does not make the live worktree immutable. A coordinator must supply reviewers with the exact candidate commit and re-check the identity before acceptance. The durable checkpoint is not yet a quality record; no reviewer launch, quality evidence append, stale-evidence invalidation, or quality-eligibility merge gate is wired. Operation snapshots remain rewriteable and are not tamper-evident.

## Follow-up: runner freezes before integration queue

**Inspected revision:** `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf`, with the runner changes below uncommitted on `codex/v132-quality-change-gate`.

The operation runner now calls `freezeCandidate()` as soon as an isolated work unit completes and before it emits `INTEGRATION_QUEUED`. It passes that returned identity into `OperationGit.integrate()`, which recaptures and compares the candidate before moving the integration branch. A queue-event mutation regression changes a file after the candidate is frozen; the runner blocks the unit, leaves the operation branch at its original commit, and preserves the late edit in the unit worktree.

This closes the mutation window between completion and integration on the normal runner path. The next follow-up below adds durable persistence of the identity; neither change runs quality checks or reviewers. If the process stops before integration, the frozen identity is not a review receipt; the worktree remains a Git commit but is not quality-qualified.

## Follow-up: durable pre-integration checkpoint

**Inspected revision:** `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf`, with the changes below uncommitted on `codex/v132-quality-change-gate`.

The captured candidate is now saved as `git.units[unitId].frozenCandidate` in the existing operation document before `INTEGRATION_QUEUED` is emitted. Operation schema v20 validates the unit identity, commit/tree IDs, sorted relative paths, and patch digest. A v19 migration does not invent a candidate checkpoint or acceptance criteria. If persisting the checkpoint fails, the runner restores its prior in-memory checkpoint and returns a failed unit result without queueing integration. The normal `OperationStore` atomic snapshot path remains rewriteable and is not tamper-evident.

The process-kill regression reads the durable candidate revision after a child process is killed at the queue event, before resume. Separate fault injection verifies that a failed checkpoint save leaves the integration branch unmoved, produces no queue event, and does not later persist the rejected in-memory candidate.

Verification from `cli/` (Node 24.11.1), with temporary `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/operation_schema.test.ts test/quality_change_schema.test.ts test/quality_change_store.test.ts test/quality_gate.test.ts test/quality_reviewer_runtime.test.ts test/operation_release_acceptance.test.ts` — **66 passed, 0 failed**.
- `npm run typecheck` — **exit 0**.
- `git diff --check` — **exit 0**.

## Follow-up: keep reviewer work out of the integration branch

The operation runner now rejects a successful dedicated quality-review unit before candidate freezing or integration. It emits `INTEGRATION_SKIPPED` with reason `quality_review_evidence_not_linked`, preserves any worktree with changes, and returns a blocked failure explaining that a report must first be appended to its frozen quality change. This protects the integration boundary when an executor returns success without going through the required evidence path; it does not implement the missing report-to-record append or source-candidate quality gate.

Regression verification from `cli/` (temporary `HOME` and `XDG_CONFIG_HOME`):

- `node --import tsx --test test/operation_release_acceptance.test.ts test/quality_reviewer_runtime.test.ts` — **13 passed, 0 failed**. The runner test uses a successful substitute executor that writes a file and confirms there is no candidate freeze, integration receipt, quality record or integration-tip movement; the unit remains blocked.
- `npm run typecheck` — **exit 0**.
- `git diff --check` — **exit 0**.

## Follow-up: prove the missing reviewer-context seam

An operation-runner regression uses the production `AgentWorkUnitExecutor` for a dedicated security-review unit. The runner currently supplies no `qualityReviewBinding` or candidate diff, so execution fails before agent construction; the test asserts zero agent creations, no frozen candidate, no integration receipt, no integration-tip movement, and a blocked unit. This proves the runner-to-review-context seam is currently absent, rather than merely untested.

- `node --import tsx --test --test-name-pattern="operation runner refuses a quality review" test/operation_release_acceptance.test.ts` — **1 passed, 0 failed**.
- This test is evidence of the current fail-closed boundary, not successful reviewer dispatch. The next lifecycle implementation must construct the context from the durable candidate record and append the structured report before integration can be enabled.

This persists the pre-integration identity only. It does not create a quality record, run checks or reviewers, resume a review lifecycle, or gate integration on quality eligibility.

## Follow-up: resume completed work without rerunning the unit

The prior process-kill case showed that the candidate identity survived a crash at the queue boundary, but the executor's completed result did not. Interrupted-run recovery could therefore schedule that unit again even though its exact candidate commit was already frozen. Schema v21 adds a bounded `pendingIntegration` result beside the frozen candidate. The runner persists both in one operation-store save before emitting `INTEGRATION_QUEUED`, then attempts only Git integration from that saved result during startup recovery, before `reconcileInterruptedRuns()` can make the unit runnable. The existing integration receipt remains the authority for marking the unit complete. A failed integration is fed into the scheduler as a blocking result; it is not silently treated as success. An explicit operator retry can proceed through the ordinary unit path.

The real child-process regression now kills the runner at two distinct points. First it stops at the queue event, reads the pending summary/outcome from the reopened store, resumes with an executor that throws if the already completed unit is called, and observes one integration receipt and a cleared pending record. It then stops a second driver after Git has merged the candidate but before the operation receipt is saved. The next restart recognizes the merge already on the branch, records exactly one receipt and again does not call the completed unit's executor. The v20-to-v21 migration preserves the frozen identity and does not fabricate an executor result. Structural tests reject malformed pending results and a result without a candidate.

Verification from `cli/` (Node 24.11.1), with temporary `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/operation_release_acceptance.test.ts test/operation_schema.test.ts` — **29 passed, 0 failed**.
- `npm run typecheck` — **exit 0**.
- `git diff --check` — subsequently passed in the broader focused verification below.

The broader focused regression run subsequently covered operation schema, Git integration, release acceptance, runner refactor/restart, quality schema/store/gate, and reviewer runtime:

- `node --import tsx --test test/operation_schema.test.ts test/operation_git.test.ts test/operation_release_acceptance.test.ts test/operation_runner_refactor.test.ts test/operation_runner_restart.test.ts test/quality_change_schema.test.ts test/quality_change_store.test.ts test/quality_gate.test.ts test/quality_reviewer_runtime.test.ts` — **120 passed, 0 failed** on the current tree, including automatic quality-record creation.
- `npm run typecheck` — **exit 0**.
- `git diff --check` — **exit 0**.

After adding the post-merge/pre-receipt process-kill point, `node --import tsx --test test/operation_release_acceptance.test.ts` passed **6/6**, including both crash points in `ACC-V11-GIT-02`.

The recovery covers process termination on the same host with the existing operation store and worktrees. Host/storage loss, integration failure after restart, and quality-review lifecycle recovery remain distinct outstanding cases. The operation file is still rewriteable and does not provide tamper-evident evidence.

## Follow-up: persist the per-candidate quality record shell

The runner now creates a `QualityChangeRecord` for the frozen unit candidate and appends it in the same durable operation save as `frozenCandidate` and `pendingIntegration`. The deterministic change ID binds operation, unit, and candidate commit. The binding records source unit, workspace digest, base/candidate commits and trees, patch digest, acceptance digest, reviewer-prompt-set digest, and a digest of current operation verifier definitions and executor verifier policy. Repository identity uses the sanitized `origin` host/path when available (credentials/query/fragment are dropped), or an opaque local workspace identity when no usable origin exists. Declared criteria and changed paths are added together with repository identity and task intent only when the context is complete; a missing criterion leaves an explicitly ineligible incomplete record. If the checkpoint save fails, both the candidate/pending result and any newly added quality record are rolled back in memory.

This is only a durable binding shell. No check or reviewer runs are appended, and the record's derived eligibility is not consulted before integration. The operation snapshot can still be rewritten outside this API. Those gaps remain explicit rather than being treated as passed.

## Follow-up: bind base-revision repository instructions

**Inspected revision:** `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf`, with changes below uncommitted on `codex/v132-quality-change-gate`.

Operation schema v22 adds a sorted manifest of applicable root/ancestor `AGENTS.md` files from the candidate base revision. The manifest binds both the exact Git blob digest and the digest of the credential-redacted text reviewers receive. Capture and materialization are bounded by path count and byte limits, use Git object reads rather than the mutable working copy, and fail closed when a blob is unavailable, invalid UTF-8, oversized, or mismatched. Review prompts include the verified redacted contents as untrusted repository data. A missing manifest makes a fully specified context ineligible; v21 records without one remain readable and are not upgraded with invented instruction evidence.

Regression coverage checks capture and prompt materialization against a committed base while the working copy is changed, detects altered frozen blob identity, and verifies legacy schema migration does not invent the manifest. Broader focused test results will be recorded after execution. This does not dispatch reviewers automatically, gate integration, or make operation storage tamper-evident. V132-09 remains open.

Verification from `cli/` (Node 24.11.1), with temporary `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/operation_schema.test.ts test/quality_change_schema.test.ts test/quality_change_store.test.ts test/quality_gate.test.ts test/quality_reviewer_runtime.test.ts test/operation_release_acceptance.test.ts` — **71 passed, 0 failed**.
- `npm run typecheck` — **exit 0**.
- `git diff --check` — **exit 0**.

Tests from `cli/` (Node 24.11.1), with temporary `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/quality_gate.test.ts test/operation_release_acceptance.test.ts` — **19 passed, 0 failed**.
- The release-acceptance test confirms the quality record and exact candidate revision survive the pre-integration process kill; save-failure injection confirms no quality record is left behind.
- `npm run typecheck` — **exit 0**.
- `git diff --check` — **exit 0** after this evidence edit.

Verification from `cli/` (Node 24.11.1):

- `node --import tsx --test test/operation_release_acceptance.test.ts` — **5 passed, 0 failed**. Includes real child-process restart, cancellation-before-drain, and the new queue-time mutation regression.
- `npm run typecheck` — **exit 0**.
- `git diff --check` — **exit 0**.

## Regression and verification

- `cli/test/operation_git.test.ts` adds staged modification, untracked addition and deletion coverage; independently recomputes the patch digest; checks revision/tree/path identity; checks the owner checkout; and verifies integration uses the candidate commit.
- It verifies post-freeze work causes refusal without moving the integration tip, preserves new work for retry, and rejects a hostile clean filter without executing it.
- From `cli/`: `test_home=$(mktemp -d); HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" node --import tsx --test test/operation_git.test.ts` — **47 passed, 0 failed** (Node 24).
- From `cli/`: `test_home=$(mktemp -d); HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" npm run typecheck` — **exit 0**.
- No full suite, process-restart test, provider run, reviewer lifecycle test, CI run, or release qualification was performed for this slice.
