# GOAL4 integration candidate

Status: **NOT READY**. The combined qualification and independent RC review remain open.

Source: `8b4be31369d8b157aa568cc1320ba758753192d3`, tree `ff2cf529f596a89bb6c4cc709ab96c617dad794c`. [REL01](../../REL01/8b4be31/REPORT.md) records the archive. Earlier attempts remain in [the combined run](../a9d27bf/REPORT.md) and [the previous candidate](../3a04d52/REPORT.md).

## Integration corrections

The preceding CI run passed both static gates, diff coverage and macOS, but failed Node 22 and 24 shards. Goal tests now distinguish the scheduler status from the goal verdict. Protocol recordings and reference tables include child events and the state emitted after initialization. Fixture commands use an enforcing sandbox for child memory isolation. Worker observers are preserved when child details are streamed, so tool events reach the worker log.

The local goal lifecycle, protocol documentation and receipt tests passed. The sandboxed completion invariant and provider workflow tests passed except for a credential fixture, subsequently corrected to set its subprocess XDG home. The corrected credential fixture passed on Node 22 and 24 with isolated test credentials. The fault, restart, session resume and workspace status regression group passed 58/58 on Node 24. The full CI matrix on the new head remains required.

The TypeScript build and no-new-any gate passed. Earlier local `make test-ci` on Node 24 failed and Node 22 was interrupted; see the combined run for commands, counts and host limits. No successful installed goal seal or independent acceptance is established by the synthetic composition fixture.

## Installed checks

The exact archive in REL01 passed `bash scripts/smoke-package.sh <archive>`, and `python3 cli/test/fixtures/goal_tui_pty.py <installed-tui> <node>` passed at 85, 119, 120 and 140 columns. `python3 scripts/tui_installed_matrix.py <installed-root>` rendered, exited and restored the alternate screen in 30/30 cells. The two real worker restart tests passed with `NEXUS_CORE_BIN` set to the installed worker; the CLI test harness imports source.

## Focused regression results

The previously failing team, TDD and durable continuation cases passed on both Node versions. The linked worktree [composition fixture](../a9d27bf/composition.mjs) passed on Node 22 and 24 against the current runtime; it uses synthetic evidence. The goal qualification, child detail and prompt prefix suites passed 20/20 on each version. The credential fixture disables access to the host keychain and uses its disposable config file.
