# V132-05 Live Local-Provider 3-Reviewer Qualification Record (2026-12-07, Attempts 13–15)

**Overall V132-05 Classification:** **`NOT_ESTABLISHED` for `origin/release/v1.3.2` at `b9fc813bdd342c3562bac8cf6bca52de16e05aeb`.** Attempt 15 is one observed complete live 3-reviewer cell on the older candidate `4e87733160a748438eb349084fda1ccd65cc42fd`; it does not qualify the current release head. Its raw persisted policy also differs from the limits described in the attempt narrative, and its retained record does not establish a controlled restart/resume on the current candidate. The earlier passing cells remain useful historical evidence, not current release qualification.

## Shared Execution Environment & Isolation
- **Endpoint / Model:** Local appliance endpoint `https://10.0.8.5:8443/v1`, `engineering/auto` (`context_limit=65536`, `output_allowance=8192`), custom CA verified via `nexus doctor --deep --read-only --json` (`20–21 pass, 3–4 warn, 0 fail, 14 skip`).
- **Isolation:** Fresh disposable Git clone per attempt; isolated `HOME`, `XDG_CONFIG_HOME`, `NEXUS_STATE_DIR` (`mode 0700` across parent and `.config/nexus`) with only `~/.config/nexus/config.env` and custom CA symlinked (zero credentials read or printed); `GATEWAY` claim acquired atomically before each attempt and released immediately on exit.
- **Root-Cause Fixes Included:**
  - `a9f5877d3`: Host-side unit-verifier binding (`UnitVerificationReceipt.frozenCandidateRelationship`: `"bound" | "stale_mismatch" | "not_established"`, rejecting stale mismatches before review/integration) and role-specific JSON schema + bounded-read context-retention guardrails in `buildQualityReviewPrompt()` (without altering owner-approved V1 prompt markdown files).
  - `746ec2249`: Full outcome execution identity comparison in CERI engineering outcome evaluation.
  - `4e8773316`: Bound verifier receipts to frozen Git trees (included in Attempt 15).

## Attempt 13 (`v132-05-qual-20261207-attempt13` on `746ec2249`, `15:57:19Z–16:14:04Z`, duration `16m45s`)
- **Task & Pinned Operator Verifier:** Harden `api()` JSON parsing in `scripts/configure-github-community.py` to catch `json.JSONDecodeError` and raise `RuntimeError(f"{method} {endpoint} returned invalid JSON") from None` without leaking raw stdout; pinned `--authoritative-verifier "python3 -m unittest scripts/test-configure-github-community.py"` (`7/7 OK` at baseline; test file unmodified); budgets `40` calls / `1,200,000` est. tokens / `15m` / `25` tool calls/unit.
- **Result:** `BLOCKED` (`OP_EXIT=2`, `schemaVersion: 25`, `pendingInferenceCalls: []`, `inferenceOutcomeUnknowns: 0`, `integrations: 0`) — **Fail-Closed Finding Gate Verified Live**.
- **Observed evidence:**
  - Frozen candidate `change-bcbdc4d2e551b9e7615ff5f0225396b4135980511dc514696dc660b2b9aea068` (`candidateRevision: ab338e96b8140cef9bddbb6b5fc5672de9b7b787`, `headTree: 4f382c531d8ace1efc8b078c9ec57619252a0b95`).
  - Host-bound unit verifier: `status: "PASSED"`, `hasExecutedTests: true`, `isDeliverableBound: true`, `frozenCandidateRelationship: "bound"` (`candidateId: 05339e9bcd0cf2899e9d31d512ef527f1277c44e103800abcacaa06af9064f64`).
  - Frozen-candidate pre-merge check: `nexus-operator-verifier` (`41855bdf-01e9-4a44-8fb6-4f0d007967ca`) **`PASSED`** (`exitCode: 0`).
  - All three live local reviewers settled **`SUBMITTED` (`COMPLETE`)**:
    - `ai_slop` (`9431fb30-f3c2-4a51-8f4d-0099d451d398`, invocation `4d0c2d28-376f-4e64-bde8-810b5489d700`): **`SUBMITTED`**, 1 low-severity finding (`slop-001`: `"New invalid-JSON branch has no executable coverage"`, noting the test file was frozen by task rules).
    - `security` (`39569d95-e0ec-4a72-a379-d13c814a03da`, invocation `89cfc793-1051-4bae-9091-34c1c7eec510`): **`SUBMITTED`**, 0 findings.
    - `code` (`2fef222e-a315-451f-b015-ce8d8ed031a6`, invocation `c9eae0e9-cb7a-46d2-a0f8-9577b1fd78b8`): **`SUBMITTED`**, 0 findings.
  - Quality gate blocked integration (`FINDING_UNDISPOSITIONED: Finding 'slop-001' has no closing disposition`), and `operation quality disposition` enforced its interactive-TTY/trusted-workspace control (`cli/src/operation_cli.ts:827-830`), so no automated disposition or bypass was attempted.

## Attempt 14 (`v132-05-qual-20261207-attempt14` on `746ec2249`, `16:18:45Z–16:34:41Z`, duration `15m56s`)
- **Task & Pinned Operator Verifier:** Extract the test-covered paginated label fetch/validation loop in `scripts/configure-github-community.py` into `fetch_existing_labels(prefix)` and hoist `from urllib.parse import quote` to module top-level imports; pinned `--authoritative-verifier "python3 -m unittest scripts/test-configure-github-community.py"` (`7/7 OK` at baseline; test file unmodified); budgets `40` calls / `1,200,000` est. tokens / `15m` / `25` tool calls/unit.
- **Result:** `PAUSED` (`OP_EXIT=2`, `schemaVersion: 25`, `pendingInferenceCalls: []`, `inferenceOutcomeUnknowns: 0`, `integrations: 0`).
- **Observed evidence:**
  - Frozen candidate `change-482e5d508c5391270c5e02959fd2e39a7fe20f67fc73520d4bd4cc12ae871714` (`candidateRevision: a7b8ce2de83933dafb4a6a375f7a7f288a84d24d`, `headTree: 697700ddb69791b6a96e57af2e08b742b36e0799`).
  - `nexus-operator-verifier` (`60309a9d-afe7-46cb-ae3f-5ed71ed69fcd`) **`PASSED`** (`exitCode: 0`).
  - `ai_slop` (`5f04af42-4c90-4b53-977c-33097dc93728`): **`SUBMITTED` (`COMPLETE`)**, 0 findings.
  - `security` (`d17a66e5-de1b-41aa-bba3-2f7a02117694`): **`SUBMITTED` (`COMPLETE`)**, 0 findings.
  - `code` (`5832b88f-1d52-4c7c-8571-430591a0a564`): **`UNAVAILABLE`** (`operation inference submission budget exhausted (40/40)`). Integration worktree remained cleanly at base commit (`7/7 OK`).

## Attempt 15 (`v132-05-qual-20261207-attempt15` on `4e8773316`, `16:35:17Z–16:58:14Z`, duration `22m57s`) — **OBSERVED PASSING LIVE 3-REVIEWER CELL ON AN OLDER CANDIDATE**
- **Task & Pinned Operator Verifier:** Same test-covered refactoring task as Attempt 14 on candidate `4e87733160a748438eb349084fda1ccd65cc42fd`; pinned `--authoritative-verifier "python3 -m unittest scripts/test-configure-github-community.py"` (`7/7 OK` in `0.021s` at baseline; test file unmodified). The attempt narrative specified 60 calls / 1,800,000 estimated tokens / 25 minutes / 25 tool calls per unit and reported pre-flight `doctor` results of `21 pass, 3 warn, 0 fail, 14 skip`; the persisted policy and raw doctor evidence do not support all of those claims, as detailed below.
- **Result:** **`COMPLETE`** (`OP_EXIT=0`, `schemaVersion: 25`, `pendingInferenceCalls: []`, `inferenceOutcomeUnknowns: 0`, `integrations: 1`).
- **Observed evidence:**
  - Frozen candidate `change-52ae959ccf2214f88d5040302062eb8075329fe072fd156f94ce1e7ce5717e01` (`candidateRevision: 8641ea6a930307f1658d55eb5a08fee5bd871570`, `headTree: 0b89be0ad6ee04101dbe3f081488d193b4d69cce`, `bindingSha256: 9e26a766fa75556efd4c7d91b7a4d10fa28773a22496cf3ebd59158f5823c431`).
  - Host-bound unit verifier: `status: "PASSED"`, `hasExecutedTests: true`, `isDeliverableBound: true`, `frozenCandidateRelationship: "bound"` (`candidateId: 2a080ad7b4f82b5e2a40eb27d7658b7ad5871946554f5837765f3df6746c8885`).
  - Frozen-candidate pre-merge check: `nexus-operator-verifier` (`6207e243-8457-46c3-9038-cdf38ff39ed3`) **`PASSED`** (`exitCode: 0`).
  - All three live local V132-09 reviewers settled **`SUBMITTED` (`COMPLETE`)** with **0 findings** and distinct invocation IDs:
    - `ai_slop` (`43fc6c0c-de6e-417d-8393-4593275393f8`, invocation `249c7a01-d9e9-4a61-badd-596e6514e6fb`): **`SUBMITTED`**, 0 findings.
    - `security` (`ba03f709-5216-4f41-9881-da92f130e005`, invocation `65054a5e-9761-449b-81d7-14a924307193`): **`SUBMITTED`**, 0 findings.
    - `code` (`90e00247-9cd1-4517-85b6-01f5806c7607`, invocation `748b8a07-86b5-4597-8994-3e5a8af45363`): **`SUBMITTED`**, 0 findings.
  - Integration receipt (`sequence: 1`, `integratedCommit: 89fcb090622bc6c38c00873f6827210ceb664465`, `verification: "PASSED"`, `bwrap` sandbox check `PASSED` — `Ran 7 tests in 0.027s OK` + typed check `nexus-operator-verifier` `PASSED` in `0.026s`).
  - **Independent post-run verification outside the model:**
    - `git diff --stat 4e8773316..89fcb0906`: 1 file changed (`scripts/configure-github-community.py`, `+23/-15`), SHA-256 `68918fc058111b921bb3aa0173c0eca8029cb9537e4c59e8a020c0945a8f3c35` → `3ec0f2d1e2ab7e4396f4826ebbdf0f221ed9f7b39926b1b322b075db8ae761e8`.
    - `scripts/test-configure-github-community.py`: byte-for-byte unchanged (`0596810586b8102d0a49e6d4ce2dda3bd878ddfedb451e30ef45df76ae1e81de`).
    - Independent `python3 -m unittest scripts/test-configure-github-community.py`: **`Ran 7 tests in 0.034s OK`**.

### Attempt 15 qualification limits

- The sanitized [`Attempt 15 policy readback`](V132-05-ATTEMPT-15-POLICY-READBACK.json) preserves the relevant fields from the raw task record at `/tmp/nexus-v132-attempt15.YbN4cY/state/tasks/v132-05-qual-20261207-attempt15.json` (SHA-256 `37b7cb2f0ad0dacc74ed3d638d1ba5ffd744387bc251dd33ff30060bb2fece68`). Its `operation.policy` persisted `maxInferenceCalls: 60`, `maxTotalActiveMs: 259200000` (72 hours), and `maxRunsPerUnit: 25`. It did **not** persist `maxTotalTokens` or `maxToolInvocationsPerUnit`; `tokenReservations` was `0`. `maxRunsPerUnit` is not evidence that the stated per-unit tool-invocation cap was enforced.
- The retained raw evidence does not include the pre-flight `doctor` JSON/output claimed in the narrative. That reported summary is therefore not independently confirmed by this artifact.
- The candidate (`4e8773316`) predates the current release head (`b9fc813…`) and the later provider transport changes in PRs #1198 and #1202. The run is a genuine historical live pass, but it does not qualify the current candidate.
- The Attempt 15 record describes one uninterrupted run and does not establish a forced restart followed by explicit operator resume. This boundary remains unverified for this attempt.
- **Closure requirement:** run the bounded local-provider task on the exact release candidate, read back the effective persisted submission/token/active-time/tool limits before dispatch, retain raw pre-flight output, and demonstrate controlled restart plus explicit operator resume. Until that evidence exists, V132-05 remains `NOT_ESTABLISHED` on the release branch.
