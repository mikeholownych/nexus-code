# V132-09 durable reviewer attempt settlement

**Status:** Implemented in the current `codex/v132-quality-change-gate` worktree. Focused schema/store checks and CLI typechecking passed. This is a persistence primitive; reviewer dispatch and pre-integration enforcement remain incomplete.

**Inspected revision:** `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf`, with the implementation and tests below uncommitted.

## Gap addressed

The quality schema could represent a `PENDING` reviewer attempt, and the gate correctly treated it as incomplete. But the store required all evidence to remain byte-for-byte unchanged after append, so a reviewer could not durably record its terminal result under that same attempt identity.

## Change

The store permits exactly one monotonic transition for reviewer evidence: `PENDING` to a terminal outcome. `UNKNOWN` is a first-class outcome for a request that may have run but whose result was not observed; it is not represented as a generic error or success. The run ID, reviewer role, invocation ID, provider and model, prompt and instruction digests, candidate-binding digest, and start time must remain identical. Pending records cannot contain completion time, report content or digest, legacy report, or failure reason. Once terminal, the record cannot be rewritten. A retry with the exact same settled item is idempotent.

This uses the existing operation snapshot and lock. The guard is against accidental rewrites through `OperationStore`; it is not tamper-evident storage. A store reopen retains a pending attempt, which therefore remains blocking. A child process killed immediately after the completed append also leaves that state readable. The process was not killed during file replacement or provider dispatch, so those crash boundaries remain untested. This change does not infer whether an interrupted provider request ran, dispatch reviewers, reconcile unknown outcomes, or enforce the quality gate before integration.

## Verification

From `cli/`, with a temporary `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/quality_change_store.test.ts test/quality_change_schema.test.ts test/quality_gate.test.ts` — **40 passed, 0 failed**.
- `npm run typecheck` — **exit 0**.

The store regression appends a pending review, opens a new `OperationStore` on the same durable directory and confirms the outcome is still `PENDING`, settles it as `UNKNOWN`, repeats the same settlement, rejects a changed terminal explanation, and reads back the persisted result. A separate child process appends a pending attempt, receives `SIGKILL` immediately after the append returns, and the parent reloads and settles the still-pending attempt. A schema/gate regression confirms `UNKNOWN` is valid durable evidence but remains ineligible; the gate suite also passed. These tests do not kill the process during storage replacement or the external provider call. No full suite, CI, provider run, or release qualification was performed for this slice.

## Remaining V132-09 work

- Trusted automated check dispatch and three isolated reviewer dispatch paths.
- Durable attempt ownership and stale-pending handling after process loss.
- Safe treatment of unknown provider outcomes and no silent retry.
- Review finding routing and disposition workflow.
- Mandatory quality gate before integration of implementation candidates.
- End-to-end evidence showing the gate across restart and failure boundaries.
