# CERI eng-local-06 Live Local-Provider Run (2026-12-08)

Separate from V132-05 (which remains PASS for its own one task). The deterministic suite result in `V132-OUTCOME-EVAL-20261207.md` (`eng-local-06` NOT_RUN) is unchanged; this records the first live execution of `eng-local-06` via the new opt-in `--live-local` path.

## Invocations (all retained, none relabelled)

| # | Outcome | Cause |
|---|---|---|
| 1 | harness setup failure | spec `policy` keys rejected by `operation run` (`unknown policy key`); no model call |
| 2 | harness setup failure | isolated HOME not owner-only (`account identity directory` check); no model call |
| 3 | harness setup failure | no operator verifier configured for isolated operation; no model call |
| 4 | inconclusive harness failure | Rust core binary not built in the worktree; tools errored; operation state not parseable |
| 5 | inconclusive harness failure | same build gap persisted; state still unparsed |
| 6 | **FAILED_WITH_EVIDENCE (model attempt)** | run `run-eng-local-06-1796750162478-13aa62`, op `ceri-eng06-47a4ffc9`, model `engineering/auto`, 10 inference calls, 0 unknown outcomes, 0 pending; unit read files and updated requirements, then called `task_completed` without editing `src/schema_target.mjs`; verifier gate refused (`VERIFICATION_NOT_RUN`), operation `BLOCKED`; integrations 0, reviews 0/3 |

Run 6 outcome records SHA-256 `4ae540250a493f1db43dbf5a583275940b20fdb9ab70fe8f3f0c6889726961d7` (`outcome-runs.json`, kept outside the repo in /tmp). AC-1 (deterministic sanitizer) passed; AC-2 (live task, verifier, 3 reviews) failed.

## Retry with prompt v2 (new run, run 6 not overwritten)

Run 6 used the original unit prompt. Run 7 added one sentence requiring the unit to modify `src/schema_target.mjs` with a write/edit tool before calling `task_completed`; the prompt text is now the v2 text in `executeLiveLocalEng06Task`.

| 7 | **FAILED_WITH_EVIDENCE (model attempt)** | run `run-eng-local-06-1796750530788-b88af6`, op `ceri-eng06-d10a4a34`, `engineering/auto`, 9 inference calls, 0 unknown outcomes; unit read files (`read_file`, `file_tree`) and ended its turn without editing; `VERIFICATION_NOT_RUN`, `BLOCKED`, integrations 0, reviews 0/3 |

`outcome-runs.json` SHA-256 `99d6484da5a28a7a42cdee6b75ef85344e02aaf1a23a386b0cb544c504b88ad4` (kept in /tmp). Two real attempts, same failure shape: the route read the repo and stopped without a write. Two attempts do not establish a rate. The cause (model behaviour on this route vs. tool-protocol handling) is **not established**; the raw stdout/stderr tails were captured only in /tmp. No further retries were made.

## Diagnosis and later runs (all retained)

- **Run 8 (diagnostic, retained state):** transcript showed the unattended run used default `review` mode, so `edit_file`/`write_file`/`patch_file`/`run_command` all returned "requires operator approval ... no operator is present". The model correctly stopped and reported the block. This explains runs 6-7: a harness defect (missing unattended flag), not model behaviour. Fix: pass the documented `--yes` (forces auto mode) for the disposable temp repo.
- **Run 9 (`run-eng-local-06-1796750980307-5c3b73`, op `ceri-eng06-7cef763e`, `--yes`):** 14 inference calls, 0 unknown. `edit_file` succeeded and `run_command` ran, but `task_completed` was refused twice; `run_tests` reported "no verifier configured"; ended `BLOCKED` / `VERIFICATION_NOT_RUN`. FAILED_WITH_EVIDENCE.
- **Run 10 (diagnostic, retained state, `--yes`):** the model fixed `src/schema_target.mjs` and the direct run of `node --test test/schema_target.test.mjs` passed (exit 0, 2/2). `task_completed` was refused with: "The workspace-resolved verifier definition changed after its baseline. Restore it or start a fresh task from a trusted baseline; its output cannot establish verification." The model's `update_requirements` was also refused because its declared verifier is evidence-only until the operator accepts it. Operation ended without integration or reviews. FAILED_WITH_EVIDENCE at the harness gate; the candidate fix itself passed the test file.
- **Root cause of the verifier-definition refusal: not established.** Hypotheses (untested): the verifier's resolved definition for a bare `node --test` command covers inputs that the candidate edit legitimately changes; `run_tests` inside the unit worktree does not see the operator's authoritative verifier. Either may be a product defect or a task-design mismatch; V132-05's passing task used `python3 -m unittest`. Needs a source-level investigation of verifier definition binding, not another live run.
- **Observation:** during run 10 the model ran read-only `cd`/`grep` commands against paths outside its unit worktree (the temp repo's `.git` and `.nexus`) while hunting for the verifier. No writes outside the unit were observed. Worth review against the V132-09 isolation claims (application-boundary only).

## Root cause of the verifier-definition refusal (established) and run 11

- **Cause (reproduced deterministically, `cli/test/ceri_live_local_verifier_binding.test.ts`):** a bare `node --test <file>` verifier executes the source under test, so the harness snapshots that source as part of the verifier definition. Without an operator-declared `--deliverable-file`, a candidate's legitimate edit to it reads as "verifier definition changed after its baseline" and completion is refused. Declaring the deliverable keeps the definition bound. This is operator configuration working as designed, not a product defect; the earlier "possible product defect" hypothesis is withdrawn. The harness now passes `--deliverable-file src/schema_target.mjs`.
- **Run 11 (`run-eng-local-06-1796752070040-590210`, op `ceri-eng06-ad0c38a3`, `--yes` + deliverable declared):** implementation unit VERIFIED, candidate check PASSED, `ai_slop` review SUBMITTED, `security` reviewer settled MALFORMED ("result is not valid JSON"); candidate frozen and not integrated (fail-closed; replay of the reviewer is deliberately disabled). Reviews 1/3, integrations 0. FAILED_WITH_EVIDENCE. This matches the reviewer-output variance already recorded for V132-05 attempts 9-12; it is model output variance at the quality gate, not a verifier or approval defect.

- **Run 12 (`run-eng-local-06-1796752319569-9fd13e`, op `ceri-eng06-204403e2`, same configuration as run 11):** implementation VERIFIED, `ai_slop` and `security` reviews SUBMITTED (2/3), `code` reviewer settled MALFORMED ("result is not valid JSON"); candidate frozen, not integrated; integrations 0. FAILED_WITH_EVIDENCE. Together with run 11 (a different reviewer role malformed), this is a 3-of-3-roles-vary pattern of reviewer JSON output failures on this route, consistent with V132-05 attempts 9-12. The gate fails closed as designed. No further attempts were made; whether to keep sampling, improve reviewer-output robustness, or accept a bounded retry policy is an owner decision.

## Run 13 (with PR #1236 V132-09 reviewer JSON robustness)

- **Run 13 (`run-eng-local-06-1796754202473-7aa0df`, op `ceri-eng06-a9b2e6bc`, combined `origin/release/v1.3.2` `9b0beaf8` + PR #1236 `934ed3d14`, `2026-12-08T18:29:06Z`):**
  - Implementation unit (`fix-schema`): `VERIFIED` on candidate `de5f2d64ccd62aef6837f898c858f9fc39661f63` (`node --test test/schema_target.test.mjs` exit 0, `2/2`, deliverable-bound).
  - Operator candidate check (`nexus-operator-verifier`): `PASSED`.
  - V132-09 quality reviews: **3/3 `SUBMITTED`** (`ai_slop`, `security`, `code`), 15 inference calls, 0 unknown outcomes, 203,834 reserved tokens, 343,676 ms duration.
  - Observed in-turn recovery: Reviewer 2 (`security`) initially triggered `✖ Working: task_completed` under the new in-turn `spine_handlers.ts` validation guard, corrected its payload on the next step within the same fresh invocation (`✔ Working: task_completed`), and settled `SUBMITTED` (0 `MALFORMED` reviews in this run).
  - Final gate disposition: `ai_slop` reported two `low`-severity findings (`slop-001`: shallow copy aliases nested input values; `slop-002`: single-level normalization vs. "Any property" comment wording), while `security` and `code` reported `0` findings (`defectFound: false`). Operation settled `BLOCKED` (`FINDING_UNDISPOSITIONED` for `slop-001` and `slop-002`), candidate remained frozen and unmerged (`integrations: 0`), and CERI classified the run as **`FAILED_WITH_EVIDENCE`** (`AC-1` passed; `AC-2` failed because the operation ended `BLOCKED` with 0 integrations).
  - `outcome-runs.json` SHA-256 `2ef223a6b7db155b8ffefae38638576d80f361b81e9f91435c317f418c30d7c3` (kept in `/tmp/e06-live8-out/outcome-runs.json`).

## Run 14 (tightened eng-local-06 fixture + PR #1236 V132-09 reviewer JSON robustness)

- **Run 14 (`run-eng-local-06-1796754936661-5d39c2`, op `ceri-eng06-d09163d4`, `v1/v132-09-reviewer-robustness` with tightened `representative_suite.ts` fixture, `2026-12-08T18:43:21Z`):**
  - Tightened `executeLiveLocalEng06Task` (`src/schema_target.mjs` doc comment, `test/schema_target.test.mjs`, and `fix-schema` prompt/criteria) to require `structuredClone` non-aliasing and recursive bare-array normalization across nested `properties` maps.
  - Implementation unit (`fix-schema`): `VERIFIED` (`node --test test/schema_target.test.mjs` exit 0, `3/3`, deliverable-bound) and operator candidate check `PASSED`.
  - V132-09 quality reviews: **3/3 `SUBMITTED`** (`ai_slop`, `security`, `code`; 0 `MALFORMED`), **18 inference calls**, **0 unknown outcomes**, **258,882 reserved tokens**, **464,259 ms** duration.
  - Observed in-turn recovery: Reviewer 2 (`security`) again triggered `✖ Working: task_completed` under the PR #1236 in-turn `spine_handlers.ts` validation guard, corrected its payload on the next step within the same fresh invocation (`✔ Working: task_completed`), and settled `SUBMITTED`.
  - Final gate disposition: `ai_slop` and `security` reported `0` findings; `code` reported one `medium`-severity finding (`code-001`: array-items recursion only descended via `Object.values(properties)` and did not descend into `items` sub-schemas). Operation settled `BLOCKED` (`FINDING_UNDISPOSITIONED` for `code-001`), candidate stayed frozen and unmerged (`integrations: 0`), and CERI classified the run as **`FAILED_WITH_EVIDENCE`** (`AC-1` passed; `AC-2` failed because the operation ended `BLOCKED` with 0 integrations).
  - `outcome-runs.json` SHA-256 `0e494c3618090ec8f0008e0299fdc2dde23410d34c9334ceff5c7184c13111ac` (kept in `/tmp/e06-live9-out/outcome-runs.json`).

## Disposition
`eng-local-06` live: **not passed (`FAILED_WITH_EVIDENCE`)**. 14 invocations: 3 setup failures, 2 build-gap failures, 2 approval-mode harness failures (runs 6-7), 2 diagnostics, 1 run blocked by verifier-definition binding (since fixed), 2 runs (11-12) where implementation was VERIFIED but a reviewer returned malformed JSON, and 2 runs (13-14, with PR #1236) where all 3/3 reviewers settled `SUBMITTED` (both firing in-turn `task_completed` recovery cleanly with 0 `MALFORMED`) and the quality gate legitimately blocked integration on undispositioned reviewer findings (`ai_slop` in run 13; `code-001` in run 14). No further live run was executed; no reliability rate claim.

## Limits
- One real model attempt, one task, one route; no reliability claim in either direction.
- No cloud fallback (`NEXUS_ALLOW_CLOUD=0`); isolated HOME/state; credentials never printed.
- Task criteria are retained in `cli/src/ceri/representative_suite.ts` (`executeLiveLocalEng06Task`), so a retry is digest-bindable, unlike the V132-05 operation.
- A retry is a new run; do not overwrite run 6.

## Subsequent versioned v1.1.0 run (2026-12-08)

The preceding “no further live run” statement is scoped to the v1.0.0 series summarized above. A separately versioned v1.1.0 live attempt was later executed and is recorded at [`CERI-ENG-LOCAL-06-V1.1.0-LIVE-20261208/README.md`](CERI-ENG-LOCAL-06-V1.1.0-LIVE-20261208/README.md). It produced a candidate with a passing task-bound verifier and three submitted reviews, but an undispositioned low-severity `ai_slop` finding correctly left the operation blocked with zero integrations. It is `FAILED_WITH_EVIDENCE`, not a pass, and does not rewrite any v1.0.0 outcome. The v1.1.0 report also documents that its original generated summary contains inaccurate diagnostic fields from before the evaluator correction in PR #1240; those original artifacts remain unchanged.
