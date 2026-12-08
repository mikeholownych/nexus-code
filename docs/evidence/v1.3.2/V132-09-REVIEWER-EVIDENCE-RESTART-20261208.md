# V132-09 Reviewer Isolation, Evidence Integrity & Restart Evidence (2026-12-08)

- **Base:** `origin/release/v1.3.2` (`433f3ed0d`)
- **Branch:** `v1/v132-09-reviewer-evidence-restart`
- **Runtime:** Node `v24.11.1`, Linux `x86_64`, isolated `HOME=$(mktemp -d)`
- **Scope:** Deterministic coverage for the residual V132-09 reviewer isolation (peer nondisclosure), evidence integrity, pre/post-review persistence failures, stale-head invalidation, and same-host `SIGKILL` restart boundaries. Remote/OS-level provider isolation and live-provider qualification remain distinct and are not claimed from these deterministic fixtures.

## Covered Cases (`cli/test/v132_09_reviewer_evidence_restart.test.ts`)

1. **Three-reviewer isolation & peer nondisclosure:** Dispatches `quality_ai_slop`, `quality_security`, and `quality_code` against one frozen candidate binding (`bindingSha256`, `changeId`). Verifies 3 distinct `invocationId`s and `runId`s and asserts that canary finding strings emitted by `quality_ai_slop` and `quality_security` are absent from subsequent reviewers' prompt/context payloads.
2. **Evidence integrity enforcement:** Confirms `validateOperationState` rejects tampered `reportSha256`, duplicate `finding.id` entries, and `findingDispositions` targeting a never-submitted `findingId`; confirms `OperationStore.save()` rejects removing a previously persisted `QualityReviewRun`.
3. **Pre-review intent & post-review settlement persistence failures:** Injects `ENOSPC` in `OperationStore.save()` at both boundaries:
   - Pre-review `PENDING` intent save failure: `0` reviewer dispatches, `0` integrations, never reports `COMPLETE`.
   - Post-review `SUBMITTED` settlement save failure: `0` integrations, never reports `COMPLETE`, and `PENDING` intent remains durable on disk.
4. **Changed-head stale review invalidation:** Mutates the unit's worktree after all 3 reviews settle and before `git.integrate()`. Confirms integration is `BLOCKED`, `0` integrations occur, and the integration worktree `HEAD` is untouched.
5. **Mid-review-set `SIGKILL` restart:** Child dies via `SIGKILL` immediately after `quality_ai_slop` settles `SUBMITTED`. Fresh process reload preserves `ai_slop`'s `runId` and `reportSha256` immutably, replays `0` implementation and `0` `ai_slop` runs, dispatches only `quality_security` and `quality_code`, and completes with `1` integration receipt.
6. **Post-all-reviews `SIGKILL` with blocking `HIGH` finding:** Child dies via `SIGKILL` immediately after all 3 reviews settle with a `high`-severity `quality_security` finding. Fresh process reload preserves all 3 reports, dispatches `0` implementation or reviewer reruns, keeps the operation `BLOCKED`, and records `0` integrations.

## Verification

- `cd cli && HOME=$(mktemp -d) node --import tsx --test test/v132_09_reviewer_evidence_restart.test.ts`: **PASS 6/6** (0 fail) on Node `v24.11.1`.
- `cd cli && HOME=$(mktemp -d) npm run build`: **PASS** (exit 0).
- Node 22 parity: pending CI `test-matrix (22)` on push/PR (Node 22 is not installed on this local host).
