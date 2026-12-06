# Nexus Code v1.3.2: Verified Task Completion and Recovery Specification (`V132-13`)

**Status:** Active implementation specification for `v1.3.2` (`codex/v132-durable-execution`).
**Baseline inspected:** Worktree `/home/mike/nexus-wt/v132-durable-execution`, branch `codex/v132-durable-execution`, `HEAD` `716a9385558d905a66eec46c542b31bdc437f91e`, with pre-existing uncommitted `V132-10` (`F-01`..`F-08` + Git boundary), `V132-11` (session-aware diff visualization), and `V132-12` (collaborative work & concurrent change safety) changes preserved verbatim.

---

## 1. Objective and Scope Boundaries

Reduce the gap between *"the agent edited code"* and *"the requested engineering outcome is complete and supported by fresh, verifiable evidence"* by unifying:
1. Durable, inspectable **task acceptance contracts** (outcome, scope, explicit criteria, constraints, assumptions, non-goals, open decisions, planned checks, required human review).
2. **Evidence-bound validation records** pinned to exact workspace/diff fingerprints with automatic stale invalidation (including across external/other-actor edits and restarts) and secret redaction.
3. **Observable, recoverable long-running validation commands** with durable operation identity, live polling without duplication, clean cancellation, and crash/restart reconciliation via kernel process identity (`pid + startTicks + bootId`) and atomic exit receipts.
4. **Failure-to-correction tracking** with bounded retries, dead-end memory across compaction/restart, and preservation of unrelated validated criteria and external edits.
5. **Honest completion and handoff derivation** enforcing the 6-state product contract (`planned`, `in_progress`, `blocked`, `validated`, `complete`, `partially_complete`) across CLI, REPL, Sidecar, receipts, and JSON exports.

**Explicit Non-Goals:**
- No competing task database or event-log rewrite (reuses `DurableStateManager`, `ObjectiveLedger`, `CandidateTracker`, `ExecutionSpine`, `SessionDiffTracker`, `process_identity.ts`, `file_guard.ts`, and `durable_file.ts`).
- No project-management / ticketing system, calendar, hosted CI, or new test framework.
- No provider-specific logic; local and cloud inference share the identical Nexus-side contract.
- Does not claim `V132-05` (`NOT_ESTABLISHED`) or `V132-06` (`BLOCKED`) complete, and keeps `V132-09` out of runtime until its remaining harness gates close.

---

## 2. Concise Gap Assessment (Repository Evidence)

Traced the live completion path from request intake through planning, editing, validation, recovery, and final reporting on `codex/v132-durable-execution` (`716a93855` + uncommitted `V132-10`..`12`):

| Gap ID | Code Path Inspected | Observed Gap | Engineering Impact |
|---|---|---|---|
| **TC-01** | `cli/src/core/objective.ts:67-71, 207-239, 385-389` | `ObjectiveLedger` lacks structured fields for `scope`, `assumptions`, `nonGoals`, `decisions` (open uncertainties that do not block independent criteria), `plannedChecks`, and `humanReviewRequired`/`humanReviewStatus`. Additionally, `gatingRequirements()` returns `[]` for single-item tasks (`<2` numbered lines), and `requirementDone()` treats model-reported `"implemented"` as done without a passing bound check. | Single-task acceptance criteria disappear from gating; assumptions, non-goals, and open user decisions are lost across compaction/restart; model prose can satisfy feature criteria without validation evidence. |
| **TC-02** | `cli/src/core/state.ts:45-50, 1110-1160`; `cli/src/core/turn.ts:520-524` | `DurableTaskState.status` only has `pending \| in_progress \| completed \| failed \| interrupted`, and `lifecycleStatusForTurn()` maps every `execution === "COMPLETED"` turn to `"completed"` even when `outcome` is `UNVERIFIED` or `NOT_ESTABLISHED` (`REQUIREMENTS_INCOMPLETE`). On restart (`recoverTaskStateLocked`), offline workspace mutations invalidate `validationReceipts`, **but do not invalidate `state.objective.requirements[*].verifiedBy` or `state.objective.validationChecks`**. | A task resumed after another actor or offline edit modified the worktree still displays stale `verified` criteria; task status cannot distinguish `planned`, `in_progress`, `blocked`, `validated`, `complete`, and `partially_complete`. |
| **TC-03** | `cli/src/core/candidate.ts:51-64`; `cli/src/core/spine_handlers.ts:500-568`; `cli/src/core/objective.ts:145-184` | `ValidationReceipt` is only persisted for `--worktree` + `authoritativeVerifierCommand`. Normal workspace runs record `VerificationAttempt` without `checkId`, `taskId`/`sessionId`, `cwd`, `environmentProfile`, `startedAt`/`endedAt`, `repositoryId`/`worktreePath`/`branch`/`headSha`, `partial`/`skipped`/`cancelled`/`unknown` outcomes, `mutatedDuringRun`, or explicit per-check `stale` state. | Passing results lack complete provenance and cannot detect workspace drift during execution or reliably separate repo-wide staleness from unrelated scoped checks. |
| **TC-04** | `core/src/runner.rs:207-350`; `cli/src/tools.ts:1383-1430`; `cli/src/core/state.ts:1075-1091` | `run_command` is synchronous RPC; `background: true` services live only in an ephemeral Rust in-memory `HashMap<String, ServiceInfo>` with raw `pgid` (no `/proc` `startTicks`/`bootId` identity, no durable log file, no atomic exit receipt). Process crash/CLI restart destroys in-memory handles and marks `currentOperation` as `interrupted` without knowing whether a long-running build/test is still running, finished with an exit code, or died with unknown outcome. | Long-running checks cannot be observed across restarts, safely polled without duplicate execution, cleanly cancelled with distinct `cancelled` state, or reconciled before retrying. |
| **TC-05** | `cli/src/core/execution_tracking.ts:200`; `cli/src/core/objective.ts:938-979` | `failedApproaches` is an unstructured string log; `convergenceSignal` detects verifier stalls only across `VerificationAttempt` entries. There is no durable failure-to-correction ledger tying a failed check to unmet criteria, evidence-linked files, disposition (`bounded_fix` / `investigate` / `user_blocker` / `stop_dead_end`), attempted fix, rerun check, and bounded retry cap per failure signature. | After compaction or restart, the agent can lose why a previous fix failed or cycle through identical failed actions without new evidence. |
| **TC-06** | `cli/src/evidence.ts:154-248`; `cli/src/slash/session_commands.ts:65-160`; `cli/src/core/session_diff.ts` | `/status`, `/requirements`, `/receipt`, and `SessionDiffTracker` expose separate fragments. There is no unified, mechanically derived **Task Completion & Handoff Report** combining the 6-state lifecycle, criteria-to-evidence mapping, check freshness/skip/cancel/unknown reasons, remaining blockers/decisions, and 4-class Nexus vs external file provenance. | Returning engineers cannot inspect one truthful handoff artifact that proves what is complete, what ran against which diff, what changed externally, and what needs attention. |

### Reference Coding (XERJ)
- Queried local XERJ node (`http://localhost:9200`, `opencode` and `goose` corpora):
  - `opencode/packages/core/src/tool/plugin/todo.ts:13` (`TodoStatus = "pending" | "in_progress" | "completed" | "cancelled"`): flat model-asserted TODO list reconstructed from conversation history with no evidence binding or staleness invalidation — **rejected**.
  - `opencode/packages/util/src/process.ts:144` and `goose/crates/goose/src/agents/platform_extensions/developer/shell.rs:1212`: synchronous/scoped command spawning with kill-on-drop (`kill -9` by raw PID string) and no crash-recoverable process identity or exit receipts — **rejected**.
  - **Adopted/extended Nexus native primitives:** `cli/src/core/process_identity.ts` (`ProcessIdentity`: `pid + startTicks + bootId`, `sameProcess`, `signalProcess`), `cli/src/core/file_guard.ts` (`acquireFileGuard`), `cli/src/core/durable_file.ts` (`writePrivateFile`, `ensurePrivateDir`), `cli/src/core/candidate.ts` (`CandidateTracker`), `cli/src/core/objective.ts` (`ObjectiveLedger`), `cli/src/core/session_diff.ts` (`SessionDiffTracker`), and `cli/src/core/persistence_protection.ts` (`redactForPersistence`).

---

## 3. Product Contract: 6-State Task Lifecycle

Every task's derived completion status is computed strictly from durable contract state + live workspace/evidence reconciliation — never from model prose or a mutable `completed` flag:

| State | Meaning | Required Conditions (Derived) |
|---|---|---|
| `planned` | Work and checks have been identified; execution has not started. | Criteria and/or planned checks exist; zero edits made, zero validation checks executed, zero active/running checks, zero blockers. |
| `in_progress` | Changes or validation are actively executing or work is underway without a hard blocker. | At least one criterion is `in_progress`, OR a validation check is `starting`/`running`, OR workspace changes/checks have started with remaining open work and no blocking failure/decision. |
| `blocked` | Safe progress cannot proceed without resolution. | Any of: a criterion is `blocked` or unaccepted `descoped`; a required check is `failed`, `timed_out`, `cancelled`, or `unknown` (with no fresh passing replacement); an unresolved `in_flight`/`outcome_unknown`/`interrupted` tool operation exists; a blocking user decision is open; a correction reached `user_blocker`/`stop_dead_end`; or required approval/policy denied a mandatory check. |
| `validated` | Required checks passed against the exact current task state, but final task acceptance is not yet closed. | All required checks have a fresh `passed` result matching the exact current `diffFingerprint` (none stale, none running, none failed/unknown), AND no hard blocker prevents validation, BUT at least one non-check acceptance condition remains (e.g., `humanReviewRequired` is still `pending`, an acceptance criterion is still `implemented` without explicit evidence sign-off, or non-blocking open decision/criteria remain). |
| `complete` | All acceptance criteria are satisfied with recorded evidence, all required checks are fresh passes against the exact current state, and no unresolved blocker or pending required review exists. | **Iron Invariant (`assertTaskCompletionInvariants`):** (1) Every non-descoped criterion has fresh verified/recorded evidence (no `open`, `in_progress`, `blocked`, `stale`, unaccepted `descoped`, or unverified-after-edit `implemented`); (2) Every required planned/recorded check is `passed` AND `stale === false` matching current `diffFingerprint`; (3) Zero `starting`/`running`/`unknown` checks; (4) Zero open blocking decisions, zero unresolved interrupted/unknown operations, zero pending required human review. |
| `partially_complete` | Some acceptance criteria are satisfied with valid evidence, while other criteria remain open, unverified, stale, or unmet (stated explicitly), and no hard blocker halts safe progress (or blockers are localized to specific criteria while others are verified). | At least one criterion is satisfied with valid evidence AND at least one criterion remains unmet/stale/open, with no active running check and no global hard blocker overriding partial status (when a global blocker exists, status is `blocked` while still enumerating completed vs remaining criteria in the handoff report). |

---

## 4. Durable Task Contract & Evidence-Bound Validation Schema

All fields are **additive and optional** on `ObjectiveLedger` (`cli/src/core/objective.ts`), persisted atomically through `DurableStateManager` (`cli/src/core/state.ts`) with full `redactTaskStateForPersistence` protection and backward compatibility with existing v2 task files:

1. **`ObjectiveLedger.contract?: TaskContractMetadata`**
   - `scope?: string` — Explicit user-requested scope (never invented).
   - `assumptions: string[]` — Recorded assumptions.
   - `nonGoals: string[]` — Explicit non-goals.
   - `decisions: TaskDecisionRecord[]` — `{ id, question, status: "open" | "decided", decision?, blockingCriteria?: string[], recordedAt, decidedAt? }`. Allows recording a specific uncertainty and continuing independent criteria not in `blockingCriteria`.
   - `plannedChecks: PlannedValidationCheck[]` — `{ id, command, cwd?, required, criteriaIds?: string[], relevantFiles?: string[], description?, source: "operator" | "discovered" | "model" }`.
   - `humanReviewRequired: boolean`, `humanReviewStatus?: "pending" | "approved" | "changes_requested"`, `humanReviewNote?: string`, `humanReviewedAt?: string`.

2. **`ObjectiveLedger.validationChecks?: ValidationCheckRecord[]`**
   - Bounded ring (max 100 checks; redacted output excerpts retained for newest 10).
   - Fields: `checkId`, `taskId`, `sessionId`, `command` (redacted), `cwd`, `environmentProfile`, `startedAt`, `endedAt`, `durationMs`, `exitCode`, `signal`, `outcome` (`planned | starting | running | passed | failed | partial | skipped | cancelled | timed_out | unknown`), `required`, `criteriaIds`, `repositoryId`, `worktreePath`, `branch`, `headSha`, `diffFingerprint`, `endDiffFingerprint`, `mutatedDuringRun`, `relevantFiles`, `relevantFileHashes`, `stale`, `staleReason`, `invalidatedAt`, `outputExcerpt` (redacted), `outputSha256`, `logRef`, `failureClassification`, `failingTests`, `failedCheck`, `processIdentity`, `guardPath`, `exitReceiptPath`, `retryOf`, `attemptNumber`.
   - **Fingerprinting (`computeValidationFingerprint`):** Uses `CandidateTracker.computeCandidateIdentitySync(workspace)` + `externalInputsFingerprint(workspace)` + optional per-file SHA-256 map for `relevantFiles`. Works in both Git and non-Git workspaces.
   - **Stale Invalidation (`reconcileValidationStaleness`):**
     - If `mutatedDuringRun === true` (workspace changed between check start and check exit), the check is immediately `stale: true` and cannot prove the post-mutation diff.
     - If current workspace fingerprint (or any hash in `relevantFileHashes` for scoped checks) differs from the check's recorded fingerprint — whether edited by Nexus, a subagent, or another external actor — the check transitions to `stale: true` with `staleReason` and `invalidatedAt`, and any `Requirement` verified by that check is demoted from `verified` to `implemented` with an explicit staleness note.
     - Unrelated scoped checks whose `relevantFiles` did not change remain valid.

3. **`ObjectiveLedger.correctionAttempts?: CorrectionAttemptRecord[]`**
   - Bounded ring (max 50 attempts).
   - Links failed check (`checkId`, `command`, `exitCode`, `failureClassification`, `failureSignature`) -> `unmetCriteriaIds` -> `evidenceLinkedFiles` (populated strictly from diagnostics or Nexus-modified files) -> `hypothesis` -> `disposition` (`bounded_fix | investigate | user_blocker | stop_dead_end`) -> `attemptedFixSummary`, `beforeDiffFingerprint`, `afterDiffFingerprint`, `rerunCheckId`, `result` (`pending | resolved | still_failing | dead_end | blocked`), `nextStepReason`.
   - **Bounded Retry Rules:**
     - Never rerun a command while an identical `(command, cwd, diffFingerprint)` check is still `running` (deduplicate instead).
     - Never automatically rerun after an `unknown` outcome until `recoverChecks()` confirms the prior process is not still alive and did not write an exit receipt, AND an explicit bounded retry/reconciliation is authorized.
     - Never cycle on the exact same `(failureSignature, diffFingerprint)` without workspace changes.
     - Hard cap (`DEFAULT_MAX_CORRECTION_RETRIES = 3`) per `failureSignature`: once exceeded, `disposition = "stop_dead_end"` and the task stops for operator guidance rather than looping.
     - `environment` and `policy_denied` failures immediately classify as `user_blocker` (never retried blindly by code edits).

---

## 5. Long-Running Command Lifecycle & Recovery (`cli/src/core/validation_commands.ts`)

1. **Authorization First (Zero Privilege Expansion):**
   - Every launch invokes an authorization callback wired through `ExecutionSpine` / `AuthorityAdmissionEngine` / `ApprovalPolicy` / `managed_policy` / `command_rules` / CS-8 `egressQuarantine` / `--read-only` denial before persisting intent or spawning any process.
   - Denied commands record a `ValidationCheckRecord` with `outcome: "skipped"` (or `"failed"` if required) and `failureClassification: "policy_denied"`, with zero child processes spawned.
   - Child environment is scrubbed via `buildCommandEnvironment()` (`cli/src/command_env.ts`).
2. **Durable Storage (Private State Dir, `0o700` / `0o600`):**
   - `<stateDir>/validation-commands/<taskId>/<checkId>/`:
     - `record.json` — atomic durable record (`writePrivateFile`).
     - `output.log` — incremental redacted output stream (capped at 4 MiB).
     - `exit.json` — atomically renamed exit receipt (`exitCode`, `signal`, `timedOut`, `cancelled`, `endedAt`, `outputSha256`).
3. **Detached Supervisor & Safe Lifecycle:**
   - **Start:** Checks for existing `running` / `unknown` / unchanged-failed check first; persists `starting` intent BEFORE spawn; spawns detached supervisor in its own process group (`detached: true`), records kernel `ProcessIdentity` (`pid`, `startTicks`, `bootId` via `cli/src/core/process_identity.ts`), waits for optional `waitMs`, returns `running` or terminal outcome.
   - **Poll / Stream:** Reads incremental redacted bytes from `output.log` at `fromOffset`, checks `exit.json` and `sameProcess(processIdentity)` — never starts another process.
   - **Cancel:** Verifies `sameProcess(processIdentity)` before signalling (`SIGTERM` -> grace -> `SIGKILL` to verified process group); writes `outcome: "cancelled"`, `failureClassification: "cancelled"` (never `"passed"`).
   - **Recover (`recoverChecks`):** After CLI restart, model interruption, rate limit, compaction, or provider switch:
     - Checks `exit.json` first -> settles cleanly to observed `passed` / `failed` / `timed_out` / `cancelled`, then checks `diffFingerprint` for staleness.
     - If no `exit.json` and `sameProcess(processIdentity)` is true -> preserves `running` (attaches without duplicating!).
     - If no `exit.json` and `!sameProcess(processIdentity)` -> marks `outcome: "unknown"`, `failureClassification: "unknown"`, blocking blind retry.

---

## 6. Honest Reporting & Integration Points

- **`deriveTaskCompletionReport()` & `formatTaskCompletionReport()` (`cli/src/core/task_contract.ts`):**
  - Integrates `ObjectiveLedger`, live workspace `computeValidationFingerprint()`, `ValidationCommandManager` recovery state, `DurableTaskState.currentOperation`, `TurnResult`, and `V132-12` `SessionDiffTracker` 4-class provenance (`session`, `session_with_user_edits`, `external`, `unknown`).
  - Strictly separates Nexus changes from user/external/unknown changes; never attributes or overwrites external edits.
- **Runtime Wiring:**
  - `cli/src/core/objective.ts`: Additive contract/validation/correction types, pinning in `renderPinnedLedger()`, and `invalidateValidationChecks()`.
  - `cli/src/core/state.ts`: `recoverTaskStateLocked()` reconciles `state.objective` validation staleness and demotes stale verified criteria on offline edits.
  - `cli/src/core/spine_handlers.ts`: `task_completed` records bound `ValidationCheckRecord`s and blocks completion if required checks are running, unknown, failed, or stale, or if blocking decisions / required human review are unresolved.
  - `cli/src/core/tool_pipeline.ts`: `run_tests` records bound `ValidationCheckRecord`s + `CorrectionAttemptRecord`s on failure; file edits invalidate stale validation checks.
  - `cli/src/agent.ts`: Exposes task completion report, invalidates checks on mutation, reconciles checks on resume.
  - `cli/src/slash/session_commands.ts` & `cli/src/slash/catalog.ts` & `cli/src/evidence.ts`: `/status`, `/requirements status [--json]`, `/requirements check ...`, `/requirements decision ...`, `/requirements review ...`, and `/receipt` project the honest derived 6-state status and handoff report.

---

## 7. Honest Limits

- Local filesystem atomic rename + `fsync` guarantees durability across process crashes on local POSIX filesystems; it does not guarantee survival across kernel panic/power-loss on non-barrier storage.
- Process identity verification (`pid + startTicks + bootId`) uses Linux `/proc`; on platforms without `/proc`, `sameProcess` fails closed to `unknown` rather than signalling an unverified PID.
- `V132-05` (real local-provider end-to-end qualification) remains `NOT_ESTABLISHED`, `V132-06` remains `BLOCKED`, and `V132-09` remains out of runtime until its remaining harness gates close.
