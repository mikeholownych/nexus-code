# Compaction and task-continuity hardening (2026-10-13)

Worktree `/home/mike/nexus-cc`, branch `feat/compaction-continuity` from `origin/main` a58f860.
`~/nexus-code` (installed launcher target) is left untouched: it held foreign uncommitted edits written during this
session (instruction-precedence work, plus a partial unbounded-budget change), so this work is isolated.

Gateway reference (read-only): `/home/mike/Projects/aihost` fb1a2cd, deployed release t5820-gateway-b72a4f5.

## A. Continuity without a step ceiling
- [x] Default continuation unbounded (no 300-step / 120-min default); explicit operator limits still apply
- [x] No "step N of M, finish now" notes unless the operator set a step limit
- [x] spawn_subagent loop: progress-based, parent cancellation, no 8/15 cap
- [x] team / work units: inherit unbounded continuation; work-unit capacity no longer defaults to 65536
- [x] Persisted objective-scoped execution tracking in the ledger (bounded, loop evidence never evicted)
- [x] Unstructured objective continued by "continue"-style follow-up keeps its tracking; new objective resets

## B. State-aware repetition
- [x] Action identity (canonical args), outcome identity (volatile tokens, duration_ms, exit_code), state identity (content + index + deps)
- [x] Progress = new state / new information / new ledger state; not plan edits, reformatted args, identical writes
- [x] Transient vs deterministic failures; polling backoff; unknown state reported as unknown
- [x] (live finding) re-reads after compaction are re-acquisition / context thrash, not repetition

## C. Durable compaction boundary
- [x] Commit order: archive (fsync) → task state → session, synced; compaction ids named in each record
- [x] Recovery: uncommitted archive entries filtered; torn lines reported; settled tool calls only
- [x] Failures visible (CLI/TUI); turn stopped (PERSISTENCE_FAILED) on auto-commit failure
- [x] /compact queued during work; ack + outcome; dedupe, bound, cancel, shutdown, turn-end; --llm too
- [x] Thrash detection across steps (low-yield hold), separate from repetition
- [x] (live finding) tracking record shared in place, never replaced mid-turn

## D. Provider capabilities and token accounting
- [x] Discover context/output/limits_version from /models (gateway, vLLM max_model_len); refresh on change
- [x] Count via /v1/tokenize when advertised, with the exact outbound payload builder
- [x] Sources: exact_admitted, exact_sampled_worker, gateway_conservative, client_estimate
- [x] Strict counting opt-in; standalone defaults; headroom policy labelled as policy

## Validation / deliverables
- [x] Tests per area (65 new tests across 4 files); full `make test` on final snapshot (see review)
- [x] Live local-inference multistep run across compaction boundaries (3 runs; run 3 completed)
- [x] Operator + developer docs, acceptance ledger, gateway capability handoff

## Review
- Live runs found two real defects scripted tests had missed (re-reads after compaction stopped as loops; compaction
  orphaning the live tracker) plus a wasted second count per step. All fixed with regression tests.
- Not done: commit/merge (operator's decision), live standalone run against a non-gateway server, live capacity /
  worker-change observation, `graphify update` (no graph in the worktree; the main checkout was not touched).

# Output-truncation recovery (2026-10-14)

Branch `fix/output-truncation-recovery` from main 1c3afbd. Trigger: live session `session_20261014_074807_hmo7` ended
`FAILED / INFERENCE_FAILED (output_truncated/client)` at step 54 when one reply used the whole 8192-token output
allowance inside a tool call (about 173 s of generation); output_truncated was always fatal to the turn.

- [x] 1. Truncated reply → bounded retry: nothing from it runs; a Nexus note names the tool/path, the allowance, and asks
      for the content in parts; the turn continues at the next step (new request id)
- [x] 2. Bound: a second consecutive truncation ends the turn exactly as before; the truncated step counts as no progress
- [x] 3. Prevention: write_file/edit_file descriptions say a reply's output is limited and long content goes in parts
- [x] 4. Tests: truncated tool call → chunked write completes; two in a row → fails as before; truncated prose never
      accepted as final; no tool from a truncated reply runs
- [ ] Full `make test` on a snapshot; docs (USER_MANUAL / COMPACTION_AND_CONTINUITY) updated

# Post-v1.1.3 housekeeping (2026-11-05)

Branch `chore/housekeeping-post-v113` from main 46fd5045 (v1.1.3 stable, published).

- [x] Root clutter (check-in scripts, session dumps, continuity-validation, stale root package-lock.json) moved to
      `~/nexus-archive/housekeeping-20261105/root-clutter/`; `.gitignore` now ignores `/nexus-session-*.json`
- [x] 220 stale claims renamed `*.released-<UTC>` and logged; `GATEWAY` (codex-root, RC15 E5, 2026-10-31) left active
- [x] Worktrees 875 → 137: 657 clean removed; 81 dirty archived to `~/nexus-archive/housekeeping-20261105/worktrees/`
      (tracked.patch + untracked.tgz + meta.txt) then removed; 136 detached-HEAD trees kept (commits on no ref)
- [x] Local branches 596 → 206: 364 merged into main deleted; 31 unmerged with a remote copy deleted
- [x] Owner follow-up: kept only branches with roadmap/planning content not on main (`v1/docs-v11-layered-memory`,
      `backup/agent-work-product-ae474637` with LANGSMITH_REVIEW.md) plus `v1/v113-plan`; the other 202 local branches
      bundled to `~/nexus-archive/housekeeping-20261105/unmerged-branches.bundle` (tips in `branch-tips.txt`) then deleted
- [x] Last stale claim (`GATEWAY`) released; no unreleased claims remain
- [x] 4 stashes archived (`~/nexus-archive/housekeeping-20261105/stashes/`) and dropped; ~154 ancestor-merged remote branches deleted
      (`v1/integration` is rule-protected and stays); 136 orphaned detached worktrees removed (22 dirty ones archived; all 118
      distinct heads bundled in `orphan-heads.bundle`); missing orphan fixes recorded as v1.1.4 WP-1306 (local anchors `recovery/orphan-*`)
- [x] Issue #69 (Harness2) review written: `docs/v1.1.4/HARNESS2-REVIEW.md` on PR #404 (WP-1307)
- [ ] Open: 47 remote branches that are not ancestors of main (4 have merged PRs); issue #69 stays open until the write-up merges

# v1.4.2 release drive (status 2026-12-19)

Release branch `release/v1.4.2`. Not ready to land; nothing is merged to `main`, tagged or published from here.

- [x] Unbounded execution (A) merged
- [x] Eval, MCP, git/diff, audit, provider-recovery takeover slices reviewed independently and merged
- [x] Slice PRs stop editing `docs/v1.4.2/PLAN.md` (process change, #1517)
- [ ] CI on 24.04 stable: `live_view.rs` frame-time test (#1502), flakes #1505, #1507, #1515, #1518
- [ ] `test-shard` back on self-hosted runners; consider 26.04 only after 24.04 is green
- [ ] Remaining defect slices (F), `/goal` redesign (B), rules (C), operator priorities (D), Desktop (E)
- [ ] Installed-artifact and live qualification (G)
- [ ] One docs PR regenerating `docs/v1.4.2/PLAN.md` and the ledger from merged PRs
- [ ] Post-landing review of the process docs and every CI job (#1517)

# CI-R01 hosted macOS capacity resilience (2026-12-29)

Worktree `feat/ci-macos-runner-efficiency` from `origin/release/v1.4.2` `7473bc61b`. Review-only PR. Do not merge without owner authorization. Sandbox service-cleanup remains a separate investigation.

- [x] Inventory existing CI mitigations and required checks
- [x] Measure baseline hosted Mac acquisition from recent CI runs
- [x] Require GitHub-hosted `macos-latest` on Darwin arm64, PR cancellation, started marker, two abandoned retries, fail-closed aggregate
- [x] Add Linux preflight before Mac acquisition; leave the Linux suite concurrent
- [x] Separate acquisition, behavioral, superseded and skipped outcomes. The aggregate reports infrastructure failure for three abandonments. Only the evidence classifier can establish exhausted capacity.
- [x] Keep one retry mechanism; do not add a privileged `workflow_run` watcher
- [x] Add policy tests and CI-M01–CI-M13 mutations; require every mutation killed
- [x] Record inventory, threat model, classification, baseline, runbook, and remaining capacity dependency
- [ ] Open review-only PR against `release/v1.4.2`
- [ ] Measure after-change Mac queue and acquisition metrics from that PR's CI
- [ ] Independent review of the exact head

## Review

Local Node 22 and 24 policy tests passed. CI mutations CI-M01–CI-M13 were killed on both Node versions. Workflow pin tests and `tsc` passed. After-change acquisition metrics are pending GitHub CI. No acquisition-probability improvement is claimed.
