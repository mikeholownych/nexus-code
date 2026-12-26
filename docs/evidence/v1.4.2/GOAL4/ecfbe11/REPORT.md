# GOAL4 corrected candidate

Status: **NOT READY**. Independent review and qualification of an actual v1.4.2 RC remain open.

Source: `ecfbe11e9d5226f829f6d38de7ab83b76517a4c3`, tree `770466c00be75641d19e471c85b1cef26d60407c`. This commit changes the protocol comment, its capability test and the SDK and protocol documentation. Runtime behavior is unchanged from the [combined run](../a9d27bf/REPORT.md). The candidate archive is recorded in [REL01](../../REL01/ecfbe11/REPORT.md).

## Protocol correction

The earlier PR CI static gates failed because `goal.progress` advertises the optional `session.state.goal` snapshot, while the test required it to be a command. The test now checks that property and still requires every other capability to name a published command. The SDK surface inventory now lists the child subscription commands and events.

| Command | Result |
|---|---|
| `cd cli && node --import tsx --test test/protocol_schema.test.ts test/sdk_surface.test.ts` | PASS, 10 tests each on Node 22.24.0 and 24.11.1 |
| `npm --prefix cli run build` | PASS |
| `node cli/scripts/check_sdk_first.mjs --base origin/release/v1.4.2` | PASS, including 13 protocol parity tests |

Each local test used a disposable HOME and XDG directories. The full CI matrix must run on the updated PR head. The previous local Node 24 run failed and the local Node 22 run was interrupted; see the combined report for failures, timeouts, environment limitations and the scope of the installed checks. The protocol correction does not resolve those other failures. D280–D286 remain open pending independent review and installed RC qualification.

## Installed candidate

The pinned Linux package build and outer and inner checksum verification passed. Installed test results are recorded in REL01. The earlier linked worktree composition fixture passed with synthetic evidence; it does not establish a successful installed goal seal or independent acceptance.

Against this exact archive, `bash scripts/smoke-package.sh <archive>` and `python3 cli/test/fixtures/goal_tui_pty.py <installed-tui> <node>` passed at 85, 119, 120 and 140 columns. `python3 scripts/tui_installed_matrix.py <installed-root>` completed 30 cells; each rendered text, exited and restored the alternate screen. The two real worker restart tests passed with `NEXUS_CORE_BIN` pointing to the installed worker. The CLI harness for those tests imports source.
