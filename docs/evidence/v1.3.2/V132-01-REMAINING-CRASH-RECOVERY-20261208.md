# V132-01 Remaining Crash/Recovery Evidence (2026-12-08)

- **Base:** `origin/release/v1.3.2` (`433f3ed0d`, post PR #1232 detached job stop restart)
- **Branch:** `v1/v132-01-crash-recovery`
- **Runtime:** Node `v24.11.1`, Linux `x86_64`, isolated `HOME=$(mktemp -d)`
- **Scope:** Same-host process-death (`SIGKILL`) and injected persistence-failure coverage for the remaining V132-01 boundaries beyond admission and job-stop restart. Host/power-loss durability and live-provider qualification remain distinct and are not claimed from these deterministic process-death tests.

## Covered Cases (`cli/test/v132_01_remaining_crash_recovery.test.ts`)

1. **`/batch` pause restart (`SIGKILL`):** Child process kills itself via `SIGKILL` immediately after `BatchOrchestrator.pause()` durably saves `PAUSED`. A fresh store/orchestrator lists the batch as `PAUSED` with `0` executor dispatches; only explicit `BatchOrchestrator.resume()` invokes the executor once and completes the batch.
2. **`/batch` accepted-plan verifier and `draftDigest` binding restart (`SIGKILL`):** Child process kills itself via `SIGKILL` immediately after `BatchOrchestrator.runAcceptedPlan()` durably saves admission state (before any executor dispatch). A fresh store verifies `acceptedPlanDigest` and operator-approved `verificationChecks` survived intact; explicit `resume()` completes under the exact original persisted verifier binding even when current operator config changes `batchVerifierCommands` and `authoritativeVerifierCommand`.
3. **Pre-merge persistence failure:** Injects `ENOSPC` in `OperationStore.save()` when persisting the pre-merge `pendingIntegration` checkpoint. Confirms `OperationGit.prototype.integrate` is never called (`0` calls), the integration worktree `HEAD` is unchanged, the operation never reports `COMPLETE`, and a fresh store reload shows `0` integrations.
4. **Post-merge, pre-receipt `SIGKILL`:** Child process kills itself via `SIGKILL` immediately after `OperationGit.prototype.integrate()` merges the candidate and before `OperationRunner` persists the `IntegrationReceipt`. Fresh store confirms `0` receipts on disk before recovery; explicit recovery reconciles the already-merged branch into `COMPLETE` with exactly `1` receipt marked `PASSED_POSTHOC`, `0` implementation reruns, `0` quality reviewer reruns, and idempotent behavior on a subsequent drive.

## Verification

- `cd cli && HOME=$(mktemp -d) node --import tsx --test test/v132_01_remaining_crash_recovery.test.ts`: **PASS 4/4** (0 fail) on Node `v24.11.1`.
- `cd cli && HOME=$(mktemp -d) npm run build`: **PASS** (exit 0).
- Node 22 parity: pending CI `test-matrix (22)` on push/PR (Node 22 is not installed on this local host).
