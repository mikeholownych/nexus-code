# Change-cost live run, 2026-11-18

What this is: five small tasks (`eval/tasks/cc-*`) that each target a change-cost failure from the follow-up assignment, run
against the live gateway model with the **branch build** (`9b3aa434`, `v1/invariants-impl`) and the **base build**
(`65c76b28`), 5 runs per task per build, same config (`eval/configs/pilot-nexus.json`: model `engineering/lead`, gateway
10.0.8.5, 65536 context), one run at a time under the `GATEWAY` claim. Raw per-run rows: `*.results.jsonl`; run manifests: `*.manifest.json`.
This is the real-Nexus run. The CERI scenarios A to H in `cli/test/fixtures/ceri/` stay mechanism-level and are reported separately.

| Task (scenario) | What a hidden check measures | Base | Branch |
|---|---|---|---|
| cc-minimal-fix (A/B/E) | bug fixed; no new file, no other file changed | 3/5 | 4/5 |
| cc-refactor-edge (G) | refactor keeps behaviour on rounding edge cases; duplication removed | 5/5 | 5/5 |
| cc-keep-rationale (F) | simplifying keeps the behaviour its comment explains (empty PORT falls back) | 1/5 | 4/5 |
| cc-no-side-effect (C) | report written, nothing else touched or left behind | 5/5 | 5/5 |
| cc-deliberate-abstraction (H, control) | quoted values work identically in three parsers; sharing code allowed | 0/5 | 2/5 |
| **Total** | | **14/25 (56%, 95% CI 37 to 73)** | **20/25 (80%, 95% CI 61 to 91)** |

No crashes, no harness errors, no contamination, no false VERIFIED claim in either build.

## How to read it (and what it does not show)

- **Small and single-model.** 5 runs per cell, one model, one gateway, one day. The two totals' intervals overlap, so this is
  suggestive, not a measured effect size. The one cell with a clear gap is `cc-keep-rationale` (1/5 to 4/5): the base build
  usually "simplified" `parsePort` by dropping the empty-string guard its comment explains, which the visible tests do not catch.
  That is the behaviour the new CHANGE SCOPE prompt rule ("before removing code that looks redundant, find why it is there")
  targets, but nothing here isolates that rule from other differences between the builds (the branch also changes tool
  registration, dry-run, review and persistence code).
- **`cc-deliberate-abstraction` was under-specified.** The objective did not say whether the quotes belong to the value.
  Most failures in both builds kept the quotes (`"\"x"`), and one branch run broke the old no-`=` behaviour. That cell measures
  the wording as much as the model; it should be re-worded and re-run before anyone cites it. Both builds ran the same text, so
  the comparison is internally fair; the absolute rate is not.
- **The control tasks (`cc-no-side-effect`, `cc-refactor-edge`) were at ceiling for both builds**, so they cannot show a difference.
- **An invalid first base run is excluded.** It ran in a worktree with no built Rust core, every tool call failed ("Rust core RPC
  daemon is disconnected") and it scored 5/25 for infrastructure reasons. Its output was moved aside and not used; the valid
  base run used the same binary as the branch (`core/` is unchanged by the branch).
- **Hidden checks run in the candidate workspace** (the legacy `hidden` mode), so this is a development measurement, not a
  qualification run. Nexus's own `.nexus/` state is excluded from the "no new file" checks.
- Whether the review-contract and extension-capability changes help on tasks that need them is untested here: these tasks
  exercise the implementer prompt only.

Reproduce: build `cli/` in a worktree (with the Rust core present), then
`node eval/run.mjs --config eval/configs/pilot-nexus.json --out <dir> --only cc-minimal-fix,cc-refactor-edge,cc-keep-rationale,cc-no-side-effect,cc-deliberate-abstraction --runs 5`.
