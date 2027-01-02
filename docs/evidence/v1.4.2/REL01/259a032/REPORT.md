# REL01 candidate v1.4.2-rc.3

Decision: **NOT READY**. The published files are intact and the installed checks below pass. They do not cover every row in [READINESS.csv](../../../../v1.4.2/READINESS.csv), and no independent reviewer has signed off. Every row stays NOT READY.

| Field | Measured value |
|---|---|
| Source commit | `259a0328191d23ce80d7ebd0f9abacd53e2069c4`, an ancestor of `main` |
| Tag | `v1.4.2-rc.3`, signed, reported as verified by GitHub |
| Release run | [53252506856](https://github.com/mikeholownych/nexus-code/actions/runs/53252506856) |
| CI on the source commit | [53249527877](https://github.com/mikeholownych/nexus-code/actions/runs/53249527877), passed |
| State schema | 2 |

| File | SHA-256 |
|---|---|
| `nexus-linux-x86_64-v1.4.2-rc.3.tar.gz` | `9195f9fa7630b4f6d29e561a608fd82a2283260ad4836dfb41f817124c16f708` |
| `nexus-code-v1.4.2-rc.3-linux-arm64.tar.gz` | `399184ec702b2dbcdcfa864ae8529f7139541693a486edae604cc0f655f4ab34` |
| `nexus-code-v1.4.2-rc.3-macos-arm64.tar.gz` | `6da5aea4c3aac4437c1657fbcb09f17f49b2de419e4f350e5a4c5b407c283749` |
| `sbom.cdx.json` | `4aa3d1fcadec23e4f27c18c8d895e882de72c75716740c5511f1277b98e6bef8` |
| `install.sh` | `e4bfd270cb7e84a144c5f26531612ac2d90a83e76e1664549ed28d676b0126bb` |

## Published files

- Every published checksum file passes, and every download matches the digest GitHub reports.
- `MANIFEST.sha256` passes in all three unpacked archives.
- `gh attestation verify` passes for the Linux x86-64 archive with the source commit, tag and `release.yml` as the signer. The ARM64 archive, the macOS archive, the SBOM and `install.sh` have no attestation.
- `install.sh` is identical to the file at the tagged commit.

## Native installs

[Run 53258171159](https://github.com/mikeholownych/nexus-code/actions/runs/53258171159), from commit `05855ec5d6fa1110fb39fd683100f9b3ef2581f1` in [#1720](https://github.com/mikeholownych/nexus-code/pull/1720), downloaded the published archives by digest. All eight jobs passed on their first attempt.

| Check | Linux x86-64 | Linux ARM64 | macOS ARM64 |
|---|---|---|---|
| Install, version, uninstall | Node 22, 24 | Node 22, 24 | Node 22, 24 |
| rc.3, v1.4.1, rc.3, rc.2, rc.3 in one prefix, settings kept | Node 22, 24 | Node 22, 24 | Node 22, 24 |
| Goal inspector at 85, 119, 120 and 140 columns, clean exit | Node 22, 24 | Node 22, 24 | Node 22, 24 |
| `eval/package_runtime.test.mjs`, 6 of 6 tasks reach the provider | Node 22, 24 | not run | not run |

The provider is a scripted local server. These runs show that tasks start and finish. They say nothing about task quality.

## Linux x86-64 container checks

Run on the same archive, unpacked outside a checkout.

- `scripts/tui_installed_matrix.py`: 30 of 30 combinations of size and colour profile exit with status 0.
- A T3 launch runs a command and returns its output. A `researcher` helper reads a file and its result reaches the agent. The same helper is refused `run_command`.
- `eval/package_runtime.test.mjs`: the first three attempts failed because the evaluator refuses to run when it cannot read every directory it scans for compilers, and the container has two private platform directories under `/usr/lib` and `/opt`. With those two directories hidden in a private mount namespace, 5 of 5 tests pass. Nothing in the package was changed.

## CLI test suite on the published code

[Run 53263291024](https://github.com/mikeholownych/nexus-code/actions/runs/53263291024), from commit `a36ef4f9042a059b1048e5694aae2cbcf87851ed` in [#1720](https://github.com/mikeholownych/nexus-code/pull/1720), ran all 814 test files on Linux x86-64 with Node 22 and with Node 24. Tests import `cli/src/*.ts`. A Node load hook gave them the published `cli/dist/*.js` file of the same name instead, and the published `harness-core` and `nexus-tui` stood in for a build. In every process that had the hook, no import fell back to the source file. Test dependencies came from `npm ci`, not from the archive.

| Result, the same on both Node versions | Tests |
|---|---|
| Passed | 11,212 |
| Failed | 17, in 5 files |
| Skipped by the tests themselves | 16 |

All eight jobs are red. Six contain the failures below. The two `2 of 4` jobs had no failing test: the last command of the job's own summary script found nothing to list and returned 1.

| File | Failed | Cause | Check after the run, Node 22 and 24 |
|---|---|---|---|
| `sidecar_socket.test.ts` | 7 | The load hook | 13 of 13 pass |
| `sidecar.test.ts` | 7 | The load hook | 73 of 73 pass |
| `workspace_continuation.test.ts` | 1 | The load hook | 2 of 2 pass |
| `examples.test.ts` | 1 | The load hook | 9 of 9 pass |
| `lib_entry.test.ts` | 1 | The test looks for `.ts` file names | 8 of 9 pass, see below |

The sidecar starts only when the launched file is its own file. The hook loaded `sidecar.js` while the command line still named `sidecar.ts`, so it did not start. The later checks ran in the Linux container with a hook that also corrects that name. `lib_entry.test.ts` lists the source files that `lib.ts` loads, so it cannot pass on JavaScript files. Importing the published `lib.js` directly loads the same five modules and only Node built-ins (Node 22 and 24).

Some tests start the CLI in a process that does not inherit the hook, so that process ran the source. A trace in every source file found 22 such files among the 449 that start a source file or a loader, directly or through a test helper: `audit_command`, `config`, `inference_transport`, `managed_policy_startup`, `managed_policy_verify`, `operator_config_startup`, `p10_job_stop_crash_recovery`, `p10_process_crash_recovery`, `p10_provider_crash_recovery`, `p10_real_worker_process_crash_recovery`, `plain_output`, `policy_cli`, `provider_cli`, `provider_connect`, `provider_wait_resume`, `quality_change_store`, `retention_startup`, `run_failure_reason`, `session_archive_bounds`, `suspend_resume_acceptance`, `v132_02_acceptance_closure` and `v132_03_acceptance_closure`. They ran again on Node 22 and 24 in the Linux container, on a copy where each file in `cli/src` holds the published JavaScript under its `.ts` name, so no process could load the source. All 22 pass on both. [rerun.sh](rerun.sh) prepares that copy and runs them, and [rerun.txt](rerun.txt) is its output. One case in `p10_process_crash_recovery` first failed on both, because the container's first process does not collect finished processes. It passes in a process namespace that does. The same copy gives the same results as the table above for its five files.

An earlier pass in the Linux container covered 803 files on Node 22: 737 passed and 66 did not, with npm, Cargo and the resource-control service missing there. The GitHub run above replaces it.

One defect was found: `--continue` with `--resume` is refused with status 1, but the command prints a Node stack trace instead of a plain error.

Most skipped tests need macOS. The rest need a Docker image, a system keyring, a live model, a built package or another special host, including the one that sends allowlisted HTTP and HTTPS requests through the sandbox proxy.

## What the suite covers of the plan

Every file below ran against the published code above and passed, apart from the load-hook failures explained there. This maps tests to requirements. It does not qualify a row: [ACCEPTANCE.md](../../../../v1.4.2/ACCEPTANCE.md) also asks for installed or live checks, listed under "Still open", and for an independent reviewer. File names are in `cli/test/` and end in `.test.ts`. "Rust tests" ran from source in the CI run on the tagged commit.

| Case | Tests | Still open |
|---|---|---|
| G01 | `goal_lifecycle`, `goal_options`, `goal_command_wiring` | None found |
| G02, G03 | `goal_pa3_completion`, `goal_check_evidence`, `goal_verification`, `goal_qualification` | None found |
| G04, G05 | `goal_reducer`, `goal_durable`, `goal_lifecycle`, `nonprogress_recovery` | None found |
| G06 | `stable_prompt_prefix`, `tool_output_mask`, `session_archive_bounds` | None found |
| G07 | `goal_driver_identity`, `goal_ledger_propagation`, `operation_entry_integrity` | None found |
| G08 | `goal_verification`, `worktree_gate_status`, `completion_receipt_binding` | A signed check in a linked worktree with the installed command |
| G09 | `goal_tui_pty`, Rust tests, installed goal inspector at four widths | An older peer with the installed terminal app |
| G10 | The install, rollback and evaluation checks above | One installed journey through crash, restore, denial, successful seal and later drift |
| R01–R03 | `rules_discovery`, `rules_config`, `rules_imports`, `rules_resolution`, `project_rules_imports` | The same cases with the installed command |
| R04–R06 | `rules_scope`, `rules_scoped_activation`, `rules_resolution` | The same cases with the installed command |
| R07, R08 | `rules_required_checks`, `worktree_gate_status` | The same cases, with a linked checkout, with the installed command |
| R09 | `rules_init`, `rules_resolution` | The same cases with the installed command |
| R10 | `tui_inspector`, Rust tests | The rules view of the installed terminal app at four widths |
| C1, M1 | `tool_output_mask`, `task_state_v2`, `session_durable_fields`, `session_archive_bounds` | Counts recorded before and after a forced restart |
| M2, M3, DX1 | `knowledge_memory_controls`, `knowledge_suggestions`, `knowledge_operation_evidence`, `knowledge_command` | DX1 in the installed terminal app at four widths |
| C2, Q1, Q2 | `process_identity`, `delegation_preflight`, `specialist_profiles`, `operation_semantic_conflict`, `worktree_gate_status` | The recorded launch and signal counts |
| C3, DX4 | `context_inventory`, `provider_file`, `provider_safety`, `stable_prompt_prefix` | First-token times on a local model, and six roles with separate recording endpoints |
| DX2 | `rules_init`, `rules_resolution`, Rust tests | The installed terminal app at four widths |
| DX3 | `delegation_contract`, `subagent_delegation_authority`, Rust tests | Two delegates at once in the installed terminal app |
| Q3 | `session_diff_review`, `worktree_gate_status`, `tui_diff_e2e`, Rust tests | An interrupted review in a linked worktree |

"None found" means that reading the plan's wording against the test names showed no missing installed or live check. It is not an independent review.

The combined scenario in ACCEPTANCE.md has not been run.

## The 513 fixed defects

[defects.csv](defects.csv) lists the test files for each entry of [DEFECTS.csv](../../../../v1.4.2/DEFECTS.csv). Every fix commit is an ancestor of the tagged commit.

| Evidence | Defects |
|---|---|
| CLI test files named in DEFECTS.csv, run against the published code | 405 |
| CLI test files changed by the fix commit, run against the published code | 82 |
| Rust tests added by the fix commit, run from source only | 26 |

The mapping is by file, found by script. It does not show that a given test fails without its fix. D14 to D17 named merge commits that only changed the plan. Their rows now name the commits with the code and the test files.

## Not covered

- An evaluation under a separate account (`runAs`). Qualification requires it and Nexus cannot start its command sandbox there.
- Live models, Windows, WSL2 and system keyrings.
- The CLI test suite on Linux ARM64 and macOS with the published code.
- The "Still open" column above.
