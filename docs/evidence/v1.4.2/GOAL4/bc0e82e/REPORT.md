# GOAL4 integration candidate

Status: **NOT READY**. Independent review and a v1.4.2 RC remain required.

Source: `bc0e82ea1f2b6644efdc2d3e4ade7b646acbbbac`, tree `57b88f2df98d9b3c2a299d5a6216e4805e11eadf`. [REL01](../../REL01/bc0e82e/REPORT.md) records the archive and checksums. [Earlier candidate](../8b4be31/REPORT.md) preserves prior results.

## Validation

- The full CI run 51435421395 at `b1c0eb4d2b1cb59187d83d035995ade2a826ea4f` passed all 15 jobs: Node 22 and 24 shards and gates, Linux, macOS and diff coverage.
- The preceding head's CodeQL scan reported a password hash alert for the OAuth account identifier in the prompt fingerprint. The runtime now uses a process local opaque account marker. The TypeScript build and prompt prefix suite passed on Node 22 and 24 (10/10 each). A fresh scan and CI run are required for this source.
- The role routing, child memory, hunk feedback, child streaming, prompt prefix and goal qualification suites passed 41/41 on each Node version on the preceding runtime. The convergence fixture passed 5/5 on each version after its sandbox correction.
- The exact archive passed `bash scripts/smoke-package.sh <archive>`, goal PTY checks at 85/119/120/140 columns, and `python3 scripts/tui_installed_matrix.py <installed-root>` (30/30 cells).
- With `NEXUS_CORE_BIN` set to the installed worker, `node --import tsx --test test/p10_real_worker_process_restart.test.ts test/p10_real_worker_process_crash_recovery.test.ts` passed 2/2 from `cli/`. The CLI processes use the source harness; the worker is from the archive.
- Earlier local combined runs failed or were interrupted; see the [combined run](../a9d27bf/REPORT.md). Rust clippy passed. The linked worktree composition fixture passed with synthetic evidence, which does not qualify an installed goal seal.

The installed archive reports 1.4.1-rc.2. Full installed G10, compatible prior records, operator documentation review and independent RC acceptance remain open. D280–D286 retain their existing identities.
