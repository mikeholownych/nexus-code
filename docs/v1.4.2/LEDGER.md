# Nexus Code v1.4.2 — execution ledger

Operational record for the release drive. It complements [PLAN.md](PLAN.md), [DEFECTS.csv](DEFECTS.csv) (per-ID status) and [READINESS.csv](READINESS.csv) (gate status). It never replaces evidence: a row moves to a later status only with a linked command, SHA and result under `docs/evidence/v1.4.2/`.

**Status vocabulary** — NOT STARTED · INVESTIGATING · RED REPRODUCED · IMPLEMENTING · SOURCE VERIFIED · REVIEW REQUIRED · PR OPEN · CI PENDING · MERGED · INTEGRATION VERIFIED · INSTALLED VERIFIED · BLOCKED · CLOSED WITH EVIDENCE.

## Continuation record

| Field | Value |
|---|---|
| Objective | Land the complete v1.4.2 scope on `release/v1.4.2`: Workstreams A–G in [SPEC.md](SPEC.md). No merge to `main`, tag or publication. |
| Verified release head | `4a418c4f18059779e2f47609f23646ac7d65b43b` (15 December 2026), after #1385 and #1386 |
| Planning baseline | Merged: #1385 (baseline) and #1386 (memory and per-agent isolation design, merged by the maintainer account with 4 recorded reviews; not reviewed by this agent) |
| Unbounded-execution candidate | Revalidated on `v1/v142-unbounded-audit` (#1387). The original Codex worktree is untouched and kept as the reference copy. |
| Worktree ownership | The owner reported Codex stopped and authorized takeover; `V142_DESKTOP_SPEC`, `V142_UNBOUNDED`, `DEFECTS_13_PLAN` and the three `FILE_docs_*` claims were renamed `.taken-over-*-owner-authorized`. Codex later created `V142_MEMORY_DESIGN` and merged #1386, so it is still active: check `owner.json` before touching any claim. |
| Open blockers | #1387 CI on its latest head. `AGENTS.md` still names `release/v1.4.1` (reconcile in a separate maintainer-owned PR). `Security review gate` and `lane-check` (`pull_request_target`) end `startup_failure` with no jobs on every PR including the merged #1385; not caused by a diff, not yet dispositioned. |

## Workstreams

| ID | Workstream | Scope | Status | PR | Next action |
|---|---|---|---|---|---|
| A | Global unbounded execution | Remove default time and turn ceilings; keep explicit limits, stall detection, safety controls | CI PENDING | #1387 | Green required checks at the exact head, independent re-review of the whole diff, then merge. Open: subagent stall ladder, delegation remainder, `--max-turns` multi-counter mapping, in-place `operation-view.schema.json` edit |
| B | `/goal` redesign | GOAL1–4 | NOT STARTED | — | Starts after A (shared `agent.ts`, `sidecar.ts`, state schema) |
| C | Rules system | RULES1–4 | CI PENDING | #1388 (RULES1a) | RULES1b: `RuleSource` trust, availability and host scope fields, imports, then wire into `git.ts` and `config.ts` after #1387 |
| D | 13 operator priorities | C1–3, M1–3, DX1–4, Q1–3 | NOT STARTED | — | M1 and Q2 identity freeze at stage 0 |
| E | Desktop client | WP00–WP15 | NOT STARTED | — | WP00 decisions, then WP01 package skeleton |
| F | Defect remediation | 513 contracts (199 High, 284 Medium, 30 Low), 259 slices, 131 batches | NOT STARTED | — | Reconcile the DR01, DR237, DR221, DR56, DR62 and DR05 reservations |
| G | Integration and qualification | Compatibility, docs, installed matrix, review | NOT STARTED | — | Tracks READINESS.csv |

Defect dispositions by severity are the status column of [DEFECTS.csv](DEFECTS.csv). At this baseline all 513 rows are `OPEN` and none is qualified.

## Slice log

Append one row per slice when it is claimed. Update the row in place as it advances.

| Slice | Requirements | Claim | Worktree and branch | Base SHA | RED | GREEN | Independent review | PR | Merge SHA | Release CI | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|
| S0-docs | Planning baseline | `V142_DOCS_BASELINE` | `v142-docs-baseline` / `v1/v142-docs-baseline` | `5e91df7f7` | n/a (docs) | docs checks | read-only review | #1385 | `86e849846` | queued at merge | MERGED |
| A1-unbounded | Workstream A | `V142_UNBOUNDED_AUDIT` | `v142-unbounded-audit` / `v1/v142-unbounded-audit` | `86e849846` | 6 candidate tests RED on base `src`; 7 CI failures reproduced locally | `unbounded_execution` 11/11 and 25 neighbouring files green locally | 2 read-only reviews, fixes re-verified | #1387 | — | pending | CI PENDING |
| C1-rules-discovery | RULES1 (discovery) | `V142_RULES1A` | `v142-rules1a` / `v1/v142-rules1a` | `86e849846` | 24 then 6 more RED | `rules_discovery` 31/31, tsc and complexity clean | 1 read-only review; its High findings fixed | #1388 | — | pending | CI PENDING |
