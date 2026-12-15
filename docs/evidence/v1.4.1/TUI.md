# v1.4.1 TUI source qualification

Local changes integrated from `61a7313fba0c9b94c9f7cd5e6c1e0bd2422e8730` through `7fa0b60e57e27a7eafa6a99e62c5ce66df2d40d7`, Linux x86-64, Node 22.22.2 and 24.11.1. Each run uses a disposable home and isolated XDG paths. Rust uses `core/target` in this worktree. See [test groups R, W, C, G and H](../../TUI_REDESIGN_V1_4_1.md#verification-commands). Fixture providers only.

## Integration

The release branch advanced 24 commits from `2bc5ec24e`. After a checkpoint including untracked files, a fast-forward preserved the entire release history. Manual resolutions retained integrator event loss reporting, WP11 annotations and T16, UI dependencies, the protocol ledger and both sets of release notes. Schema and wire fixtures reflect the combined surface. A further fast-forward to `f9fa31885` changed only `cli/test/integrator_events.test.ts`. The focused rerun includes that file. WP10 arrived at `5164a7441` with integrator schemas, admission, handshake and two additional test files. Both runtimes rebuilt, checked `node cli/scripts/gen_integrator_schema.mjs --check` and exercised the combined doctor, integrator, wire, schema and protocol documentation tests (129 per runtime including focused reruns). The next fast-forward to `393e58d29` touched only CONTRIBUTING.md. WP12's release notes, gate status and loop-guard scope were retained at `ec4021ab5`. The docs-only checkpoint was reapplied cleanly. The duplicate-read guard arrived at `7fa0b60e5`. Its convergence fixture uses fresh reads where needed and retains the separate budget adjustment in the findings-recovery fixture. The 39 upstream commits since `2bc5ec24e` are ancestors of the local head. No release version changed.

## Inspector checks

- `cli/test/tui_inspector.test.ts` exercises a real sidecar attachment. A second edit to one path produces one net delta, deleting that new file clears the total, unrelated files stay out and binary line counts are unknown. Unavailable or mismatched history falls back to labeled observations. The first 100 file details travel separately from the complete totals.
- `cli/test/worktree_gate_status.test.ts` exercises the real receipt, wrong tree and waiver history. The gate still authenticates the exact branch, commit and tree. A historical waiver only records branch and commit. Its amber scope and reason cannot replace a receipt, authorize another merge or make a modified tree green.
- `inspector_separates_session_totals_and_historical_waivers_from_proof` and `inspector_only_greens_a_correlated_authenticated_gate` check rendered text, colors, mismatched identities, pending and verified responses. An older sidecar without proof stays unverified.

## Terminal matrix

`idle_surface_survives_terminal_resize_round_trips` draws each idle state twice at 160×48 → 40×10 → 80×24 → 119×30 → 120×24 → 23×6 → 160×48 in RGB, indexed, 16-color and mono. It compares the buffer and cursor, including the restored frame. Delegate fixtures cover focused and unfocused success and failure.

A local PTY probe launched the release snapshot renderer at each of those six distinct sizes. It decoded frames with `Screen` from `cli/test/helpers/tui_pty_driver.py`, compared text across profiles, inspected SGR and checked alternate-screen exit. All 36 combinations passed. The rebuilt binary also passed all six sizes with LC_ALL=C and TERM=dumb (42 total).

| Environment | Observed semantic colors |
| --- | --- |
| xterm-256color with COLORTERM=truecolor | RGB |
| xterm-256color | Indexed |
| TERM=linux | Terminal defaults |
| NO_COLOR=1 or TERM=dumb | No colors |
| NO_COLOR=1, NEXUS_COLOR=truecolor, COLORFGBG=0;15 | Explicit RGB override |

The first probe expected basic ANSI on Linux. The intentional semantic fallback in `theme.rs:223` uses terminal defaults instead. Correcting that probe expectation required no runtime change. A private tmux server restored the header after 120×24 → 40×10 → 120×24. The light-host check simulated background hints only. Unicode was exercised. Under LC_ALL=C, `--plain` emitted no ANSI escapes but retained Unicode drawing characters. Strict ASCII-only output is unavailable. Physical light terminals and installed Linux/WSL2 artifacts were NOT RUN. Installed qualification belongs to WP13.

## Commands and results

- `cargo clippy --locked --manifest-path core/Cargo.toml --all-targets -- -D warnings`, `NEXUS_FMT_BASE=HEAD bash scripts/check_fmt.sh` and group R passed (453 tests).
- Both runtimes passed `npm --prefix cli run build`, `npm --prefix cli run test:scope` and the schema and sample generators with `--check`. The commit-only SDK check skipped at equal heads. The working-tree scan included untracked sources and found no new unlisted bypass or missing SDK requirement.
- The full test selection uses `listCliTestFiles` and four partitions via `node scripts/run_tests.mjs` per runtime. The evaluator fixture group runs separately under `bash scripts/with-ci-fixtures.sh`. Group C runs separately against the release TUI and built sidecar with other test workers active. The aggregate CI target and installed acceptance are separate gates.

### Initial failures and disposition

- The inventory helper was group-writable. The evaluator refused to run. After verifying its Git contents, local permissions were tightened to 0644. No sandbox setting changed.
- The extended delegation schema left the manual compaction fixture with 5,000 usable tokens and 5,174 already active. Raising only that fixture's context to 8,192 let the two tool calls execute before manual compaction. Archive and recovery assertions are unchanged.
- Four wire recordings initially lacked the new zero-file snapshot. Regenerate with `NEXUS_WIRE_RECORD=1 node --import tsx --test test/protocol_wire.test.ts` from `cli` and replay without recording.

- The low-yield pressure case at 7,600 tokens made four compactions. It now reserves 8,600 tokens for the expanded schema, asserts that all 12 tool exchanges and the completion ran, and retains the three-compaction ceiling. The findings-recovery case previously truncated the requested finding to 408 characters. At 18,000 tokens both runtimes demonstrated eviction, accurate disclosure and recovery. No production limits changed.
- The original doctor probe warned that the binary predated a Rust test edit. Rebuilding and repeating Clippy, R and both launch checks passed. A concurrent dist rebuild briefly exposed an incomplete module to the audit suite. The full audit test file passed on both runtimes against the finished build. Flight recorder and sandbox event fixtures with non-repository paths needed private temporary storage outside a shared directory with a stray Git marker.
- The pytest verifier fixture still expected the older direct executable. The selector at `cli/src/tester.ts:135` uses `python3 -m pytest` since `eabb96306`. Both runtimes passed the corrected command assertion and the unchanged hostile configuration checks.

### PTY load runs

The initial Node 24 run passed 5/7. Slow inference was still at “waiting for the agent” at capture and the busy resize missed the inference phase. The initial Node 22 run passed 6/7 with 110 bytes in the post-cancel interval. The drivers now wait for visible inference and the final WP7 verdict on the fixture's main checkout. The 2 s surface, 3 s maturity and 1.5 s post-cancel windows still require exactly zero bytes.

The second runs each passed 6/7. The first 35+ step turn exceeded 180 s under concurrent suite load. Repeating surface and maturity together against the rebuilt binary passed 2/2 per runtime under concurrent load, including all three zero-byte checks and the idle CPU limit. The previous source revision's 136-byte observation remains recorded in the plan.

Release-mode TUI SHA-256 `99a055b5a39d606bc5b1957d6ce198157aa16f80944160cd5f2d538c01819429`. Built sidecar entry file SHA-256 `01db0b71cf0f48b1bdd71ec62fa6247b45275987d5c785e61f84b32d6b2d7f71`. These identify local build outputs only.

- Four debugger snapshot tests caught a batch preflight regression for executors without an input preparation hook. Sharing bounded dependency evidence between preflight and direct execution restored the single-failure path and the existing multiple-failure refusal. The six targeted debugger and atomic dispatch checks passed per runtime.
- A standalone copy of each Node binary outside the private sandbox /tmp mount let both runtimes exercise the network bridge and the evaluator's system npm fallback. Node 22's initial /tmp binary was invisible inside Bubblewrap. The bundled Node 24 npm layout returned status 127 during the pinned typecheck probe. Neither test disabled isolation.

## Full TypeScript run and retries

Each runtime covered 698 selected files across runs. The initial four partitions covered 686 distinct files. Three shared evaluator files, six PTY files and the new inspector, doctor-integrator and integrator-schema files ran separately. The broad jobs read the worktree while integration was ongoing. The later isolated snapshot used the same application source, release binary, generated CLI and dependencies. These results do not constitute a single clean CI run on a committed revision.

| Runtime | Initial partition results in order (completed segment failures / tests) | File watchdog expirations |
| --- | --- | --- |
| 22.22.2 | 3/1669, 8/1900, 4/1669, 44/2161 | 6 |
| 24.11.1 | 1/1669, 8/1900, 4/1604, 42/2472 | 6 |

Every initial partition exited 1. The counts omit interrupted segments. The reports also contain intentionally failing nested test fixtures. Do not add retries to these counts. The runtime's existing conditional skips were retained.

- Both hit file deadlines in `compaction_continuity` (960 s), `verify_hostile` (720 s), `context_convergence`, `verify_command` and `durable_continuity` (300 s each). Node 22 also hit 300 s in `team_convergence` and Node 24 in `nonprogress_recovery`. The 310-step case had already passed on both. Its remaining file cases and the timed-out groups ran separately via `node --import tsx --test`, retaining test-level assertions and deadlines.
- Retry groups included the real fixture runner `bash scripts/with-ci-fixtures.sh -- bash -c 'cd cli && node scripts/run_tests.mjs test/{eval_hardened,eval_integrity,eval_version_probe_storage,evaluator_cgroup_limits}.test.ts'` (65/65 each), the durable operation, integrator event and wire files (55/55 each), and the compaction, convergence, verify-command and protocol documentation cases (116 per runtime including the corrected recovery case). Both hostile-verification runs covered 46 cases including the corrected pytest probe. Team, operation recovery, nonprogress and cancellation cases passed across retries.
- Repeated affected tests under private temporary roots outside the stray Git marker. These included audit bundle, command and export, flight sanitation and replay, hash chain, sandbox events, extension audit and worker cancellation. The one-shot fallback sometimes aborted before the worker had written its PID file under heavy load. On both runtimes `node --import tsx --test --test-concurrency=1 test/{critical_complexity,flight_sanitization,hash_chain,p10_tool_deadline,schedule_examples,startup_unreachable_e2e,turn_deadline_abort,delegation_preflight,agent_observer,tui_inspector,worktree_gate_status}.test.ts` passed 83/83. The 100 ms cancellation timer is unchanged.
- The complexity gate initially reported 11 → 12 decisions in the tool dispatcher. Extracting `toolPresentation` reduced that measure to 4 with the original baseline. No gate thresholds changed.

### Additional compatibility finding

The combined W/G/H run in a nonstandard temporary root passed 484/485 per runtime. The linked-worktree isolation assertion at `cli/test/worktree_merge_waiver_tty.test.ts:96` failed under /var/tmp on both runtimes. The same failure reproduced from an untouched archive of `7fa0b60e5` on Node 24. The fixture passes under the normal /tmp root. General Bubblewrap confinement mounts host paths read-only and separately shields /tmp and the operator home (`cli/src/sandbox.ts:1434–1448`). A linked worktree outside these roots needs independent sandbox review. No mounting rules, waiver checks or assertions were relaxed. This observation remains open for release review.

### Scope of results

Initial runs used the active checkout, so their logs span source and fixture updates. The final isolated checks use a copy of the tracked and new files plus build outputs. Serial PTY runs used `node --import tsx --test --test-concurrency=1` with group C. Both runtimes passed 7/7 twice before the duplicate-read integration. Source coverage below includes focused retries. CI `make test-ci`, independent review, installed artifact checks and publication are NOT RUN.

## Final integrated snapshot

`7fa0b60e57e27a7eafa6a99e62c5ce66df2d40d7` plus unstaged and new source files. The Git fast-forwards after the Rust checks brought no additional Rust changes. The worktree and snapshot sources were compared before recording the results. Each row reports an independent group. Some test files occur in more than one row.

| Check | Node 22.22.2 | Node 24.11.1 |
| --- | ---: | ---: |
| TypeScript build, protocol schema, samples, integrator schema, scope fixtures | Pass | Pass |
| W and G, protocol docs, tool titles, surface driver and inspector | 161/161 | 161/161 |
| H, delegation preflight and operation Git | 324/324 | 324/324 |
| Execution tracking, repeated calls, context convergence, preflight, complexity, observer, inspector | 137/137 | 137/137 |
| C, serial PTY suite | 7/7 | 7/7 |

Run from `cli` with an isolated home. W/G, H and C used the standard /tmp root. The duplicate-read checks used private /var/tmp storage. The full-suite failures and additional temporary-root finding above remain part of the evidence. No single uninterrupted full-suite pass is claimed.

```bash
node --import tsx --test --test-concurrency=2 test/protocol{,_golden,_parity,_schema,_wire,_doc}.test.ts test/sidecar{,_projection,_diagnostic_redaction}.test.ts test/worktree_{gate_status,merge_waiver_tty}.test.ts test/tui_{titles,surface_driver_waits,inspector}.test.ts
node --import tsx --test --test-concurrency=2 test/{capabilities,delegation_contract,specialist_*,subagent_delegation_authority,vc9_subagent_needs_input,operation_concurrency,operation_runner_restart,operation_tool_budget,delegation_preflight,operation_git}.test.ts
node --import tsx --test --test-concurrency=2 test/{execution_tracking,repeated_calls,context_convergence,delegation_preflight,critical_complexity,agent_observer,tui_inspector}.test.ts
node --import tsx --test --test-concurrency=1 test/tui_{surface,maturity,diff,approval_input,multiline,model_picker}_e2e.test.ts
```

## Installed Linux qualification of `v1.4.1-rc.1` (2026-12-14)

Artifact `nexus-linux-x86_64-v1.4.1-rc.1.tar.gz` from the official release (SHA-256 `ad665117971611dfcda19809010d2e843d7ed21f2552bbcfbfbc87b3b10097ba`, `SHA256SUMS` verified, `compatibility.json` revision `272b3c46b743`). The installed `nexus-tui` has SHA-256 `2881e5485ecae50e4c9d30d871aeb96412447aad621a9397f94f1f0df82b01b8`. Host: Ubuntu 24.04, x86-64. The test sources come from the `v1.4.1-rc.1` tag. `core/target/release/nexus-tui` and `harness-core` are the installed binaries, `cli/dist` is a link to the installed `lib/cli/dist` and `NEXUS_HOME` names the install root, as the launcher sets it. Node 22.22.2 and 24.11.1, throwaway `HOME`, fixture provider, `--test-concurrency=1`. WSL2 and physical light terminals are NOT RUN.

### Results

| Case | Node 22.22.2 | Node 24.11.1 |
| --- | --- | --- |
| approval input (2 cases), surface, maturity, multiline | pass | pass |
| model picker | pass with no desktop keyring session; **fail** with one (the OS credential store refused the write) | pass with no desktop keyring session |
| diff (`tui_diff_e2e`) | **fail** | **fail** |

The first Node 22 run failed six of seven cases because the harness did not set `NEXUS_HOME`, so the worker found no installed core (`Worker isolation violation`). That log is retained as `INVALID SETUP`, not a product result.

**Finding (FAIL, installed `rc.1`).** `no redraw while idle` failed with 136 bytes on both runtimes and again on a single-file retry. The bytes redraw the inspector's verdict chip from pending to `N/A · no worktree` about a second after the turn ends. The gate check became a child process in #1363 (0.7 to 1.0 s here, measured through `inspectGateAsync`), and the driver waited 0.5 s. With a 3 s settle in a throwaway copy the same case passed with zero idle bytes, so the redraw is a single late update, not a loop. The source qualification above predates #1363, which is why it passed.

**Disposition.** `rc.2` changes the driver so the idle window opens only after every `gate.status` request has its `gate.status.result` (`wait_gate_replies` in `cli/test/helpers/tui_diff_driver.py`). The zero-byte assertion is unchanged. The late redraw itself is intended behaviour.

### Terminal matrix on the installed binary

`python3 scripts/tui_installed_matrix.py <install root>` launched the installed TUI with its sidecar at 40×10, 80×24, 119×30, 120×24, 160×48 and 23×6 under five profiles: truecolor, 256-colour, `TERM=linux`, `NO_COLOR=1` and `TERM=dumb`. All 30 runs entered and left the alternate screen, drew text, and the process was no longer running after the Ctrl+C and `/exit` sequence. The record does not show which input ended it. Truecolor emitted RGB only, 256-colour emitted indexed colour only, and the other three emitted no colour, as in the table above. Operands of SGR 38 and 48 are parsed as complete colour operations, and the script's `--self-test` covers that parser. The first pass used a looser pattern that counted RGB components as basic colours; this result is from a rerun of the same rc.1 artifact with the corrected parser (30/30 again).

### `rc.2` source reruns

On the `rc.2` branch with a release build, `tui_{surface,maturity,diff,approval_input,multiline,model_picker}_e2e` and `tui_titles` passed 11/11 on Node 22.22.2 and on Node 24.11.1, the protocol, golden, parity, schema, wire, doc, sidecar and dispatch files passed 127/127, and the `nexus-tui` suite passed 455/455 with `clippy -D warnings` clean. These are source runs.

### Installed Linux qualification of `v1.4.1-rc.2` (2026-12-15)

Artifact `nexus-linux-x86_64-v1.4.1-rc.2.tar.gz` from the official release (SHA-256 `95b90c7c79b9b54305ac89efd26a3e839a3c23d60d895f3ecc19760f8db71b75`, `SHA256SUMS` verified). The installed binary reports `1.4.1-rc.2 (bef36b3cb31a)`. The suite ran against the unpacked artifact with `NEXUS_HOME` set.

| Case | Node 22.22.2 | Node 24.11.1 |
| --- | --- | --- |
| `tui_{surface,maturity,diff,approval_input,multiline,model_picker}_e2e` (7 cases) | 7/7 pass | 7/7 pass |

`no redraw while idle`, which failed on `rc.1`, passes on both runtimes with the zero-byte assertion unchanged. The matrix script (`scripts/tui_installed_matrix.py`) ran six sizes under five colour profiles, and in all 30 runs the probe recorded both the alternate-screen enter and leave sequences and that the process exited without needing a kill. The probe does not record their order or the exit status. These results cover Linux x86_64 only. WSL2, physical light terminals, evaluator suites, T4 fault injection, macOS Seatbelt and other distributions were not run.
