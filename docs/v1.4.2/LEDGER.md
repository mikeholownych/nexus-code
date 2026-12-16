# Nexus Code v1.4.2 — execution ledger

Operational record for the release drive. It complements [PLAN.md](PLAN.md), [DEFECTS.csv](DEFECTS.csv) (per-ID status) and [READINESS.csv](READINESS.csv) (gate status). It never replaces evidence: a row moves to a later status only with a linked command, SHA and result under `docs/evidence/v1.4.2/`.

**Status vocabulary** — NOT STARTED · INVESTIGATING · RED REPRODUCED · IMPLEMENTING · SOURCE VERIFIED · REVIEW REQUIRED · PR OPEN · CI PENDING · MERGED · INTEGRATION VERIFIED · INSTALLED VERIFIED · BLOCKED · CLOSED WITH EVIDENCE.

## Continuation record

| Field | Value |
|---|---|
| Objective | Land the complete v1.4.2 scope on `release/v1.4.2`: Workstreams A–G in [SPEC.md](SPEC.md). No merge to `main`, tag or publication. |
| Previous release head | `88172f5f3` after #1394. Release CI passed for #1393 and #1394. |
| Verified release head | `d64af95f8` after #1397 on 16 December 2026. [Release CI for #1396](https://github.com/mikeholownych/nexus-code/actions/runs/49693446194) and [release CI for #1397](https://github.com/mikeholownych/nexus-code/actions/runs/49720538339) passed. Neither run includes the 19 native PRs below. |
| Planning baseline | Merged: #1385 (baseline) and #1386 (memory and per-agent isolation design, merged by the maintainer account with 4 recorded reviews; not reviewed by this agent) |
| Unbounded-execution candidate | Merged as #1387 (`ba2c61b35`) after two independent reviews. Residual risks are disclosed in the PR: triggered jobs have no default tool, round or time bound; `--no-continuation` drops operator time and step limits; a late opt-in task limit counts from zero; a restart loop with one over-long tool call evades a task limit; the v26 migration drops operator values equal to old defaults; subagents stop at the first stall. |
| Worktree ownership | The owner reported Codex stopped and authorized takeover; `V142_DESKTOP_SPEC`, `V142_UNBOUNDED`, `DEFECTS_13_PLAN` and the three `FILE_docs_*` claims were renamed `.taken-over-*-owner-authorized`. Codex later created `V142_MEMORY_DESIGN` and merged #1386, so it is still active: check `owner.json` before touching any claim. |
| Open blockers | **macOS capacity.** The required `macos-arm64` job (`macos-15`) is intermittently never acquired by a hosted runner (annotation: capacity constraints; no runner, zero steps, cancelled after about 15 minutes), which fails the aggregate `test-matrix` checks. Runs for `7c68448d7` and `a0a05a6da` stayed red for that job alone; `3cf34d086` (same tree plus later work) is green. Mitigation: a capped rerun that fires only when `macos-arm64` is the sole non-aggregate failure; the gate is not skipped or weakened. Moving the job to another runner image is an owner decision. `AGENTS.md` still names `release/v1.4.1` (reconcile in a separate maintainer-owned PR). `Security review gate` and `lane-check` (`pull_request_target`) end `startup_failure` with no jobs on every PR including merged ones (pre-existing, undispositioned). |

## Workstreams

| ID | Workstream | Scope | Status | PR | Next action |
|---|---|---|---|---|---|
| A | Global unbounded execution | Remove default time and turn ceilings; keep explicit limits, stall detection, safety controls | MERGED | #1387 | Follow-ups from the review: concurrency cap or opt-in bounds at trigger approval, log keys dropped by the v26 migration, accumulate task time regardless of the limit, heartbeat for over-long calls, ladder for subagents |
| B | `/goal` redesign | GOAL1–4 | IMPLEMENTING | #1392, #1393, #1394 | Merged: option parser (GOAL1a), wiring with honest refusal of `--verify` and `--check-timeout` (GOAL1b), check-evidence model and qualification (GOAL1c). Next: connect the deterministic executor to the proposed #1398 stream evidence, then G2 progress comparison, G3 persistence, authenticated completion and the Ratatui inspector |
| C | Rules system | RULES1–4 | IMPLEMENTING | #1388, #1390, #1391 | Merged pure modules: discovery, `@import` expansion, YAML scope and activation. Next: wire into `git.ts` and `config.ts` (trust, availability, host scope), RULES3 budgets and compaction, RULES4 inspection, TOML `[rules]` |
| D | 13 operator priorities | C1–3, M1–3, DX1–4, Q1–3 | IMPLEMENTING | #1398, #1399, #1416 | Native C1, DM1 and C2 PRs are open. M1 and Q2 identities remain to be agreed |
| E | Desktop client | WP00–WP15 | NOT STARTED | — | WP00 decisions, then WP01 package skeleton |
| F | Defect remediation | 513 contracts (199 High, 284 Medium, 30 Low), 259 slices, 131 batches | IMPLEMENTING | #1396, #1397, #1400–1415 | DR01 and DR02 merged. Review the 16 native slices below. Reconcile DR237, DR221, DR56, DR62 and DR05 |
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
| B1-goal-evidence | GOAL1 (check evidence) | `V142_GOAL1C` | `v142-goal1c` / `v1/v142-goal1c` | `3cf34d086` | 272 of 283 RED, then 128 of 360 RED | `goal_check_evidence` 360/360; 25 mutants killed | 1 read-only review; 3 High and 5 Medium fixed | #1394 | `88172f5f3` | [success](https://github.com/mikeholownych/nexus-code/actions/runs/49676705285) | MERGED |
| GOAL1/C1 | GOAL1/C1 | `V142_GOAL1_STREAMS` | `codex-v142-streams` / `codex/v1.4.2-streams` | `110713629` | Missing stream digests and split scalars | 29 UTF-8 controls passed | Pending | #1398 · `f022c9c01` | — | — | CI PENDING |
| DM1 | DM1 | `V142_DM1_CODEC` | `codex-v142-memory-codec` / `codex/v1.4.2-memory-codec` | `b8f23fc22` | Missing Rust codec | Eight decoder controls passed | [Bot follow-up](https://github.com/mikeholownych/nexus-code/pull/1399#issuecomment-7756018281) clear, independent review pending | #1399 · `7613d1e77` | — | — | CI PENDING |
| DR73 | [D143, D144](https://github.com/mikeholownych/nexus-code/tree/15ba8cf8166031516cf0f0e9c42af4fd1d1ed086/docs/evidence/v1.4.2/defects/DR73) | `V142_DR73` | `codex-v142-dr73` / `codex/v1.4.2-dr73` | `b8f23fc22` | Unsent input dispatched | Startup quit sends shutdown only | Pending | #1400 · `15ba8cf81` | — | — | CI PENDING |
| DR74 | [D145, D146, D147](https://github.com/mikeholownych/nexus-code/tree/e39db461b41e889db3e4a64224e17580d331fcb3/docs/evidence/v1.4.2/defects/DR74) | `V142_DR74` | `codex-v142-dr74` / `codex/v1.4.2-dr74` | `b8f23fc22` | Root session lost queued input | Four PTY cases passed | Pending | #1401 · `e39db461b` | — | — | CI PENDING |
| DR75 | [D148, D149](https://github.com/mikeholownych/nexus-code/tree/401e0d4ed70e50c6cfc7167048a92a00fb7992b7/docs/evidence/v1.4.2/defects/DR75) | `V142_DR75` | `codex-v142-dr75` / `codex/v1.4.2-dr75` | `b8f23fc22` | Insertion split a grapheme | Cursor and newline controls | Pending | #1402 · `401e0d4ed` | — | — | CI PENDING |
| DR60 | [D112, D113, D114, D116](https://github.com/mikeholownych/nexus-code/tree/e2895da98c130f24b249b470098e057930512775/docs/evidence/v1.4.2/defects/DR60) | `V142_DR60` | `codex-v142-dr60` / `codex/v1.4.2-dr60` | `b8f23fc22` | Conflicts reported clean | Porcelain comparisons on Linux | Pending | #1403 · `e2895da98` | — | — | CI PENDING |
| DR84 | [D165, D166, D167](https://github.com/mikeholownych/nexus-code/tree/72056d8535df3c3131e528f800361a27f7c8d380/docs/evidence/v1.4.2/defects/DR84) | `V142_DR84` | `codex-v142-dr84` / `codex/v1.4.2-dr84` | `b8f23fc22` | Active step hidden and scroll capped | Five large-detail cases passed | Pending | #1404 · `72056d853` | — | — | CI PENDING |
| DR63 | [D119, D120, D121](https://github.com/mikeholownych/nexus-code/tree/fa839e766ec260a8a9994d1436cde40459573d8d/docs/evidence/v1.4.2/defects/DR63) | `V142_DR63` | `codex-v142-dr63` / `codex/v1.4.2-dr63` | `b8f23fc22` | PTY lost exit code | Exit 37 preserved, D119 requires #1398 | Pending | #1405 · `fa839e766` | — | — | CI PENDING |
| DR14 | [D22](https://github.com/mikeholownych/nexus-code/tree/912813ba89995c2175be0269fa9c5a9b289acb90/docs/evidence/v1.4.2/defects/DR14) | `V142_DR14` | `codex-v142-dr14` / `codex/v1.4.2-dr14` | `b8f23fc22` | Glob crossed a separator | 12 discovery checks passed | Pending | #1406 · `912813ba8` | — | — | CI PENDING |
| DR15 | [D23](https://github.com/mikeholownych/nexus-code/tree/2364be037b8049cdc6c6b2a8eab4c30458cc72c5/docs/evidence/v1.4.2/defects/DR15) | `V142_DR15` | `codex-v142-dr15` / `codex/v1.4.2-dr15` | `b8f23fc22` | Six missed search matches | 16 search comparisons passed | Pending | #1407 · `2364be037` | — | — | CI PENDING |
| DR16 | [D24, D25, D26, D27, D28](https://github.com/mikeholownych/nexus-code/tree/f24b607dbcd08e7b26c3b4d3bed57b2ec950daab/docs/evidence/v1.4.2/defects/DR16) | `V142_DR16` | `codex-v142-dr16` / `codex/v1.4.2-dr16` | `b8f23fc22` | Missing async declaration | Named and unfiltered search controls | Pending | #1408 · `f24b607db` | — | — | CI PENDING |
| DR78 | [D155](https://github.com/mikeholownych/nexus-code/tree/de7fdd21f19de4e2b0287d0b96ce45bf6b263f6f/docs/evidence/v1.4.2/defects/DR78) | `V142_DR78` | `codex-v142-dr78` / `codex/v1.4.2-dr78` | `b8f23fc22` | Queued keys submitted a draft | Six PTY cases passed | Pending | #1409 · `de7fdd21f` | — | — | CI PENDING |
| DR79 | [D156, D157](https://github.com/mikeholownych/nexus-code/tree/7782b532013f9ca5356c3906e5ef6d452c9efbb1/docs/evidence/v1.4.2/defects/DR79) | `V142_DR79` | `codex-v142-dr79` / `codex/v1.4.2-dr79` | `b8f23fc22` | Hidden focus swallowed keys | Six PTY cases passed | Pending | #1410 · `7782b5320` | — | — | CI PENDING |
| DR64 | [D122, D123](https://github.com/mikeholownych/nexus-code/tree/5e1d8574bd97330a3042f169fe331686745471d6/docs/evidence/v1.4.2/defects/DR64) | `V142_DR64` | `codex-v142-dr64` / `codex/v1.4.2-dr64` | `b8f23fc22` | Six unreaped children | Six reaped and two startup cancellations | Pending | #1411 · `5e1d8574b` | — | — | CI PENDING |
| DR76 | [D150, D151](https://github.com/mikeholownych/nexus-code/tree/1c3a6c4f864eb01df5cd574301f1d37d7213167e/docs/evidence/v1.4.2/defects/DR76) | `V142_DR76` | `codex-v142-dr76` / `codex/v1.4.2-dr76` | `401e0d4ed` | Paste could become a command | Eight PTY cases passed | Pending | #1412 · `1c3a6c4f8` | — | — | CI PENDING |
| DR77 | [D152, D153, D154](https://github.com/mikeholownych/nexus-code/tree/c5ab45d1d4e659a760a10814130b0d3727fd9e26/docs/evidence/v1.4.2/defects/DR77) | `V142_DR77` | `codex-v142-dr77` / `codex/v1.4.2-dr77` | `1c3a6c4f8` | Returned message lost its suffix | Six PTY cases passed | Pending | #1413 · `c5ab45d1d` | — | — | CI PENDING |
| DR80 | [D158, D159](https://github.com/mikeholownych/nexus-code/tree/eb402e17bf02cdfd16b1aa8eb704e1847ee15b9e/docs/evidence/v1.4.2/defects/DR80) | `V142_DR80` | `codex-v142-dr80` / `codex/v1.4.2-dr80` | `b8f23fc22` | Session file selection did nothing | Six PTY cases passed | Pending | #1414 · `eb402e17b` | — | — | CI PENDING |
| DR81 | [D160](https://github.com/mikeholownych/nexus-code/tree/39128fcaa6d7c27b802cfa9822584ea50ef4591c/docs/evidence/v1.4.2/defects/DR81) | `V142_DR81` | `codex-v142-dr81` / `codex/v1.4.2-dr81` | `b8f23fc22` | Stale evidence after reconnect | Six PTY cases passed | Pending | #1415 · `39128fcaa` | — | — | CI PENDING |
| C2 | C2 | `V142_C2_TIMEOUT` | `codex-v142-c2-timeout` / `codex/v1.4.2-c2-timeout` | `b8f23fc22` | Premature group escalation | TERM, KILL, then reap confirmed | Pending | #1416 · `97ec72f22` | — | — | CI PENDING |

### Native integration notes · 16 December 2026

The 19 PR rows above are a snapshot of open heads at 03:45 UTC on 16 December. Recheck subsequent pushes and the current merge candidate before integration. The GREEN column summarizes individual source observations, including manual checks. The 16 DR rows link to 37 per-ID records on their respective branches. Some controls used earlier revisions within a PR or a combined build, as recorded in the evidence. All 513 rows in DEFECTS.csv remain OPEN. Independent review, release-branch integration and installed acceptance are separate gates.

At 09:34 UTC all three required jobs had passed for the recorded heads of #1399–1414 and #1416 against the earlier release base. Independent review remains open. The [DR81 run](https://github.com/mikeholownych/nexus-code/actions/runs/49707965620) failed on Linux and macOS. The fixture sent the fresh result without the idle session state. Follow-up `eb6e72a7f` in #1415 sends both events and verifies both before reading the frame. All six manual reconnect checks passed again. Verify the new CI run before integration.

- Integrate #1398, #1405, #1411 and #1416 in that order. D119 relies on #1398. The later `f022c9c01` controls cover both UTF-8 cuts and actual omitted-byte counts beyond the cap. C2 retains the unreaped foreground pipe leader through escalation. Registry cancellation, PTY ownership and SSH recovery remain open.
- Review #1406 before #1408. For live input, review #1400, #1401 and #1409 before #1410. Include #1402 before #1410. Then integrate #1412 through #1415 in order. #1412 contains #1402 and #1413 contains #1412. Check the reduced diffs after each predecessor lands.
- For DM1, match the bounded Rust codecs in #1399 with the TypeScript codec, then verify trusted storage, crash recovery and cross-tier identity checks. For DR56, absolute link deletion and ambiguous path spellings still selected the wrong entry in disposable Linux workspaces. Keep the data-loss stop condition in place.

A disposable Linux snapshot applying the 19 heads to `b8f23fc22` passed `cargo test --workspace --locked --no-run`, `cargo clippy --workspace --all-targets --locked -- -D warnings` and `cargo build --locked --bins` in core. All three commands exited 0. Local workspace execution awaits suite coordination. The CI result for the base does not qualify this combined snapshot.

#### GOAL1 executor handoff

A manual projection of worker results into `cli/src/goal_check_evidence.ts` used the built worker, Node 22.22.2 and 24.21.0, synthetic bindings and one synthetic passing test count. All six outcomes matched on each runtime. The successful control exercised the qualifier only. No production executor, authenticated receipt or completion was established.

| Worker observation | Required consumer handling |
|---|---|
| Exit 0 with complete streams | Validate enforcement, cleanup, candidate binding and actual report counts before qualification. |
| Exit 143 | Preserve the numeric exit. The qualifier returned EXIT_NONZERO. |
| Null exit and Unix signal 15 on Linux | The schema rejects numeric signals. Map the observed signal on the execution host to SIGTERM. Qualification returned SIGNALED and EXIT_UNKNOWN. Never infer a signal from 143 alone. |
| 33,000 bytes on stdout | Set captureTruncated from the raw metadata. The test check returned TRUNCATED_REPORT. Track redacted excerpt gaps separately. |
| Invalid UTF-8 | Preserve decodeError. The qualifier returned DECODE_ERROR. |
| Pipe drain timeout | Reject incomplete evidence before evaluation. With captureTruncated set, the test check returned TRUNCATED_REPORT. Never treat the observed prefix digest as a full-stream digest. |
