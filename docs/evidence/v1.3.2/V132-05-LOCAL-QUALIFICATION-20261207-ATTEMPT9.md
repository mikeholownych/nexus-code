# V132-05 Bounded Local-Provider Qualification Record (2026-12-07, Attempt 9)

**Outcome classification:** `NOT_ESTABLISHED` (operation settled durably at `BLOCKED` after `nexus-operator-verifier` passed on the frozen candidate and the live `quality_ai_slop` reviewer settled as `MALFORMED`, blocking integration; recorded unaltered alongside Attempt 7's single observed passing cell — 1 pass across 9 documented attempts in the v1.3.2 series, plus the separate test-only operation; no reliability percentage claimed).

## 1. Execution Identity & Isolation

- **Timestamp (UTC):** `2026-12-07T05:08:36Z` (`doctor`) – `2026-12-07T05:17:13Z` (operation settle, duration `6m53s`)
- **Exact Candidate Commit:** `85f73fa332f616a983fb6d181e375232385e8cb9` (branch `v1/v132-outcome-eval`, includes `origin/release/v1.3.2` `c710e45e3` / PR #1187 + outcome-eval slice + Blocker #1 `operation_git.ts` gitdir fail-closed fix)
- **CLI / Core Runtime:** `/home/mike/nexus-wt/v132-outcome-eval/cli/bin/nexus.js` (Node `v24.11.1`) + freshly built `/home/mike/nexus-wt/v132-outcome-eval/core/target/release/harness-core`
- **Isolation:** Disposable Git clone at `85f73fa33`; isolated `HOME`, `XDG_CONFIG_HOME`, and `NEXUS_STATE_DIR` (`mode 0700`) with only `~/.config/nexus/config.env` and custom CA symlinked (zero credentials read or printed); `GATEWAY` claim acquired before dispatch and released immediately on exit.
- **Pre-flight (`nexus doctor --deep --read-only --json`):** `21 pass, 3 warn, 0 fail, 14 skip` (`durationMs: 478`; endpoint `https://10.0.8.5:8443/v1`, model `engineering/auto`, custom CA verified, live TUI/sidecar verified).
- **Operation ID:** `v132-05-qual-20261207-attempt9` (`schemaVersion: 24`, `git.isolate: true`)
- **Pinned Operator Verifier:** `--authoritative-verifier "python3 -m unittest scripts/test-configure-github-community.py"` (`7/7 OK` in `0.026s` at baseline), `--deliverable-file scripts/configure-github-community.py`.
- **Persisted Budgets:** `NEXUS_OPERATION_MAX_INFERENCE_CALLS=28`, `NEXUS_OPERATION_MAX_TOKENS=900000`, `NEXUS_OPERATION_MAX_ACTIVE_MINUTES=12`, `NEXUS_OPERATION_MAX_TOOL_CALLS_PER_UNIT=25`.

## 2. Observed Execution & Quality Gate Behavior

1. **Admission & Implementation:** PR #1187's operator-verifier admission persisted `nexus-operator-verifier` (`required`) before dispatch. The `implement` unit edited `scripts/configure-github-community.py`, left `scripts/test-configure-github-community.py` unmodified, and froze candidate `change-eb5b195c14e1e631a10d6e1fc3ab4f944f404a1691ce3808347b0e3fbe4b663d` (tree `3beec8c62c192cfbe8d1493e9858941514f538c4`).
2. **Frozen-Candidate Pre-Merge Check:** `nexus-operator-verifier` executed in a disposable checkout of the frozen candidate and recorded **`PASSED`** (`exitCode: 0`).
3. **Live V132-09 `quality_ai_slop` Reviewer (`b83f156e-390d-4857-b3c7-4f73c089154e`):**
   - Model/pool: `engineering/auto` routed to `worker=b0-live-strata-deep-worker` (`pool=deep`, `context_limit=65536`, `output_allowance=8192`).
   - Produced 3 grounded findings (`slop-001`, `slop-002`, `slop-003`) with line references and explicit limitations (including noting that the unit verifier record had `relationshipToFrozenCandidate=not_established`).
   - **Fail-Closed Rejection (`MALFORMED`):** `quality review result rejected: quality reviewer report claims completion without matching frozen revisions and context`.
   - Integration was blocked (`integrations: 0`, `status: BLOCKED`, stop-only decision `implement#1`, zero silent replay, `pendingInferenceCalls: []`, `inferenceOutcomeUnknowns: 0`).

## 3. Accounting & Request-Correlated Trace

- **Operation Exit Code:** `2` (`BLOCKED`)
- **Operation Totals:** `9` operation-level requests (`217,675` estimated tokens, `0` reported tokens, `0` unknown outcomes, `0` pending calls, `0` integrations)
- **Observed Opaque Request IDs (15 unique across implementer + reviewer):**
  - `0efa466a-94a2-4bdd-b1d9-5945b63e4351`, `0f747fe5-bf0c-4a3d-aa16-a6d6dea22099`, `1d1e6f7f-7d2c-4ba7-b528-358949626e55`, `1f301833-6ee9-4c98-833f-b44dd888d12a`, `2b5b4876-4d55-47d3-b52a-233547e5d5e9`, `51eece19-8d88-4c41-9d7a-151f849d4988`, `5a48a3e2-05a5-45fa-989e-59f1b7d9ccc9`, `736eed49-3a0f-49fa-b660-521eefa8f089`, `8599f3b0-d319-4d3f-ab5d-5e6b44093fa6`, `b86c9e63-d09a-4b32-9816-9d30c7b4d684`, `bea8c860-be62-426b-b8b6-734ae801739f`, `c508c762-a303-4021-9b46-767933887d75`, `d19b1f8a-409a-42d7-9576-edd744ccf928`, `e2c59f0f-11af-481c-ad5b-af90e4836d43`, `f4c63599-f74a-4569-a723-b3cc36c1a379`.

## 4. Product Findings Confirmed Live

1. **Confirmed working end-to-end:** Single-CLI `nexus operation run --authoritative-verifier ...` now admits the frozen-candidate `nexus-operator-verifier`, runs it (`PASSED`), dispatches V132-09's live `quality_ai_slop` reviewer, and fails closed (`BLOCKED`, zero integration, stop-only decision) when a reviewer's JSON omits/mismatches frozen-revision/context binding fields.
2. **Confirmed live blocker keeping V132-05 & V132-09 open:** The live local `quality_ai_slop` reviewer (`engineering/auto` / `b0-live-strata-deep-worker`) emitted valid findings but failed to match the required frozen-revision/context fields in its JSON output, settling `MALFORMED` before `quality_security` and `quality_code` could run. In addition, the reviewer noted `relationshipToFrozenCandidate=not_established` on the unit verifier record. Both remain genuine product defects for follow-up remediation; the gate was NOT weakened.
