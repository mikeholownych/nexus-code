# GOAL1 contract admission and deterministic reducer

Base `f95d3ec230bc487152daf10208ce237d6213310a`, implementation `9bd131f3acf77bf98f2ef70dc09bc61f856dc9bd`. This slice follows the deterministic stream evidence producer (#1398) and verify consumer (#1528) with the pure `/goal` admission and transition layer required before GOAL1 dispatch wiring.

`cli/src/goal_reducer.ts` is a pure, versioned module with no I/O, wall clock or inference. It freezes admissible check contracts and provides one deterministic reducer covering the ADMIT, PLAN, IMPLEMENT, CHECK, EVALUATE, SEAL and SETTLED phases.

- Admission validates objective/identity, normalized worktree root and relative cwd containment, check IDs, parser-consistent command UTF-8 byte and character limits (tab allowed; C0/C1/U+2028/U+2029 rejected), inline secret patterns, authority/profile digests, requirement coverage, hard-requirement operator binding, independent review policy and machine-only approval, and effective turn/token/timeout/check-timeout bounds. Definition and plan digests are versioned SHA-256 values over canonical fields; the admitted policy token ceiling is persisted and enforced by later amendments.
- The record stores the frozen contract, driver generation, phase/status, pause/wait/block/cancel records, effective limits, attempt history, active attempt, candidate identity, check evidence digest binding, review state, seal intent/commit and audited budget amendments. `validateGoalRecord` rejects unknown keys, unsupported schemas, tampered digests, unbound candidates, missing check evidence or review verdicts, malformed budgets/attempts and inconsistent phase/status/seal states.
- Reducer events enforce stale-driver rejection, phase and active-attempt ordering, dispatch intent before any settled child outcome, candidate binding to the admitted repository/branch/worktree, immutable attempt evidence, candidate/plan/evidence binding, review PASS/FAIL/INSUFFICIENT outcomes with reopen on resolved insufficient review, retry invalidation, settle-at-first-required-failure integration with `runGoalVerificationPlan`, and no success for failed or interrupted children.
- Budget breakers enforce N−1/N/N+1 turn, token and active-time boundaries; reserve model requests atomically; keep reported, estimated and reserved tokens distinct; use own-property checks for request ids; keep unknown replies charged until reconciled even while paused, waiting or blocked; pause on limit exhaustion; reject plain resume of exhausted caps and block attempts to bypass caps or deadlines; require authorized audited amendments within policy limits; and prevent sealing after the deadline or with unsettled accounting. Amendments cannot rewrite frozen check definitions or check timeouts.
- `projectGoal` reports public goal status separately from scheduler status; COMPLETE is projected only for a sealed record with matching candidate, deterministic check evidence and required review disposition.
- `goal_check_evidence` and `goal_verification` now accept optional expected check identity/branch/session/turn fields and a frozen definition binding; qualification compares them and replays the canonical definition digest. Their command-character and cwd validation matches the `/goal` parser and reducer.

## Validation

On implementation commit `9bd131f3acf77bf98f2ef70dc09bc61f856dc9bd` with throwaway `HOME` and `TMPDIR`:

- Node 24.21.0, `cd cli && node --import tsx --test test/goal_reducer.test.ts`: 35 passed, 0 failed.
- Node 24.21.0, `cd cli && node --import tsx --test test/goal_reducer.test.ts test/goal_options.test.ts test/goal_check_evidence.test.ts test/goal_verification.test.ts test/goal_command_wiring.test.ts test/goal_lifecycle.test.ts test/goal_driver_identity.test.ts`: 499 passed, 0 failed.
- Node 22.22.2, reducer, options, check-evidence, verification and command-wiring suites: 468 passed, 0 failed.
- `npm --prefix cli run build`, `npx --prefix cli tsc --noEmit -p cli/tsconfig.json` and `make lint`: exit 0.
- `node cli/scripts/check_no_new_any.mjs --base origin/release/v1.4.2` and `node cli/scripts/check_sdk_first.mjs --base origin/release/v1.4.2`: exit 0.
- A local c8 run over the unit-tier integration tests in `test/goal_options.test.ts` and `test/goal_verification.test.ts` measured 2932 of 3232 coverable lines (90.72%) across the touched GOAL1 modules.

Antigravity independent-review follow-up: aligned hard-requirement coverage (`some` operator-bound check in contract validation), allowed reconciliation of already-reserved inference while paused/waiting/blocked, enforced policy token ceilings on effective limits and amendment history, required 1–64 unique check requirement IDs in contract validation, sorted requirement IDs in the shared definition digest, hardened `copyDefinition` command/cwd validation and tightened blocked/settled record validation.

The new suite includes parser-to-contract and deterministic verification-plan integrations in `test/goal_reducer.test.ts`; two compact parser-to-reducer integration tests in `test/goal_options.test.ts` keep `goal_reducer.ts` measured by the existing unit diff-coverage tier while `cli/scripts/test_tiers.mjs` is claimed by another slice. This slice does not wire dispatch, persistence or completion into `GoalOrchestrator`; GOAL1 dispatch wiring and GOAL3 persistence/authentication remain separate.
