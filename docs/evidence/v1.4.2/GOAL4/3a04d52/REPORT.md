# GOAL4 corrected candidate

Status: **NOT READY**. Independent review and qualification of an actual v1.4.2 RC remain open.

Source: `3a04d52fd35cd3de39934efb3279bc0c97cc123b`, tree `b979b9d3acfbc5cff5389320729e26b7e4eca112`. This commit corrects explicit types in goal recovery and hunk feedback. The [protocol correction](../ecfbe11/REPORT.md) and [combined run](../a9d27bf/REPORT.md) preserve earlier evidence. The candidate archive is recorded in [REL01](../../REL01/3a04d52/REPORT.md).

## Static and focused checks

The preceding CI run failed the no-new-any gate in the handed-off goal recovery code. Typed guards replace those annotations.

| Command | Result |
|---|---|
| `make lint` and `npm --prefix cli run build` | PASS |
| `node cli/scripts/check_no_new_any.mjs --base origin/release/v1.4.2` | PASS |
| Focused hunk feedback, persistence, operation CLI and goal qualification tests | PASS, 54 tests each on Node 22 and 24 |

The client tool grammar and prompt serialization characterization tests were subsequently updated to reflect the stable ordering: 34 tests passed on each of Node 22 and 24. The packaged runtime is from the source commit above; those later test changes do not alter it.

Each local test used a disposable HOME and XDG directories. The full CI matrix must run on the updated PR head. The previous local Node 24 run failed and the local Node 22 run was interrupted; see the combined report for failures, timeouts, environment limitations and the scope of the installed checks. The protocol correction does not resolve those other failures. D280–D286 remain open pending independent review and installed RC qualification.

## Installed candidate

The pinned Linux package build and outer and inner checksum verification passed. Installed test results are recorded in REL01. The earlier linked worktree composition fixture passed with synthetic evidence; it does not establish a successful installed goal seal or independent acceptance.

Against this exact archive, `bash scripts/smoke-package.sh <archive>` and `python3 cli/test/fixtures/goal_tui_pty.py <installed-tui> <node>` passed at 85, 119, 120 and 140 columns. `python3 scripts/tui_installed_matrix.py <installed-root>` completed 30 cells; each rendered text, exited and restored the alternate screen. The two real worker restart tests passed with `NEXUS_CORE_BIN` pointing to the installed worker. The CLI harness for those tests imports source.
