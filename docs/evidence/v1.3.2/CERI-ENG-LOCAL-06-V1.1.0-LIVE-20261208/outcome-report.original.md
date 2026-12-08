# Engineering Outcome Evaluation Report
- **Summary ID:** `ENG-OUTCOME-1796764474654`
- **Generated At:** 2026-12-08T21:14:34.654Z
- **Evaluation Version:** `1.3.2-outcome-v1`
- **Population:** 1 synthetic representative v1.3.2 engineering tasks (repo 4f1f55b1cd5a, dirty=false)
- **Passed with Evidence:** **0/1** total runs (**0/1** executed runs)

## 1. Complete Failure Accounting
| Outcome Class | Count |
|---|---|
| `PASSED_WITH_EVIDENCE` | 0 |
| `FAILED_WITH_EVIDENCE` | 1 |
| `PARTIAL_OR_BLOCKED` | 0 |
| `NOT_RUN` | 0 |
| `INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE` | 0 |

## 2. Per-Run Outcomes & Provenance
| Run ID | Task ID | Category | Mode | Provider / Model | Verdict | Duration (ms) | Post-Run Diff SHA-256 |
|---|---|---|---|---|---|---:|---|
| `run-eng-local-06-1796764089687-3fefe4` | `eng-local-06` | `local_endpoint_limits` | `live_local_provider` | `nexus-local-gateway` / `engineering/auto` | **FAILED_WITH_EVIDENCE** | 384850 | `e3b0c44298fc` |

## 3. Non-Passing Runs (Explicitly Retained)
- **`run-eng-local-06-1796764089687-3fefe4` (`eng-local-06`) — `FAILED_WITH_EVIDENCE`**: Regression detected in existing behavior or tests; Required criterion 'AC-2' failed (Live local-provider operation ceri-eng06-f748b71e status=BLOCKED cliExit=2 verifyExit=1 integrations=0 reviews=3/3.); Changes failed objective correctness verification; Changes were not relevant to the requested task; Changes were not reviewable

## 4. Known Limitations & Governance Boundaries
- Deterministic runs validate Nexus v1.3.2 task contract, context discovery, concurrency/diff provenance, schema sanitization, and read-only review parsing.
- Task eng-local-06 remains NOT_RUN without a live local provider; deterministic or mocked runs never establish V132-05.
- V132-09 3-reviewer runtime merge gate remains open; independentReview is reported as unavailable_v132_09_open rather than passed.
- Retrospectives are non-mutating proposals (PENDING_REVIEW) requiring independent review and fresh post-fix verification.
