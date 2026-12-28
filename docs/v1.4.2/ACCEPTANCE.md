# v1.4.2 validation and release gates

**Scope change · owner decision, 26 December 2026** — Nexus Desktop moves out of v1.4.2 to a later release. The [installed scenarios](#installed-scenarios) T01–T08 and the platform cells in [READINESS_DESKTOP.csv](READINESS_DESKTOP.csv) no longer gate v1.4.2.

[READINESS.csv](READINESS.csv) is the initial register. **Every row starts NOT READY.** Proposed Desktop script names describe interfaces to implement. No Desktop runner or artifact exists in this planning slice. Replace roles with named custodians, placeholders with measured commands and exact inputs, and planned paths with real evidence before marking READY. Follow [release process](../RELEASE_PROCESS.md#validation-readiness-before-release-freeze) at kickoff and freeze.

## Execution rules

- Allowed states are NOT READY, READY, RUNNING, PASS, FAIL, NOT RUN and INVALID SETUP. Preserve every attempt. Record owner, independent reviewer, cost, command, exit, source and merge SHA, dependency versions, OS/arch, runtime/host digest, fixture hash, timestamps, evidence location and scope. A skip is never PASS.
- Preflight test hosts, keyrings, Windows SDK, macOS identities and notarization access, Linux sandbox prerequisites, both remote architectures, native modules, artifact retention, Git 2.55+, test ports, registry access, provider availability, reviewer capacity and sealed-corpus custody where applicable. No held-out payload goes into the repo or index.
- For each run use a new disposable HOME and XDG config, state, data and cache directories, isolated CARGO_TARGET_DIR per worktree and matching NEXUS_CORE_BIN. Preserve sandboxing, use ephemeral fixture ports, and never run deletion tests against operator state. Use clean snapshots for combined suites. Observe SUITE exclusivity even for targeted tests. Any live inference requires GATEWAY and the approved gateway. Never log credentials.
- Use the exact source selections from [each defect](DEFECT_REMEDIATION_PLAN.md#verification-and-handoff). From `cli/`, run affected TypeScript files with `node --import tsx --test test/<file>.test.ts`, then `npm run build` there. Run process-sensitive tests on Node 22 and 24. For Rust run affected locked tests, clippy and the matching release worker build. From the repository root run `make test-ci` after DR23–24 on a clean combined snapshot.
- Confirm inherited constraints at the tested `release/v1.4.2` SHA. [v1.4.1](../v1.4.1/PLAN.md) records a linked-worktree difference under /tmp and /var/tmp. Test visibility and write restrictions separately on both. Recheck S-2 network and G-7 status, installed Linux/WSL2 and keyring outcomes. Preserve the original residual limits until new results or an explicit owner decision supersede them.

## Installed scenarios

Run the following suite in every Desktop cell of the register. For each candidate download the actual workflow artifact, verify digest and platform signature before installation, record the host payload digest and test without a source checkout or a system Node/Nexus dependency. Use two disposable projects with the same name, unrelated staged edits, an ignored file and a known failing test. Capture independent file hashes, index entries, host process identities and expected outcomes.

| Scenario | Steps and pass condition | Requirements |
|---|---|---|
| T01 | Open the installed app via native launcher. Pick a host, verify its identity and root, exercise trust refusal, open two projects, resize panes and restore layout. Check keyboard-only paths, zoom, screen reader and status contrast. | DSK01–04 |
| T02 | Local cells validate packaged child lifecycle. SSH cells test first install, cached launch, mismatch, invalid signature, key change, interruption, concurrent activation and rollback. Count one persistent tunnel. Verify scope rejection and no effects on other roots. | DSK03–06 |
| T03 | Edit a Unicode filename with CRLF and no final newline. Search, replace with preview, navigate by symbol, rename and conflict with an external edit. Quit and recover a draft. Compare bytes, revisions and diagnostics. | DSK06–09 |
| T04 | Run a failing test, hit a breakpoint, inspect a variable, resize two terminals, cancel a task and disconnect during output. Verify actual process exit, no surviving descendants and correct failure taxonomy. | DSK09, 11, 16–17 |
| T05 | Attach two files, review model and budget, Plan then Execute. Deny, retry from a new request and approve once. Test unavailable waiver, changed policy, stale request, duplicate event and lost host. Verify no wrong-host writes or hidden provider calls. | DSK12–14, 16 |
| T06 | Review the patch, compare to Git, rerun tests, Verify and open the receipt. Stage just the desired delta, refresh the gate after a new edit, then try missing and mismatched evidence. Keep unrelated state byte-identical. | DSK08, 10–11, 15 |
| T07 | Disconnect during save and verification, exhaust stream credit, kill the client, expire the lease, reconnect and reconcile. Inspect redacted diagnostics. No replay, cross-host reply, secret or silent data loss. Measure the performance targets in SPEC.md. | DSK05–06, 13–17 |
| T08 | Update, simulate damaged runtime, recover the compatible version and uninstall. Check local and remote ownership, existing CLI, user preferences, projects and evidence. Record all artifact and SBOM identities. | DSK01, 17–18 |

## Goal qualification

Run [G01–G10](../GOAL_REDESIGN_V1_4_2.md#7-g4--regression-and-qualification-matrix) independently of Desktop. Capture the operation and goal verdicts, request counts by role, reserved and consumed budgets, branch/HEAD/tree identities, sanitized check evidence and validated receipt digest. Never retain the key. Preserve artifacts for rejected and interrupted attempts too.

- GOAL1–2 require isolated scripted runs with exact call counts, failure controls and archive/reload checks on Node 22 and 24.
- GOAL3 requires dual-entry restart fixtures, signed linked-worktree tests, Rust inspector tests and an installed PTY. Verify historical acceptance separately from current freshness.
- GOAL4 requires a clean combined rerun, compatible prior records and peers, operator documentation review and an installed CLI/TUI/worker run from the RC. Reconcile DR139–142 evidence per ID. A successful synthetic receipt test cannot qualify the installed gate.
- Candidate results and remaining qualification work are recorded in [GOAL4](../evidence/v1.4.2/GOAL4/bc0e82e/REPORT.md) and [REL01](../evidence/v1.4.2/REL01/bc0e82e/REPORT.md). These records do not grant promotion authority.

## Rules qualification

Run [R01–R10](../RULES_SYSTEM_V1_4_2.md#6-delivery-migration-and-acceptance) with isolated operator homes, disposable nested worktrees, legacy and configured filename modes, controlled manifests and a scripted provider. Keep source and installed outcomes separate.

- RULES1–2 require exact ordered contributor lists, exclusion reasons, bytes, estimated tokens and prompt digests before and after compaction on both supported Node lines. Check global and remote host separation. Never archive private source bodies.
- RULES3 requires independently counted command launches, refusals and evaluator calls, sanitized evidence and authenticated receipt checks on a linked checkout. Change an ignored override without changing HEAD or tree and verify stale proof detection through both entry points.
- RULES4 requires CLI/sidecar parity, idempotent initialization, no unsolicited execution, mixed-version compatibility and installed PTY evidence alongside goal status. Re-run all ten cases on the integrated candidate and attach an independent disposition.

## Continuity and quality qualification

Run all 13 P0/P1/P2 cases in [operator priorities](PLAN.md#operator-priorities) against the [memory and recovery contracts](../DURABLE_MEMORY_V1_4_2.md). Store redacted results under `docs/evidence/v1.4.2/<case>/<attempt>/` with exact commit, commands, platform, versions, artifact digest where installed and independent disposition. Every tier requires evidence.

Start with these existing suites under `cli/test/` and add integrated fixtures for the new paths.

| Cases | Regression suites |
|---|---|
| C1, M1 | `tool_output_mask.test.ts`, `task_state_v2.test.ts`, `session_durable_fields.test.ts`, `session_archive_bounds.test.ts` |
| M2, M3, DX1 | `knowledge_memory_controls.test.ts`, `knowledge_suggestions.test.ts`, `knowledge_operation_evidence.test.ts`, `knowledge_command.test.ts` |
| C2, Q1, Q2 | `process_identity.test.ts`, `delegation_preflight.test.ts`, `specialist_profiles.test.ts`, `operation_semantic_conflict.test.ts`, `worktree_gate_status.test.ts` |
| C3, DX4 | `context_inventory.test.ts`, `provider_file.test.ts`, `provider_safety.test.ts` and recorded adapter requests with synthetic prompts |
| DX3 | `delegation_contract.test.ts`, `subagent_delegation_authority.test.ts` and Rust card, protocol and live-state tests |
| Q3 | `session_diff_review.test.ts`, `worktree_gate_status.test.ts` and Rust diff and PTY tests |
| DX1, DX2 | RULES4 fixtures, Rust inline protocol, state, view and inspector tests and `scripts/tui_installed_matrix.py` |

- **C1, M1, M2, M3.** Use isolated HOME/XDG roots, two repositories, linked worktrees and a scripted provider on Node 22 and 24. Record revision IDs, counts, membership and token estimates before compaction, after admission and after forced restart. Compare to independent expected values. Never archive private memory bodies.
- **C2, Q1, Q2.** Use disposable process trees and trusted fixture keys. Count actual launches and signals, validate candidate identities and independently verify signed manifests. Test denial, tampering, crash recovery and cancellation as well as successful runs. Record unavailable platform coverage separately.
- **DX1, DX2.** Run installed PTY cases at 85, 119, 120 and 140 columns plus reduced height and monochrome. Check mixed peer versions, stale event rejection, accessible compact status, exact preview and unchanged files after cancellation.
- **C3.** Replay the same authorized fixture across at least ten turns including compaction and resume. Compare prefix lengths and digests with identical inputs and after individual changes to tools, rules, pinned facts, trust and route. Require exact stability for unchanged inputs and no stale bytes after invalidation. Record cold and warm first-token latency and available cache counters on a local backend. Mark unsupported counters explicitly.
- **DX3.** Inspect two simultaneous delegates at the DX1 widths. Inject duplicate, missing, excessive and late events, then reconnect. Assert bounded buffers, correct redacted inputs, current rule and waiver state, visible gaps, restored focus and no cross-child disclosure. Test a legacy peer.
- **DX4.** Exercise all six roles with distinct recording endpoints and synthetic credentials. Assert expected origin and model, no leaked headers, no default summary calls, no evaluator call after a failed check, and no unauthorized fallback on failure or resume. Verify route changes recompute context and preserve explicit usage limits.
- **Q3.** Comment, reject one of two independent hunks, interrupt, recover and undo in a disposable linked worktree. Compare file bytes and index before and after each step. Race a concurrent edit and a seal request. Require no stale write or pass, preserved user changes, explicit refusal for unsupported hunks and fresh proof after rechecking.
- **Combined scenario.** A scoped child finds a build constraint. Force compaction, interrupt and resume. Modify the source of the finding and an ignored rule. Require stale memory exclusion and fresh verification. Repair the fixture and compare final interactive and CI decisions. Verify that no action executed twice because of recovery.

## Promotion checklist

1. All GOAL, RULES and all 13 priority rows and every [D ID](DEFECTS.csv) have matching evidence. Qualify user-facing fixes on the installed CLI and Rust worker. Test-only fixes need reviewed fixture and scorer evidence. Preserve unavailable historical evidence. A requirement-specific owner exception records residual impact and cannot be counted as a passing run.
2. For each slice targeting `release/v1.4.2`, obtain independent review and follow [the active maintainer review policy](../../AGENTS.md#second-review-coderabbit). The release branch currently defers CodeRabbit to the landing PR into `main`, except for security-boundary changes: [CONTRIBUTING.md](../../CONTRIBUTING.md#review) requires a CodeRabbit review of their current head before any merge. Automatic CodeRabbit reviews are off for release base branches, but a review the maintainer requests by comment runs there: for a security-boundary slice, post `@coderabbitai full review`, then `@coderabbitai review` after any later push. If no review of the current head can be obtained, the slice waits. Resolve findings including review-body items with written dispositions and reviewed SHA. Check test-matrix (22), test-matrix (24) and linux-x86_64 against the current merge SHA. Serialize merges per subsystem and wait for fresh target CI. Verify actual checked-out commits when the base changes.
3. Confirm exact candidate provenance, signatures, archive contents, runtime hashes, platform signing reports, SBOM and downstream installs. Record the candidate decision against these artifact digests. Replacement builds invalidate affected evidence. Keep signed credentials off untrusted runners.
4. Only on owner instruction create the stable version-only change from the accepted RC. Reconcile Desktop manifests with version-only policy before RC freeze. Run `node scripts/check-version-only-diff.mjs <rc-ref> <stable-ref>`. Use a merge-commit PR into main, check current main CI and ancestry before any tag. Never replace an existing tag.
5. Verify the exact stable artifacts and distinguish draft creation, owner-authorized publication and actual availability. Recheck download/install paths, registry versions and signatures. Follow [post-release documentation](../RELEASE_PROCESS.md#after-the-stable-tag) for LATEST, README, quickstart and CHANGELOG, then run `node scripts/check_doc_versions.mjs`. Do not advertise unsupported host combinations or external qualification.
