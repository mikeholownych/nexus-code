# V132-09 append-only quality evidence snapshot guard

**Status:** Implemented in the current `codex/v132-quality-change-gate` worktree; focused deterministic checks and CLI typecheck passed. This is a store-level rewrite guard, not a tamper-evident log and not the V132-09 integration gate.

**Inspected revision:** `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf`, with the implementation and test changes below uncommitted.

## Gap addressed

`appendQualityChangeEvidence()` already added uniquely identified evidence under the operation lock and rejected replacement through that API. However, ordinary `OperationStore.save()` rewrites the full durable operation snapshot, so a caller could accidentally remove an existing quality record, change its binding, or replace/reorder evidence while saving an unrelated operation update.

## Change

`OperationStore.save()` now migrates the previously saved operation to the current schema shape and compares its quality records to the proposed snapshot before writing. Every prior change ID must remain present with the same binding and format version. Each prior check, reviewer report, disposition, and delivery attempt must remain an unchanged prefix of the corresponding next array, except that a reviewer report may make one constrained `PENDING`-to-terminal settlement transition. That exception preserves all run identity and frozen-context fields; terminal evidence remains immutable. This retains snapshot storage and the existing append API. It does not protect against direct file edits, an actor able to recompute state, or storage replacement outside `OperationStore`. See [`QUALITY-REVIEW-SETTLEMENT-20261205.md`](QUALITY-REVIEW-SETTLEMENT-20261205.md) for the settlement contract and its limits.

## Verification

From `cli/`, using a temporary `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/quality_change_store.test.ts` — **6 passed, 0 failed**.
- `npm run typecheck` — **exit 0**.

The focused regression tries to replace a recorded check under the same identity, remove a change record, and alter a binding while recomputing its digest. All three snapshot writes are rejected, and the original persisted evidence remains unchanged. Existing tests still cover idempotent evidence append and identity-collision rejection.

The initial store-only regression passed 6/6. The later settlement regression and schema checks passed as part of the combined 24-test run recorded in the settlement evidence. No full suite, CI run, live provider, or release-artifact test was run for these slices. V132-09 remains open: reviewer/check dispatch, stale-attempt recovery, finding routing, and the mandatory pre-integration quality gate are not established by these changes.
