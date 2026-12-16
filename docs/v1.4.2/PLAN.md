# Nexus Code v1.4.2 — implementation plan

**Planning only · 15 December 2026 · 0 of 513 defect contracts qualified here · Desktop unimplemented**

**Development base** — `origin/release/v1.4.2` at `bef36b3cb31a8d0f1bcae845be040c5a78996971` when checked on 15 December 2026; the release branch has since advanced to `5e91df7f781fa60d6acd728dd7ec807a01f3748c` (PR #1383, `registry.yarnpkg.com` in the default sandbox allowlist), which does not overlap this plan. Target Desktop, `/goal`, Markdown rules and remediation PRs to `release/v1.4.2`.

Start with [the release specification](SPEC.md). Ship one compatible Nexus release with an optional Desktop installation, a bundled multi-platform runtime, Linux SSH support and the complete December 15 remediation scope. The implementation backlog is [16 Desktop packages](DESKTOP_IMPLEMENTATION.md), [four goal phases](#goal-redesign), [four rules phases](#markdown-rules), [13 priority enhancements](#operator-priorities) and [259 remediation slices](QUEUE.md). The slice count does not predict calendar duration or establish 259 confirmed fixes.

### Execution defaults across all workstreams

- Default to unlimited agent time and turns across CLI, TUI, autonomous loops, goals, workers and resumed sessions. Retain checkpointing and explicit operator limits from CLI or `[execution]` in `~/.config/nexus/nexus.toml`.
- Require progress past prior defaults, interrupt propagation, normalized failure and unchanged candidate stops, active-only resume accounting and no invented ceiling in status or receipts. Qualify upgraded and legacy records separately. Tool deadlines and rule text budgets remain independent.
- Verify operator opt-in boundaries at N−1, N and N+1 and check generated JSON schemas before release.

| If you are working on… | Read first | Record results in |
|---|---|---|
| Desktop interaction and visual identity | [Workbench](WORKBENCH.md), [diagram](WORKSPACE.svg) | WP06–13 evidence and installed journeys |
| Host, transport, process policy and packaging | [Contracts](CONTRACTS.md), [Desktop implementation](DESKTOP_IMPLEMENTATION.md) | WP01–05 and WP14 evidence |
| Bounded memory and subagent budgets | [Memory contract](../DURABLE_MEMORY_V1_4_2.md), [phases](#effective-durable-memory) | DM1–5 and M1–3/C3/Q1/DX1 evidence |
| Goal lifecycle and verification | [Goal design](../GOAL_REDESIGN_V1_4_2.md), [phases](#goal-redesign) | GOAL1–4 and G01–G10 evidence |
| Markdown rules and check obligations | [Rules specification](../RULES_SYSTEM_V1_4_2.md), [phases](#markdown-rules) | RULES1–4 and R01–R10 evidence |
| A December 15 finding | [Remediation procedure](REMEDIATION.md), [queue](QUEUE.md), [frozen contracts](DEFECT_REMEDIATION_PLAN.md) | [Per-ID ledger](DEFECTS.csv) |
| Release integration | [Acceptance](ACCEPTANCE.md), [initial readiness register](READINESS.csv) | Exact-candidate evidence and owner disposition |

## Integrated delivery sequence

The stages describe when evidence becomes usable. Begin independent red fixtures and interface work early. Do not block a prototype on an unrelated issue. Keep integration prerequisites visible and never use a known unreliable path as its own oracle.

| Stage | Desktop deliverable | Remediation in parallel | Exit decision |
|---|---|---|---|
| 0 · Reconcile | WP00, resolve distribution and protocol choices, register platform custodians | Reconcile every D ID against selected head, compare the active audit, reserve DR01, DR237, DR221, DR56, DR62 and DR05 as capacity permits | Confirm target, trusted CI resources, failure oracles and exact baseline. No product edits in an active release lane without owner direction. |
| 1 · First vertical slice | WP01–05, start WP06. Launch installed shell, verify a sandbox probe, open a fixture, run one read-only streamed turn and close on all local and SSH targets. | Start A/A2, B, C, D/D2, E, F2, G, J, K/K2. Give data safety, ownership, SDK lifecycle, test accounting and runtime integrity priority. | Capture per-platform results including blocked cases. No acceptance of the underlying behavior until its matching DR rows pass. |
| 2 · Interactive development | WP06–10, editor, Git, terminal, tasks, LSP, debug and tests | Integrate relevant A–E2 changes. Run F job fixes, G readiness, H provider and I terminal work. | Same fixture and preservation oracle across all adapters. A failing local platform stays open even when its remote client works. |
| 3 · Agent and evidence | WP11–13, attach context, stream, decide, apply, verify, inspect and reconnect | Finish G/H, command evidence, E2 completion and steering, D2 candidate fidelity, I input and A2 receipts. | Demonstrate denial, approved success, interrupted, failed, unverified and stale evidence states with matching identity. |
| 4 · Integration | WP14, accessibility, upgrades, failure recovery, operations and docs | Complete all 131 batch exits, including automation, benchmarks, installers and release tooling. Reconcile delayed findings individually. | Source and merge CI green on the combined head, open risks explicitly listed. Freeze only after readiness review. |
| 5 · Qualification | WP15, workflow artifacts, installed matrix and independent acceptance | Revalidate applicable defects against exact packages, record test-only dispositions and audit totals | Follow [release gates](ACCEPTANCE.md). Candidate acceptance, stable promotion, publication and post-publication verification are separate decisions. |

## Goal redesign

**GOAL1–4 · Planned · No runtime changes in this specification.** Follow [the design and source audit](../GOAL_REDESIGN_V1_4_2.md) and [qualification matrix](ACCEPTANCE.md#goal-qualification). Use the existing operation scheduler and store. Coordinate the shared files below with the [remediation queue](QUEUE.md). A phase is a delivery milestone, not a single PR.

| Phase and integration stage | Implementation tasks | Dependencies and exit |
|---|---|---|
| **1 · GOAL1** · stages 0–2 | Freeze check authority and coverage rules. Extend slash parsing and help. Implement the goal reducer, attempt reservations, deterministic verify unit, structured stream evidence, gated independent review and opt-in turn/token/time breakers. Persist the minimum journal before any dispatch. | Reconcile DR139–142 with the existing lifecycle and D285 contract before enabling completion. Coordinate DR62–72 and DR229–233 for process and candidate evidence. Pass G01–04. Failed commands trigger zero evaluator calls. No new completion path ships without GOAL3. |
| **2 · GOAL2** · stages 2–3 | After GOAL1, fingerprint baseline-to-candidate deltas and normalized diagnostics. Pause on the first consecutive repeat without progress or A/B/A cycle. Archive obsolete diagnostics and rebuild budgeted prompts with paired tool history. | Coordinate DR13, DR26–27, DR151–154 and DR250–251. Pass G05–06. Prove no extra dispatch on stall and no loss of archived evidence on failed compaction. |
| **3 · GOAL3** · stages 3–4 | After GOAL1–2, migrate goal records, link sessions, reconcile `--resume`, `--continue` and generic operation entry, seal exact worktree evidence with HMAC-SHA256, negotiate structured progress and render the Ratatui inspector. Split persistence, proof and UI changes into separately reviewed slices. | Recheck DR139–142, DR73–81, DR167–172 and DR239–241. Coordinate Desktop WP11–13 on shared evidence and protocol changes. Pass G07–09 including restart, key loss, drift and resize. |
| **4 · GOAL4** · stages 4–5 | Integrate all phase regressions, cross-version protocol and schema fixtures, Node 22/24 suites, Rust tests, installed PTYs and exact CLI/worker restart journeys. Update help, manual, convergence, protocol, migration and release docs. | After phases 1–3 and CI accounting DR23–24, pass G01–10 against their applicable layers. Attach independent review and artifact evidence to REL01. |

Record per-phase evidence under `docs/evidence/v1.4.2/GOAL<n>/<attempt>/`. Keep each original D ID and its regression in the existing ledger. Track redesign coverage separately. Before integration confirm the policy for machine-only goals, legacy migration, proposed cap defaults and handling of main or detached checkouts. If rollout is stopped, preserve newer goal state and reject incompatible writers. Never downgrade an in-progress goal to a weaker finish line.

## Markdown rules

**RULES1–4 · Planned · No runtime changes in this specification.** Follow the [rules design and audit](../RULES_SYSTEM_V1_4_2.md) and [qualification cases](ACCEPTANCE.md#rules-qualification). Coordinate prompt admission with GOAL2, check authority with GOAL1, and signing and inspector capacity with GOAL3. Keep new acceptance evidence separate from existing DR findings.

| Phase and integration stage | Implementation tasks | Dependencies and exit |
|---|---|---|
| **1 · RULES1** · stages 0–1 | Inventory global, root, modular, ancestor and ignored local sources. Add bounded rules-only nexus.toml parsing and typed configuration, filename compatibility, trust checks, import containment, stable ordering and byte/token accounting. | Compare legacy loading with proposed defaults before rollout. Coordinate DR56–58 and WP03–04 root identity. R01–03 prove precedence, isolation and budget boundaries. |
| **2 · RULES2** · stages 1–2 | After RULES1, validate YAML paths, stage and verify fields. Connect authorized targets and post-tool deltas to lazy projection, context inventory, prompt admission, compaction, reload and frozen-review isolation. | Coordinate GOAL2 and DR151–154. R04–06 prove trigger semantics and compaction survival. Do not certify pending executable obligations before RULES3. |
| **3 · RULES3** · stages 2–3 | After RULES2 and GOAL1, register required deterministic checks for test and release. Bind approval, stage and definition digests, reconcile candidate changes, and enforce one plan across goal and ordinary receipt paths. Integrate with GOAL3 before sealing. | Coordinate DR139–142, DR229–233 and WP13. R07–08 prove automatic registration, denial without permission, invalidation on drift and no unsupported receipt. |
| **4 · RULES4** · stages 3–5 | After RULES1–3, deliver /rules inspection, safe manifest-aware /init, negotiated sidecar summary and one-line Ratatui status. Update manual, help, config examples, trust and migration docs. Run cross-platform regression and installed scenarios. | Share GOAL3 rail and protocol compatibility tests. R09–10 plus the R01–10 combined rerun and independent acceptance are required for REL01. |

Write failing controls with each phase. Record results under `docs/evidence/v1.4.2/RULES<n>/<attempt>/`. At intake review the proposed compatibility mode, config authority, budget ceilings and pre-receipt coverage. Serialize shared changes to Git helpers, config, agent, verification, sidecar and inspector modules.

## Operator priorities

[Release audit, memory formats and recovery contracts](../DURABLE_MEMORY_V1_4_2.md) · [Qualification](ACCEPTANCE.md#continuity-and-quality-qualification). All work below is planned. The audit compared v1.4.1 with v1.4.0 and checked v1.4.2 through `5e91df7f7`. Reconcile the separate unbounded execution slice before changing state versions.

Score each candidate from 0 (no direct benefit) through 1 (incidental), 2 (material) and 3 (directly resolves a priority gap). The four columns carry equal weight. All 13 items are required for v1.4.2. P0 protects recovery, enforcement and correctness. P1 builds on those foundations. P2 identifies work sequenced after its prerequisites, with the same release evidence requirements. Scores express engineering judgment, not measured performance.

| ID and candidate | Completion | Durable memory | DX | Output quality | Total | Tier |
|---|---:|---:|---:|---:|---:|---|
| C1 · Proactive tool compaction | 3 | 2 | 2 | 2 | 9 | P0 |
| C2 · Child cleanup and worktree recovery | 3 | 2 | 2 | 3 | 10 | P0 |
| C3 · Stable prompt prefix | 2 | 1 | 3 | 0 | 6 | P2 |
| M1 · Pinned working state | 3 | 3 | 2 | 3 | 11 | P0 |
| M2 · Scoped project and global facts | 2 | 3 | 2 | 2 | 9 | P1 |
| M3 · Child finding distillation | 2 | 3 | 2 | 2 | 9 | P1 |
| DX1 · Memory inspection and control | 1 | 3 | 3 | 2 | 9 | P1 |
| DX2 · Rule and goal scaffolding | 2 | 1 | 3 | 3 | 9 | P1 |
| DX3 · Live delegate drill-down | 1 | 1 | 3 | 1 | 6 | P2 |
| DX4 · Role-based model routing | 1 | 0 | 3 | 1 | 5 | P2 |
| Q1 · Scoped child inheritance | 2 | 2 | 2 | 3 | 9 | P0 |
| Q2 · Composite receipt and CI parity | 3 | 2 | 2 | 3 | 10 | P0 |
| Q3 · Hunk feedback and rejection | 1 | 0 | 3 | 2 | 6 | P2 |

**[DONE - codex] [owner: codex] C2 · DR143 D287–288** from `da4ac8588`. Scope `cli/src/tools.ts`, `cli/test/engine_handshake.test.ts` and `docs/v1.4.2/PLAN.md`. Recheck each caller after shared hello and allow a fresh worker after a transient startup failure. Preserve protocol, role and version checks without replay. Implementation 446b776a5, dad8eafe7.

**[DONE - codex] [owner: codex] C2 · DR144 D289–290** after #1445 at `c3347b802` (identical tree at `dad8eafe7`). Scope `cli/src/tools.ts`, `cli/test/engine_handshake.test.ts`, `cli/test/rpc_worker_timeout.test.ts` and `docs/v1.4.2/PLAN.md`. Drain worker stderr without retention and require an unambiguous RPC result or error. Implementation 362b0fa55.

**[DONE - codex] [owner: codex] C2 · DR145 D291–294** after #1446 at `362b0fa55`. Integrate with #1424 before acceptance. Scope `core/src/file_ops.rs`, `cli/src/tools.ts`, `cli/src/core/concurrency.ts`, `cli/test/collaboration_concurrency.test.ts` and `docs/v1.4.2/PLAN.md`. Extend read results and successful batch entries with optional `content_sha256` of the whole descriptor contents. Use the existing string error channel with an exact `FILE_NOT_FOUND` tag for verified absence. Older replies and byte slices without a digest cannot refresh a content baseline. If no prior version is known, require a full read before overwrite or delete. Worker observations use zero for unavailable size and mtime. A metadata read can prove absence only. The extra evidence closes a post-response race that could otherwise authorize overwriting peer data. No new operator configuration. Implementation 2abcab788.

**[DONE - codex] [owner: codex] C2 · DR146 D295–297** after #1451 at `2abcab788`. Scope `cli/src/core/concurrency.ts`, `cli/test/collaboration_concurrency.test.ts` and `docs/v1.4.2/PLAN.md`. Reject destructive writes and deletes without a verified live digest or absence. Treat parent components and ordinary dot-prefixed filenames separately. Implementation e284795fb.

**[DONE - codex] [owner: codex] C2 · DR147 D298–299** after DR146 at `e284795fb`. Scope `cli/src/core/concurrency.ts`, `cli/test/collaboration_concurrency.test.ts` and `docs/v1.4.2/PLAN.md`. Bind uncertain edit retries to the operation and exact pre- and post-edit digests. Implementation ead71b918.

**[DONE - codex] [owner: codex] C2 · DR148 D300** after DR147 at `ead71b918`. Scope `cli/src/tools.ts`, `cli/test/engine_handshake.test.ts`, `cli/test/collaboration_concurrency.test.ts` and `docs/v1.4.2/PLAN.md`. Carry the prepared mutation evidence through typed disconnects and explicitly reconcile before replay. Implementation a492c1e50.

**[DONE - codex] [owner: codex] C2 · DR149 D301–304** after DR145, stacked on DR148 at `a492c1e50`. Scope `core/src/file_ops.rs`, `cli/src/core/capability_definitions/fs.ts`, `cli/test/observation_identity.test.ts` and `docs/v1.4.2/PLAN.md`. Define page-relative lines, UTF-8 boundaries, byte continuation and range validation. Implementation 6d1de7383, dcdb96208.

DR149 compatibility rationale — A partial page cannot prove the file line count without an unbounded prefix and suffix scan. Both result structs therefore use `total_lines: Option<usize>` (unchanged numbers for line reads, JSON null for byte pages) and optional `byte_page: Option<BytePage>` with zero-based `offset`, `end_exclusive`, `next_offset` (null at EOF) and `page_lines`. Existing numbered content remains page-relative. Invalid or mixed ranges now return errors to prevent widening. Splitting a valid scalar or CRLF reports safe boundaries. Positive byte lengths ensure progress. No flag or configuration changes.

**[DONE - codex] [owner: codex] C2 · DR150 D305** after #1455 at `6d1de7383`. Scope `core/src/file_ops.rs` with inline regression tests and `docs/v1.4.2/PLAN.md`. DR145 bounded collection when adding batch digests. Exercise growth after metadata and verify per-entry recovery, exact-limit and unterminated lines. Implementation 2fc3b5769.

**[DONE - codex] [owner: codex] C2 · DR151 D306–308** after DR149, stacked on DR150 at `2fc3b5769`. Scope `cli/src/core/duplicate_reads.ts`, `cli/test/repeated_calls.test.ts` and `docs/v1.4.2/PLAN.md`. Suppress only reads with evidence for every operand. Decline reuse for directory listings and batches above the synchronous stat limit. Implementation e08121e35, a48d6deec, 7e084fd38, 4993e6aa2.

**[DONE - codex] [owner: codex] C2 · DR152 D309–310** after DR151 at `e08121e35`. Scope `cli/src/core/duplicate_reads.ts`, `cli/src/core/observation_identity.ts`, `cli/test/repeated_calls.test.ts`, `cli/test/observation_identity.test.ts` and `docs/v1.4.2/PLAN.md`. Preserve literal shell operands and respect the command working directory. Implementation 270a01c5c, 7a1b3d34b, 70f40a3aa, 465fca129.

DR143–152 source checks on 2262fd435 passed 95/95 on Node 22 and 94/95 on Node 24 (exit 1). A same-size rewrite shared its timestamps. DR151–152 now verify at most 1 MiB across all regular files, allowing a fresh read when identity is uncertain. Reruns on both versions passed 12/12 focused cases at 4993e6aa2 and 54/54 repeated-call and observation tests at 465fca129 with the combined worker. Both CLI builds and reruns exited 0. Combined Rust tree d8fa7afba passed 691 workspace tests including 491 TUI tests and strict Clippy, exit 0. DONE records source verification only. CI, independent review and release qualification remain separate gates.

Paths below start in `cli/src/` unless prefixed with `core/src/`. Rust UI paths use `TUI/` for `core/src/bin/nexus_tui/`. TypeScript owns state, prompt and policy. Rust owns native execution and terminal presentation. Each row includes a required test. Extend existing suites before adding new fixtures.

### Completion

- **C1 · P0 · GOAL2, stages 1–2.** Extend `core/tool_output_mask.ts`, `core/findings.ts`, `core/compaction_record.ts`, `core/duplicate_reads.ts`, `agent.ts` and `core/run_turn.ts`. Consume the stream contract from `core/src/runner.rs`. Replay a large search and two different compiler failures through a shrinking window. Assert bounded latest diagnostics, intact call pairing, exact protected retrieval, safe rereads, no extra inference for summaries and unchanged stall decisions. Run past the historical default limits with simulated clocks and useful progress. Ctrl+C must still interrupt.
- **C2 · P0 · GOAL3, WP03–05, stages 1–3.** Connect `core/process_identity.ts`, `core/harness/probe_process.ts`, `core/job_runner.ts`, `core/operation_runner_persistence.ts`, `worktrunk/verification.ts` and `core/src/runner.rs`. Inject cancellation, crash, PID reuse and host disconnect. Verify owned descendants exit, unrelated processes survive, dirty worktrees remain intact and changed candidates cannot reuse a pass. Exercise local and SSH recovery with native platform controls.

- **C3 · P2 · stages 2–4, after C1 and RULES2.** Build a stable prefix in `agent.ts`, `core/context_inventory.ts`, `core/tool_grammar_provider.ts` and `client.ts`. Share route identity with DX4 and fact revisions with M2. Compare serialized requests across turns, compaction and resume. Require byte-stable eligible content and immediate invalidation on any trust, model, tool, rule or memory change.

### Effective Durable Memory

**[IN_PROGRESS - codex] [owner: codex] DM1 Rust codec** from `b8f23fc22`. Scope `core/Cargo.toml`, `core/src/memory.rs`, `core/src/lib.rs`, `core/tests/memory_codec.rs`, `docs/v1.4.2/PLAN.md`. Only the four memory_v1 wire types and bounded validation belong here. The TypeScript owner retains filesystem access, trust, provenance, admission and atomic writes. Enable serde_json raw_value for exact JS confidence parsing and canonical decimal output, including 1 and 1e-6, without changing field types.

Implement [bounded storage and schemas](../DURABLE_MEMORY_V1_4_2.md#bounded-storage-and-recovery), [retention](../DURABLE_MEMORY_V1_4_2.md#deterministic-writes-and-retention) and [admission and isolation](../DURABLE_MEMORY_V1_4_2.md#prompt-admission-and-operator-control) in the phases below. DM1–5 deliver M1–3, C3, Q1 and DX1 within the existing 13 priorities. Keep execution unlimited by default. Every phase starts with failing controls and ends with independent evidence in `docs/evidence/v1.4.2/DM<n>/<attempt>/`.

| Phase | Targets and dependencies | Required unit and integration exit |
|---|---|---|
| **DM1 · P0 · stages 0–1** | Establish M1 formats in proposed `core/src/memory.rs`, `core/src/lib.rs` and `cli/src/core/memory_schema.ts`. Extend `core/state.ts`, `session.ts`, `core/durable_file.ts` and `core/state_store_guard.ts`. Align revisions with GOAL3. | Cross-codec fixtures for all four structs, nulls, Unicode, invalid fields and exact serialized size. Test ignore initialization twice, an excluded ancestor, tracked runtime data and unsafe links. Interrupt archive, snapshot and reference commits. Resume exact obligations without replay or wrong-session state. |
| **DM2 · P1 · stages 1–2** | After DM1, extend M2 in `knowledge.ts`, `knowledge_suggestions.ts`, `knowledge_session_evidence.ts` and `core/persistence_protection.ts`. Reuse RULES1 root and trust checks. | Check each byte cap at N−1/N/N+1, 400/401 characters, Jaccard below/at/above 0.80, replacement collision, tied scores, 50% pins and eviction to ≤13,926 B. Run concurrent writers, 11 digests, 6 failures and 16 modified paths. Confirm 10/5/15 retained, stable Git state on recall and no archive exposure. |
| **DM3 · P0 · stages 2–3** | After DM1–2 and RULES2, wire M1 and C3 into `agent.ts`, `client.ts`, `core/compaction_record.ts`, `core/context_inventory.ts` and `core/run_turn.ts` with GOAL2. | Measure Prefix/Recall/Working at 2,000/2,500/1,500 tokens and combined 6,000 tokens and 24,576 B independently including wrappers. Check at most two digests. Simulate route shrink, recall drop and minimal working projection. Compare prefix bytes through compaction and resume, invalidate on drift, retain mandatory obligations. |
| **DM4 · P1 · stages 2–3** | After DM3 and Q1 scope validation, implement M3 in `core/roles.ts`, `core/specialist_profiles.ts`, `core/delegation_preflight.ts`, `core/spine_handlers.ts`, `core/operation_runner_execution.ts`, `core/run_turn.ts`, `core/findings.ts` and `config.ts`. | Exercise all five profile rows at N−1/N/N+1, aliases, restricted fallback, explicit custom configuration, frozen reviewers and denial of indirect reads. Reverse completion order in transient and durable batches. Assert identical snapshot IDs, zero starts on invalid preflight, no sibling leaks, no promotion on failed verification and exactly one parent commit after replay. |
| **DM5 · P1 · stages 3–5** | After DM4, integrate DX1 with RULES4 and GOAL3 using `slash/catalog.ts`, `knowledge_command.ts`, `protocol.ts`, `sidecar.ts`, `TUI/protocol.rs`, `TUI/live_state.rs`, `TUI/live_view.rs` and `TUI/inspector.rs`. | Test every command including declined edits, stale promotion, ambiguous child and pruning. Compare inventory totals to actual rendered prompts. Run old-peer and malformed-event fixtures plus installed PTYs at 85/119/120/140 columns and reduced height. Confirm all four counters, visible warnings and preserved receipt priority. Update help, manual and migration guidance. |

Run [combined qualification](ACCEPTANCE.md#continuity-and-quality-qualification) with Node 22/24, Rust codec and inspector tests, disposable linked worktrees and isolated operator homes. Cover local and SSH separation. Require a current receipt after changing a project fact or promoting a rule. Preserve protected records on rollback and refuse incompatible active-state writes.

#### Priority coverage

- **M1 · P0 · GOAL2–3, stages 0–2.** Extend `core/state.ts`, `session.ts`, `core/durable_file.ts`, `core/operation_runner_persistence.ts`, `core/objective.ts` and `agent.ts`. Rebuild the same working set after two compactions, restart, `--resume` and `--continue`. Compare IDs, outstanding checks, edits, blockers and opt-in usage. Kill between archive, operation and session commits. Require a consistent revision or an explicit recovery stop, zero duplicate effects and no charge for downtime.
- **M2 · P1 · RULES1–2, stages 1–2.** Extend `knowledge.ts`, `knowledge_suggestions.ts`, `knowledge_session_evidence.ts`, `core/persistence_protection.ts` and `core/context_inventory.ts`. Test private/global and project isolation, legacy shadowing, concurrent replacement, tombstones, stale sources, symlinks, secret removal and byte/token boundaries. Replaying an observation twice must yield one active entry and no automatic repository write.
- **M3 · P1 · after M1 and Q1, stages 2–3.** Connect `core/spine_handlers.ts`, `core/operation_runner_execution.ts`, `core/findings.ts` and `knowledge_operation_evidence.ts`. Replay parallel research and review results in reversed order and after restart. Require identical bounded findings, no raw transcript, no duplicate suggestions, no lost dissent and zero knowledge promotion from a denied, malformed or stale child.

### DX

- **DX1 · P1 · M1–3 and RULES4, stages 3–4.** Extend `knowledge_command.ts`, `slash/catalog.ts`, `protocol.ts`, `sidecar.ts` and `TUI/protocol.rs`, `TUI/live_state.rs`, `TUI/live_view.rs`, `TUI/inspector.rs`. Verify `/memory` inclusion reasons and costs, persistent fact pins, dry-run pruning, confirmed pinned deletion, archive purge and legacy suppression across restart, confirmed promotion, concurrent target edits and cancellation. Test old peers and compact PTYs with goal, rule, receipt and waiver states visible or accessible.
- **DX2 · P1 · fold into RULES4 and GOAL4, stages 3–4.** Extend the existing initializer in `slash/session_commands.ts`, `repl.ts` and `git.ts`. Use `slash/catalog.ts`, `goal_command.ts`, `sidecar.ts` and the DX1 Rust surfaces. Preview `/init` against Cargo, package and CI fixtures. Show proposed goal checks and their sources via `/rules`. Require no manifest execution, no automatic goal start, no overwrite, no changes on a second run and identical rule counts in CLI and inspector.

- **DX3 · P2 · stages 3–4, after DX1 and Q1.** Extend `protocol.ts`, `sidecar.ts`, `TUI/protocol.rs`, `TUI/live_state.rs`, `TUI/cards.rs`, `TUI/live_view.rs` and `TUI/live.rs`. Open a selected delegate's bounded live stream, inherited rules, authorized inputs, gate and waiver details. Verify concurrent children stay distinct under replay, disconnect, event bursts and compact layouts.
- **DX4 · P2 · stages 2–4, after operator configuration and GOAL1.** Resolve roles in `config.ts`, `types.ts`, `provider_file.ts`, `provider_safety.ts`, `agent.ts` and `client.ts`. Surface the effective route via `sidecar.ts` and `TUI/inspector.rs`. Prove endpoint selection, credential isolation, route-specific admission and explicit fallback behavior for each role.

### Output Quality

- **Q1 · P0 · RULES2–3, stages 1–3.** Extend `core/delegation_preflight.ts`, `core/specialist_inputs.ts`, `core/spine_handlers.ts`, `core/run_turn.ts`, `core/operation_runner_execution.ts` and `agent.ts`. Compare transient and durable children across matching and unrelated paths, test/release stages and frozen reviews. Reject a stale scope before batch launch. Assert no sibling data leakage or silent removal of obligations. Add optional M2 facts only after isolation passes.
- **Q2 · P0 · GOAL1/3 and RULES3, stages 2–4.** Extend `core/operation_verification.ts`, `core/verify.ts`, `verify_contract.ts`, `index.ts`, `worktrunk/verification.ts` and `worktrunk/gate_probe.ts`. Coordinate `core/src/runner.rs` stream completeness with `TUI/protocol.rs` and `TUI/inspector.rs`. Compare interactive and proposed `nexus verify --ci` results on one candidate. Require one authenticated composite proof, no premature child receipt and no subjective call after deterministic failure. Change tree, ignored rule, reviewer binding, stream completeness and MAC separately. Each must prevent a current pass.

- **Q3 · P2 · stages 3–4, after Q2 candidate binding.** Connect `TUI/diff_view.rs`, `TUI/live.rs`, `TUI/live_state.rs` and `TUI/protocol.rs` to `sidecar.ts`, `core/session_diff.ts`, `checkpoint.ts` and `worktrunk/verification.ts`. Review, comment on and reject individual hunks before signing. Demonstrate precise reversal, conflict refusal, safe undo and fresh verification after edits.

### Integration order

Stage 0 freezes M1 identities and Q2 evidence fixtures. Build C1, C2 and Q1 against those contracts, integrate M2–3 and DX1–2, then complete [C3, DX3, DX4 and Q3](../DURABLE_MEMORY_V1_4_2.md#inference-delegation-and-review) as their dependencies land. Rerun [all 13 cases](ACCEPTANCE.md#continuity-and-quality-qualification) in stage 5. Keep each case linked to GOAL, RULES and relevant DR evidence without closing unrelated defects.

## Coordination and review

1. Fetch `origin/release/v1.4.2` before each slice and record the exact base SHA. Verify the PR targets `release/v1.4.2` and that CI tested its current merge candidate. At the baseline above, [AGENTS.md](../../AGENTS.md#release-branches-from-v130) still names v1.4.1. Reconcile that repository-wide guidance before implementation. Earlier release scope and publication authority remain unchanged.
2. Assign one accountable integrator to coordinate release, Desktop, runtime/security and remediation reviewers. Estimate after the first representative safety, UI, SSH and packaging slices using measured review and CI times. Report blocked dependencies and observed throughput by track, never a fictitious completion date.
3. Follow [repository instructions](../../AGENTS.md) and [claims](../v1.0.0/CONCURRENCY.md). Use one dedicated claimed worktree per slice. Serialize shared files, especially sidecar, protocol, agent, CLI routing, operation Git, TUI, test tiers, CI and packaging. Register new shared schemas and lockfiles before parallel writes. Coordinate resource-heavy suites and inference separately.
4. Start each PR with the requirement IDs, exact base, write boundary, failing behavior, reference decisions, expected controls, rollback and reviewers. End with command outputs, build identity, skipped cases, independent dispositions, current merge candidate and target CI. Recheck head ownership before committing. Merge target updates into pushed slices without rebasing or force pushing.
5. After each integration, update the relevant evidence only, re-run downstream consumers and record changed assumptions. For each candidate report all D IDs by status and severity, WP, DSK, GOAL, RULES and priority enhancement coverage, local versus SSH cells, inherited blockers and next unblocked slices. A missing reviewer, failed check or unavailable host remains visible.

## Rollback and stop conditions

- Stop affected rollout on data loss, incorrect target, policy bypass, credential exposure, forged or mismatched evidence, unowned process survival or repeat execution. Preserve diagnostics safely, revoke affected grants and reproduce on a disposable copy.
- For an integration regression, isolate the offending change and dependent slices, use a reviewed revert on the integration branch and re-run the shared checks. Never discard user edits or rewrite shared history.
- For a broken installation retain the last verified version and disable the failed runtime. Close sessions safely, validate state-format compatibility and explicitly select the last compatible pair. A remote repair must not remove concurrent users' active runtimes. Preserve drafts and immutable evidence.
- After publication, suspend affected distribution with owner authority, document impact and recovery, then use a new immutable version for corrections. Never retag.
