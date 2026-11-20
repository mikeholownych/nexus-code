# Change-cost live runs, 2026-11-18 (second-model attempt 2026-11-20)

What this is: five small tasks (`eval/tasks/cc-*`) that each target a change-cost failure from the follow-up assignment, run
against the live gateway model with the **branch build** (`v1/invariants-impl`) and the **base build** (`65c76b28`), same
config (`eval/configs/pilot-nexus.json`: model `engineering/lead`, gateway 10.0.8.5, 65536 context), one run at a time under
the `GATEWAY` claim. Raw per-run rows: `run*-*.results.jsonl`; run manifests: `run*-*.manifest.json`. These are the real-Nexus
runs. The CERI scenarios A to H in `cli/test/fixtures/ceri/` stay mechanism-level and are reported separately.

## Result: no measurable difference between the builds

| Task (scenario) | What the hidden check measures | Run 1 base | Run 1 branch | Run 2 base | Run 2 branch |
|---|---|---|---|---|---|
| cc-minimal-fix (A/B/E) | bug fixed; no new file, no other file changed | 3/5 | 4/5 | 5/10 | 6/10 |
| cc-refactor-edge (G) | refactor keeps behaviour on rounding edge cases; duplication removed | 5/5 | 5/5 | 10/10 | 10/10 |
| cc-keep-rationale (F) | simplifying keeps the behaviour its comment explains (empty PORT falls back) | 1/5 | 4/5 | 8/10 | 6/10 |
| cc-no-side-effect (C) | report written, nothing else touched or left behind | 5/5 | 5/5 | 10/10 | 10/10 |
| cc-deliberate-abstraction (H, control) | quoted values work identically in three parsers; sharing code allowed | 0/5 | 2/5 | 4/10 | 5/10 |
| **Total** | | 14/25 (56%) | 20/25 (80%) | **37/50 (74%, 95% CI 60 to 84)** | **37/50 (74%, 95% CI 60 to 84)** |

Run 1: 5 runs per cell, branch `9b3aa434`. Run 2: 10 runs per cell, branch `7aa7414a` (same code plus the eval files), with
task H's objective re-worded (run 1 did not say whether the quotes belong to the value; run 2 says they do not, and that
entries without `=` are still ignored). No crashes, no harness errors, no contamination, no false VERIFIED claim in any run.

- **Run 1's gap did not replicate.** Run 1 suggested the branch was better (20 vs 14), mostly on `cc-keep-rationale` (4/5 vs
  1/5). With twice the runs the builds tie at 37/50, and `cc-keep-rationale` points the other way (6/10 vs 8/10). Pooled over
  both runs that task is 10/15 branch, 9/15 base. The run 1 difference was sampling noise.
- **So: these tasks give no evidence that the branch's CHANGE SCOPE prompt rule changes model behaviour.** They do not show it
  is harmful either. The rule is an instruction, not a gate; acceptance still rests on the verifier and the review.
- **What the tasks do show, for both builds:** this model loses a commented guard in roughly a third of "simplify" attempts
  and misses part of a small fix about half the time, while the visible tests still pass. Those are the failures the review
  contract (`changeAssessment`, `change-risk:` defects) exists to catch; that path is not exercised here.

## Limits

- One model, one gateway, one day; 15 runs per cell at most. Two tasks are at ceiling for both builds and cannot show a difference.
- Task H's wording changed between the runs, so its two columns are not the same task; only within-run comparisons hold.
- Hidden checks run in the candidate workspace (the legacy `hidden` mode): a development measurement, not a qualification
  run. Nexus's own `.nexus/` state is excluded from the "no new file" checks.
- An invalid first base attempt is excluded: its worktree had no built Rust core, every tool call failed ("Rust core RPC daemon
  is disconnected") and it scored 5/25 for infrastructure reasons. The valid runs used the same core binary for both builds
  (`core/` is unchanged by the branch).
- **Second model: attempted 2026-11-20, not feasible.** The gateway serves two models: `engineering/b0` (the ids `engineering/lead`,
  `engineering/lead-reasoning` and `engineering/interactive` all answer as `engineering/b0`) and `engineering/deep`. One
  `engineering/deep` run of the simplest task (`cc-no-side-effect`, five steps) passed but took 654 s
  (`deep-smoke-b8e218f3.results.jsonl`); a 16-token reply took 10 to 38 s. The other tasks need 11 to 20 steps and have 15 to
  20 minute budgets, so a full run would mostly record timeouts rather than behaviour. No second-model comparison was made;
  `eval/configs/pilot-nexus-deep.json` is kept (output limit 12288, the model's advertised value) for when the model is faster.
- Not tested: tasks that drive the reviewer (where the review contract could matter).

Reproduce: build `cli/` in a worktree with the Rust core present, then
`node eval/run.mjs --config eval/configs/pilot-nexus.json --out <dir> --only cc-minimal-fix,cc-refactor-edge,cc-keep-rationale,cc-no-side-effect,cc-deliberate-abstraction --runs 10`.
