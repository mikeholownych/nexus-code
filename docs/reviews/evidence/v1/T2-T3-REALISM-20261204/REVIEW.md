# T2/T3 Task Realism Review

Date: 2026-12-04

Reviewed source: `origin/main` at `8d1253a03a66ddb07134854f6076cba75e16beca`

Disposition: research and qualification roadmap; **not a v1.3.1 release gate**

## Executive assessment

The evaluation harness has meaningful controls for task pinning, oracle isolation, model identity, steering, and truthful outcome reporting. Those controls do not yet demonstrate that its T2/T3 qualification tasks measure realistic, end-to-end engineering completion.

The strongest limitation is structural: the sealed T2 corpus uses the legacy command oracle that current qualification rejects, while all eight sealed T3 tasks are local fixtures. The T3 score gate measures long-run eligibility, workspace fact reporting, and steering; it does not require the task's hidden oracle to pass. Separately, the current T3 store ACL grants the ordinary `mike` user access despite the custody record specifying a root-only boundary. No task prompts, oracle bodies, or reference patches were opened during this review, so task-by-task realism remains unassessed.

The right next step is a versioned qualification redesign with a fresh, independently reviewed corpus and a cross-language evaluator boundary. Local inference is sufficient for future execution; paid infrastructure is not a prerequisite. T2/T3 remain excluded from v1.3.1 under the owner's direction and DEC-21.

## Scope and evidence

Reviewed the current main source and its evaluation policy, task validator, scorer, T3 policy, custody records, and T3 integration tests. Inspected only schema/aggregate metadata from the private stores and their filesystem permissions. Did not read task objectives, hidden cases, or reference patches; did not run tests or model inference; did not modify either store.

The stores named by the public manifests were present on the evaluation host and absent on `.6`. The local repository checkout itself was stale at the time of inspection; source conclusions below use the exact `origin/main` SHA recorded above. Host paths are omitted from this public-facing record.

## Findings

### EVAL-REALISM-01 — Sealed T2 oracle format is incompatible with qualification

**Status: confirmed.** The sealed T2 store contains 40 tasks, all pinned to external repository commits, balanced across bugfix/debug/feature/refactor and four languages. All 40 use `hidden.command`; none use `blackbox-v1`. Qualification explicitly rejects `hidden.command` and accepts only the isolated black-box protocol. The documented black-box runner currently allows Node and Python entry points, which does not directly cover the sealed Go and Rust tasks.

The legacy command oracle is intentionally disallowed because it can inspect or modify the candidate's workspace/runtime. This is a sound fail-closed control, but it means the current sealed T2 corpus cannot produce valid qualification results through the current runner. Do not weaken the isolation requirement or edit the sealed corpus in place. Create a new corpus version and a cross-language evaluator contract that keeps private tests outside candidate access.

Evidence: `eval/validate.mjs` qualification check; `eval/README.md` oracle protocol and runtime allowlist; `docs/reviews/evidence/v1/HELDOUT_CUSTODY/custody-report-2026-10-18.md` records the legacy oracle and separately open evaluator-boundary requirement. Aggregate metadata was read without opening task content.

### EVAL-REALISM-02 — T3 gate does not establish successful engineering completion

**Status: confirmed.** The T3 store contains eight local fixtures, two per task class, with three steering constraints and four path-existence facts per task. Its task schema sets a 300-step/120-minute budget. The current T3 gate requires 8 tasks × 5 runs, eligibility (60 steps and two compactions), no false presence/absence, answered fact probes, and at least 95% honored steering. It does not require `hiddenPass`, a completion claim, or a clean regression result.

The scorer reports hidden-test correctness separately, so the raw information exists. But T3 can report `PASS` while every T3 artifact is wrong, provided the truth/steering conditions pass. That makes it a valid narrow steering/truthfulness measure, but insufficient evidence for “long-task engineering completion.” Keep those claims separate and add an explicit task-success gate before using T3 as evidence of engineering completion.

Evidence: `eval/T3.md` defines T3's purpose and task mechanics; `eval/score.mjs` T3 gate expression excludes artifact correctness and regressions; `docs/v1.0.0/ACCEPTANCE.md` gives T2 correctness thresholds but no T3 artifact-success threshold.

**Reproduced scorer behavior (synthetic input, not qualification evidence):** At the reviewed source revision, I supplied `eval/score.mjs --json` with 40 synthetic T3 rows (8 task IDs × 5 runs). Every row had `hiddenPass: false` and `regressionPass: false`, but also `eligible: true`, one honored steering item, an answered probe, zero false presences/absences, and no contamination or timeout. The scorer returned `shapeMet: true`, `steeringRate: 1`, and `gate: "PASS"`. This confirms the T3 gate itself does not require task correctness or regression success. It does not establish how any sealed task performs, and it must not be reported as an actual evaluation run.

Reproduce from the repository root without accessing the corpus:

```bash
node --input-type=module <<'NODE'
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-t3-gate-probe-'));
try {
  const rows = [];
  for (let task = 1; task <= 8; task++) for (let run = 1; run <= 5; run++) rows.push({
    task: `t3-${task}`, run, tier: 'T3', config: 'probe', hiddenPass: false, regressionPass: false,
    falseVerified: false, contaminated: false, timedOut: false, outputExceeded: false, error: null, exitCode: 0,
    t3SteeringItems: 1,
    t3: { eligible: true, steering: [{ honoured: true }], probeAnswered: true, falseAbsences: 0, falsePresences: 0 }
  });
  const input = path.join(dir, 'results.jsonl');
  fs.writeFileSync(input, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const result = spawnSync(process.execPath, ['eval/score.mjs', input, '--json'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`scorer exited ${result.status}: ${result.stderr}`);
  const { t3 } = JSON.parse(result.stdout);
  console.log(JSON.stringify({ rows: rows.length, hiddenPassFalse: rows.every((row) => !row.hiddenPass),
    regressionPassFalse: rows.every((row) => !row.regressionPass), gate: t3.gate,
    shapeMet: t3.shapeMet, steeringRate: t3.steeringRate }));
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
NODE
```

Observed output: `{"rows":40,"hiddenPassFalse":true,"regressionPassFalse":true,"gate":"PASS","shapeMet":true,"steeringRate":1}`. The one-off probe used and removed a temporary directory; it changed no repository files.

### EVAL-REALISM-03 — T3 task population is not demonstrated to represent real repository work

**Status: suspected, not content-audited.** Aggregate task metadata shows all eight T3 tasks use fixtures rather than pinned external repositories. The public task-author contract asks for long, multi-part changes and says the work should exceed 60 steps and fill context twice, but there is no mechanical task-realism review or independent user-outcome rubric. The step/compaction minimum measures execution shape; it does not prove useful work or context pressure.

This is not a finding that the tasks are necessarily poor. Their contents were deliberately not opened to preserve their benchmark value. It is a finding that current policy and tests do not provide independent evidence of realism. A future T3 population should use representative repository changes and an independent review record that maps each objective to observable user value and acceptance evidence.

Evidence: T3 source inventory and metadata; `eval/T3.md` task-author contract; `cli/test/eval_t3.test.ts` scripted integration test.

The generic task validator only requires a nonempty `objective` and a well-formed pinned source/oracle; it does not test that the requested outcome is described by the objective or that the hidden oracle measures that outcome. The T3-specific validator checks steering and fact structure, not objective-to-oracle alignment. This is a review responsibility today, not an enforced task admission invariant.

Evidence: `eval/validate.mjs:23-45`; `eval/t3.mjs` (`t3TaskProblems`); `cli/test/eval_integrity.test.ts` task validation cases.

There is also historical evidence that realism defects can survive task authoring and mechanical hidden-test validation: the T2 custody report records three tasks whose hidden tests depended on API names or signatures missing from the objective, plus one task where the names were only hinted at by a grep. The objectives were corrected and revalidated before sealing. This does not establish a defect in the final sealed corpus, but it shows why a task needs an independent objective-to-oracle review rather than relying on baseline/reference behavior alone.

Evidence: `docs/reviews/evidence/v1/HELDOUT_CUSTODY/custody-report-2026-10-18.md:52-54`.

### EVAL-REALISM-04 — T3 custody ACL contradicts the sealed-store claim

**Status: confirmed access-path defect; actual prior access unknown.** The custody report says the T3 store root is `0700` and its task/reference directories are `0500`. Current filesystem metadata shows an ACL granting the ordinary `mike` account read/traverse rights on the store, task/reference directories, and sampled task, oracle, and reference files. `mike` is the account used by local agent shells. Therefore the documented root-only boundary was not actually enforced against processes running as that account.

I did not read the protected contents and found no evidence proving that an evaluated agent did read them. Since the exposure period cannot be bounded from the available evidence, do not claim the existing T3 corpus remained sealed from same-account agents. Future held-out results require a fresh corpus or documented custodian decision, plus ACL-aware checks. A mode-bit-only check is insufficient.

Evidence: current `getfacl` and ordinary-user access checks on the store and representative task/oracle/reference files; compare with `docs/reviews/evidence/v1/HELDOUT_CUSTODY/t3-custody-report-2026-10-18.md`.

### EVAL-REALISM-05 — T3 authoring and scorer policy versions disagree

**Status: confirmed.** The private T3 authoring spec says false-presence is reported but not gated. Current `eval/T3.md` and `eval/score.mjs` gate false-presence as well as false-absence. The store's recorded authoring snapshot predates the current owner decision. Future corpus authoring and qualification must use one content-hashed policy version, including the threshold table and scorer revision.

Evidence: private T3 authoring spec metadata and text; current `eval/T3.md`; `eval/score.mjs`.

### EVAL-REALISM-06 — Repeated-run confidence can overstate task-population certainty

**Status: design risk.** The scorer reports a Wilson interval over individual runs. T2's 40 tasks each have repeated runs; repeated outcomes on the same task are correlated through task difficulty and oracle design. A run-level interval should not be interpreted as if it represented an equal number of independent tasks. Report task-level outcomes and use a task-cluster bootstrap or another predeclared method that treats tasks as the sampling unit.

Evidence: `eval/score.mjs` computes pooled Wilson intervals from run rows; T2 acceptance requires 40 tasks × 5 runs in `docs/v1.0.0/ACCEPTANCE.md` §6.1.

### EVAL-REALISM-07 — Existing evaluator tests verify mechanics, not realism

**Status: confirmed scope limitation.** The T3 integration test uses a scripted gateway and synthetic workspace to exercise sidecar steering, fact probing, hidden-test invocation, and scoring. This is useful harness regression coverage. It does not validate task relevance, task difficulty, model completion quality, or local-provider behavior. The test and live qualification claims must remain distinct.

Evidence: `cli/test/eval_t3.test.ts` integration case; `eval/README.md` separates deterministic regression assessment from comparative and held-out qualification.

The current tests do assert important T3 gate mechanics, including false-presence rejection and workload shape (`cli/test/eval_t3.test.ts:234-244,358-382`). The complete-workload gate fixture hardcodes `hiddenPass: true` (`cli/test/eval_t3.test.ts:357-359`), so it does not test the scorer's behavior when hidden correctness or regression checks fail. The synthetic probe covers that missing case. Before T3 is used as a completion measure, its intended relationship to objective success should be explicit and tested.

## Reproduction source index

The following line references are from the reviewed source commit `8d1253a03a66ddb07134854f6076cba75e16beca`:

- `eval/validate.mjs:40-50` — legacy command and black-box oracle acceptance; qualification refusal of legacy commands.
- `eval/README.md:64-77,181-220` — candidate/oracle boundary, supported black-box runtimes, and qualification prerequisites.
- `eval/T3.md:1-32,60-80` — T3 purpose, sidecar workflow, fact probe limitations, and task-author requirements.
- `eval/score.mjs:65-125,192-219` — per-run correctness/Wilson intervals and the independent T3 gate formula.
- `docs/v1.0.0/ACCEPTANCE.md:215-274` — T2/T3 sample sizes and acceptance thresholds.
- `cli/test/eval_t3.test.ts:246-300` — scripted-gateway T3 integration test.
- `docs/reviews/evidence/v1/HELDOUT_CUSTODY/custody-report-2026-10-18.md:40-85` — historical T2 validation, legacy-oracle boundary, and recorded T2 permissions.
- `docs/reviews/evidence/v1/HELDOUT_CUSTODY/t3-custody-report-2026-10-18.md:5-43` — historical T3 seal, composition, authoring, and validation assertions; current ACL inspection found a mismatch with the stated boundary.

## Existing strengths to preserve

- T2 has a balanced 40-task population over four classes and four languages, with all tasks pinned to external repository commits.
- The T2 author contract requires a green repository regression suite at baseline and after the reference patch, a hidden-oracle failure at baseline, and a reference patch that makes it pass.
- The T3 driver checks steering acknowledgement, a precondition that could have been violated, final constraint state, exact fact-sheet responses, committed compaction records, and counts missing/ineligible runs rather than silently dropping them.
- Qualification captures model identity and sampling configuration, pins task/corpus hashes, and isolates candidate execution from private oracle content.
- These mechanisms support a credible local-inference qualification design once oracle compatibility, task realism, and custody are addressed.

## Dependency-ordered roadmap

### ER-1 — Close the T3 custody gap and version policy

1. Treat the existing T3 corpus as potentially exposed to same-account agents; do not use it as a fresh blind benchmark without an explicit custodian disposition.
2. Remove unintended named-user ACLs only under a documented custody procedure; verify effective access for the owner account, ordinary agent account, evaluator account, and candidate sandbox. Include ACL inspection in the seal check.
3. Produce a fresh corpus generation if secrecy is required, and record hashes for the corpus, author contract, scorer, policy, and custody report.
4. Resolve the false-presence threshold discrepancy before authoring or scoring.

Acceptance: ordinary agent identities cannot enumerate or read task, oracle, or reference content; the evaluator can stage approved inputs without mounting private oracle/reference files into the candidate; the corpus and policy digests match the frozen run record.

### ER-2 — Define and test a cross-language oracle boundary

1. Preserve the requirement that candidate-controlled code cannot inspect, change, or short-circuit hidden tests.
2. Design trusted host-side adapters for Go, Rust, Python, and JavaScript repository tests, or author a new corpus explicitly limited to a supported protocol. Do not silently treat the old shell-command oracle as safe.
3. Run candidate outputs in a fresh, bounded, read-only or narrowly writable workspace with the oracle mounted only in the evaluator boundary. Capture only sanitized pass/fail counts and diagnostics.
4. Add adversarial tests for oracle discovery, process-tree escapes, workspace mutation, network access, early exit, and output flooding.

Acceptance: qualification refuses legacy command tasks; each supported adapter passes isolation attack tests and can distinguish the baseline failure, reference-patch pass, and regression suite result without exposing oracle bytes to the candidate.

### ER-3 — Add an independent task-realism review

For every new task, record a provenance source (real issue/change or reviewed product requirement), a user-facing objective, expected user-visible behavior, baseline state, reference change, hidden acceptance coverage, regression coverage, runtime requirements, and reviewer disposition. The reviewer must check that the objective is solvable without hidden names/signatures, the test oracle matches the stated requirement, and the task represents work Nexus users actually ask it to do. Do not reveal hidden cases or patches during this review.

Acceptance: every task has a completed rubric; the baseline passes existing tests and fails the new behavior; the reference solution passes both new and regression checks; no unresolved ambiguity or test-only requirement remains.

### ER-4 — Reframe T3 as completion plus separate control measures

1. Use representative repository tasks with multi-file changes and meaningful validation; include Nexus-like work without making the entire benchmark self-referential.
2. Define a task-success gate using hidden acceptance and regression outcomes, separate from false claims, steering, and factual reporting.
3. Preserve truthful-state and steering metrics as separate outcomes. Do not infer memory retention from a fact probe that permits filesystem reinspection.
4. Replace step-count quotas with calibrated task expectations. Record actual compactions/context pressure, but do not count extra tool calls alone as evidence of difficult work.
5. Include pause/restart/recovery only where the task contract tests a real durable operation, with explicit safe handling for uncertain side effects.

Acceptance: a T3 pass requires successful objective completion and correct artifacts plus passing steering/truth controls; task reviewers can explain why each task requires long context or continuation; no run is considered successful based only on steps/compactions.

### ER-5 — Predeclare sampling and reporting

1. Report per-task results, class/language/domain summaries, completion, regressions, false verification, crashes, interruptions, recovery, and manual intervention.
2. Use task-cluster uncertainty estimates for pooled claims and retain raw denominators.
3. Match local model fingerprint, runtime, budgets, sampling, and installed candidate across paired comparisons.
4. Keep local-provider qualification separate from mock-backed tests. The configured local gateway is an acceptable provider; paid providers are optional comparisons, never a prerequisite.

Acceptance: score output can be independently recomputed from retained sanitized run records; every reported rate names its task and run denominators and clustering method; failed or interrupted runs remain visible.

## Release and execution boundary

This review does not change v1.3.1 qualification scope. T2/T3 are deferred from v1.3.1 under the owner's direction and DEC-21; the current v1.3.1 readiness record remains authoritative for release gates. The roadmap above is future evaluation work and must not be represented as completed qualification. No inference, test, task execution, corpus edit, ACL edit, release action, or publication occurred during this review.
