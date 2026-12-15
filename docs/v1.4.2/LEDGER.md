# Nexus Code v1.4.2 — execution ledger

Operational record for the release drive. It complements [PLAN.md](PLAN.md), [DEFECTS.csv](DEFECTS.csv) (per-ID status) and [READINESS.csv](READINESS.csv) (gate status). It never replaces evidence: a row moves to a later status only with a linked command, SHA and result under `docs/evidence/v1.4.2/`.

**Status vocabulary** — NOT STARTED · INVESTIGATING · RED REPRODUCED · IMPLEMENTING · SOURCE VERIFIED · REVIEW REQUIRED · PR OPEN · CI PENDING · MERGED · INTEGRATION VERIFIED · INSTALLED VERIFIED · BLOCKED · CLOSED WITH EVIDENCE.

## Continuation record

| Field | Value |
|---|---|
| Objective | Land the complete v1.4.2 scope on `release/v1.4.2`: Workstreams A–G in [SPEC.md](SPEC.md). No merge to `main`, tag or publication. |
| Verified release head | `88172f5f3` after #1394 (16 December 2026); release-branch CI for `3cf34d086` (#1393) completed success, the run for `88172f5f3` is tracked in the slice log |
| Planning baseline | Merged: #1385 (baseline) and #1386 (memory and per-agent isolation design, merged by the maintainer account with 4 recorded reviews; not reviewed by this agent) |
| Unbounded-execution candidate | Merged as #1387 (`ba2c61b35`) after two independent reviews. Residual risks are disclosed in the PR: triggered jobs have no default tool, round or time bound; `--no-continuation` drops operator time and step limits; a late opt-in task limit counts from zero; a restart loop with one over-long tool call evades a task limit; the v26 migration drops operator values equal to old defaults; subagents stop at the first stall. |
| Worktree ownership | The owner reported Codex stopped and authorized takeover; `V142_DESKTOP_SPEC`, `V142_UNBOUNDED`, `DEFECTS_13_PLAN` and the three `FILE_docs_*` claims were renamed `.taken-over-*-owner-authorized`. Codex later created `V142_MEMORY_DESIGN` and merged #1386, so it is still active: check `owner.json` before touching any claim. |
| Open blockers | **macOS capacity.** The required `macos-arm64` job (`macos-15`) is intermittently never acquired by a hosted runner (annotation: capacity constraints; no runner, zero steps, cancelled after about 15 minutes), which fails the aggregate `test-matrix` checks. Runs for `7c68448d7` and `a0a05a6da` stayed red for that job alone; `3cf34d086` (same tree plus later work) is green. Mitigation: a capped rerun that fires only when `macos-arm64` is the sole non-aggregate failure; the gate is not skipped or weakened. Moving the job to another runner image is an owner decision. `AGENTS.md` still names `release/v1.4.1` (reconcile in a separate maintainer-owned PR). `Security review gate` and `lane-check` (`pull_request_target`) end `startup_failure` with no jobs on every PR including merged ones (pre-existing, undispositioned). |

## Workstreams

| ID | Workstream | Scope | Status | PR | Next action |
|---|---|---|---|---|---|
| A | Global unbounded execution | Remove default time and turn ceilings; keep explicit limits, stall detection, safety controls | MERGED | #1387 | Follow-ups from the review: concurrency cap or opt-in bounds at trigger approval, log keys dropped by the v26 migration, accumulate task time regardless of the limit, heartbeat for over-long calls, ladder for subagents |
| B | `/goal` redesign | GOAL1–4 | IMPLEMENTING | #1392, #1393, #1394 | Merged: option parser (GOAL1a), wiring with honest refusal of `--verify` and `--check-timeout` (GOAL1b), check-evidence model and qualification (GOAL1c). Next: deterministic check executor with separate stdout and stderr capture from the Rust runner, then G2 progress comparison, G3 persistence, authenticated completion and the Ratatui inspector |
| C | Rules system | RULES1–4 | IMPLEMENTING | #1388, #1390, #1391 | Merged pure modules: discovery, `@import` expansion, YAML scope and activation. Next: wire into `git.ts` and `config.ts` (trust, availability, host scope), RULES3 budgets and compaction, RULES4 inspection, TOML `[rules]` |
| D | 13 operator priorities | C1–3, M1–3, DX1–4, Q1–3 | NOT STARTED | — | M1 and Q2 identity freeze at stage 0 |
| E | Desktop client | WP00–WP15 | NOT STARTED | — | WP00 decisions, then WP01 package skeleton |
| F | Defect remediation | 513 contracts (199 High, 284 Medium, 30 Low), 259 slices, 131 batches | NOT STARTED | — | Reconcile the DR01, DR237, DR221, DR56, DR62 and DR05 reservations |
| G | Integration and qualification | Compatibility, docs, installed matrix, review | NOT STARTED | — | Tracks READINESS.csv |

Defect dispositions by severity are the status column of [DEFECTS.csv](DEFECTS.csv). At this baseline all 513 rows are `OPEN` and none is qualified.

## Slice log

Append one row per slice when it is claimed. Update the row in place as it advances.

| Slice | Requirements | Claim | Worktree and branch | Base SHA | RED | GREEN | Independent review | PR | Merge SHA | Release CI | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|
| S0-docs | Planning baseline | Merged: #1385 (baseline) and #1386 (memory and per-agent isolation design, merged by the maintainer account with 4 recorded reviews; not reviewed by this agent) |
| A1-unbounded | Workstream A | `V142_UNBOUNDED_AUDIT` | `v142-unbounded-audit` / `v1/v142-unbounded-audit` | `86e849846` | 6 candidate tests RED on base `src`; 7 CI failures reproduced locally | `unbounded_execution` 13/13 and the neighbouring files green locally | 2 read-only reviews, fixes re-verified | #1387 | `ba2c61b35` | success after reruns of the unacquired macOS job | MERGED |
| C1-rules-discovery | RULES1 (discovery) | `V142_RULES1A` | `v142-rules1a` / `v1/v142-rules1a` | `86e849846` | 24 then 6 more RED | `rules_discovery` 36/36 | 2 read-only reviews; High findings fixed | #1388 | `81c30f441` | success | MERGED |
| C1-rules-imports | RULES1 (imports) | `V142_RULES1B` | `v142-rules1b` / `v1/v142-rules1b` | `37ea95a31` | stub, then review findings RED | `rules_imports` 38/38 | 1 read-only review; findings fixed | #1390 | `86fa2b68f` | superseded by `3cf34d086` | MERGED |
| C2-rules-scope | RULES2 (header, glob, selection) | `V142_RULES1C` | `v142-rules1c` / `v1/v142-rules1c` | `ba2c61b35` | 169 of 208 RED against a stub | `rules_scope` 231/231; 5 mutants killed | 1 read-only review; 1 High and 4 Medium fixed | #1391 | `7c68448d7` | superseded by `3cf34d086` | MERGED |
| B1-goal-options | GOAL1 (grammar) | `V142_GOAL1A` | `v142-goal1a` / `v1/v142-goal1a` | `86fa2b68f` | 10 of 12 RED against a stub | `goal_options` 18/18; 5 of 6 mutants killed, 1 equivalent | 1 read-only review; 1 High and 3 Medium fixed | #1392 | `a0a05a6da` | superseded by `3cf34d086` | MERGED |
| B1-goal-wiring | GOAL1 (command) | `V142_GOAL1B` | `v142-goal1b` / `v1/v142-goal1b` | `a0a05a6da` | 11 of 11 RED | `goal_command_wiring` 15/15; `goal_lifecycle` 16/16 and `goal_driver_identity` 15/15 unchanged | 1 read-only review; 2 High fixed | #1393 | `3cf34d086` | success | MERGED |
| B1-goal-evidence | GOAL1 (check evidence) | `V142_GOAL1C` | `v142-goal1c` / `v1/v142-goal1c` | `3cf34d086` | 272 of 283 RED, then 128 of 360 RED | `goal_check_evidence` 360/360; 25 mutants killed | 1 read-only review; 3 High and 5 Medium fixed | #1394 | `88172f5f3` | pending | MERGED |
