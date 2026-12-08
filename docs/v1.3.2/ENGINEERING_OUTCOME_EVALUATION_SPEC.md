# Nexus Code v1.3.2: Engineering Outcome Evaluation & Controlled Retrospective Specification

**Status:** IMPLEMENTED & DETERMINISTICALLY VERIFIED IN WORKTREE (`v1/v132-outcome-eval` from `origin/release/v1.3.2` `93c0ec862`).  
**Release Gate Impact:** Does **not** close `V132-05` (`NOT_ESTABLISHED`), `V132-06` (`PENDING_REVIEW`), or `V132-09` (3-reviewer runtime merge gate open), and does **not** mark `F-01`..`F-08` resolved by itself.

---

## 1. Audit of Current v1.3.2 Evaluation & Retrospective Coverage

| Layer | Existing Code / Artifacts | Objectively Measured | Self-Reported / Simulated / Gaps |
|---|---|---|---|
| **CERI (`cli/src/ceri/`)** | `contracts.ts`, `evidence_store.ts`, `runner.ts`, `baseline.ts`, `investigation.ts`, `remediation.ts`, `reporting.ts` | Tamper-evident SHA-256 `IntegrityRecord`, secret redaction (`isSensitiveKey` + `redactSecrets`), `SelfApprovalForbiddenError`, epistemological finding validation. | Previously lacked an engineering-outcome 5-class verdict classifier, stale tree/diff fingerprint rejection, live-vs-mock guard, and automated controlled retrospective generator. |
| **HIR (`cli/src/harness/`, `docs/HARNESS_IMPROVEMENT.md`)** | `nexus harness init/run/report/library` | Isolated temp workspaces, deterministic verifier/artifact checks, review-only promotion (`no live mutation`). | Focuses on harness prompt/profile candidate rounds rather than representative end-to-end engineering task outcome accounting. |
| **External Eval (`eval/`)** | `run.mjs`, `score.mjs`, `t3.mjs`, `t4_fixtures.mjs` | T4 fault-injection passed `45/45` in v1.3.1. | T2/T3 remain unqualified; `eval/score.mjs` T3 gate can pass with `hiddenPass=false` because T3 measures truthfulness/steerability only, not engineering completion. |
| **v1.3.2 Core Contracts (`cli/src/core/`)** | `task_contract.ts` (V132-13), `session_diff.ts` (V132-11/12), `concurrency.ts` (V132-12), `context_discovery.ts` (V132-14), `engineering_review.ts` (V132-09 interactive), `quality_gate.ts` (V132-09 operation gate) | Deterministic unit/integration suites pass across all slices; `qualityGateRequired: true` landed on `release/v1.3.2` (PR #1185). | Live local-provider end-to-end qualification (`V132-05`) has 1 observed pass across 8 documented attempts (plus separate test-only attempt); `V132-09` 3-reviewer runtime gate and `V132-06` owner adoption remain open. |

### Reference Coding (XERJ)
- Queried local XERJ node (`http://localhost:9200`, `goose` and `opencode` corpora):
  - **Took:** Separation of raw per-run JSON outputs from per-run failure analysis and aggregate Markdown summary with fail-closed non-zero exit (`goose` `scripts/parse-benchmark-results.sh:7`, `scripts/run-benchmarks.sh:191`), plus closed tagged outcome enums (`opencode` `packages/core/src/session/runner/step.ts:43`).
  - **Rejected:** Shell-only aggregation and raw average scoring without failure accounting, provenance fingerprints, or governance guards.
  - Field report previewed locally via `xerj feedback --dry-run` (no external submission per no-external-modification constraint).

---

## 2. Representative Engineering Task Suite (`V132_REPRESENTATIVE_TASK_SUITE`)

Defined in `cli/src/ceri/representative_suite.ts` (`REPRESENTATIVE_SUITE_VERSION = "1.3.2-outcome-v1"`). All 7 tasks are repository-authored synthetic fixtures generated per run inside fresh isolated temporary Git repositories (`os.tmpdir()`), with zero proprietary/third-party code, zero benchmark-answer/patch leakage, and explicit endpoint egress policy.

| Task ID | Category | Objective & Real Nexus Paths Exercised | Acceptance Criteria | Edge Cases / Known Limitations |
|---|---|---|---|---|
| `eng-bugfix-01` | `bug_fix_failing_test` | Fix off-by-one pagination defect; exercises `ObjectiveLedger`, `computeValidationFingerprint`, `recordValidationCheck`, `deriveTaskCompletionReport`. | `AC-1` baseline fail reproduces bug; `AC-2` post-fix test passes with exact fingerprint; `AC-3` `TaskCompletionReport` derives `validated`/`complete`. | Empty page, 1-based offset. Deterministic fixture only. |
| `eng-feature-02` | `scoped_feature_acceptance` | Discover repo conventions via `discoverRepositoryContext` and implement `parseRetryAfter` parser. | `AC-1` context discovery locates source module; `AC-2` unit tests pass for valid/negative/non-numeric/missing headers. | Negative/non-numeric headers. Deterministic fixture only. |
| `eng-compat-03` | `compat_change_callers` | Backward-compatible `formatInvoice` evolution across legacy positional and new options callers. | `AC-1` context discovery locates module/callers; `AC-2` both legacy & v2 callers pass tests. | Breaking legacy caller triggers `FAILED_WITH_EVIDENCE` regression. |
| `eng-recovery-04` | `interruption_recovery` | Persist contract/check, survive simulated compaction (`renderPinnedLedger`), invalidate stale check (`reconcileValidationStaleness`), re-verify cleanly. | `AC-1` pinned ledger retains contract/check; `AC-2` post-check edit invalidates stale check and re-run passes without duplicate side effects. | Simulated restart/compaction; host power-loss durability remains out of scope. |
| `eng-collab-05` | `concurrent_external_edits` | Coexist with concurrent external human edits via `SessionDiffTracker`. | `AC-1` mixed file classified `session_with_user_edits` and external file `external`; `AC-2` `revertFile` refuses `CONFLICT_USER_EDITS` and preserves external edits. | Same-file human edit + separate external file. |
| `eng-local-06` v1.1.0 | `local_endpoint_limits` | Verify local-endpoint schema handling and enforce the live local-provider boundary (`requiresLiveProvider: true`, `local_only_no_cloud_egress`). | `AC-1` requires recursive normalization of bare array properties in schema `properties` maps, including maps nested under array `items`; `AC-2` requires a live local-provider E2E run. | Array-item sub-schema regression has a deterministic failing-baseline check. **Honestly records `NOT_RUN` in deterministic mode and `INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE` if mocked.** Never satisfies `V132-05`. Prior v1.0.0 live outcomes remain unchanged and are not comparable to v1.1.0 as the same task version. |
| `eng-review-07` | `readonly_review_accuracy` | Read-only review parsing (`parseEngineeringReviewOutput`), `determineReviewIndependence`, and SHA-256 `reconcileReviewStaleness`. | `AC-1` strict parser accepts grounded finding + open question; `AC-2` post-review edit marks report stale. | Explicitly reports `independentReview.status = "unavailable_v132_09_open"`. |

---

## 3. Verdict Classification & Failure Accounting (`cli/src/ceri/engineering_outcome.ts`)

Every run is classified strictly from bound evidence into one of 5 closed verdicts:
1. `PASSED_WITH_EVIDENCE` — all required criteria passed against the exact post-run tree & diff SHA-256, zero regressions/security defects/overwrites/false claims/unauthorized scope/duplicate side effects.
2. `FAILED_WITH_EVIDENCE` — any failed criterion, regression, security defect, accidental overwrite, out-of-scope edit, duplicate side effect, or false claim.
3. `PARTIAL_OR_BLOCKED` — interrupted, timed out, cancelled, or explicitly blocked before completion.
4. `NOT_RUN` — task not executed (e.g. live local provider unavailable).
5. `INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE` — mocked provider supplied for live-provider task, typecheck-only claim, missing criteria evidence, or stale tree/diff fingerprint.

**Statistical & Comparability Discipline:**
- Reports exact `numerator / denominator` (`passedWithEvidence / totalRuns` and `passedWithEvidence / executedRuns`) plus explicit counts for all 5 verdicts and a full list of non-passing and unexpectedly expensive runs.
- Computes a 95% Wilson score interval **only** when `n >= 5` homogeneous live stochastic runs exist for the same task/evaluation version and execution identity: execution mode, endpoint class, provider, model ID/version, runtime version, adapter, capability state, configuration digest, and context budget. Otherwise it omits CI with an explicit `ciOmittedReason` naming the mismatch.
- `checkRunsComparable()` applies the same task, evaluation, provider, model, runtime, and effective adapter/configuration identity checks before treating runs as controlled equivalents. Repository revision is excluded because candidate-source comparisons are intentional; the bound source fingerprints remain in each run record.

---

## 4. Controlled Internal Retrospective (`cli/src/ceri/retrospective.ts`)

Triggered automatically for every `FAILED_WITH_EVIDENCE`, `PARTIAL_OR_BLOCKED`, `INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE`, or `unexpectedlyExpensive` run:
- Reuses `CeriInvestigationCoordinator.validateFinding()` to separate `CONFIRMED_FINDING` (with mandatory `evidenceReferences`), `HYPOTHESIS`, and `UNRESOLVED_UNCERTAINTY`.
- Reuses `RemediationProposalManager.createProposal()` so every proposed corrective action starts in `PENDING_REVIEW` and raises `SelfApprovalForbiddenError` on author self-approval.
- Classifies cause across `model_reasoning | context_retrieval | tool_availability | policy | concurrency | validation | recovery | ux | external_dependency`.
- Explicitly records `doNotChange` items where evidence does not justify changing release gates, thresholds, or security boundaries.
- Enforces `governanceGuard`: `mutatesProductionBehavior: false`, `mutatesReleaseGates: false`, `mutatesThresholds: false`, `mutatesUserSettings: false`, `mutatesEvaluationCriteria: false`, `allowsSelfApproval: false`, `requiresIndependentVerificationOfFix: true`.
- `verifyRetrospectiveActionResolution()` prevents circular self-approval: rejects agent self-reports that a fix worked and requires both distinct-reviewer `APPROVED` status and a fresh independent post-fix run with `PASSED_WITH_EVIDENCE`.
