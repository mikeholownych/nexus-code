# GOAL4 candidate qualification

Status: **NOT READY**. Independent review and qualification of an actual v1.4.2 RC remain required.

The combined source is `a9d27bf33c64ad109158b23e243f21ae7436ef8f` (tree `6d417858e4f218f3b65288d8ef58e24df0847a99`). Evidence below applies to that source and the archive identified in [REL01](../../REL01/a9d27bf/REPORT.md). Later documentation commits do not change the tested runtime.

## Scope

The combined run exercises the goal lifecycle and verification suites, role routing, stable prompt prefixes, child memory, hunk feedback and child detail streaming. The [composition fixture](composition.mjs) additionally exercises these components together in a disposable linked worktree. It uses synthetic evidence and does not establish independent acceptance of a real goal.

| Scenario | Evidence to assess |
|---|---|
| G01 | Goal command wiring, options and lifecycle tests |
| G02–G03 | Goal check evidence, verification and completion tests |
| G04–G05 | Goal reducer, durable goal and progress tests |
| G06 | Stable prompt prefix and context regression tests |
| G07 | Driver identity, ledger propagation and entry integrity tests |
| G08 | Goal verification, worktree identity and receipt tests |
| G09 | Rust protocol and view tests; installed PTY matrix |
| G10 | Installed smoke, restart journeys and composition fixture |

## Results and limitations

All commands used isolated HOME and XDG directories and a clean detached source snapshot. The Rust target was isolated per worktree. The local host had Node 24.11.1, Node 22.24.0, Git 2.43.0 and no usable systemd user manager. Git is below the acceptance preflight requirement of 2.55+. No sandbox was disabled.

| Command or gate | Result |
|---|---|
| `make build` | PASS on the preceding implementation commit; the pinned package build also compiled TypeScript at the source SHA above. |
| `make test-ci` on Node 24 | FAIL, exit 2. Rust workspace passed; terminal scope and security gates passed. One CLI shard reported 4,606 passes, 77 failures and 24 skips. Another completed segment reported 2,929 passes, 16 failures and 2 skips; `provider_connect.test.ts` timed out. Counts are per reported segment, not a complete suite total. |
| `make test-ci` on Node 22 | INTERRUPTED after Rust passed and CLI tests started. The local run was stopped and its fixture mount cleaned up because the host lacked the required Git and resource manager and the Node 24 run took nearly two hours. The full Node 22 and 24 CI shards are required on the PR merge commit. |
| `cargo clippy --locked --manifest-path core/Cargo.toml --all-targets -- -D warnings` | PASS |
| `bash scripts/smoke-package.sh <archive>` | PASS against the archive in REL01 |
| `python3 cli/test/fixtures/goal_tui_pty.py <installed-tui> <node>` | PASS at 85, 119, 120 and 140 columns |
| `python3 scripts/tui_installed_matrix.py <installed-root>` | Completed 30 cells across five terminal profiles and six sizes; each exited, rendered text and entered and restored the alternate screen. This is a display smoke, not full scenario acceptance. |
| `NEXUS_CORE_BIN=<installed-worker> node --import tsx --test test/p10_real_worker_process_restart.test.ts test/p10_real_worker_process_crash_recovery.test.ts` from `cli/` | PASS, 2 tests. Real worker writes and lost acknowledgements are exercised across CLI process restart; the CLI harness uses source imports. |
| `node <composition.mjs>` from the clean snapshot | PASS after correcting the fixture to tag scoped memory. The first attempt failed its memory scope assertion. |

The four new goal qualification tests passed in the Node 24 run. The combined run also failed goal lifecycle and driver restart cases, provider and tester qualification cases, and sidecar negotiation tests. In particular, the protocol test expects `goal.progress` to be a command although it advertises an optional `session.state.goal` feature. The SDK surface table also lacks the child subscription commands and events. Some flight tests reported that Git metadata was unavailable. These observations do not establish a single cause for all failures.

The composition fixture checks a linked worktree, route-change refusal, a 12-turn prefix replay, scoped memory invalidation, child detail isolation, hunk rejection and a concurrent edit. It uses synthetic records; it does not replace a successful installed goal seal followed by drift, independent review, or an actual v1.4.2 RC. Operator documentation review and cross-version peer acceptance remain pending. D280–D286 remain open in the defect register with their candidate evidence.
