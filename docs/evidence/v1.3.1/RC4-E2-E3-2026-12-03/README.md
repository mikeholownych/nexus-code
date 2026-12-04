# v1.3.1-rc.4 E2 and E3 qualification evidence

Measured 2026-12-03 on `mike-dev` (`10.0.8.95`), Ubuntu 24.04.5 x86-64, Node 24.23.0. This packet is partial qualification evidence; it does not establish G6 or release readiness.

## Candidate identity

- RC tag/source: `v1.3.1-rc.4` / `01bae93b5ef9f8e8e4e8222b7b87396f5b49aa28`.
- Workflow-built Linux archive SHA-256: `61eae513c3b7077849b7985a32573df795d9658d8e15a5a7724705ad03793930`.
- Installer SHA-256: `e415321553630d4b102bb19ca3e93813bc8ac6f148d2eae1e63a1876f5cf33b2`.
- The installed TUI, sidecar, and CLI entrypoint hashes match the files extracted from this archive: `nexus-tui` `f35b702eab1c9e29fbac22aab9fc84d1bc9fad8a070ad32be7a1b0f79c97e11f`; `sidecar.js` `a372af0d28718b9b7b469839fb85ebc30dae8b36fbb631cf7b8330af228a46fd`; `index.js` `527f15bc4dd4f25448d12f0af865e029b253c547dcc4f2f5c238f737839e54c6`.

## E2 install and lifecycle

- The existing RC4 fresh-install matrix passed 8/8 cells: Ubuntu 22.04, Ubuntu 24.04, Debian 12, and Fedora 40 on Node 22.23.3 and 24.23.0. All eight `exit.txt` records are `docker_exit=0`. Their per-cell doctor results and logs remain in the private run record until the release evidence bundle is finalized.
- The exact RC4 installer smoke passed with Node 24.23.0 and isolated `HOME` (`INSTALLER_SMOKE_PASS`, exit 0). A first invocation selected host Node 20.20.2 and correctly stopped at the installer prerequisite; it is retained as an environment/setup failure, not a product result.
- A local HTTP fixture served the exact RC3 and RC4 archives and installers. On an isolated prefix and HOME, installer-driven RC3→RC4 upgrade, rollback to RC3, same-version repair, and documented manual uninstall passed. Upgrade retained the RC3 package; config and user data survived upgrade, rollback, and uninstall; repair restored `lib/cli/dist/index.js` to its original digest. The captured summary is in [`e2-lifecycle.txt`](e2-lifecycle.txt).
- The lifecycle sequence ran on the Ubuntu 24.04.5 host with Node 24.23.0. The full cross-platform lifecycle matrix is not complete, so ACC-PLAT remains partial.

## E3 installed-RC scripted PTY scenarios

The scenarios reused the project scripts under `docs/v1.0.0/evidence/D_pty/`. The private harness copy was pointed at the installed RC4 `nexus-tui`, `sidecar.js`, and `index.js`, set `NEXUS_HOME` and isolated workspace trust, and updated the old REPL prompt matcher to the currently displayed `[y/N/d/a]`. The local mock gateway was used; no live inference or paid service was used.

| Scenario | Measured result |
|---|---|
| s1 unreachable endpoint | PASS: names `http://127.0.0.1:9/v1`, suggests `/connect`, and returns to a usable prompt. |
| s2 approval with typing, paste, burst at 40×14 | PASS: stray input did not execute the write; deliberate `y` did. Text typed during the running turn was shown as applied steering. |
| s3 completion | PASS: the changed file was created; the TUI displayed `Done · not verified` and explained that no test command was configured. This is the human-readable UNVERIFIED outcome. |
| s4 Escape during tool | PASS: idle after 1.35 s. |
| s5 Ctrl-C during stream | PASS: idle after 2.21 s. |
| s6 queued steer then cancel | PASS: idle after 0.52 s; cancelled-turn steering was explicitly returned as not applied. The separate s2 run confirmed applied steering. |
| s7 resume | PASS: the previous conversation reappeared on resume and in `/sessions`. |
| s8 cancel tool then quit | PASS: the workspace-scoped process tree was empty after quit and remained empty after 8 s. |
| s9 quit during tool | PASS: TUI exited and the workspace-scoped process tree was empty after 6 s. |
| r1a lone Enter | PASS: the live approval prompt remained default-deny; lone Enter did not create the file. |
| r1d typed-ahead `y` | PASS: the approval prompt remained visible after the pre-prompt `y`; default Enter denied and the file remained absent. |

The initial PTY attempt used obsolete paths from the archived harness and failed before launching the candidate; it is not a product result. The first process scan was global and included the separate active T3 process. The final s8/s9 runs instead followed descendants rooted in the test workspace and found none after exit. An additional, non-required long steering run timed out and is not used to pass any row.

## Qualification boundary

These E2/E3 results apply to the exact RC4 package above. They do not qualify held-out T2/T3/T4, standalone profiles, independent acceptance, or exact-RC G6. T3 is a separate serialized local-inference run; its live aggregate status is recorded in the readiness summary. No T3 task rows or outputs are included here.

## Cross-environment lifecycle follow-up (measured 2026-12-03)

A containerized Ubuntu 24.04 / Node 24.23.0 lifecycle pilot using the published RC4 archive reached upgrade, rollback, and repair, but nexus uninstall refused before changing anything because both exact package trees contain empty npm package-scope directories absent from MANIFEST.sha256 (@babel, @esbuild, @types, @typescript). An earlier host lifecycle sequence passed; that mismatch is recorded rather than replacing the failure.

PR #1109 merged the packaging fix at 4ac471958be0ac779c35c750f4f3dce697b35c79. Its smoke test rejects empty directories, and the package builder removes empty directories before manifest and archive creation. A derived fixture made from RC3/RC4 file contents with empty directories removed passed package smoke and the Ubuntu 24.04 / Node 24 lifecycle pilot. This is regression evidence only: it is not a workflow-built candidate and does not qualify published RC4 or future RC5. Exact new-candidate lifecycle evidence remains outstanding.
