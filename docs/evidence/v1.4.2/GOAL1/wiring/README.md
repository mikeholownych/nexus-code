# GOAL1 orchestrator and live scheduler wiring

Base `455a2f80ebf13e12e39e48f5b9b8026bf57c220a` (after #1528 and #1530), implementation `cb40062ff13ee169656e8b281897813ac749e4f7`.

This slice connects the frozen contract/reducer (#1530) and deterministic stream consumer (#1528) to `GoalOrchestrator` and `/goal --verify` / `--check-timeout`.

- `cli/src/goal_runtime.ts` admits verified goals from the objective ledger and ordered operator checks (inferred test/build/lint kind, hard requirements bound only to their operator verifier), resolves the Git worktree/branch/HEAD/tree identity, captures candidate snapshots (working tree tree, material digest and stable short ids), and implements the production `run_command` runner with `capture_streams: true`.
- The durable journal lives in the existing task-state envelope and is written atomically with the initial operation and objective ledger. Every reducer transition is persisted before the in-memory record advances. The implement unit reserves a turn and persists dispatch intent before the inner executor runs; a write failure prevents dispatch and preserves the reserved attempt; an abrupt failure leaves the dispatched attempt for explicit reconciliation.
- The verify unit is replaced by the deterministic serial plan (no model verifier call); failed or timed-out checks record failure/incomplete evidence, block review with zero evaluator calls and never seal. Candidate snapshots bind repository, branch and worktree, and evidence/definition identity is replayed.
- The review unit is gated on a passed deterministic check. Only an ACCEPT from a reviewer model independent of the implementer is recorded as review PASS; non-independent review records INSUFFICIENT and blocks the journal.
- After the operation and ledger settle, coverage/authority/review checks must all pass before the reducer prepares and commits the local seal; covered requirements are marked verified from the deterministic evidence. `GoalResult.journal` exposes the durable record, and public status is blocked when a verified goal's journal is unsealed, paused or blocked. Legacy unverified goals keep their existing behavior.
- `/goal --verify` starts a verified goal, `--check-timeout` is applied to each deterministic command, and `--check-timeout` without `--verify` is refused honestly. Usage text is updated.

## Independent review follow-up

Commits `e7496d9f7` (resume lock and atomic seal), `a50bd9e7b` (validated journal worktree/branch persistence protection and seal-failure diagnostics), `bf4ebe09a` (short reconcile decision ids), `bd0fc1c74` (macOS material digest fallback) and `4c6852d4e` (unstarted admission without `/proc` driver proof) address the Antigravity review on `353f5936f`:

- `GoalOrchestrator.resume()` acquires the operation lock before loading the journal and before `recoverInterrupted()`/`resumeJournal()`, returning a read-only view while another live driver owns the lock.
- Reviewer independence fails closed when implementer model identity is empty; seal requirements are promoted only in the same task-state write that commits the seal; `prepare_seal`/`commit_seal` failures leave requirements unpromoted and are surfaced on `GoalResult.reason`.
- `redactTaskStateForPersistence` masks and restores validated `goalJournal` worktree roots and branches (contract, candidate, active attempt and attempt history) so macOS `/var/folders` temp roots survive, while unrelated high-entropy journal content remains redacted and unvalidated high-entropy paths are refused.
- Failed verification/review retries transition `EVALUATE -> IMPLEMENT` via `request_retry`; `resume()` refreshes the result after finalization; reconcile decision ids stay below the persistence entropy threshold so a random attempt suffix cannot be redacted into an invalid pending decision.
- Verification material hashing falls back to a verified path walk when Linux descriptor traversal is unavailable (macOS), with a forced-fallback parity test against descriptor traversal; this fixes the macOS live-wiring suite.
- Driver admission treats a freshly saved plan carrying only this process's pid/host (no `/proc` boot/start proof) as unstarted while no unit has run; once work starts, an unproven identity remains stale and fails closed.

On follow-up commits `e7496d9f7`/`a50bd9e7b`/`bf4ebe09a`/`bd0fc1c74`/`4c6852d4e` with throwaway `HOME` and `TMPDIR`:

- Node 24.21.0 `test/goal_command_wiring.test.ts` + `test/goal_driver_identity.test.ts`: 43 passed, 0 failed (28 wiring tests include high-entropy workspace root persistence, material digest fallback parity and the unstarted admission identity case).
- Node 24.21.0 `test/persistence_protection.test.ts`: 28 passed, 0 failed.
- Node 22.22.2 `test/goal_command_wiring.test.ts` fallback parity case: 1 passed; the preceding follow-up head passed the Node 22.22.2 wiring/options/reducer/check-evidence/verification suites: 479 passed, 0 failed.
- `npm --prefix cli run typecheck`, `npm --prefix cli run build`, `cli/scripts/check_critical_complexity.ts`, `check_no_new_any.mjs` and `check_sdk_first.mjs` exit 0 on the final head; `make lint` (Rust Clippy v1.95.0 and fmt-check, unchanged by the TypeScript follow-ups) exit 0.

## Validation

On implementation commit `cb40062ff13ee169656e8b281897813ac749e4f7` with throwaway `HOME` and `TMPDIR`:

- Node 24.21.0, `cd cli && node --import tsx --test test/goal_command_wiring.test.ts test/goal_options.test.ts test/goal_reducer.test.ts test/goal_check_evidence.test.ts test/goal_verification.test.ts test/goal_lifecycle.test.ts test/goal_driver_identity.test.ts`: 507 passed, 0 failed.
- Node 22.22.2, reducer/options/check-evidence/verification/wiring suites: 476 passed, 0 failed.
- Repeat runs of the live wiring suite on Node 24 (3 consecutive runs): 23 passed each, including journal crash/reconciliation, check timeout, non-independent review, coverage/authority admission, failed-check zero-review and COMPLETE seal cases.
- `npm --prefix cli run build`, `npx --prefix cli tsc --noEmit -p cli/tsconfig.json`, and `make lint`: exit 0.
- `node cli/scripts/check_no_new_any.mjs --base origin/release/v1.4.2` and `node cli/scripts/check_sdk_first.mjs --base origin/release/v1.4.2`: exit 0.
- Local c8 coverage over the unit-tier wiring/options tests: 1698 of 1975 coverable lines (85.97%) across the touched goal runtime, goal, command and persistence modules.

Scope note: this slice wires attempt turn reservation, dispatch journaling, active-time accounting, deterministic verification, review gating and local seal; provider-request-level token reservation and GOAL3 authenticated persistence/HMAC sealing remain separate follow-up work.
