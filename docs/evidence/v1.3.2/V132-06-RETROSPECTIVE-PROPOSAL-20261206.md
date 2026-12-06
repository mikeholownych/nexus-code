# V132-06 Evidence-Driven Retrospective Proposal (`V132-06-RETRO-20261206`)

- **Proposal ID:** `V132-06-RETRO-20261206`
- **Record Type:** CERI `RemediationProposal` + `InvestigationFinding` (`cli/src/ceri/contracts.ts`, `cli/src/ceri/remediation.ts`) — reuses existing CERI/HIR governance; zero new retrospective engine introduced.
- **Author Agent:** `Antigravity`
- **Approval Status:** `PENDING_REVIEW` (verified via `RemediationProposalManager.createProposal()`; self-approval refused by `SelfApprovalForbiddenError`).
- **Source Run Evidence:** [`LOCAL-PROVIDER-QUALIFICATION-E2E-20261206.md`](./LOCAL-PROVIDER-QUALIFICATION-E2E-20261206.md) (baseline `716a9385558d905a66eec46c542b31bdc437f91e`).
- **Governance Boundary:** This proposal artifact does not alter runtime policy, does not auto-modify tests on the release branch, and cannot approve itself. Adoption requires owner review, normal PR/CI gates, and independent checks.

## 1. Linked Investigation Findings & Proposed Regressions

| Proposal Item | Source Run ID | Epistemological Type | Classified Failure / Recovery | Proposed Regression Case (`cli/test/operation_cli_policy.test.ts`) | Candidate Files |
|---|---|---|---|---|---|
| `RETRO-01` | `v132-05-local-qual-20261206` (Attempt 1) | `CONFIRMED_FINDING` | `operation run`, `resume`, `decide`, and `waive-verification` dropped top-level global CLI options (`--yes`, `--mode auto`, `--sandbox auto`, `--read-only`, `--authoritative-verifier`, `--deliverable-file`), causing headless `implement` writes to be rejected in default `review` mode. | `CLI operation run honors top-level --yes, --mode auto, and --authoritative-verifier` | `cli/src/operation_cli.ts` (`resolveOperationOptions`) |
| `RETRO-02` | `v132-05-local-qual-20261206-b` (Attempt 2) | `CONFIRMED_FINDING` | `RustCoreBridge` `run_tests` ignored `config.authoritativeVerifierCommand` and ran `discoverVerifier()` (`make test`, unrelated TS suite) instead of the operator's pinned verifier. | `RustCoreBridge run_tests executes configured authoritative verifier when unfiltered` | `cli/src/tools.ts`, `cli/src/agent.ts` (`setAuthoritativeVerifierCommand`) |
| `RETRO-03` | `v132-05-local-qual-20261206-c` (Attempt 3) | `CONFIRMED_FINDING` | Explicit single-file Python verifiers (`python3 -m unittest <file.py>`) failed `snapshotVerifierDefinition()` on `nexus-code` due to command-shape rejection and unrelated depth-7 archived evidence files, while `pythonTestReferencesFile()` did not recognize top-level `importlib.util.spec_from_file_location(..., Path(__file__).with_name("<literal.py>"))`. | `explicit single-file Python verifier binds test, fixtures, and import guards despite deep archived test files` | `cli/src/core/independent_check.ts`, `cli/src/tester.ts`, `cli/src/core/run_turn.ts`, `cli/src/core/completion_oracle.ts`, `cli/src/core/spine_handlers.ts` |

### Open Non-Adopted Findings (Explicitly Retained as `OBSERVATION` / Deferred)
- **`OBS-01` (Attempt 2 & Attempt 6 — `v132-05-local-qual-20261206-b`, `-f`):** A model-declared `kind: "constraint"` requirement (`M1`) cannot be self-verified and blocks `task_completed` in a headless `operation` unit where interactive `/requirements accept` is unavailable. Retained as an open product observation for owner design review; no runtime weakening of operator-acceptance gating is proposed here.
- **`OBS-02` (Attempt 4 — `v132-05-local-qual-20261206-d`):** Intentional fail-closed behavior (`cli/src/agent.ts:1156-1168`): pausing mid-unit inside a mutating unit invalidates disk-saved baselines across process restart. Confirmed working as designed; inter-unit or read-only-unit boundaries preserve verification integrity (demonstrated in Attempt 7 `v132-05-local-qual-20261206-g`).
- **`OBS-03` (Diagnostic probe on `cli/` `npm test`):** Whole-workspace `npm test` snapshotting on `nexus-code/cli/` remains blocked because `cli/src/agent.ts` (`316,416` bytes) exceeds `MAX_TEST_BYTES` (`262,144` bytes). Deferred for separate architectural review; `MAX_TEST_BYTES` was not weakened.

## 2. Baseline vs. Candidate Regression Comparison

**Exact comparison command (isolated throwaway `HOME`, disposable clone of baseline `716a9385558d905a66eec46c542b31bdc437f91e` with proposed test file applied, vs. candidate worktree `/home/mike/nexus-wt/v132-durable-execution`):**

```bash
# Baseline (716a9385558d905a66eec46c542b31bdc437f91e + proposed regression test file)
HOME=$(mktemp -d) node --import tsx --test test/operation_cli_policy.test.ts

# Candidate (/home/mike/nexus-wt/v132-durable-execution/cli)
HOME=$(mktemp -d) node --import tsx --test test/operation_cli_policy.test.ts
```

| Regression Case | Baseline (`716a93855`) | Candidate (`v132-durable-execution`) |
|---|---|---|
| `RETRO-01`: `CLI operation run honors top-level --yes, --mode auto, and --authoritative-verifier` | **FAIL** (`ENOENT: written.txt`, top-level `--yes`/`--mode auto` dropped) | **PASS** (5,520 ms) |
| `RETRO-02`: `RustCoreBridge run_tests executes configured authoritative verifier when unfiltered` | **FAIL** (`TypeError: bridge.setAuthoritativeVerifierCommand is not a function`) | **PASS** (149 ms) |
| `RETRO-03`: `explicit single-file Python verifier binds test, fixtures, and import guards despite deep archived test files` | **FAIL** (`AssertionError: explicit Python unittest file should bind`, `actual: null`) | **PASS** (30 ms) |
| Full `test/operation_cli_policy.test.ts` total | **3 pass / 4 fail** (exit 1; note: pre-existing `tool cap at dispatch` test also failed in the unbuilt baseline clone due to absent `core/target/release/harness-core`) | **7 pass / 0 fail** on Node `v24.11.1` and **7 pass / 0 fail** on Node `v22.22.2` (exit 0) |
| Post-remediation live validation (`v132-05-local-qual-20261206-g`) | N/A (`NOT_ESTABLISHED` on Attempts 1–3) | **1 passing local-provider E2E cell (`COMPLETE`, exit 0)** |

## 3. Governance & Rollback
- **Self-approval check:** Verified `RemediationProposalManager.createProposal(...)` sets `approvalStatus: "PENDING_REVIEW"` and `RemediationProposalManager.reviewProposal(proposal, "Antigravity", "APPROVED", ...)` throws `SelfApprovalForbiddenError`.
- **Adoption path:** Normal human/owner review, release-branch PR, and required CI checks (`test-matrix (22)`, `test-matrix (24)`, `linux-x86_64`).
- **Rollback:** Revert this proposal file (`docs/evidence/v1.3.2/V132-06-RETROSPECTIVE-PROPOSAL-20261206.md`) and/or candidate code hunks independently; preserve underlying run evidence (`docs/evidence/v1.3.2/LOCAL-PROVIDER-QUALIFICATION-E2E-20261206.md`) unaltered.
