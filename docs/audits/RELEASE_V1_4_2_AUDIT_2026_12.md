# v1.4.2 release audit

## Executive summary

**Readiness 4/10, provisional.** This is an engineering judgment, not a measured qualification score. The release snapshot is `b1cf3297fe6dea4766b80c1e890925d0b3927c05`. The queue has 31 open PRs at the observed snapshot. No PR is certified merge-ready by this audit. Several are stacked and many have failed checks or unresolved review state. Do not tag on the strength of the local compile results.

The five highest-leverage actions are

1. Fix truncation before descriptor verification in the hardlink write path.
2. Make Git mutation guard failures explicit and preserve mutual exclusion.
3. Bound sidecar event buffering and RPC admission.
4. Repair the Rust platform/MSRV contract and qualify Windows confinement.
5. Reconcile stacked PR ownership and current-head checks before merging.

| Baseline command | Result |
|---|---|
| `cargo check --workspace --locked` | Exit 0 |
| `cargo clippy --workspace --all-targets --locked` | Exit 0 |
| `cargo test --workspace --no-run --locked` | Exit 0, compilation only |
| Runtime tests / installed acceptance | Not run in this audit |

Commands ran from `core/` with a throwaway HOME, isolated target directory, and existing Rust toolchain/cache. Clippy used the requested default warning level. CI's stricter `-D warnings` is a separate check. No sandbox settings were disabled.

### Scope and release delta

`git fetch origin` completed and the original checkout was clean at the same SHA as the release ref. No detached checkout was needed. `origin/main` was `d44fc12591084b68a9d3712e1e9386344bfe9df3`. The release and main diverged by 1,275 release-only and 6 main-only commits. Direct tree comparison reported 543 files, 76,854 insertions and 4,204 deletions. Against `v1.4.1`, the release has 1,275 unique commits and the tag has one unique commit, with 536 changed files. These are tree comparisons and do not establish feature qualification.

## Open PR queue triage (base `release/v1.4.2`)

Snapshot refreshed 2026-12-25 UTC. Read `gh pr list`, `gh pr diff` and review-thread data for every entry. The head is abbreviated in this table. Lag counts commits reachable from the fetched release head and absent from the PR head. GitHub merge-state and checks are time-sensitive. “Conflict/Overlap Risk” includes shared code or stacked dependencies even where GitHub reports a clean merge. “Needs Fixes” includes pending verification. A defer verdict requires owner agreement and does not remove scope automatically. Failed check groups below summarize the rollup, including historical checks on older heads where GitHub exposes them. Recheck exact head and merge SHA before any merge.

| PR | Verdict | Head · state · release lag | Check observations | Diff and review evidence |
|---|---|---|---|---|
| [#1620](https://github.com/mikeholownych/nexus-code/pull/1620) | Conflict/Overlap Risk | `c1018e0331` · BLOCKED · draft · lag 14 | fail matrix, shards, native, security | Desktop WP14–15 waiver/native qualification; touches protocol and desktop host files inherited from #1618. Native Windows and Node shards failed; includes #1618, #1617, #1616. `desktop/src/host/host-entry.ts` hunk `-0,0 +1,10`.  Tests in `cli/test/fixtures/protocol_v1_schema_samples.jsonl`. |
| [#1619](https://github.com/mikeholownych/nexus-code/pull/1619) | Conflict/Overlap Risk | `b9a0ac5327` · BLOCKED · lag 25 | no failed/pending checks observed | Windows handle confinement. One active review thread flags truncate-before-check on unsupported Unix. Earlier threads also flagged FIFO blocking and swallowed file_info refusal. `core/src/file_ops.rs` hunk `-288,13 +286,131`.  Inline tests appear in `core/src/file_ops.rs`. |
| [#1618](https://github.com/mikeholownych/nexus-code/pull/1618) | Conflict/Overlap Risk | `de3a9e1239` · BLOCKED · draft · lag 191 | fail matrix, shards, native, security | Desktop agent sessions/evidence stack on #1617 and #1616. Native and test-shard failures; qualify the stack as one candidate; includes #1617, #1616. `desktop/src/main/session.ts` hunk `-0,0 +1,162`.  Tests in `desktop/test/agent.test.ts`. |
| [#1617](https://github.com/mikeholownych/nexus-code/pull/1617) | Conflict/Overlap Risk | `e741d850ba` · BLOCKED · draft · lag 191 | fail matrix, shards, native, security | Desktop workbench stack on #1616. Native and shard failures, with a cancelled macOS native check; includes #1616. `desktop/src/host/host-entry.ts` hunk `-0,0 +1,10`.  Tests in `desktop/test/aliases.test.ts`. |
| [#1616](https://github.com/mikeholownych/nexus-code/pull/1616) | Conflict/Overlap Risk | `6614616d6f` · BLOCKED · draft · lag 191 | fail matrix, shards, native, security; cancel native (macos-15) | Desktop foundation. Native and shard checks fail. Shared desktop workflow, package and host files with #1617/#1618/#1620. `desktop/package.json` hunk `-0,0 +1,41`.  Tests in `desktop/test/aliases.test.ts`. |
| [#1615](https://github.com/mikeholownych/nexus-code/pull/1615) | Conflict/Overlap Risk | `39bfc03339` · DIRTY · draft · lag 39 | fail security | Explicit dangerous bypass persists posture and blocks switching to review. Shared agent/session/protocol/TUI files with #1604/#1609; security gate failed. `cli/src/agent.ts` hunk `-353,6 +353,7`.  Tests in `cli/test/fixtures/protocol_v1_schema_samples.jsonl`. |
| [#1614](https://github.com/mikeholownych/nexus-code/pull/1614) | Conflict/Overlap Risk | `ab944cacf1` · DIRTY · lag 222 | fail matrix, gates, shards, linux | Provider/doctor changes conflict with release. Test gates fail and provider tests overlap #1570–#1567. `cli/src/client.ts` hunk `-292,15 +292,23`.  Tests in `cli/test/cloud_providers.test.ts`. |
| [#1613](https://github.com/mikeholownych/nexus-code/pull/1613) | Needs Fixes | `19c07bc845` · BLOCKED · lag 222 | fail matrix, shards, security, linux, coverage | Packaging/core execution and duplicate-read tracking. Shards and Linux gate fail; agent and tools overlap runtime stack. `cli/src/core/run_turn.ts` hunk `-36,7 +36,7`.  Tests in `cli/test/app.test.ts`. |
| [#1612](https://github.com/mikeholownych/nexus-code/pull/1612) | Needs Fixes | `70896cc85b` · BLOCKED · lag 222 | fail matrix, gates, shards, linux, coverage; cancel enforce | Retention/resume and audit export. Test gates and shards fail; session/agent overlap #1609/#1615. `cli/src/core/retention.ts` hunk `-36,6 +36,7`.  Tests in `cli/test/audit_export.test.ts`. |
| [#1611](https://github.com/mikeholownych/nexus-code/pull/1611) | Conflict/Overlap Risk | `503a1556d7` · DIRTY · lag 222 | fail matrix, gates, shards, linux | ACP lifecycle and LSP changes conflict with release; test gates and shards fail. sidecar_client overlaps #1588/#1589. `cli/src/acp_stdio.ts` hunk `-20,7 +20,7`.  Tests in `cli/test/acp_mapping.test.ts`. |
| [#1610](https://github.com/mikeholownych/nexus-code/pull/1610) | Needs Fixes | `5cee6cd1a8` · BLOCKED · lag 0 | pending diff coverage, linux-x86_64, macos-arm64, test-gates (22), test-gates (24), test-shard (22, 1), test-shard (22, 2), test-shard (22, 3), test-shard (22, 4), test-shard (24, 1), test-shard (24, 2), test-shard (24, 3), test-shard (24, 4) | Batch recovery and verification. Updated head has queued/in-progress gates; cancellation uses cancelAtSafeBoundary. Operation runner overlaps #1604/#1609. `cli/src/core/operation_git.ts` hunk `-56,7 +56,7`.  Tests in `cli/test/batch_lifecycle.test.ts`. |
| [#1609](https://github.com/mikeholownych/nexus-code/pull/1609) | Conflict/Overlap Risk | `2b6dc9abf5` · DIRTY · lag 29 | fail matrix, gates, shards, security | Runtime parity stack includes #1605. Test gates, shards and security review gate fail; shared agent/TUI/protocol paths; includes #1605. `cli/src/core/child_detail_stream.ts` hunk `-0,0 +1,66`.  Tests in `cli/test/child_detail_socket.test.ts`. |
| [#1608](https://github.com/mikeholownych/nexus-code/pull/1608) | Needs Fixes | `094f3473f8` · BLOCKED · lag 222 | fail matrix, gates, shards, linux, coverage | Objective completion evidence. Test gates and shards fail; objective.ts also changed by #1606. `cli/src/core/objective.ts` hunk `-159,6 +159,7`.  Tests in `cli/test/objective_continuation.test.ts`. |
| [#1607](https://github.com/mikeholownych/nexus-code/pull/1607) | Conflict/Overlap Risk | `8e7d706e27` · DIRTY · lag 222 | fail matrix, shards, linux | Jobs/triggers conflict with release; shard and Linux failures. Runner/schedule paths overlap #1586/#1584. `cli/src/core/job_runner.ts` hunk `-9,12 +9,13`.  Tests in `cli/test/background_cli.test.ts`. |
| [#1606](https://github.com/mikeholownych/nexus-code/pull/1606) | Conflict/Overlap Risk | `2f60e0bc89` · BLOCKED · lag 0 | pending diff coverage, linux-x86_64, test-gates (22), test-gates (24), test-shard (24, 3) | Two-file steering clause fix adds quoted/deferred cases. Node matrix was queued at capture; wait for exact-head results. `cli/src/core/objective.ts` hunk `-638,7 +638,18`.  Tests in `cli/test/si3_steering_conflict.test.ts`. |
| [#1605](https://github.com/mikeholownych/nexus-code/pull/1605) | Conflict/Overlap Risk | `278a40fe5c` · DIRTY · lag 207 | fail security | GOAL4 qualification stack includes GOAL3 history. Security gate failed; review is not a current-head approval. `cli/src/goal.ts` hunk `-1,7 +1,10`.  Tests in `cli/test/child_detail_socket.test.ts`. |
| [#1604](https://github.com/mikeholownych/nexus-code/pull/1604) | Conflict/Overlap Risk | `387c3cdd80` · BLOCKED · lag 0 | fail matrix, shards, security | GOAL3 durable payload and seal guard. Security gate and CLI shards failed; intersects #1605/#1609/#1615. `cli/src/core/operation_runner.ts` hunk `-2328,6 +2328,8`.  Tests in `cli/test/client_tool_grammar.test.ts`. |
| [#1591](https://github.com/mikeholownych/nexus-code/pull/1591) | Conflict/Overlap Risk | `c745b1bbb1` · DIRTY · lag 39 | fail matrix, gates, shards, coverage | Startup/child-stream recovery. Both test gates and all shards failed; agent and spine overlap #1609. `cli/src/core/run_turn.ts` hunk `-175,7 +175,7`.  Tests in `cli/test/rh_baseline.test.ts`. |
| [#1590](https://github.com/mikeholownych/nexus-code/pull/1590) | Needs Fixes | `f2eaa3524a` · BLOCKED · lag 225 | fail matrix, shards; cancel check, enforce | ACP receipt ordering. Node shards failed; enforcement check cancelled. Coordinate with #1611. `cli/src/acp_stdio.ts` hunk `-8,6 +8,7`.  Tests in `cli/test/acp_review_fixes.test.ts`. |
| [#1589](https://github.com/mikeholownych/nexus-code/pull/1589) | Conflict/Overlap Risk | `81c09270fb` · CLEAN · lag 223 | cancel enforce | SDK cancellation/overflow stack includes #1588. Review cycle 3 and cancelled enforce; prior review_meta flags late approvals, cancellation latch and terminal overflow; includes #1588. `cli/src/nexus_client.ts` hunk `-10,6 +10,9`.  Tests in `cli/test/nexus_client_turns.test.ts`. |
| [#1588](https://github.com/mikeholownych/nexus-code/pull/1588) | Conflict/Overlap Risk | `03cc1d1c17` · CLEAN · lag 223 | no failed/pending checks observed | SDK discarded-line/malformed-result handling. Shares client and tests with #1589; changes-needed label, no current approval. `cli/src/nexus_client.ts` hunk `-10,6 +10,9`.  Tests in `cli/test/nexus_client_turns.test.ts`. |
| [#1586](https://github.com/mikeholownych/nexus-code/pull/1586) | Conflict/Overlap Risk | `047aac653f` · BLOCKED · lag 225 | fail matrix, coverage; cancel enforce | Schedule job exclusion, stacked on #1584. Diff coverage and matrix failed; cycle 3 changes-needed; includes #1584. `cli/src/core/schedule_engine.ts` hunk `-20,7 +20,7`.  Tests in `cli/test/runner_lifecycle.test.ts`. |
| [#1584](https://github.com/mikeholownych/nexus-code/pull/1584) | Conflict/Overlap Risk | `be0a1b8c0d` · CLEAN · lag 225 | cancel enforce | Durable job resume; shared job_runner/runner_store with #1586/#1607. Cancelled enforce and cycle 3 changes-needed. `cli/src/core/job_runner.ts` hunk `-20,10 +20,11`.  Tests in `cli/test/runner_lifecycle.test.ts`. |
| [#1579](https://github.com/mikeholownych/nexus-code/pull/1579) | Conflict/Overlap Risk | `0b80478d4a` · BLOCKED · lag 215 | fail matrix, shards, security, coverage | Operation full-unit delta review, includes #1578/#1577. Security gate and matrix failed; cycle 3 changes-needed; includes #1578, #1577. `cli/src/core/operation_git.ts` hunk `-54,6 +54,9`.  Tests in `cli/test/operation_cli_validate.test.ts`. |
| [#1578](https://github.com/mikeholownych/nexus-code/pull/1578) | Conflict/Overlap Risk | `c7c7b33446` · UNSTABLE · lag 215 | fail security | Operation ID round trip stacked on #1577. Security gate failed and cycle 3 changes-needed; includes #1577. `cli/src/core/operation_git.ts` hunk `-54,6 +54,9`.  Tests in `cli/test/operation_cli_validate.test.ts`. |
| [#1577](https://github.com/mikeholownych/nexus-code/pull/1577) | Conflict/Overlap Risk | `611cc5b30d` · BLOCKED · lag 215 | fail matrix, coverage | New/ignored local files in operation Git. Diff coverage and matrix failed; cycle 3 changes-needed. `cli/src/core/operation_git.ts` hunk `-54,6 +54,9`.  Tests in `cli/test/operation_git.test.ts`. |
| [#1574](https://github.com/mikeholownych/nexus-code/pull/1574) | Needs Fixes | `97bc49f6ad` · CLEAN · lag 225 | cancel check | Session creation/pin/lineage preservation. Cancelled check and cycle 3 changes-needed. `cli/src/session.ts` hunk `-233,6 +233,10`.  Tests in `cli/test/session_durable_fields.test.ts`. |
| [#1570](https://github.com/mikeholownych/nexus-code/pull/1570) | Conflict/Overlap Risk | `29498facd7` · DIRTY · lag 225 | fail matrix, gates, linux; cancel check, enforce | Per-request provider evidence stack includes #1569/#1568/#1567. Test gates and Linux failed; prior review_meta flags usage and refusal handling; includes #1569, #1568, #1567. `cli/src/client.ts` hunk `-38,7 +38,7`.  Tests in `cli/test/cloud_providers.test.ts`. |
| [#1569](https://github.com/mikeholownych/nexus-code/pull/1569) | Conflict/Overlap Risk | `804f80a7cf` · DIRTY · lag 225 | cancel enforce | Provider reservation stack includes #1568/#1567. Prior review_meta flags overlapping streams and refusal evidence; cycle 3 changes-needed; includes #1568, #1567. `cli/src/client.ts` hunk `-46,6 +46,8`.  Tests in `cli/test/cloud_providers.test.ts`. |
| [#1568](https://github.com/mikeholownych/nexus-code/pull/1568) | Conflict/Overlap Risk | `3739d1d870` · BLOCKED · lag 225 | fail matrix, coverage | Responses completion evidence stacked on #1567. Diff coverage and matrix failed; prior review_meta flags omitted refusal parts; includes #1567. `cli/src/protocols/openai_responses.ts` hunk `-2,7 +2,7`.  Tests in `cli/test/cloud_providers.test.ts`. |
| [#1567](https://github.com/mikeholownych/nexus-code/pull/1567) | Conflict/Overlap Risk | `ef91c7cb2b` · BLOCKED · lag 225 | fail linux | Refused/unfinished native replies. Linux check failed; prior review_meta flags refusal precedence and redaction of streamed deltas. `cli/src/protocols/openai_responses.ts` hunk `-104,9 +104,10`.  Tests in `cli/test/cloud_providers.test.ts`. |

### Queue interpretation

- Desktop #1616 → #1617 → #1618 → #1620 is an ancestry chain. The `desktop/` tree and `.github/workflows/desktop-build.yml` repeat in the cumulative diffs. Review incremental changes after each parent lands and rerun native qualification.
- #1604 and #1605 share goal lifecycle work, and #1609 contains #1605. #1615 also touches `cli/src/agent.ts`, `cli/src/session.ts`, `cli/src/protocol.ts` and `core/src/bin/nexus_tui/live_state.rs`. Do not merge these concurrently.
- #1577 → #1578 → #1579 share `cli/src/core/operation_git.ts`. #1567 → #1568 → #1569 → #1570 share `cli/src/client.ts` and `cli/src/protocols/openai_responses.ts`. Review each incremental delta and re-evaluate the descendant's current merge candidate.
- #1588 → #1589 share SDK cancellation code. #1584 → #1586 share job persistence and scheduling. The #1589, #1586, #1584, #1579, #1578, #1577, #1574, #1570, #1569, #1568 and #1567 labels include `status:changes-needed` and `rev-cycle:3`. Apply the documented human decision at cycle 3 before further automated rounds.
- #1615, #1614, #1611, #1609, #1607, #1605, #1591, #1570 and #1569 reported `CONFLICTING`. Several other PRs reported `UNKNOWN` in the list. GraphQL merge-state data is shown in the table. A clean merge state is insufficient for approval.
- The active #1619 thread is `core/src/file_ops.rs:290` in its reviewed diff and describes an unsupported-platform refusal after truncation. Earlier threads at `:409` and `:2063` flagged FIFO blocking and a discarded `file_info` confinement error. The FIFO behavior also exists on the base.
- Historical `review_meta` on #1589, #1570, #1569, #1568 and #1567 contains changes-needed findings. Those review SHAs differ from current heads. The absence of an active thread does not establish disposition. #1604/#1605 also lack current-head approval in the captured review objects.

## Findings by severity

### Critical

No critical finding established by the inspected evidence.

### High

**H1 — Truncation precedes confinement verification**

*Location* `core/src/file_ops.rs:398–426`, especially lines 417–422.

*Issue* The multi-link branch verifies an optional pathname precondition, opens with `truncate(true)`, then verifies the descriptor. The pathname can be replaced between the checks and open. The unsupported Unix verifier at lines 289–294 also returns success without checking confinement.

*Impact/Risk* A raced symlink can truncate a file outside the workspace before a Linux/macOS verifier rejects it. Existing hardlinks also share the inode, so in-place updates affect all links. This is a code-path finding, not a reproduced exploit.

*Low-Friction Fix* Open without truncation, verify the descriptor and expected identity, then truncate and write through that descriptor. Refuse unsupported confinement platforms before opening for mutation. Add a deterministic swap/refusal test that checks original and outside bytes remain unchanged. Coordinate with #1619.

**H2 — Git mutation continues after guard failure**

*Location* `cli/src/core/git_coordination.ts:132–153`, `cli/src/core/file_guard.ts:28–52, 62–88`.

*Issue* `withGitMutationGuard` catches every acquisition exception and calls `fn()`. The guard can throw for an unsafe owner/mode, redirected path, open error or flock failure. A failed common-directory lookup also falls back to a workspace-specific key at lines 133–141.

*Impact/Risk* A lock integrity failure can silently bypass the per-repository critical section. Linked worktrees can use different keys when common-directory resolution fails. Git's own locks still protect individual operations, but the surrounding multi-step sequence loses Nexus coordination.

*Low-Friction Fix* Propagate acquisition errors and common-directory resolution failures for mutations. If an unsupported platform needs a fallback, detect that case explicitly and make the reduced guarantee visible. Test redirected lock files and failed common-directory lookup without executing the callback.

### Medium

**M1 — Unbounded RPC and TUI event queues**

*Location* `core/src/main.rs:263–282`, `core/src/bin/nexus_tui/live.rs:224–246`, `core/src/bin/nexus_tui/sidecar.rs:83–99, 216–245`.

*Issue* The RPC reader accepts lines through `next_line` without a byte cap and spawns a task plus blocking job for each request. The TUI uses an unbounded `mpsc::channel`; the 1 MiB per-line cap does not limit queued event count. `pump` drains until empty.

*Impact/Risk* A fast or faulty peer can consume memory or keep the UI draining without returning to input handling. RPC is a local process interface, so exposure depends on who can write its stdin.

*Low-Friction Fix* Cap request bytes and concurrent admissions, use a bounded event queue, and give each pump a time or event budget. Preserve cancellation/shutdown delivery under backpressure. Test a finite burst with a slow consumer.

**M2 — External cancellation can affect a later turn**

*Location* `cli/src/core/run_turn.ts:190–200, 1686–1692`, `cli/src/agent.ts:6318–6325`.

*Issue* The external signal listener calls `this.requestCancel` and is only removed when it fires. Normal turn completion clears the active turn without removing the listener.

*Impact/Risk* Reusing a long-lived external signal and aborting it after a completed turn can cancel a later active turn and invoke background cleanup. Normal sidecar use may have a shorter signal lifetime. This is a code-path finding.

*Low-Friction Fix* Retain the listener and remove it in `finally`, or bind it to the specific turn controller and verify identity. Test completion of A, start of B, then abort A's signal.

**M3 — Declared Rust minimum is below locked dependencies**

*Location* `core/Cargo.toml:4–5, 20–28`, `core/Cargo.lock:461–468, 635`, `rust-toolchain.toml:2`.

*Issue* Package metadata declares Rust 1.85. `cargo metadata --locked` reports git2 0.22 and libgit2-sys 0.19 require 1.87, and ratatui 0.30.2, ignore 0.4.35 and several transitive crates require 1.88. The toolchain pin is 1.95.0.

*Impact/Risk* Consumers following package metadata can select an unsupported compiler. This is metadata evidence, not an executed Rust 1.85 build.

*Low-Friction Fix* Align the declared minimum with the supported toolchain/dependency floor, or intentionally constrain dependencies if 1.85 is a real contract. Check metadata in the existing build gate.

**M4 — Windows confinement is not implemented on the release snapshot**

*Location* `core/src/file_ops.rs:5–6, 227–230, 289–294`.

*Issue* `AsRawFd` is imported only under `cfg(unix)`, but the public verifier signature uses it unconditionally. The fallback for non-Linux/non-macOS returns `Ok(())` without verification.

*Impact/Risk* Windows builds encounter an unavailable trait, and other Unix targets lack the claimed descriptor confinement. Linux compilation cannot qualify either path. #1619 proposes Windows handle checks and an explicit refusal but remains under review.

*Low-Friction Fix* Gate signatures by platform, refuse unsupported platforms, and run the existing native Windows lane with handle and reparse-point tests. Check refusal before destructive opens.

**M5 — Untrusted repository instructions share the system prompt**

*Location* `cli/src/rules/projection.ts:134–150`, `cli/src/agent.ts:6194–6209`, `cli/src/core/tool_pipeline.ts:131–165`.

*Issue* Trusted workspaces can contribute arbitrary rule bodies to the system prompt. Projection labels them untrusted and neutralizes a narrow set of heading patterns. Provenance is recorded separately. Tool admission independently checks delegated authority and rejects structurally repaired write calls.

*Impact/Risk* A malicious change in a previously trusted repository can influence model decisions. No direct privilege escalation was demonstrated. Independent approval and sandbox policy remain important.

*Low-Friction Fix* Keep authority checks independent of prompt text. Add a regression containing forged headings and instructions to bypass approval, asserting the actual tool denial. Show changed rule provenance in the existing inspector where available.

### Low

**L1 — State temporary files lack exclusive creation**

*Location* `cli/src/core/durable_file.ts:155–173`.

*Issue* A random UUID temp name is opened with `"w"` and chmodded by pathname. The memory transaction path instead uses `"wx"` at `cli/src/core/memory_store.ts:1108–1112`.

*Impact/Risk* In a directory writable by another actor, a pre-existing redirected temp path could be followed. UUID randomness and private directory permissions reduce exposure. No attack was reproduced.

*Low-Friction Fix* Use exclusive creation, descriptor chmod where supported, and clean up only the file this call created. Test a pre-existing temp entry.

**L2 — Synchronous guard waits block the Node event loop**

*Location* `cli/src/core/file_guard.ts:70–84`, `cli/src/core/git_coordination.ts:146–150`.

*Issue* Contention uses `Atomics.wait` in 50 ms increments, with a default 3,000 ms Git guard deadline.

*Impact/Risk* A contended mutation can delay UI and cancellation processing for up to the wait bound.

*Low-Friction Fix* Keep short synchronous critical sections, but fail fast on the interactive path or move bounded waiting to an asynchronous caller. Test that cancellation remains responsive.

## Anti-slop and contract cleanup

- `core/src/bin/nexus_tui/live_view.rs:3177, 3243` suppresses dead-code warnings for `render_status` and `render_status_details`. Search found only their definitions. Delete if the header/inspector replacements cover the same information, or wire them deliberately.
- `core/src/bin/nexus_tui/markdown.rs:456–457` retains `render_assistant` with a future integration comment. Search found production calls at `live_view.rs:4182, 4221` and tests. The dead-code annotation is stale and can be removed.
- `core/src/runner.rs:1065–1067` retains a test-used `run_command` wrapper. Put it under `cfg(test)` if no external library consumer needs it. `core/src/file_ops.rs:328–335, 546–550` similarly retains helpers used by tests. These are targeted cleanup candidates, not evidence of AI authorship.
- `cli/test/delete_preview.test.ts:229–234` checks only that malformed requests do not throw. Retain that regression and assert the returned preview is clearly non-actionable. `core/tests/memory_codec.rs:234–245` is a useful counterexample that tests both accepted and rejected boundaries.
- `CHANGELOG.md:11–15` calls memory, rules and goal work planned/pending while `cli/src/slash/catalog.ts:132–133,147` exposes the commands and `cli/src/slash/router.ts:6–7` routes rules/memory. Update status to distinguish implementation from pending qualification. `docs/v1.4.2/PLAN.md:93–114,120–131` still contains historical planning blocks alongside implementation records.
- `AGENTS.md` and `CLAUDE.md:1–10` describe release targeting and handoff. Their YAML handoff fields are process instructions, not the runtime protocol schema. Align instructions with actual role ownership and preserve the release-branch target. `cli/src/index.ts` registers commands and `cli/src/slash/catalog.ts:132–147` supplies slash help.
- `core/Cargo.toml:26` enables Tokio `full`; `core/src/main.rs:236–282` uses stdin, synchronization, signals, spawning and blocking tasks. Measure a narrow feature set before changing it. `cargo tree --duplicates --locked` showed duplicate transitive versions including `hashbrown`, `nix` and `libc`; do not force incompatible versions together. No compile-time bottleneck was isolated.
- No blanket claim of test theater or AI-generated authorship is supported by the scans. Rust `is_ok()` occurrences often pair with rejection or state assertions. Remove only helpers proven unused in supported configurations.

## Security and verification observations

- `cli/src/tools.ts:744–754` launches the read-only sandbox using argument arrays and a restricted environment. `:765–780` signals the process group on cancellation. `cli/src/tools.ts:1130–1135` builds a filtered command environment for the worker. Review explicit bypass in #1615 with receipts and sandbox tests before landing.
- `cli/src/core/approval_policy.ts:40–54, 86–99` allows writes/exec in auto mode and full access bypasses prompts after managed-policy checks. This is intentional authority configuration. Keep managed human requirements and untrusted-content egress checks covered.
- `cli/src/core/durable_file.ts:155–173` uses rename with optional fsync. `cli/src/core/memory_store.ts:1092–1143` journals two prepared files and syncs directories. Recovery and failure paths need behavioral tests across each publish boundary. `cli/src/core/compaction_record.ts:86–96` compares archived message digests and count.
- `cli/src/core/persistence_protection.ts:26–38` centralizes redaction and suppresses diagnostic output on classification failure. `cli/src/core/trace.ts:209,234,263–274` redacts trace attributes and opens with no-follow where supported. `core/src/bin/nexus_tui/sidecar.rs:65–77` redacts stderr on capture. Paths can contain personal data even without token patterns.
- `cli/test/security_gates.test.ts:159–182` tests synthetic credential detection. No dedicated gitleaks/trufflehog workflow was found in the searched workflow files. Confirm the existing scanner's CI invocation before adding another gate. No actual secrets were copied into this report.
- Workflow action references in the searched `.github/workflows/` files used commit SHAs. `.github/workflows/ci.yml:14–15` defaults to contents read, while `lane-check.yml:63` grants statuses write for its job. `security-review-gate.yml:9–20, 22–32` uses read permissions and checks out the default branch for its script. CI runs Rust tests at lines 136 and 288 and static gates at 134. Sensitive PR checks require actual CodeRabbit review per `scripts/check_security_review_gate.mjs:33–41, 74–98`. Gate failures are not all code failures.
- `core/src/main.rs:310–313` holds the stdout mutex across writes and flush, intentionally serializing frames. A blocked reader can hold the output lock, so bound outstanding requests as in M1. No other lock-across-await defect was established in the inspected path.

## Phased remediation roadmap

Each batch targets `release/v1.4.2` subject to the owner's existing PR and claim rules. Commands below assume an isolated HOME and per-worktree `CARGO_TARGET_DIR`. Run Node tests under both supported Node versions.

### Phase A — PR queue and quick hygiene

Resolve #1619 threads, reconcile conflict owners, and sequence stacks. Clean only proven unused helpers and update changelog status. Keep native checks and security review tied to the exact head.

```sh
gh pr view <number> --json headRefOid,mergeable,statusCheckRollup,reviewDecision
gh pr diff <number>
rg -n 'render_status_details|render_assistant' core/src
cargo check --workspace --locked --manifest-path core/Cargo.toml
```

### Phase B — Panic, crash recovery and concurrency

Fix stale cancellation and lock failure handling in separate slices. Bound RPC admission and TUI pumping, including shutdown under load. Exercise crash points in memory publication and compaction recovery.

```sh
cargo test --workspace --locked --manifest-path core/Cargo.toml
cargo clippy --workspace --all-targets --locked --manifest-path core/Cargo.toml -- -D warnings
cd cli && node --import tsx --test test/compaction_continuity.test.ts
```

### Phase C — Tool and workspace security

Fix descriptor-before-truncate and temp-file creation. Add focused symlink-swap, redirected-lock and refusal-preserves-data tests. Verify Windows handle behavior on the native lane and keep Linux/macOS coverage.

```sh
cargo test --locked --manifest-path core/Cargo.toml
cd cli && node --import tsx --test test/security_gates.test.ts test/delete_preview.test.ts
```

### Phase D — Fast CI and verification

Align declared Rust minimum and toolchain policy. Use existing CI gates for Clippy, Rust tests, Node 22/24 and security review. Verify synthetic credential detection and the version-only release diff without adding broad lint rules.

```sh
node scripts/sync-version.mjs --check
cargo tree --duplicates --locked --manifest-path core/Cargo.toml
cargo clippy --locked --manifest-path core/Cargo.toml --all-targets -- -D warnings
make test-ci
```

Final release qualification requires current-head PR checks, release-branch CI after each merge, and the existing installed-artifact evidence. None of those gates were executed or authorized as a merge by this audit.

## PR head SHAs

- #1620 `c1018e03313fa5199ddc637fce29f1701e6495e6`
- #1619 `b9a0ac53270ff2c5ddf13ef1bc4c255243d03329`
- #1618 `de3a9e123974d9933b784cef054c82a269f3875c`
- #1617 `e741d850ba3638bfc00d331f55da0558a808ae75`
- #1616 `6614616d6fda854c6ba48078dc345164c48eed40`
- #1615 `39bfc03339c9d14b0f001b3b00414a7f227955e7`
- #1614 `ab944cacf1ecf4077892b224eab2312c64617bce`
- #1613 `19c07bc8455accf17121a2e2f3959b62c53751ef`
- #1612 `70896cc85b26e9e90d574a111e2bfc9e1b0745e9`
- #1611 `503a1556d713166495f17321e5b7d7018987796a`
- #1610 `5cee6cd1a837187b33463641472299467ff2f93c`
- #1609 `2b6dc9abf5d720c49440f87890545531931beede`
- #1608 `094f3473f8f4a9f34e5dd328e52ec4aedc7e803e`
- #1607 `8e7d706e276601e77a35d5a87e465d5b04ffd0a5`
- #1606 `2f60e0bc8919ad7438492291c0dd9adfd19e3b39`
- #1605 `278a40fe5ced8d89c79f8fdad302d11f4769242b`
- #1604 `387c3cdd80188fc92fae6a5bddf49598f7d5e386`
- #1591 `c745b1bbb1121d1589861d54836e3047fcea7155`
- #1590 `f2eaa3524a5773061cc96b1d7916179408d67151`
- #1589 `81c09270fbf721e6bab464468cee35d70a180df5`
- #1588 `03cc1d1c179fa31c31b51dd4ca0e040421417113`
- #1586 `047aac653f188586545b18585a2ff542a26d450e`
- #1584 `be0a1b8c0d84c7dcf27d0c60b404e7d485535822`
- #1579 `0b80478d4a5bc3898ab2994c432eb9030e4b3524`
- #1578 `c7c7b3344690689829f31f99f41ada58b43a3b40`
- #1577 `611cc5b30d0e65ceeb60e12e469c3c731e7ae653`
- #1574 `97bc49f6add7b63ddf6c298ca803607f0e4576d3`
- #1570 `29498facd79f4375370887e8314289bc6e19e3e0`
- #1569 `804f80a7cf9b8729b2142be0012035c51c700117`
- #1568 `3739d1d870b8fb736d6c1c389b3f7414a7a24460`
- #1567 `ef91c7cb2bdc133244aee3d2597254246f4273bf`
