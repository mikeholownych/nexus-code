# V132 Engineering Outcome Evaluation & Controlled Retrospective Evidence (`2026-12-07`)

- **Worktree:** `/home/mike/nexus-wt/v132-outcome-eval` (branch `v1/v132-outcome-eval`, branched from `origin/release/v1.3.2` at `93c0ec862d19`)
- **Evaluation Version:** `1.3.2-outcome-v1`
- **Runtime:** Node `v24.11.1`, Linux `x86_64`, isolated `HOME=$(mktemp -d)`
- **Provider / Endpoint Class:** `nexus-local-deterministic-harness` / `local_deterministic` (`deterministic-verifier-only`)
- **Governance & Release Gate Note:** Deterministic suite verification does **not** establish `V132-05` live local-provider qualification, does **not** close `V132-09`'s 3-reviewer runtime merge gate, does **not** auto-approve `V132-06` (`PENDING_REVIEW`), and does **not** mark `F-01`..`F-08` resolved on its own.

## 1. Representative 7-Task Suite Run Results

**Command:**
```bash
cd /home/mike/nexus-wt/v132-outcome-eval/cli && \
  HOME=$(mktemp -d) node --import tsx scripts/run_engineering_outcome_eval.ts \
  --out-dir /tmp/nexus-v132-outcome-eval-candidate
```

**Summary (`ENG-OUTCOME-1796619025553`, exit 0):**
- **Passed with Evidence:** **6/7** total runs (**6/6** executed runs)
- **Failed with Evidence:** **0**
- **Partial or Blocked:** **0**
- **Not Run:** **1** (`eng-local-06`, live local-provider execution not invoked in deterministic suite run)
- **Inconclusive or Evidence Unavailable:** **0**
- **Confidence Interval:** Omitted (`Deterministic or non-live run(s); confidence interval not applicable`).

| Run ID | Task ID | Category | Verdict | Duration (ms) | Post-Run Diff SHA-256 |
|---|---|---|---|---:|---|
| `run-eng-bugfix-01-1796619021202-545257` | `eng-bugfix-01` | `bug_fix_failing_test` | `PASSED_WITH_EVIDENCE` | 1040 | `72300b121cd2` |
| `run-eng-feature-02-1796619022312-d48165` | `eng-feature-02` | `scoped_feature_acceptance` | `PASSED_WITH_EVIDENCE` | 429 | `17256d58425c` |
| `run-eng-compat-03-1796619022789-566c2c` | `eng-compat-03` | `compat_change_callers` | `PASSED_WITH_EVIDENCE` | 376 | `62ac65f1c9ff` |
| `run-eng-recovery-04-1796619023207-9e904c` | `eng-recovery-04` | `interruption_recovery` | `PASSED_WITH_EVIDENCE` | 801 | `46e0dffb5292` |
| `run-eng-collab-05-1796619024047-363d1d` | `eng-collab-05` | `concurrent_external_edits` | `PASSED_WITH_EVIDENCE` | 381 | `1593fd7f4528` |
| `run-eng-local-06-1796619024466-8771f3` | `eng-local-06` | `local_endpoint_limits` | `NOT_RUN` | 2 | `fcab86fd7987` |
| `run-eng-review-07-1796619024503-856070` | `eng-review-07` | `readonly_review_accuracy` | `PASSED_WITH_EVIDENCE` | 993 | `01ba4719c80b` |

### Retained Initial Failure Observation (Before Fixing `eng-review-07` Fixture Schema)
- An earlier run (`ENG-OUTCOME-1796618929107`, exit 1) produced **5/7** total (**5/6** executed), **1 `FAILED_WITH_EVIDENCE`** (`eng-review-07`, `run-eng-review-07-1796618927982-50ebcd`), and **1 `NOT_RUN`** (`eng-local-06`), automatically generating **1 controlled retrospective**. The failure confirmed that `parseEngineeringReviewOutput()` strictly rejects missing `violatedRequirementOrRisk`/`rationale`/`evidence[]`/`areasReviewed` fields rather than accepting loose JSON. After aligning the synthetic reviewer fixture payload in `cli/src/ceri/representative_suite.ts`, `eng-review-07` passed `AC-1` and `AC-2`.

## 2. Deterministic Build, Complexity & Regression Checks

- `npm --prefix cli run build` (`tsc && tsc -p tsconfig.lib.json && copy_data && write_build_info`): **PASS** (exit 0).
- `cd cli && node --import tsx scripts/check_critical_complexity.ts`: **PASS** (exit 0).
- `cd cli && HOME=$(mktemp -d) node --import tsx --test test/engineering_outcome_eval.test.ts`: **PASS — 4/4** (0 fail).
- `cd cli && HOME=$(mktemp -d) node --import tsx --test test/engineering_outcome_eval.test.ts test/ceri_contracts.test.ts test/ceri_investigation.test.ts test/ceri_remediation.test.ts test/ceri_evidence_store.test.ts test/ceri_evidence_integrity.test.ts test/verified_task_completion.test.ts test/context_discovery.test.ts test/session_diff_review.test.ts test/independent_engineering_review.test.ts`: **PASS — 54/54** (0 fail).
- `cd cli && HOME=$(mktemp -d) NEXUS_CORE_BIN=/home/mike/nexus-wt/v132-release-goal/core/target/release/harness-core node --import tsx --test test/tool_maturity_remediation.test.ts`: **PASS — 13/13** (0 fail; initial run without `NEXUS_CORE_BIN` failed 4/13 due to unbuilt Rust core in fresh worktree; combined 11-file cross-slice total: **67/67 PASS**).
