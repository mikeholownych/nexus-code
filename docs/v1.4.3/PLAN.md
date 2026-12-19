# Nexus Code v1.4.3 — implementation plan

**Planning only · 19 December 2026 · No implementation or acceptance claimed**

**Design specification:** [`DX_POLISH_V1_4_3.md`](DX_POLISH_V1_4_3.md) — DX polish ("Zero-Friction Verification & Local Ergonomics"), tasks `DX-01` through `DX-13`.

**Base branch:** `origin/release/v1.4.2` at `c10fee975c279553ef7583330edbb22c14348ad4` (the slice worktree base, fetched 19 December 2026). The source audit in [`DX_POLISH_V1_4_3.md`](DX_POLISH_V1_4_3.md) was taken against `53bf90a4bd513a338bf1f86c497b329ade4868a0`; reconcile any v1.4.2 slice merged in between before implementation. The previous release plan lives on the release tree as [`../v1.4.2/PLAN.md`](../v1.4.2/PLAN.md); the v1.4.2 design specs are `docs/*_V1_4_2.md` plus [`../v1.4.2/`](../v1.4.2/).

## Release v1.4.3 — DX Polish ("Zero-Friction Verification & Local Ergonomics")

### Scope and execution rules

- v1.4.3 is strictly a DX polish release: onboarding/diagnostics/error clarity, TUI navigation and layout, local-model context/latency feedback, worktree/goal/rules/receipt ergonomics, and CLI scripting/help parity. Every task must measurably reduce keystrokes, eliminate an opaque error state, or cut time-to-clarity.
- **Not in v1.4.3 (defer to v1.5.0):** new core subsystems, gateway rewrites, new provider protocols, new scheduling/memory/rules/goal semantics, multi-agent orchestration/delegation features, Desktop work, new sandbox/authority policy. Do not change execution/preference authority or verification/merge rules.
- **v1.4.2 dependencies (do not duplicate):** v1.4.2 Frontier TUI WP-1–WP-5 (`docs/v1.4.2/TUI_FRONTIER_V1_4_2.md`); RULES1–4 (`docs/RULES_SYSTEM_V1_4_2.md`, `/rules` + resolver + negotiated summary); GOAL1–4 (`docs/GOAL_REDESIGN_V1_4_2.md`, durable goal records/checks/inspector; `goal_command.ts:44` currently refuses `--verify`); durable memory DX1 (`docs/DURABLE_MEMORY_V1_4_2.md`, `/memory` + slot summary); DX2–DX4; Q3 hunk feedback; DR73–81/DR79/DR84/DR156 TUI slices. Tasks below that depend on these are held until the dependency merges; never ship a second resolver or a parallel goal/rule path.
- Work per repository rules: one claimed worktree/branch per slice against `release/v1.4.2`, serialized edits to shared files (`agent.ts`, `sidecar.ts`, `protocol.ts`, TUI files, `goal_command.ts`, `rules/*`), disposable `HOME`/XDG for every test/probe, release-branch CI and review gates from `AGENTS.md`.
- All protocol/JSON additions are optional additive members; existing schema versions and exit codes stay backward compatible. New CLI read-only behavior follows the scripting contract in [`docs/v1.4.3/DX_POLISH_V1_4_3.md`](DX_POLISH_V1_4_3.md) §3.4.3.

### Phase 1 — No Dead Ends: onboarding, config diagnostics and actionable errors

**Goal:** every common local-provider/config/startup failure tells the operator the cause, the fix, and the exact command/key.

| ID | Task | Targets (release/v1.4.2 paths) | Depends on | Deliverable / metric |
|---|---|---|---|---|
| DX-01 | Structured config diagnostics: `ConfigDiagnostic` envelope (`code`, `file`, `key`, `problem`, `fix`, `check`, `docs`) for `config.env`, `config.json`, `providers.json`, `nexus.toml` and startup `preAction`; doctor `config.toml` check; no secret values | `cli/src/config.ts`, `cli/src/index.ts`, `cli/src/doctor.ts`, `cli/test/config.test.ts`, `cli/test/operator_config_startup.test.ts`, `cli/test/doctor.test.ts` | — | Bad key/file/value yields file+key+allowed/fix+`nexus doctor` in one command; doctor JSON finding has `action` |
| DX-02 | Onboarding/endpoint detection: add llama.cpp `:8080` candidate; `nexus setup --check --json [--yes] [--endpoint|--model|--provider] [--quiet]` with `setup-result` v1 schema (no writes on `--check`); doctor endpoint hints + `endpoint.compatible` check for 404/HTML/non-JSON `/models` | `cli/src/first_run_onboarding.ts`, `cli/src/index.ts`, `cli/src/client.ts`, `cli/src/doctor.ts`, `cli/test/first_run_onboarding.test.ts`, `cli/test/doctor_providers.test.ts`, `cli/test/client_robustness.test.ts`, docs `docs/LOCAL_SERVERS.md` | — | Running llama.cpp detected with zero edits; `nexus setup --check --json` scriptable and read-only; no key values printed |
| DX-03 | Actionable error catalog: `Remediation` schema + shared catalog (§3.1.3); attach optional `remediation` to `InferenceFailure`, notices, `TurnResult` and `nexus run --json`; TUI `outcome_for` `next:` and `/details` use it; CLI text `Next:` | `cli/src/remediation.ts` (new), `cli/src/client.ts`, `cli/src/core/provider_recovery.ts`, `cli/src/core/run_turn.ts`, `cli/src/core/turn.ts`, `cli/src/protocol.ts`, `cli/src/sidecar.ts`, `core/src/bin/nexus_tui/{protocol.rs,live_state.rs,live_view.rs}`, `cli/test/remediation.test.ts` (new), `cli/test/provider_recovery.test.ts`, `cli/test/provider_recovery_agent.test.ts`, docs `docs/DOCTOR_TROUBLESHOOTING.md` | DX-01 (config codes), DX-02 (endpoint codes) | Every catalog row has a fixture; TLS/refused/401/timeout/capacity/model/wrong-path/gate cases show distinct next action; no generic `/model` next for non-model errors |

**Phase 1 verification commands** (disposable HOME/XDG for every CLI run):

```sh
cd cli && npm run build
HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) node --import tsx --test \
  test/config.test.ts test/operator_config_startup.test.ts test/doctor.test.ts \
  test/doctor_providers.test.ts test/first_run_onboarding.test.ts \
  test/client_robustness.test.ts test/provider_recovery.test.ts test/provider_recovery_agent.test.ts \
  test/remediation.test.ts
cd ..
cargo test --manifest-path core/Cargo.toml --bin nexus-tui -- live_state::tests live_view::tests protocol::tests
# smoke (isolated HOME)
HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) node cli/dist/index.js setup --check --json
HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) node cli/dist/index.js doctor --json >/dev/null
```

### Phase 2 — TUI Muscle Memory: keymap parity, quick copy, fuzzy jump, narrow layout

**Goal:** every advertised key works and is discoverable; common copy/jump/narrow-terminal operations take 1–2 keys and never clip or overlap.

| ID | Task | Targets | Depends on | Deliverable / metric |
|---|---|---|---|---|
| DX-04 | Single TUI keybinding table: fix `Tab`/`BackTab` focus switch and `shift+tab` footer lie; make `Ctrl+T` the documented verbose toggle (`Ctrl+O` paste-only advertised); add complete Help sections and priority-ordered footer; parity tests | `core/src/bin/nexus_tui/{live_view.rs,live_state.rs,inspector.rs,slash.rs}`, `core/src/bin/nexus_tui.rs` | v1.4.2 Frontier WP-5 (chrome budget), DR74/DR78/DR79 (input/focus; preserve queued-key/approval behavior); Q3 only for listing hunk keys | Every table key fires and appears in help; no fallback hint for unimplemented key; help/footer snapshots at 40/60/80/120/160 cols |
| DX-05 | Quick copy: `y` selected path/subject (transcript/inspector/review), `Y` receipt summary/id, receipt panel copy; OSC 52 success toast and existing refusal notices; pending-revert `y` precedence | `core/src/bin/nexus_tui/{live_state.rs,inspector.rs,live_view.rs,live.rs}`, inline tests; `cli/test/tui_surface_e2e.test.ts`/`tui_diff_e2e.test.ts` | DX-04 (key table/help); existing clipboard `live_state.rs:848-969`, `live.rs:351-384` | Copy path/receipt in 1 key; OSC52 off/oversize/pending-revert tested; no approval bypass |
| DX-06 | Fuzzy `/` completion + `Ctrl+F` Jump palette over commands, session files, and rules (when RULES4 summary present); deterministic ranking; open existing review/prefill composer | `core/src/bin/nexus_tui/{slash.rs,live_state.rs,live_view.rs}`, inline tests; `cli/test/tui_surface_e2e.test.ts` | DX-04; v1.4.2 RULES4 only for rules source (gracefully omit when absent) | Commands/files/rules reachable with fuzzy query in ≤3 keys; prefix completion regressions pass; no TUI filesystem reads |
| DX-07 | Narrow-terminal layout rules: 1-row header breakpoints, full-area inspector pane below 74 cols (no overlap), true `transcript_area` hit-testing, whole-action footer, focus restore | `core/src/bin/nexus_tui/{live_view.rs,inspector.rs,live_state.rs}`, `core/src/bin/nexus_tui.rs`; `cli/test/tui_surface_e2e.test.ts`/`tui_inspector.test.ts` | DX-04; DR79 focus restore; v1.4.2 Frontier WP-4/WP-5 must be green | 40×10/60×20/80×24/100×35/160×45 snapshots no overlap/clipping; click mapping correct; 1 top + 1 bottom idle chrome |

**Phase 2 verification commands:**

```sh
cargo fmt --manifest-path core/Cargo.toml --check
cargo clippy --manifest-path core/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path core/Cargo.toml --bin nexus-tui
make build
HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) node --import tsx --test \
  cli/test/tui_surface_e2e.test.ts cli/test/tui_inspector.test.ts \
  cli/test/tui_approval_input_e2e.test.ts cli/test/tui_diff_e2e.test.ts
```

### Phase 3 — Local-Model Clarity: context breakdown, compaction notice, streaming progress

**Goal:** during slow local inference and large tool outputs the operator knows what is filling context and whether the turn is pre-filling, streaming, writing a tool call, stalled, or compacting.

| ID | Task | Targets | Depends on | Deliverable / metric |
|---|---|---|---|---|
| DX-08 | `ContextBreakdown` derived from existing `TokenBudget` + system-prompt sources; `/tokens [--json]`; optional `session.state.context_breakdown` emitted per step/compaction; inspector `Context` section; keyed auto/manual compaction notice with before/after/archived/trigger/durable | `cli/src/tokens.ts`, `cli/src/agent.ts`, `cli/src/surface_facts.ts`, `cli/src/protocol.ts`, `cli/src/sidecar.ts`, `cli/src/slash/session_commands.ts`, `core/src/bin/nexus_tui/{protocol.rs,live_state.rs,inspector.rs,live_view.rs}`, new `cli/test/context_breakdown.test.ts`, `compaction_continuity.test.ts`, `tokens.test.ts`, `slash_router.test.ts` | v1.4.2 DM5/DX1/RULES4 summaries when present (fallback `system` + `coverage:"partial"`); compaction record from DR/CX work | Categories sum to used; `/tokens` answers fill breakdown in one command; auto compaction visible in place; legacy sidecar hides section gracefully |
| DX-09 | Stream progress: optional parser `onProgress` for reasoning/tool-call name + arg chars; optional `AgentActivity.stream`; throttled 250 ms; TUI `thinking/reasoning`, `writing`, `preparing <tool> (<N> chars)`, first-token vs mid-stream stall wording; one-line tool output line-count marker + documented Ctrl+T | `cli/src/protocols/openai_chat.ts`, `cli/src/client.ts`, `cli/src/core/{agent_support.ts,run_turn.ts}`, `cli/src/sidecar.ts`, `cli/src/protocol.ts`, `core/src/bin/nexus_tui/{protocol.rs,live_state.rs,live_view.rs}`, new `cli/test/stream_progress.test.ts`, `client_robustness.test.ts`, `stream_stall.test.ts`, `tui_surface_e2e.test.ts` | DX-04/DX-08; v1.4.2 Frontier WP-2 (1-line row budget); client stream parser/wire matrix v1.4.2 | No per-token protocol flood; slow prefill/tool-call streaming shows precise phase; stall line distinguishes first-token wait; large output shows line count without stdout spam |

**Phase 3 verification commands:**

```sh
cd cli && npm run build
HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) node --import tsx --test \
  test/context_breakdown.test.ts test/tokens.test.ts test/context_management.test.ts \
  test/compaction_continuity.test.ts test/stream_progress.test.ts \
  test/client_robustness.test.ts test/stream_stall.test.ts test/slash_router.test.ts
cd ..
cargo test --manifest-path core/Cargo.toml --bin nexus-tui
# PTY smoke after make build with isolated HOME
HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) node --import tsx --test cli/test/tui_surface_e2e.test.ts
```

### Phase 4 — Daily Loop & Scripting Parity: gate/rerun, rules/goal, CLI output contract, help/docs

**Goal:** gate and verification failures are actionable and rerunnable; rules/goal read-only inspection is scriptable; CLI flags/help/docs/completions are consistent.

| ID | Task | Targets | Depends on | Deliverable / metric |
|---|---|---|---|---|
| DX-10 | Gate/merge ergonomics: `worktree gate-status [--json] [--require-match] [--quiet]` human explanations + optional `remediation` for every `GateReason`; reason-aware merge refusals; TUI `Ctrl+R` prefills `!<failed verifier command>` without executing/overriding approval | `cli/src/worktrunk/{command.ts,merge.ts,verification.ts}`, `core/src/bin/nexus_tui/{live_state.rs,live_view.rs}`, `cli/test/worktree_gate_status.test.ts`, `worktrunk_receipt.test.ts`, `worktrunk_merge.test.ts`, docs `docs/WORKTREES.md` | DX-03 catalog; DX-04 key table; v1.4.2 DR92–96 merge/receipt safeguards must remain intact | Every GateReason explained/tested; merge refusal names reason/next step; `Ctrl+R` prefill tested (no send/no draft overwrite); `--require-match` exit codes pinned |
| DX-11 | Rules/goal read-only parity: `nexus rules list|show|explain [--json] [--quiet]` over RULES4 resolver; `/goal status --json` schema + compact checks/next_action (exact failed check command); inspector goal line; CLI/slash count/order parity | `cli/src/rules/*`, `cli/src/goal_command.ts`, `cli/src/goal_options.ts`, `cli/src/goal.ts`, `cli/src/slash/{catalog.ts,extension_commands.ts,session_commands.ts,workspace_commands.ts}`, `cli/src/sidecar.ts`, `core/src/bin/nexus_tui/{protocol.rs,live_state.rs,live_view.rs,inspector.rs}`, `cli/test/rules_cli.test.ts` (new), `goal_options.test.ts`, `goal_command_wiring.test.ts`, `rules_*.test.ts` | **Blocked until v1.4.2 RULES4 and GOAL1–3 merge**; reuse their resolver/records/inspector fields; do not duplicate | `nexus rules` read-only/no execution; `/rules` and CLI list counts/order equal; `/goal status --json` schema fixture + `next_action`; legacy sidecar hide |
| DX-12 | CLI scripting parity: shared `--json`/`--quiet`/exit contract; `sessions` JSON + fix `harness` hint; `audit` JSON + `--limit` validation; `models` JSON + non-zero error exit; `nexus export <session-id> [--format md|json] [--out <path>|-]`; `nexus completions bash|zsh|fish`; shared output helper | `cli/src/index.ts`, new `cli/src/cli_output.ts`, `cli/src/audit_cli.ts`, `cli/src/session.ts` (read-only accessors as needed), `cli/src/session_export.ts`, new tests `cli_output_contract.test.ts`, `export_cli.test.ts`, `completions.test.ts`, extend `audit_command.test.ts`, `audit_export.test.ts` | DX-01/02/03 (error/JSON conventions); DX-10 gate-status; DX-11 rules flags if merged; existing docs/release process | Empty lists exit 0 JSON; `audit --limit 0` exit 2; `models` unreachable exit 1 JSON; `export` md/json stdout/file; completions deterministic; no secrets in errors |
| DX-13 | Help/doc/completions parity gate: REPL `/help` generated from `SLASH_COMMANDS` (+ local-only entries); `nexus --help`/docs/README alignment; error catalog docs; `help_doc_parity` test covering `--help`, `/help`, README table, manual/doctor/local-server docs, `check_doc_versions` | `cli/src/repl.ts`, `cli/src/slash/catalog.ts`, `cli/src/slash/session_commands.ts`, `docs/USER_MANUAL.md`, `docs/DOCTOR_TROUBLESHOOTING.md`, `docs/LOCAL_SERVERS.md`, `docs/WORKTREES.md`, `README.md` (only if command table/install docs need consistency), new `cli/test/help_doc_parity.test.ts` | DX-04, DX-11, DX-12; all changed command help texts final | Parity test green; every catalog command in REPL/TUI `/help`; every changed flag/exit documented; no stale `harness` hints; `node scripts/check_doc_versions.mjs` green |

**Phase 4 verification commands:**

```sh
cd cli && npm run build
HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) node --import tsx --test \
  test/worktree_gate_status.test.ts test/worktrunk_receipt.test.ts test/worktrunk_merge.test.ts \
  test/rules_discovery.test.ts test/rules_imports.test.ts test/rules_scope.test.ts \
  test/rules_cli.test.ts test/goal_options.test.ts test/goal_command_wiring.test.ts \
  test/slash_router.test.ts test/audit_command.test.ts test/audit_export.test.ts \
  test/cli_output_contract.test.ts test/export_cli.test.ts test/completions.test.ts \
  test/help_doc_parity.test.ts
cd ..
node scripts/check_doc_versions.mjs
# smoke (isolated HOME/XDG)
H=$(mktemp -d); XDG=$(mktemp -d)
HOME=$H XDG_CONFIG_HOME=$XDG node cli/dist/index.js sessions --json
HOME=$H XDG_CONFIG_HOME=$XDG node cli/dist/index.js audit --limit 0; test $? -eq 2
HOME=$H XDG_CONFIG_HOME=$XDG node cli/dist/index.js models --json; test $? -eq 1
HOME=$H XDG_CONFIG_HOME=$XDG node cli/dist/index.js completions bash | head -5
HOME=$H XDG_CONFIG_HOME=$XDG node cli/dist/index.js worktree gate-status --json
cargo test --manifest-path core/Cargo.toml --bin nexus-tui
make test
```

### Release close

- All Phase 1–4 slices merged one subsystem at a time into `release/v1.4.2`-derived release branch (or the next release branch decision by the owner), with required checks green on each current merge head and the release-branch CI run green after the last merge.
- Independent review and the repository's release/second-review policy apply to every slice and to the release-landing PR; do not claim a release or tag without the owner's release authority and the evidence gates in `AGENTS.md` and `docs/RELEASE_PROCESS.md`.
- Final DX acceptance report records the measured before/after metrics for keystrokes, opaque error elimination, and time-to-clarity; failed or unrun checks are reported as measured.
