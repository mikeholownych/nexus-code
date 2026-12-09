# V132-05 Live Local-Provider 3-Reviewer Qualification Record (2026-12-07, Attempts 10–12)

**Overall V132-05 Classification:** `NOT_ESTABLISHED` (1 observed pass on Attempt 7 pre-3-reviewer gate across 12 documented attempts + separate test-only operation; 0/3 complete end-to-end 3-reviewer passes across Attempts 10–12; no reliability percentage claimed).

## Shared Execution Environment & Isolation
- **Endpoint / Model:** Local appliance endpoint `https://10.0.8.5:8443/v1`, `engineering/auto` (reviewer pool `b0-live-strata-deep-worker`, `context_limit=65536`, `output_allowance=8192`), custom CA verified via `nexus doctor --deep --read-only --json` (`21 pass, 3 warn, 0 fail`).
- **Isolation:** Fresh disposable Git clone per attempt; isolated `HOME`, `XDG_CONFIG_HOME`, `NEXUS_STATE_DIR` (`mode 0700`) with only `~/.config/nexus/config.env` and custom CA symlinked; `GATEWAY` claim acquired before each attempt and released immediately on exit.
- **Task & Pinned Operator Verifier:** Harden `api()` JSON parsing in `scripts/configure-github-community.py` to catch `json.JSONDecodeError` and raise `RuntimeError(f"{method} {endpoint} returned invalid JSON") from None` without leaking raw stdout; pinned `--authoritative-verifier "python3 -m unittest scripts/test-configure-github-community.py"` (`7/7 OK` in `0.023s–0.024s` at baseline; test file unmodified).
- **Persisted Budgets:** `40` inference calls, `1,200,000` estimated tokens, `15` active minutes, `25` tool calls/unit.

## Attempt 10 (`v132-05-qual-20261207-attempt10` on `594d09b50`, duration `14m12s`)
- **Result:** `FAILED / BLOCKED` (`OP_EXIT=1`) — `NOT_ESTABLISHED`.
- **What succeeded:** After `594d09b50` added `contextDigest: input.binding.bindingSha256` to `buildQualityReviewPrompt()`, frozen-candidate `nexus-operator-verifier` PASSED and **all three live local V132-09 reviewers (`ai_slop`, `security`, `code`) settled as `SUBMITTED`**, advancing to `Prepared 1 checks on candidate 5974b146ff14`.
- **Reproduced product defect:** `OperationStore.save()` threw `qualityChanges 'change-d436daf6...' has inconsistent review evidence for '3b9fcd56-1046-41a1-aec4-6d1835d8566f'` because `operation_runner.ts:1664` computed `reportSha256` *before* `DurableStateManager.saveTaskState()` ran `redactForPersistence()` on a high-entropy string cited in `code` reviewer's navigation notes (`[REDACTED:HIGH_ENTROPY_STRING]`).
- **Fix landed:** Commit `2f8b292c7` (`cli/src/core/operation_runner.ts`) applies `redactForPersistence()` before `validateQualityReviewerReportForBinding()` and `qualityReviewReportSha256()`, preserving full secret redaction and exact hash consistency (`quality_reviewer_runtime.test.ts` + `operation_release_acceptance.test.ts` **21/21 PASS**).

## Attempt 11 (`v132-05-qual-20261207-attempt11` on `2f8b292c7`, duration `6m50s`)
- **Result:** `BLOCKED` (`OP_EXIT=2`) — `NOT_ESTABLISHED`.
- **Observed state:** Frozen candidate `change-542b37a1...` (tree `6b92b5ad...`, `nexus-operator-verifier` PASSED). Live `ai_slop` (`a514e063-1e88-4e6d-9bc2-f4a00a5a876f`) matched `contextDigest` (`86828367...`) and emitted `rating: "Low"`, `slopConcern: false`, `findings: []`, then settled `MALFORMED` (`invalid AI Slop role fields` — stochastic model output variance). Operation failed closed (`7` requests, `161,881` est. tokens, `0` integrations, stop-only decision).

## Attempt 12 (`v132-05-qual-20261207-attempt12` on `2f8b292c7`, duration `29m35s`)
- **Result:** `BLOCKED` (`OP_EXIT=2`) — `NOT_ESTABLISHED`.
- **Observed state:** Frozen candidate `change-bb2cc499...` (tree `6b92b5ad...`, `nexus-operator-verifier` PASSED).
  - `ai_slop` (`6293a2ae-30e8-48bd-bafd-2125c8f1c3a6`): **`SUBMITTED`**
  - `security` (`d998e4c6-48da-4326-8a73-e39cf4f95591`): **`SUBMITTED`**
  - `code` (`80189af6-20be-40d8-b1c4-5d0ffea34243`): **`FAILED`** (`COMPLETED/UNVERIFIED (CONTEXT_EVIDENCE_NOT_RETAINED): 12 tool output(s) removed by context compaction and not re-read`).
- **Integrity confirmation:** Integration worktree remained cleanly at base commit (`scripts/configure-github-community.py` SHA-256 `68918fc0...` unchanged, `scripts/test-configure-github-community.py` SHA-256 `05968105...` unchanged, `7/7 OK`). Fail-closed context-retention and 3-reviewer gate invariants operated as designed; live 3-reviewer completion remains `NOT_ESTABLISHED`.
