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

## Limits
- One real model attempt, one task, one route; no reliability claim in either direction.
- No cloud fallback (`NEXUS_ALLOW_CLOUD=0`); isolated HOME/state; credentials never printed.
- Task criteria are retained in `cli/src/ceri/representative_suite.ts` (`executeLiveLocalEng06Task`), so a retry is digest-bindable, unlike the V132-05 operation.
- A retry is a new run; do not overwrite run 6.
