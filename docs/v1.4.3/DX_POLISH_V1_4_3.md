# Nexus Code v1.4.3 release specification — DX Polish ("Zero-Friction Verification & Local Ergonomics")

**Status:** Proposed specification from a read-only source audit · 19 December 2026  
**Audit basis:** `origin/release/v1.4.2` at `53bf90a4bd513a338bf1f86c497b329ade4868a0`. The checked-out `main` (`d44fc1259`) predates the v1.4.2 branch tree; every line reference below is to `origin/release/v1.4.2`.  
**Companion plan:** [`PLAN.md`](PLAN.md) — tasks `DX-01` through `DX-13` in four shippable phases.

This release makes the existing v1.4.2 surfaces faster to understand and drive. It adds no new execution engine, policy model, storage format, provider protocol, or multi-agent capability. Every task below has a measurable DX outcome: fewer keystrokes, elimination of an opaque error state, or lower time-to-clarity in the TUI or CLI.

---

## 1. Release Theme & Non-Goals

### 1.1 v1.4.3 theme

**Zero-Friction Verification & Local Ergonomics.** A developer using a local OpenAI-compatible server or a cloud provider should be able to:

1. know in one line why an endpoint, configuration, inference call, verification gate, or merge failed, and what exact command or key resolves it;
2. run the daily loop — inspect a diff, copy a path or receipt, rerun a failed verification, check worktree gate status, inspect `/goal` and rules — without guessing keybindings or retyping commands;
3. see whether a slow local turn is pre-filling, streaming text, streaming a tool call, stalled, or compacting, and what is consuming the context window;
4. script read-only inspection without human decoration, inconsistent flags, or swallowed errors.

### 1.2 Explicit v1.4.3 vs. v1.5.0 boundary

| In v1.4.3 (DX polish) | Deferred to v1.5.0 (or v1.4.2 in-flight work) |
|---|---|
| Actionable error catalog, config/startup envelopes, setup/doctor hints, diagnostics wording | New inference provider protocols, gateway rewrite, model routing/scheduling changes |
| TUI keymap parity, quick-copy, fuzzy command/file/rule jump, narrow-terminal layout rules | New TUI subsystems or visual redesign; Frontier WP-1–WP-5 are v1.4.2 work |
| Context breakdown, compaction before/after notice, stream/tool-call progress, stall wording | New compaction engine, context-memory architecture, durable memory slots (v1.4.2 DM/DX1) |
| Worktree gate reason explanations, prefill rerun of the exact failed verifier, CLI read-only parity, completions, help/doc parity | New verification/merge authority rules, new goal/rule semantics, multi-agent orchestration/delegation |
| Additive optional JSON fields, documented exit codes, thin CLI wrappers over existing resolvers | Breaking schema/protocol changes, new top-level core subsystems |

### 1.3 Compatibility and ownership

- **Additive only:** new protocol/JSON members are optional and ignored by older peers; existing published contracts keep their versions (`run` result `schema_version: 2`, `verify` `4`, `doctor` `2`, `worktree list` `LIST_SCHEMA`, `gate-status` `schema_version: 1`, `audit` `1`). No removed or renamed field.
- **No duplicate implementation:** the TUI keybinding table stays presentation-only; the context breakdown is derived from existing `TokenBudget` + system-prompt source references; rules and goal inspection consume the v1.4.2 RULES/GOAL resolvers rather than re-implementing them.
- **Serialized files:** shared v1.4.2 surfaces (`agent.ts`, `sidecar.ts`, `protocol.ts`, TUI `live_state.rs`/`live_view.rs`/`inspector.rs`, `goal_command.ts`, `rules/*`) remain subject to the repository's claim/worktree rules and to the v1.4.2 qualification gates. Coordinate each slice with the in-flight items listed below.

### 1.4 Dependencies on v1.4.2 (do not duplicate)

| v1.4.2 item | Current state on `origin/release/v1.4.2` | How v1.4.3 depends on it |
|---|---|---|
| [TUI Frontier polish](../v1.4.2/TUI_FRONTIER_V1_4_2.md) WP-1–WP-5 | Implemented in `live_view.rs`/`live_state.rs`/`inspector.rs` (1-line tools, repeat counters, exploration rollups, collapsed inspector, 1-row header, receipt footer); manual visual QA pending | DX-04–DX-09 build on this chrome and must not reintroduce extra rows, borders, or expanded stdout on success |
| [RULES1–4](../RULES_SYSTEM_V1_4_2.md) | `cli/src/rules/{discovery,imports,scope}.ts` exist; catalog has no `/rules`; RULES4 is planned | DX-06 jump palette's rule source, DX-11 `nexus rules`, and DX-13 parity wait for/consume the RULES4 resolver and negotiated inspector summary; do not ship a second rule loader |
| [GOAL1–4](../GOAL_REDESIGN_V1_4_2.md) | `goal_command.ts:44` still refuses `--verify`; GOAL1/3/4 are in progress/planned | DX-11 `nexus` goal status rendering/`--json`/next-action depends on GOAL1–3 records and inspector summary; never add a completion path |
| [Durable memory DX1](../DURABLE_MEMORY_V1_4_2.md) | `/memory` and prompt-slot summaries are planned | DX-08 context breakdown consumes memory totals if present; hides unavailable slots rather than inventing zero |
| DX2/DX3/DX4 (init/goal scaffold, delegate stream, role routing) | Planned in v1.4.2 | Out of scope for v1.4.3; DX-06's `/rules` source and DX-11's `/goal` fields must accept their negotiated protocol additions |
| Q3 hunk feedback before sealing | Planned in v1.4.2 | v1.4.3 does not add hunk staging/comment/reject keys; DX-04 help lists Q3 keys only after Q3 lands |
| DR73–81/DR79/DR84/DR156 TUI state and input work | Several in-progress integration slices | Serialize edits to TUI files; preserve existing focus restoration, queued-key, and approval guard invariants from the v1.4.2 remediation work |

---

## 2. Audit Findings Matrix

| ID | Surface | Current friction (release/v1.4.2 source) | User impact | Proposed DX fix (task) |
|---|---|---|---|---|
| F1 | Config & startup | `cli/src/config.ts:95-101` loads `config.env` with `quiet: true`; `cli/src/config.ts:904-974` reports `nexus.toml` errors as bare `Invalid execution setting '<key>'` without file/key/allowed list; `cli/src/index.ts:1824-1827` exits 2 with `Configuration error:` and no diagnostic command hint | Operator cannot tell which file/key/line to fix or which command diagnoses it; first-run stops at a raw message | Structured config error envelope (`code`, `file`, `key`, `fix`, `check: nexus doctor`), doctor `config.toml` finding, and tests (`DX-01`) |
| F2 | Onboarding & endpoint probing | `cli/src/first_run_onboarding.ts:41-45` probes Ollama (`:11434`), LM Studio (`:1234`), vLLM (`:8000`) but omits llama.cpp (`:8080`) although `docs/LOCAL_SERVERS.md` documents it; `nexus setup` (`cli/src/index.ts:1772-1779`) is interactive-only and has no `--json`/`--check`; failed non-TTY `setup` exits 1 with no scriptable result | A running `llama-server --jinja --port 8080` is not auto-detected; scripts/CI cannot query or configure setup | Add llama.cpp candidate and `nexus setup --check --json [--endpoint|--model|--provider] [--yes]` with `setup-result` v1 schema (`DX-02`) |
| F3 | Diagnostics & local provider errors | `cli/src/client.ts:1841-1848` treats any `<500` `/models` response (including 404/HTML) as reachable; `cli/src/doctor.ts:548` names LM Studio/vLLM but not llama.cpp/Ollama/`--endpoint`/`/connect`; `cli/src/core/provider_recovery.ts:324-328` only gives a generic doctor/config reconnect sentence | Wrong base path or a non-OpenAI server looks healthy until a turn fails; actionable next steps differ between REPL, TUI and doctor | Improve endpoint probe classification and doctor actions; add `endpoint.compatible` evidence/action when `/models` is non-JSON/404 (`DX-02`, `DX-03`) |
| F4 | Inference failure clarity | `cli/src/core/run_turn.ts:956-960,1039-1044` prints raw failure text; `cli/src/protocol.ts:694-749` has generic provider notices; `core/src/bin/nexus_tui/live_state.rs:4540-4559` maps every `FAILED/INFERENCE_FAILED` turn to `next: send again, or choose another model with /model`, even for TLS, refused, 401, timeout, or model-missing; `/details` only stores the raw notice (`live_state.rs:1967-1974,3270-3279`) | Operator sees an opaque raw error and a wrong generic next action, guessing between `/connect`, config fix, CA bundle, `/compact`, and server startup | Shared error catalog + optional `remediation` projection on notices/turn results; TUI `next:` and `/details` show exact cause/fix/commands (`DX-03`) |
| F5 | TUI keybindings & help | Footer advertises `shift+tab composer` (`core/src/bin/nexus_tui/live_view.rs:3239-3245`) but global handling only matches `KeyCode::Tab` (`live_state.rs:2892-2899`), while Shift+Tab arrives as `BackTab`; `HELP` (`live_view.rs:1755-1846`) omits Ctrl+B inspector, Ctrl+T verbose tools, inspector j/k/Enter, review `c/f/m/u/r/s/1-4/e`, and uses `tab` vs `shift+tab` inconsistently | Pressing the advertised key does nothing; operator opens `?` and still cannot discover major v1.4.2 controls | Single keybinding contract/table; accept `Tab`+`BackTab`; make `Ctrl+T` the documented verbose toggle; render help/footer from one table; parity test (`DX-04`) |
| F6 | TUI copy/navigation | Both `request_clipboard` and OSC 52 plumbing exist (`live_state.rs:848-969`, `live.rs:351-384`) and `/copy` works, but there is no key to copy a selected file path, tool subject, or receipt (`inspector.rs:84-95`, `live_state.rs:2681-2699`, review keys `live_state.rs:3895-4202`) | Operator must mouse-select or retype long paths, diff headers, or receipt IDs; wastes keystrokes in every review/merge loop | Add context-scoped quick copy (`y` path/subject, `Y` receipt summary/id, receipt panel copy) with OSC 52 toast/refusal (`DX-05`) |
| F7 | TUI command/file jump | Slash completion is prefix-only (`core/src/bin/nexus_tui/slash.rs:67-83`), and there is no quick jump across commands, modified files, or (post-RULES4) rules | Operator retypes/guesses command names or scrolls the inspector/transcript to reach a changed file | Fuzzy subsequence ranking for `/` completion and `Ctrl+F` jump palette over commands + session files + rules when present (`DX-06`) |
| F8 | TUI narrow terminals | When inspector is open and content width `< MIN_WIDTH`, `live_view.rs:606-626` computes `transcript_area = rows[1]` (full width) but still renders the inspector over `content[1]` (34 cols), and stores `layout.transcript_area = content[0]` (the narrow column); header right pill/token counts and `render_dock` truncation compete at 40–60 cols | At narrow widths the inspector covers the transcript with inconsistent click/selection geometry; keys/state can be clipped or misleading | Explicit narrow-terminal rules: full-area inspector pane below 74 cols, zero overlap, true transcript rect for hit-testing, priority-ordered header/footer (`DX-07`) |
| F9 | Context display | `surface_facts.ts:20-31` sends only `context_tokens`/`context_limit`; `tokens.ts:86-159` has system/tools/user/assistant/tool-output buckets; `/tokens` (`slash/session_commands.ts:367-376`) prints the coarse gauge; header shows only `used / limit` | Operator cannot answer "what is filling my window" (rules, memory, history, tool output, reserves) without the slower `/context inspect` inventory | Add derived `ContextBreakdown` with rules/memory/skills/tools/conversation/compacted-summary/tool-outputs and reserves; include in `session.state` and `/tokens [--json]`; show compact break-down in inspector (`DX-08`) |
| F10 | Compaction feedback | Automatic compaction calls `commitCompaction` (`agent.ts:4557-4686`) but does not emit an operator notice; only queued/manual `/compact` uses `onCompaction` (`agent.ts:4916-4922`, `sidecar.ts:695-701,884`); TUI ends with a slash result/notice only for manual | Context silently drops; operator cannot tell why token count fell, how much was archived, or whether compaction is durable | Emit keyed compaction notice `{before_tokens, after_tokens, archived_messages, trigger, durable}` for automatic and manual commits; update TUI status row and inspector last-compaction line (`DX-08`) |
| F11 | Local-model latency/progress | OpenAI stream parser forwards only content text (`protocols/openai_chat.ts:117-212`); tool-call argument deltas only increment an internal string (`:179-211`); `AgentActivity` has no stream fields (`agent_support.ts:87-93`); TUI only shows `thinking`/`writing` (`live_view.rs:389-430`) and a 30 s stall notice (`client.ts:387-392`) | During a slow local tool-call generation (large JSON args or long prefill), the operator sees "thinking" and elapsed time, not whether the tool call is being written or stalled | Add throttled stream progress callback (text/reasoning/tool-call name + char count), emit optional `activity.stream`, and render phase/stall wording in TUI (`DX-09`) |
| F12 | Large tool output affordance | Success tool rows hide stdout by design (`live_view.rs:4156-4183`); `tool.end` carries `lines` and `preview` (`live_view.rs:4184-4216`) but the 1-line row shows neither output size nor the verbose key; `Ctrl+T` is unlisted in help | Operator cannot tell whether a command produced 2 lines or 400, or how to reveal the bounded preview | Show muted `N lines` / omission marker on one-line rows when output exists; document `Ctrl+T` and keep `Enter` detail path; help/footer parity (`DX-09`, `DX-04`) |
| F13 | Worktree gate/merge diagnosis | `nexus worktree gate-status` human output is the bare token (`worktrunk/command.ts:156-159`), while `verification.ts:356-377` knows `absent`, `stale_head`, `wrong_tree`, `signature_invalid`, `key_unavailable`, `registry_unreadable`, `not_a_worktree`; `merge.ts:189-197` collapses the gate into one generic "no recorded passing verification" refusal | Operator cannot distinguish a stale receipt after a commit from uncommitted edits, a forged/corrupt registry, or a missing receipt key; the merge message points to waiver before diagnosis | Human explanations + remediation per `GateReason`; merge errors name the exact reason and next verification action; `gate-status --require-match --quiet` scripting mode (`DX-10`) |
| F14 | Failed-check rerun | Failed verification turns show the command inside the banner/receipt (`live_state.rs:4471-4485`), but there is no TUI action to rerun that exact command; `/test [pattern]` reruns the project suite, not an arbitrary verifier command | Retyping a long verifier command (or hunting in `/receipt`) on every fix iteration | `Ctrl+R` (idle, transcript/composer) prefills `!<exact verifier command>` in the composer; no automatic execution; message names the command (`DX-10`) |
| F15 | Goal/rules daily inspection | `/goal status` renders a full unit dump and only adds `Resume with:` (`goal_command.ts:13-33`); no `--json`; `--verify` still refused (`:44`); rules have resolver code but no `/rules` or `nexus rules` CLI in this branch | Goal state is hard to read in one screen and not scriptable; active `.nexus/rules/` cannot be inspected from the daily loop until RULES4 lands | After v1.4.2 RULES4/GOAL3: add `nexus rules list|show|explain [--json]`, `/goal status --json`, one-line `next_action` with exact failed check command (`DX-11`) |
| F16 | CLI scripting parity | `nexus sessions` has no `--json`/`--quiet` and prints the stale hint `harness repl --resume` (`index.ts:1015`); `nexus audit` has no `--json`/`--quiet`, accepts invalid `--limit` silently (`:1354-1398`); `nexus models` catches endpoint errors and exits 0 (`:869-895`); flags are inconsistent (`-j, --json` vs `--json`, no `--quiet`); no CLI `export`; `flights` says `harness replay` (`:1477`) | Scripts parse prose, miss failures that exited 0, and cannot reuse `/export`; operators get stale command names | Shared read-only output contract: `sessions`/`audit`/`models` `--json`/`--quiet`, validated limits, non-zero endpoint error, `nexus export`, consistent `-j/--json` (`DX-12`) |
| F17 | Help/doc/completions | REPL `printHelp` is a second hand-written list (`repl.ts:439-492`) already out of sync with `slash/catalog.ts` (missing `/details`, `/receipt`, newer usages; includes `/tui` not in catalog); no shell completions exist (`install.sh` only configures PATH); README common command table can drift | `/help` differs between REPL and TUI; shell users cannot discover subcommands/options; docs and runtime help diverge | Derive REPL `/help` + TUI `/help` from one catalog, add `nexus completions <bash|zsh|fish>`, add mandatory `--help`/`/help`/README parity test (`DX-13`) |

---

## 3. Detailed Specifications by Workstream

### 3.1 Workstream 1 — Onboarding, Diagnostics & Error Clarity (`DX-01`–`DX-03`)

#### 3.1.1 Configuration error envelope (`DX-01`)

**Files:** `cli/src/config.ts`, `cli/src/index.ts`, `cli/src/doctor.ts`, `cli/src/safe_config.ts` (new small helper, optional).  
**Compatibility:** exit code 2 for startup config failure stays; error strings remain human on stderr; secrets never printed.

Introduce a structured `ConfigDiagnostic`:

```ts
export interface ConfigDiagnostic {
  code: string;            // stable, e.g. "CONFIG_TOML_INVALID_KEY"
  file: string;            // absolute resolved path
  key?: string;            // e.g. "approval.retain_denied_diffs" or "execution.max_turn"
  problem: string;         // one sentence, no secret values
  fix: string;             // actionable sentence naming valid values/keys/doc
  check?: string;          // e.g. "nexus doctor"
  docs?: string;           // repo-relative docs path
}
```

Requirements:

1. `nexus.toml` readers (`executionSettings`, `approvalSettingsFromToml`, and the incoming v1.4.2 `[rules]`/`[memory]` TOML sections) throw a `ConfigDiagnostic`-carrying error with `file`, table/key, problem, and allowed keys. Example human output:
   ```text
   error: configuration error [CONFIG_TOML_INVALID_KEY]
     file: /home/alice/.config/nexus/nexus.toml
     key: execution.max-turn
     problem: unknown key 'max-turn'
     fix: use max_turns, max_steps, time_limit, or max_task_minutes (see docs/COMPACTION_AND_CONTINUITY.md)
     check: nexus doctor
   ```
2. `config.json`, `providers.json`, `config.env` HOME mutation, unknown provider, missing base URL/model, invalid managed policy and invalid numeric settings use the same `code`/`problem`/`fix` envelope. `dotenv` parse diagnostics for malformed `config.env` lines (if parse returns warnings/errors; never print value) include file + line + fix `Correct the line or run nexus doctor`.
3. `nexus doctor` adds check `config.toml` (category `config`) validating both tables even when `config.valid` is also run; findings carry `evidence: [file, table.key]` and `action: fix`; `--json` report keeps `schemaVersion: 2` and includes finding `action` unchanged. `doctor --fix` never edits `nexus.toml`.
4. Startup `preAction` in `cli/src/index.ts:1824-1827` prints the envelope and exits 2 for all commands except `doctor`, `check`, `policy` (existing exemption); it never swallows unknown config keys silently.
5. `NEXUS_DEBUG=1` may add stack/file detail on stderr after the envelope; default output is deterministic and redacted.

**Metric:** from one-line error to the fixing file/key/allowed values in one shell invocation; no operator needs to open `config.ts` or guess the key name.

#### 3.1.2 Setup & endpoint onboarding (`DX-02`)

**Files:** `cli/src/first_run_onboarding.ts`, `cli/src/index.ts`, `cli/src/doctor.ts`, `cli/src/client.ts`, `docs/LOCAL_SERVERS.md` update in implementation PR.

**Candidate list** (`DEFAULT_LOCAL_CANDIDATES`, stable order):

```ts
[
  { id: "ollama",    label: "Ollama",    endpoint: "http://127.0.0.1:11434/v1" },
  { id: "lm-studio", label: "LM Studio", endpoint: "http://127.0.0.1:1234/v1" },
  { id: "llama.cpp", label: "llama.cpp", endpoint: "http://127.0.0.1:8080/v1" },
  { id: "vllm",      label: "vLLM",      endpoint: "http://127.0.0.1:8000/v1" },
]
```

Cloud env candidates remain `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, checked for presence only. Probe timeout remains 600 ms (bounded, loopback only).

**CLI contract:**

```text
nexus setup [--check] [--json] [--yes] [--endpoint <url>] [--model <name>] [--provider <id>] [--quiet]
```

| Flag | Behavior |
|---|---|
| `--check` | Read-only probe; never writes `config.env`; exit 0 if at least one candidate found, 1 if none, 2 usage/config error |
| `--json` | Print exactly one `setup-result` v1 document on stdout; progress/errors on stderr (except JSON error on stdout where defined) |
| `--yes` | Apply the selected candidate without prompting (required for non-TTY writes; default candidate is first found unless `--endpoint`/`--provider` chooses one) |
| `--endpoint <url>` | Explicit local candidate; must pass existing loopback/single-line validation before writing (no widening of trust) |
| `--model <name>` | Explicit local/cloud model, single-line validation |
| `--provider <id>` | Explicit cloud provider id (known provider only); credential remains in env or store, never written as plaintext |
| `--quiet` | Suppress human banner/confirmation lines; JSON unaffected |

**`setup-result` v1 JSON schema:**

```json
{
  "schema_version": 1,
  "status": "configured | none_found | skipped",
  "reason": "disabled | test_context | non_tty | already_configured | user_skipped | eof | null",
  "wrote": false,
  "config_path": "/home/alice/.config/nexus/config.env",
  "selected": null,
  "candidates": [
    {
      "kind": "local | cloud",
      "id": "llama.cpp",
      "label": "llama.cpp",
      "endpoint": "http://127.0.0.1:8080/v1",
      "model": "qwen2.5-coder",
      "models_count": 1,
      "provider_id": null,
      "credential_env": null
    }
  ]
}
```

- `selected` is either the chosen candidate object, or `null` when skipped/none found.
- Never include API key values, raw headers, or probe error bodies that contain credentials.
- Exit codes: 0 configured or check found candidates; 1 check found none or non-TTY/declined skip where existing behavior returned 1; 2 invalid arguments/unsafe config.

**Doctor endpoint behavior:**

- `endpoint.reachable` fail action: `Start a local server (LM Studio :1234, Ollama :11434, llama.cpp :8080, vLLM :8000) or check --endpoint / LOCAL_LLM_ENDPOINT in ~/.config/nexus/config.env; run \`nexus setup --check\` or /connect.`
- `endpoint.authenticated` fail action remains provider connect/local key guidance, and names `nexus doctor` after fixing.
- Add `endpoint.compatible` check (category `endpoint`, runs after reachable, before model list): fail/warn when `GET <endpoint>/models` returns a 2xx non-JSON/HTML page or 404/405; evidence includes status and content-type class, never body secrets; action: `Point the endpoint at the server's OpenAI-compatible /v1 base path (for llama.cpp: http://127.0.0.1:8080/v1; start llama-server with --jinja), then rerun \`nexus doctor\`.` A 401/403 remains `endpoint.authenticated`; a timeout remains `endpoint.reachable` with timeout detail.
- `nexus models` help description adds `Ollama` and `llama.cpp`; its exit behavior is fixed in `DX-12`.

**Metric:** a running llama.cpp server is auto-detected with zero config edits; `nexus setup --check --json` gives a scriptable answer with no writes.

#### 3.1.3 Actionable error catalog (`DX-03`)

**Files:** `cli/src/remediation.ts` (new small catalog/helper), `cli/src/client.ts`, `cli/src/core/provider_recovery.ts`, `cli/src/core/run_turn.ts`, `cli/src/protocol.ts`, `cli/src/sidecar.ts`, `cli/src/core/turn.ts`, `core/src/bin/nexus_tui/protocol.rs`, `live_state.rs`, `live_view.rs`; docs `DOCTOR_TROUBLESHOOTING.md`, `LOCAL_SERVERS.md` in implementation PR.

**Shared type:**

```ts
export interface Remediation {
  code: string;          // stable code from the catalog below
  summary: string;       // one sentence cause
  fix?: string;          // actionable sentence
  commands?: string[];   // exact CLI/slash commands, single-line, no control chars, max 4
  doc?: string;          // repo-relative docs path
}
```

**Propagation (additive, optional):**

- `InferenceFailure.remediation?: Remediation` and `InferenceFailure.code?: string` in `cli/src/core/turn.ts` / `protocol.ts` projection; `TurnResult.remediation?: Remediation` when the turn failed/blocked from an inference/config/gate cause.
- Sidecar `notice` event gains optional `remediation?: Remediation`; `turn.result` passes through `turn.remediation` (already a JSON value in `turn`).
- `nexus run --json` includes `turn.remediation` when present (optional member, `schema_version` stays 2). Text `nexus run` prints `Next: <fix>` (and commands indented) once after the failure.
- TUI protocol `Event::Notice` adds optional `remediation`, and `LiveState` retains `last_remediation: Option<Remediation>` alongside `provider_cause`; `outcome_for(&turn)` reads `turn.remediation` before its legacy match. `next:` uses `remediation.fix` or first command; `/details` prints raw cause, then `fix:`, `try: <commands>`, `doc:`.
- Output is redacted with existing `redactSecrets`/`safe_text`; commands never contain secrets; raw cause remains available under `/details` (never printed by default beyond the existing bounded failure line).

**Error catalog (minimum rows; all human strings live in one catalog with fixture tests):**

| Code | Trigger (source evidence) | Summary / operator hint | Commands / doc |
|---|---|---|---|
| `CONFIG_INVALID` | Startup `ConfigDiagnostic` (`config.ts`) | Configuration error with file/key/fix | `nexus doctor`; `docs/DOCTOR_TROUBLESHOOTING.md` |
| `ENDPOINT_UNREACHABLE_REFUSED` | transport cause `ECONNREFUSED`/connect failure (`client.ts:653-705`, `provider_recovery.ts:138-156`) | Nothing is listening at `<origin>` | `nexus doctor`, `nexus setup --check`, `/connect`, start server; `docs/LOCAL_SERVERS.md` |
| `ENDPOINT_UNREACHABLE_DNS` | `ENOTFOUND`/`EAI_AGAIN` | Host name cannot be resolved | check endpoint/base URL; `nexus doctor` |
| `ENDPOINT_TLS_VERIFY` | `isTlsVerificationError` (`provider_recovery.ts:139-142`) | TLS certificate verification failed | `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` in config.env; `nexus doctor`; keep existing `client.ts:698-700` hint |
| `ENDPOINT_TIMEOUT` | `TimeoutError`, first-byte/idle/total watchdog (`client.ts:432-530`) | Provider did not answer/stream within deadline | raise `LOCAL_LLM_FIRST_BYTE_TIMEOUT_MS`/`LOCAL_LLM_IDLE_TIMEOUT_MS` if model is known slow, check server load, `nexus doctor --deep` |
| `ENDPOINT_WRONG_PATH` | `/models` 404/HTML/non-JSON (`client.ts:1841-1848`, `doctor.ts` compatible check) | Endpoint answered but is not an OpenAI-compatible server at this path | check endpoint ends in `/v1`; for llama.cpp use `http://127.0.0.1:8080/v1` with `--jinja`; `nexus models` |
| `PROVIDER_AUTH_REJECTED` | HTTP 401/403 (`provider_recovery.ts:116`) | Credential rejected or missing | `/connect`, `nexus connect <provider>`, check `LOCAL_LLM_API_KEY`/provider key; `nexus doctor` |
| `PROVIDER_MODEL_MISSING` | 404/400 model not found, model list mismatch | Model `<name>` not available at endpoint | `/model`, `nexus models`, choose listed model |
| `PROVIDER_CAPACITY_REJECTED` | `CAPACITY_REJECTED` / `context_length_exceeded` / `exceed_context_size_error` (`provider_recovery.ts:83-127`, `run_turn.ts:961-1045`) | Server rejected request for context capacity; window `<N>` if known | `/compact`, `--context-limit <N>` / `NEXUS_CONTEXT_LIMIT`; `nexus doctor` |
| `PROVIDER_RATE_LIMITED` | HTTP 429 / retry-after (`provider_recovery.ts:117`) | Provider is rate limiting; recovery waits and retries | wait / check `/details`; cloud quota limits |
| `PROVIDER_UNAVAILABLE` | 408/500/502/503/504/529 or stream reset (`provider_recovery.ts:118-135`) | Provider temporarily unavailable/interrupted | wait for recovery, check server logs; `/details`; `nexus doctor --deep` |
| `PROVIDER_STREAM_INTERRUPTED` | `stream_interrupted` (`client.ts:702-704`) | Stream ended before completion; partial output discarded | retry; check server/proxy timeouts; `/details` |
| `PROVIDER_OUTPUT_TRUNCATED` | `output_truncated` (`run_turn.ts:944-954`) | Reply cut off at output limit; no tool from it ran | raise model output allowance/context; Nexus retries in parts automatically |
| `SANDBOX_UNAVAILABLE` | `sandboxStartupRefusal`/verify `SANDBOX_UNAVAILABLE` (`cli/src/sandbox.ts`, `verify_contract.ts:58-59`) | Requested sandbox engine cannot confine commands here | `nexus doctor`, install bwrap/Docker or explicitly opt out `--sandbox none` where policy permits |
| `VERIFIER_NOT_APPROVED` | `verify` reason `VERIFIER_NOT_APPROVED` (`verify_contract.ts:50-51`) | Discovered verifier needs approval; command/digest printed | `nexus verify --approve-verifier <digest>` or `--yes`; inspect `verifier.script` |
| `VERIFIER_FAILED` / `VERIFIER_TIMED_OUT` | turn verification failed/timed out (`live_state.rs:4471-4485`) | Failing command named; timeout names reason | `Ctrl+R` prefill `!<command>` (DX-10); `NEXUS_VERIFIER_TIMEOUT_SECS` |
| `GATE_ABSENT` / `GATE_STALE_HEAD` / `GATE_WRONG_TREE` / `GATE_SIGNATURE_INVALID` / `GATE_KEY_UNAVAILABLE` / `GATE_REGISTRY_UNREADABLE` | `worktrunk/verification.ts:356-377` | Exact gate reason, what differs, next verification step | `nexus worktree gate-status <branch> --json`; rerun verification in worktree; docs/WORKTREES.md |
| `COMPACTION_THRASH` | `context_thrash`/`compaction_thrash` (`core/run_turn.ts:620-625`, `agent.ts:4612-4614`) | Working set does not fit window; re-reads repeated | raise `--context-limit`/reduce scope; `/tokens`; `/compact` |

Lower-level kinds not listed keep the existing message and omit `remediation` rather than showing a wrong hint.

**Metric:** every common failure class shows a distinct, correct `next:` in TUI and `Next:` in `nexus run`; zero generic model-switch hint for a non-model error.

---

### 3.2 Workstream 2 — TUI Navigation, Keybindings & Layout (`DX-04`–`DX-07`)

#### 3.2.1 Single keybinding contract (`DX-04`)

**Files:** `core/src/bin/nexus_tui/live_view.rs`, `live_state.rs`, `inspector.rs`, `slash.rs`, `core/src/bin/nexus_tui.rs`.

Replace the separate `HELP` array, `render_keys` action list, and `composer_hint` literals with one Rust keybinding table (static descriptors with `context`, `keys`, `action`, `footer_priority`). Requirements:

- **Fix advertised focus switch:** global key handling accepts both `KeyCode::Tab` and `KeyCode::BackTab` (unless an approval panel or review file-list context owns them). Footer says `tab focus`; help says `tab / shift+tab`. No advertised key may be a no-op.
- **Canonical verbose toggle:** `Ctrl+T` toggles `verbose_tools` everywhere in live view (not modal). `Ctrl+O` remains **paste view** when a paste is at cursor (existing); when no paste exists, keep the existing fallback toggle for v1.4.2 compatibility but mark it deprecated in code comments and **do not advertise Ctrl+O as verbose**; help/footer document only `Ctrl+T`.
- **Help modal sections** (rendered from the table, then the sidecar slash commands):
  - Keys: enter send, newline variants per terminal, arrows/recall, readline editing (`ctrl+a/e/u/k/w/l`, alt+b/f), paste (ctrl+o view, ctrl+x inline, backspace remove), tab/shift-tab focus, `?` help.
  - Transcript: pgup/pgdn, ctrl+end newest, `[ ]` tools, enter details, `v` receipt, `ctrl+d` diff, `tab` composer, `ctrl+r` rerun failed verifier (DX-10), `y`/`Y` copy (DX-05), `?`.
  - Inspector: `j/k`/arrows select file, enter diff, `y` copy path, `Y` copy receipt id, esc/tab leave, ctrl+b toggle.
  - Diff review (existing keys + DX-05 copies): `n/p` hunk, `[ ]` file/edit, arrows/h/l/0 pan, `w` wrap, `v` unified/split, `c` compact context, `s` scope cycle, `1–4` session/turn/working/base, `r` refresh, `i` detail, `e` receipt, `m` mark reviewed, `u` revert + `y/n` confirm, `f` sidebar, tab focus, `y` copy path, `Y` copy receipt id, esc/q close. List Q3 hunk actions only when Q3 is merged.
  - Approvals: `y` approve, `n` deny, `a` then `a`/enter approve later, arrows/tab/backtab focus, enter take focused, esc deny, other text goes to draft.
  - Jump/copy keys: `ctrl+f` jump palette, `y` copy selected path/subject, `Y` copy receipt summary/id (when available).
- **Footer priority rules** (`render_dock` already fits whole actions and drops tails):
  - Composer idle: `Enter send` → newline key → `^B inspector` → `^F jump` → `v receipt` → `? shortcuts`.
  - Composer busy: `esc stop` → `enter steer` → newline key → `^B inspector` → `? shortcuts`.
  - Transcript: `enter` action (when selected) → `tab composer` → `^B inspector` → `[ ] tools` → `^D diff` → `v receipt` → `^F jump` → `? shortcuts`.
  - Inspector: `enter diff` (when files) → `y copy` → `esc back` → `^B close`.
  - Approval/checkpoint/paste/review keep their context hints first (`y approve · n deny`, `esc close`, etc.).
- **`?`** opens Help when composer is empty or transcript focus has no draft text/selection; in a non-empty composer it continues to type `?`. `F1`? not required.
- **Tests:** Rust unit test enumerates every key in the table and asserts the handler produces the action (or opens the documented state) for each; an inverse test asserts every handled key branch has a help row; snapshot tests for footer/help at 40, 60, 80, 120, 160 cols.

#### 3.2.2 Quick copy of paths and receipts (`DX-05`)

**Files:** `live_state.rs`, `inspector.rs`, `live_view.rs`, `live.rs`, `protocol.rs` (no new sidecar command needed; use existing `request_clipboard`/OSC 52; sidecar slash `/copy` remains for larger payloads).

| Context | Key | Copies | Fallback / notice |
|---|---|---|---|
| Transcript (tool/diff selected) | `y` | Selected tool subject/path (or diff card `path`); if none selected, newest selectable tool/diff subject | No selection: `No path selected to copy.`; OSC 52 off: existing notice |
| Transcript | `Y` (Shift+y) | Last receipt summary line if available (`Receipt: ... • ...`), else latest receipt id when presentation has one | No receipt: `No receipt to copy.` |
| Inspector | `y` | Selected modified file path | No files: `No file to copy.` |
| Inspector | `Y` | `receipt_id` when present | No receipt id: `No receipt id to copy.` |
| Diff review | `y` | Current operation diff path or selected session file path (same path shown in header/footer); if pending revert confirmation is active, `y` confirms revert (existing precedence) | No file path: notice |
| Receipt panel | `y` | Deterministic plain-text receipt built from loaded `ReceiptSection`s (`Title\n  row: value`, notes) capped to `OSC52_MAX_BYTES` | Loading/failed/no data: notice; over limit: existing size refusal notice |
| Receipt panel | `Y` | Receipt title/id line when present in sections (or `receipt_id` if supplied) | No id: notice |

- On successful copy queue, show a transient toast in the keys/footer row for 2.5 s: `Copied <label> (<N> chars)`; do not append a transcript entry for success. Refusal/failure remains an `Entry::Notice` as today (`NEXUS_OSC52=off`, oversize).
- `y`/`Y` never answer an approval, never fire while composer is focused, and never execute anything. All copied text passes existing terminal/redaction safety rules (no control-sequence injection beyond the clipboard channel's own OSC 52 writer).
- Tests: clipboard queue contains exact path/subject/receipt text; `NEXUS_OSC52=off` refusal; oversize refusal; pending-revert `y` confirms instead of copying; `Y` with no receipt shows notice.

#### 3.2.3 Fuzzy completion and quick-jump palette (`DX-06`)

**Files:** `core/src/bin/nexus_tui/slash.rs`, `live_state.rs`, `live_view.rs`, `protocol.rs` (rule source only if RULES4 supplies a compact summary).

1. **Fuzzy `/` completion:** replace `matches()` prefix filter with case-insensitive subsequence match and deterministic rank:
   - exact name match first; then prefix match; then word-boundary/contiguous subsequence; then remaining subsequence; ties by shorter name then byte order. Existing tests (`/h` → help/history; `/s` → skills/skill/sessions) must still pass with the same ordering for prefixes. Up to 6 rows shown; Tab completes, Up/Down moves, Enter runs/inserts as today; Esc dismisses.
2. **`Ctrl+F` Jump palette:** new `Overlay::Jump { query, pick }`; works when no modal/approval is open (focus composer or transcript; `Ctrl+F` in composer does not insert text). Sources, in this order:
   - **Commands:** `state.commands` (`kind: "command"`, label `/usage`, subtitle summary); selecting inserts `/name ` into the composer and focuses composer (does not execute with arguments; argless selection may be submitted with Enter on the composer as today).
   - **Session files:** `inspector_files(state)` plus transcript diff cards (`kind: "file"`, label path, subtitle `+A -R` when known); selecting opens existing review (session review/diff card) exactly as inspector Enter / `open_inspector_review`.
   - **Rules (only when v1.4.2 RULES4 summary is present):** `kind: "rule"`, label `<id> <rel_path>`, subtitle tier/tokens; selecting inserts `/rules show <id>` in the composer (no execution here).
   - **Empty query:** show commands first, then files (up to 8 total); query applies AND across whitespace-separated terms, subsequence within each field; max 8 visible rows with `pick/total` indicator; `↑/↓` select, `Enter` act, `Esc` close, Backspace edits, printable chars filter; no file I/O in the TUI event loop beyond already-received state.
   - Footer/help shows `^F jump`; `?` help has a Jump section.
3. **Tests:** deterministic ranking table tests in `slash.rs`; state tests for palette open/close/typing/selection per source; missing rules source hides rules section without error; selection of file opens same review request as inspector; no sidecar command is sent for empty/just-opened palette.

#### 3.2.4 Narrow-terminal rules and inspector layout (`DX-07`)

**Files:** `live_view.rs`, `inspector.rs`, `live_state.rs`, `core/src/bin/nexus_tui.rs` (shared `render_dock`).

Constants: `MIN_WIDTH = 40`, `MIN_HEIGHT = 10`, `DRAWER_WIDTH = 34`; define `MIN_TRANSCRIPT_WIDTH = 40` (derived rule: rail requires width ≥ 74).

| Terminal width | Header (1 row) | Inspector (`Ctrl+B`) | Transcript / footer |
|---|---|---|---|
| `>= 80` | Left `<branch> ~/<repo>` (truncated by suffix/ellipsis if needed); right `<used> / <limit>  [Inspector ^B]` | Right rail 34 cols when open; transcript width `width-34 >= 46` | Full 1-line tool rows; transcript/footer per key priority |
| `60–79` | Left `<branch> ~/<repo>`; right `<percent>%  [Inspector ^B]` (no full token counts) | Right rail 34 cols only when `width-34 >= 40`; otherwise full-area inspector pane | Footer drops tail actions whole, never splits a key/wide char |
| `40–59` | Left `<branch>` only; right `<percent>% [^B]` | Full-area inspector pane replacing transcript (no overlap); `esc back` restores transcript/focus | Header keeps toggle/percent readable; bottom key row shows only fitting whole actions |
| `<40` or `<10` | Existing minimum-size message (`Nexus needs a larger terminal (40×10 minimum).`) | No input accepted that cannot be seen (existing approval safety preserved) | — |

- **Full-area inspector pane:** when `inspector_visible && width < 74`, render the inspector across `rows[1]` (the transcript region) and set `layout.transcript_area` to `Rect::default()`; do not draw transcript underneath; closing/collapsing restores transcript and prior composer/transcript focus (reuse DR79 focus behavior). The current `live_view.rs:621-626` full-width-transcript-plus-covering-drawer behavior is replaced.
- **True hit-testing:** `layout.transcript_area` must be the rectangle actually drawn for the transcript (not `content[0]` when the layout is switched), so clicks, selection, scroll badges and `row_entries` agree at all widths.
- **Header style:** keep the v1.4.2 frontier header height 1 and tonal surfaces; truncate left label by Unicode display width; never let token/pill text overlap the left label (layout columns already reserve right width; at 40 cols ensure right width is computed after choosing compact pill/percent).
- **Footer:** `render_dock` whole-action fitting; ensure `esc`/`back`/`stop` actions are in the first priority slots in their contexts. Do not add rows to chrome; total chrome stays 1 top + 1 bottom idle.
- **Tests:** snapshot/geometry tests at `40×10`, `60×20`, `80×24`, `100×35`, `160×45`; assert inspector pane does not overlap transcript, every drawn line width <= terminal width, click on a tool row maps to the right entry, long paths are truncated with ellipsis not mid-grapheme, and focus returns to composer on collapse. PTY smoke with resize during work (extend `tui_surface_e2e.test.ts` or `tui_inspector.test.ts`).

---

### 3.3 Workstream 3 — Local-Model Context & Latency (`DX-08`–`DX-09`)

#### 3.3.1 Context breakdown and compaction feedback (`DX-08`)

**Files:** `cli/src/tokens.ts`, `cli/src/agent.ts`, `cli/src/surface_facts.ts`, `cli/src/protocol.ts`, `cli/src/sidecar.ts`, `cli/src/slash/session_commands.ts`, `core/src/bin/nexus_tui/protocol.rs`, `live_state.rs`, `inspector.rs`, `live_view.rs`.

**`ContextBreakdown` schema** (client estimate, additive to `session.state` and `/tokens --json`):

```ts
export interface ContextBreakdown {
  used: number;                    // == sum of categories; client estimate
  limit: number;
  limit_source: "provider_advertised" | "operator" | "client_default" | "unknown";
  coverage: "complete" | "partial"; // partial when system-prompt section refs are unavailable/stale
  reserves: { output: number; tool_output: number };
  categories: {
    system: number;                // client/system policy not separately classified
    rules: number;                 // project/global/subpath local guidance in prompt
    memory: number;                // durable knowledge/notes/memory projected into prompt
    skills: number;                // skill catalog prompt section
    tools: number;                 // tool schema JSON
    conversation: number;          // user + assistant messages (current, not summaries)
    compacted_summary: number;     // compaction summary system messages
    tool_outputs: number;          // tool role outputs still in context
  };
  compactions: number;             // committed compactions in this conversation
  last_compaction?: {
    trigger: "auto" | "manual" | "manual_llm";
    before_tokens: number;
    after_tokens: number;
    archived_messages: number;
    at: string;                    // ISO 8601
  };
  estimate_source: "client_estimate";
}
```

Derivation rules:

- Compute categories from existing `calculateContextBudget` message/tool counts and `agent.getSystemPromptContextSources()` (sourceType `project_rules` → `rules`; `durable_knowledge_prompt` + map/notes memory sources → `memory`; `skill_catalog_prompt` → `skills`; remainder of system prompt → `system`; compaction summary system messages → `compacted_summary`; remaining user/assistant → `conversation`; tool messages → `tool_outputs`). `tools` = `toolsDefinitionTokens`. Reserve values from existing `getContextReserves()`; `limit_source` from `getProviderCapabilities`/config/resolved source.
- Honor the honesty rules: if section references are absent/digest-stale, put the unclassified system tokens in `system` and set `coverage: "partial"`; missing v1.4.2 DM/RULES summary fields are not invented as zero with `complete`; categories will never sum differently from `used` (adjust `system` for the remainder).
- Extend `TokenBudget` computation or add `getContextBreakdown()` on `AutonomousAgent`; `/tokens [--json]` uses it:
  - Human: keep existing gauge and add `Breakdown:` lines (`system`, `rules`, `memory`, `skills`, `tools`, `conversation`, `compacted summary`, `tool outputs`), `Reserves: output N · tool-output N`, `Compactions: N` and last compaction line when present. Include `/context inspect` pointer for provenance.
  - `--json`: one JSON document (or JSON text in slash result) `{ "schema_version": 1, "context": ContextBreakdown, "session_usage": { "prompt": N, "completion": N, "total": N } }`; invalid args → error reply/usage; no secret/system prompt bodies included (counts only).
- **`session.state` additive field:** `context_breakdown?: ContextBreakdown` (ignored by older TUI peers). Sidecar emits `session.state` at turn start, after each completed inference step, after compaction commits, and at turn end (coalesce bursts; bounded to one per step/compaction, not per token). `surfaceFacts` remains the single source for `context_tokens`/`context_limit`.
- **TUI:** `LiveState.session.context_breakdown: Option<ContextBreakdown>`; header keeps `used / limit` (or `%` compact per DX-07). Inspector adds a `Context` section with:
  `Context 18.2k / 131k (14%) · reserves 4.1k` and, when height allows, one wrapped line `sys 4.1k · rules 1.2k · mem 0.6k · skills 0.3k · tools 2.0k · chat 5.3k · tool 5.0k` plus `1 compaction · last 41k→18k` when present; if absent from an older sidecar show `Context unavailable` (never zero). Keep existing receipt/waiver/goal/rules sections accessible; do not push receipt detail out of a short drawer (hidden section line rather than squeezed).
- **Compaction notice:** extend `AgentObserver.onCompaction` payload (or an adjacent event) to include `trigger`, `beforeTokens`, `afterTokens`, `archived` from `CompactionOutcome` for **all** committed compactions (auto and manual). Sidecar:
  - automatic compaction emits `notice` with `key: "context.compaction"` and text `Compacted context: <before> → <after> tokens (<archived> messages archived; trigger auto). /tokens shows the breakdown.`; if not durable/failed, text says `not durable` with reason and remains an error notice; keyed notices update in place rather than spamming transcript.
  - manual `/compact` keeps its `slash.result` and includes before/after/archived counts in the message.
- Tests: `tokens.test.ts`/new `context_breakdown.test.ts` (categories sum to used; rules/memory/tools split with fixture source sections; partial coverage fallback); `compaction_continuity`/new sidecar test emits notice and key updates; Rust protocol parse test with and without `context_breakdown`; inspector snapshot at 80×24/160×45/40×10; no tokens or prompt bodies leak into JSON; `/tokens --json` deterministic shape.

**Metric:** one `/tokens` (or opening inspector) answers what fills the window; auto compaction shows before/after/archived in place without opening `/context inspect` (~2 s inventory avoided in the daily loop).

#### 3.3.2 Stream progress, stall clarity and large tool outputs (`DX-09`)

**Files:** `cli/src/protocols/openai_chat.ts` (and provider-native stream parsers that share the parser interface), `cli/src/client.ts`, `cli/src/core/agent_support.ts`, `cli/src/core/run_turn.ts`, `cli/src/sidecar.ts`, `cli/src/protocol.ts`, `core/src/bin/nexus_tui/{protocol.rs,live_state.rs,live_view.rs}`.

**Stream progress contract:**

- Extend parser callback optionally (existing `onToken` unchanged; no request/response shape changes):
  ```ts
  export interface StreamProgress {
    kind: "reasoning" | "tool_call";
    tool?: string;       // known from first name fragment
    chars: number;       // argument or reasoning characters seen so far
  }
  type StreamProgressCallback = (progress: StreamProgress) => void;
  ```
  `chatStreamParser(onToken, onProgress?)` calls `onProgress` when reasoning deltas arrive and when tool-call argument/name fragments arrive (name is redacted/safe text; args content is never emitted). Other wire parsers may implement the same optional callback; unsupported parsers simply omit progress.
- `LocalLlmClient.chatCompletionStream` accepts an optional progress callback (additive parameter/options, bounded); `run_turn` wires it to `AgentObserver.onStreamProgress?(event)`. Throttle sidecar/agent progress observable updates to at most every 250 ms plus the first event per tool call; do not emit per chunk.
- `AgentActivity` gains optional:
  ```ts
  stream?: {
    kind: "text" | "reasoning" | "tool_call";
    tool?: string;
    chars: number;          // cumulative for this reply/tool call
    first_chunk_ms?: number; // measured from request dispatch to first stream chunk
  };
  ```
  Sidecar `activity` event includes `stream` when known (and `phase: "inference"`). Existing `stream.stall` event remains; keep default 30 s `LOCAL_LLM_STALL_NOTICE_MS`, first-byte/idle 120 s, total 900 s defaults unchanged. Phase change still emits `activity` immediately without stream.
- **TUI presentation:**
  - `phase_text`: `inference` + no stream → `thinking`; `stream.kind == "text"` → `writing`; `stream.kind == "reasoning"` → `thinking (reasoning)`; `stream.kind == "tool_call"` with tool → `preparing <tool> (<chars> chars)`; no tool → `preparing a tool call (<chars> chars)`. Keep spinner and elapsed clock; no new rows.
  - Stall wording: while stalled and no stream progress/text yet (`stream.is_none()` and no text streaming) → `waiting for first token (<Ns> s)` / turn strip `waiting for first token · 30s · [Esc stop]`; if stream progress existed/streaming → existing `no data from the provider for Ns s` / `no data Ns`. On data return, clear stall as today; the first-chunk time may appear in `/details`/receipt? Optional; at minimum expose in activity JSON and show elapsed in phase line (already elapsed).
  - Large tool output: for successful tool rows with output (preview present; `output.lines` known), append a muted right/inline marker `· <N> lines` when `lines > 12` or `detail_capped`; show `… +<N> lines` when truncated, and make `Ctrl+T` verbose accessible from help/footer; pressing `Enter` on the selected row opens existing detail. Do not reintroduce raw stdout/`EXIT=0` in default view; verbose mode still may show up to 6 bounded lines as v1.4.2 WP-2.
- Tests: parser progress fixture with reasoning + streamed tool-call fragments (no arg text emitted); throttle test (dozens of chunks → ≤ expected progress events); `stream_stall.test.ts` extension for first-token vs streaming wording and clear; `client_robustness` no behavior change for final message; TUI unit tests for phase_text/stall/tool row marker; snapshot at 40/80/160 cols; PTY `tui_surface_e2e` slow turn sees `preparing` progress and no extra rows.

**Metric:** during slow prefill or tool-call argument streaming, the busy line distinguishes first-token wait, reasoning, text, and tool-call preparation; stall line says which state is silent; large tool output shows its line count in the default 1-line view.

---

### 3.4 Workstream 4 — Worktree Gates, Rerun, Rules/Goal & CLI Parity (`DX-10`–`DX-13`)

#### 3.4.1 Gate explanations and exact failing-check rerun (`DX-10`)

**Files:** `cli/src/worktrunk/command.ts`, `cli/src/worktrunk/merge.ts`, `cli/src/worktrunk/verification.ts`, `cli/src/slash/session_commands.ts` (if `r` uses shared helper), `core/src/bin/nexus_tui/live_state.rs`, `live_view.rs`; tests `worktree_gate_status.test.ts`, `worktrunk_receipt.test.ts`, `worktrunk_merge.test.ts`, TUI inline/PTY.

**`nexus worktree gate-status`:**

```text
nexus worktree gate-status [branch] [--json] [--require-match] [--quiet]
```

- Keep `--json` schema version 1 and existing fields; add optional `remediation?: Remediation` (from DX-03 catalog) and optional `recorded_head`, `current_head`, `recorded_tree`, `current_tree`? Only if already exposed? Avoid leaking keys; heads/trees are already in status; add no secrets. Human default:
  ```text
  gate: stale_head — feat/login @ 1a2b3c4d (tree 9f8e7d6c)
    a receipt exists for head 0123abcd, but the worktree is now at 1a2b3c4d
    next: re-run verification in this worktree from a Nexus session, then `nexus worktree merge`
  ```
  Explain each `GateReason`:
  - `match`: `match — branch @ head, tree tree; valid HMAC receipt present (receipt_digest short)`.
  - `absent`: no receipt for branch; `next: run verification in this worktree through a Nexus session (nexus ... --worktree-branch <branch>) or review the changes and merge with --no-verify-receipt --reason "why"`.
  - `stale_head`: receipt head differs from current head; next verify current head.
  - `wrong_tree`: same head but worktree has uncommitted/tree changes; next review/stash/commit then verify current state.
  - `signature_invalid`: registry entry exists but MAC does not match; do not suggest waiver first; check `nexus worktree gate-status --json` / `~/.config/nexus/receipt.key`, rerun verification to record a fresh receipt.
  - `key_unavailable`: `receipt.key` missing/invalid; fix permissions/key or rerun verification (no bypass).
  - `registry_unreadable`: name registry path (`.git/nexus/worktrees.json`); do not modify it; repair/restore from backup or rerun verification.
  - `not_a_worktree`: explain only linked branch worktrees are gated; main checkout has no gate receipt.
- `--quiet`: human mode prints only the reason token (e.g. `stale_head`) on stdout; errors on stderr; JSON unaffected.
- `--require-match`: exit code 0 only when `valid: true`; exit 1 when reported and not valid (including `not_a_worktree`? define 1 for any queried non-match; 2 for malformed args/unknown branch option). Default exit remains 0 for a successful read (backward compatible). Document in `--help` and `docs/WORKTREES.md`.
- **Merge refusal reasons:** replace `merge.ts:184-197` boolean `hasVerification` call with a reason-aware `inspectGate`/internal `verificationReason` (do not export secret material); keep refusal and waiver rules unchanged. Error text starts with the exact reason (`stale_head`, `wrong_tree`, etc.), names recorded vs current short head/tree when applicable, and ends with the same next step as gate-status. `--no-verify-receipt --reason` remains explicit and recorded only on successful merge; non-TTY refusal unchanged.

**Rerun exact failed verification (`Ctrl+R`):**

- When idle (not busy, no modal/approval, link Ready) and transcript/composer has focus, `Ctrl+R` checks the newest `Entry::Banner`/turn result for a verification failure with a non-empty `turn.verification.command` (`VERIFIER_FAILED`, `VERIFIER_TIMED_OUT`, or `VERIFICATION_EDIT_BLOCKED` where retry makes sense; do not prefill for policy-blocked verifier-not-approved). If found: insert `!<command>` into the composer (replacing only if composer empty; otherwise append after a newline? Define: if composer empty insert `!<command>`; if non-empty do not overwrite draft — show notice and leave draft; offer same command via `Ctrl+R` after clear). Focus composer; show status notice `Rerun prepared: <command> — press Enter to run in this workspace.` It never auto-executes, never bypasses approval/sandbox/authority (run goes through `!` handler/`executeOperatorCommand`).
- If no failed verifier command: status notice `No failed verification command to rerun.` (no-op). In crash state `Ctrl+R` keeps restart precedence.
- Store `rerun_command` on `Entry::Banner` (and history replay `outcome` entries) from `turn.verification.command`; add `r` command hint in outcome next line? Footer help lists `ctrl+r rerun failed check`. Receipt panel copy `y` provides command copy too.
- Extract a pure helper `rerun_command(turn: &Value) -> Option<String>` with tests for each outcome/reason and missing command; PTY/state test that `Ctrl+R` fills composer and does not send a command until Enter.

**Metric:** gate/merge refusal names the exact reason and next action; a failed verifier command is rerun with 2 keys (`Ctrl+R`, `Enter`) instead of copying from receipt/retyping.

#### 3.4.2 Rules and `/goal` inspection parity (`DX-11`)

**Dependencies:** lands after v1.4.2 RULES4 (`/rules`, resolver, negotiated summary) and GOAL1–3 (durable goal records, verification units/checks, inspector fields). If a dependency is not merged, the affected sub-task is held open, not simulated.

**`nexus rules` CLI (read-only; shares RULES4 resolver/renderer):**

```text
nexus rules list [-w DIR] [--json] [--quiet]
nexus rules show <id> [-w DIR] [--json] [--quiet]
nexus rules explain <relative-path> [--stage dev|test|release] [-w DIR] [--json] [--quiet]
```

- Never executes a rule/check and never writes rules or state. Uses the same trusted/scope precedence and diagnostic codes as RULES4.
- `list --json`: `{ "schema_version": 1, "coverage": "complete|partial", "sources": [{ "id", "tier", "rel_path", "scope_root", "targets", "bytes", "estimated_tokens", "priority", "diagnostics" }], "skipped": [{ "rel_path", "code" }], "warnings": [...] }` (no file bodies required; if bodies present in existing `RuleSource`, omit by default).
- `show --json`: one source metadata object plus bounded text only when requested? Keep default metadata + body capped by existing rules limits; no secrets beyond rules content; `--quiet` omits headings.
- `explain --json`: `{ "schema_version": 1, "target", "stage", "matched": [{ "id", "reason" }], "effective_order": ["id"...], "skipped": [...] }`.
- Exit codes: 0 success (empty list is success); 1 unknown id/target outside root/invalid stage? invalid stage is usage 2; unknown id 1; 2 usage/config; 3 blocked only if RULES4 defines trusted-root refusal (preserve its code rather than inventing). `-j` alias accepted like other JSON commands.
- Parity test: `nexus rules list --json` counts/order equal `/rules list --json` on the same fixture workspace and HOME.

**`/goal status` polish:**

- Extend goal subcommand parsing (after GOAL1/3) to accept `--json` on read-only status/list/show/evidence only; never on start/pause/resume/cancel; reject unknown flags as usage before creating tasks.
- Add optional `next_action` derived from existing operation ledger (no new state machine):
  ```ts
  type GoalNextAction =
    | { kind: "none"; label: string }
    | { kind: "resume"; label: string; command: string }          // /goal resume <id>
    | { kind: "rerun_check"; label: string; command: string; check_id: string; check_command: string; failed_check: string }
    | { kind: "inspect_evidence"; label: string; command: string } // /goal evidence <id>
    | { kind: "accept_requirement"; label: string; command: string }; // /goal requirements accept ...
  ```
  Only emit `rerun_check` when GOAL's own contract supports re-running that check; its `command` must be a documented `/goal ...` invocation (no direct shell bypass); include the exact failed `check_command` text for display/copy.
- Human `renderGoal` appends one line: `Next: <label> (<command>)` when `next_action.kind !== "none"` and includes optional `checks:` compact list `PASS <id> <command>` / `FAIL <id> <command>` when the record has checks; keep existing work-unit detail but collapse to one line per unit (already) and cap verbose unit result summary to 1 line in status (full remains in show/evidence).
- `/goal status --json` schema `goal-status` v1:
  ```json
  {
    "schema_version": 1,
    "id": "...",
    "status": "RUNNING | PAUSED | COMPLETE | FAILED | CANCELLED",
    "objective": "...",
    "reason": null,
    "pause_reason": null,
    "usage": { "agent_runs": 0, "total_tokens": 0, "token_accounting_complete": true },
    "units": [{ "id": "u1", "status": "...", "depends_on": [], "required": true, "blocked_reason": null, "summary": null }],
    "checks": [{ "id": "c1", "command": "cargo test", "status": "PASS|FAIL|STALE|PENDING|RUNNING", "source": "operator|rule|project|goal", "last_run_at": null }],
    "next_action": { "kind": "resume", "label": "Resume goal", "command": "/goal resume <id>" }
  }
  ```
  `checks` is optional/empty when goal records precede GOAL verification checks; never fabricate pass states. `--json` output is one document in slash result / CLI auto output.
- TUI inspector goal line (GOAL3) shows `Goal <id> <status> · Next: <short label>`; selecting/inspecting preserves existing sections. No new key/overlay in v1.4.3 beyond DX-05 copy and DX-06 rule jump.
- Tests: `goal_options.test.ts` (read-only `--json` flags accepted/rejected), `goal_command_wiring.test.ts`/new JSON schema test with fixture operation records (including failed check next action, stale check, no checks), `rules_*` CLI tests with isolated HOME/workspaces, TUI inspector snapshot with/without goal/rules sections (legacy sidecar hides gracefully).

#### 3.4.3 CLI scripting parity, export, completions & help/docs (`DX-12`, `DX-13`)

**Shared CLI output contract (`DX-12`):**

| Rule | Specification |
|---|---|
| `--json` / `-j` | Every read-only listing/introspection command accepts both where `-j` is free: `sessions`, `audit` (base and subcommands), `models`, `checkpoints`, `flights`, `worktrees`, `skills`, `trust --list`, `rules list/show/explain`, `doctor`, `verify`, `gc`, `upgrade`, `plugins list`, `operation ...`. Existing commands that already use `--json` only gain `-j` only if no conflict; `--json` always prints exactly one JSON document on stdout and nothing else on stdout |
| `--quiet` / `-q` | Accepted by `sessions`, `sessions delete`, `audit`, `models`, `export`, `rules`, `verify` (suppresses progress), `doctor` (suppresses headings? JSON unaffected; human prints findings without banner), `setup`; suppresses banners/headers/progress/human success chatter; never suppresses the result, JSON, or errors; `--quiet` never changes exit codes |
| `--help` | Each changed command lists flags, JSON schema note and exit codes in `--help` after-text where a numeric contract exists (`doctor`, `verify`, `gate-status`, `export`, `rules`, `setup`, `completions`) |
| stderr/stdout | Human errors go stderr; JSON mode errors print one JSON error document (with `schema_version`, `error`, `exitCode`) on stdout where the command has a JSON error contract, and the human error remains stderr; no ANSI in `--json`/`--quiet` output |

**Per-command changes:**

1. **`nexus sessions [--json|-j] [--quiet|-q]`** and **`sessions delete <id> [--json] [--quiet]`**
   - JSON: `{ "schema_version": 1, "sessions": [{ "id", "title", "workspace", "created_at", "updated_at", "message_count" }], "total": N }`; empty = success 0 with `sessions: []`.
   - Human hint corrected to `nexus repl --resume <id>` (or `nexus --resume <id>` matching the current launcher); no `harness`.
   - `delete`: JSON `{ "schema_version": 1, "deleted": true, "id": "..." }`; exit 0 deleted, 1 not found, 2 invalid id/usage; `--quiet` prints just id (or nothing with JSON).
2. **`nexus audit [--limit <n>] [--tool <name>] [--errors] [--json|-j] [--quiet|-q]`**
   - Validate `--limit` integer 1..10000 (default 25); invalid/negative zero/NaN → exit 2 (`error: option '--limit <number>' argument '...' is invalid. expected a whole number from 1 to 10000`), not silent default.
   - Missing log/matches: success 0 (`--json`: `{ "schema_version": 1, "records": [], "total": 0 }`); human quiet no decorative headers.
   - JSON: `{ "schema_version": 1, "records": [...], "total": N, "matched": N, "limit": N }`; records are the existing log records (redacted fields preserved) newest slice last/limit; never print JSON with `console.log` decoration. Read/parse errors exit 1.
   - Keep `audit export`/`audit verify` contracts and unknown subcommand exit 2 (`audit_cli.ts`).
3. **`nexus models [--json|-j] [--quiet|-q] [-e] [-k] [--provider] [--base-url]`**
   - Fix catch path to set error JSON/human and `process.exitCode = 1` (usage/config = 2).
   - JSON success: `{ "schema_version": 1, "endpoint": "...", "provider": null|"...", "models": ["..."] }`; error: `{ "schema_version": 1, "error": "redacted message", "exitCode": 1 }`; never include key.
   - Help description lists LM Studio, Ollama, llama.cpp, vLLM, cloud provider.
4. **`nexus export <session-id> [--format md|json] [--out <path>|-] [--json?]`** (new thin wrapper over `buildSessionExport`, `SessionManager`; keep `/export` behavior):
   - Default `--format md`, `--out -` stdout; `--out <path>` writes protected file (existing `writeProtectedTextFile`); `--json` is not a separate flag here because `--format json` selects document; add `--json`? To avoid ambiguity, define `--format json` only; `--quiet` suppresses path/status chatter when writing to file.
   - Exit codes: 0 success; 1 session not found/unreadable/empty (message); 2 usage; write errors 1. `--help` lists formats/exit codes. JSON document is `buildSessionExport(...).json` (already includes export.format `nexus-session-export/2`); Markdown is `.markdown`.
5. **`nexus completions <bash|zsh|fish>`** (new top-level; `--help` shows install examples):
   - Prints deterministic completion script to stdout, exit 0; unsupported/missing shell exit 2 with allowed values; no files/state touched. Script completes top-level commands and subcommands/options from Commander's command tree plus registered subcommands (providers, operation, hooks, triggers, background, schedules, policy, audit export/verify, plugins, sessions). Bash/Zsh/Fish output tested syntactically when shells exist and by command/flag assertions.
   - No change to install.sh required; README/quickstart documents one-line eval/install examples.
6. **Error/reporting helper:** shared module e.g. `cli/src/cli_output.ts` for JSON emission/redaction/exit code writes; commands must not call `process.exit` directly before flushing (existing `exitAfterFlush` pattern).

**Help/doc parity (`DX-13`):**

- Single slash source of truth: `SLASH_COMMANDS` in `cli/src/slash/catalog.ts` drives TUI `hello.commands` (`/help` modal) and sidecar `/help`; REPL `printHelp` is replaced by a renderer over `SLASH_COMMANDS` plus any REPL-local commands (`/tui` if kept) so usage/summary cannot drift. `help` aliases (`/?`, `/quit`, `/q`) stay.
- `nexus --help` descriptions for all top-level commands and changed options are updated to match `docs/USER_MANUAL.md`, `docs/DOCTOR_TROUBLESHOOTING.md`, `docs/WORKTREES.md`, `docs/LOCAL_SERVERS.md`; README "Common Commands & Slash Actions" table only lists commands present in the catalog (and is updated only if needed; keep roster accurate).
- Mandatory parity test `cli/test/help_doc_parity.test.ts` (runs in normal CLI test tier, isolated HOME):
  1. every `SLASH_COMMANDS` entry's name/usage/summary appears in REPL `/help` text (call the shared renderer), and TUI `hello.commands` equals `slashCatalog()` (existing behavior pinned);
  2. every command in `nexus --help` appears in `docs/USER_MANUAL.md` command sections (exemptions list for compatibility aliases is explicit and no stale removed command remains undocumented-exempt);
  3. every row of README common commands table is in `SLASH_COMMANDS`, and README does not advertise a missing command/flag; `nexus` examples do not use `harness` unless an explicit compatibility alias is documented;
  4. `--help` output for changed commands includes every flag and exact exit-code text specified above (`hex`/`worktree gate-status`/`export`/`rules`/`completions`/`setup`/`sessions`/`audit`/`models`);
  5. `node scripts/check_doc_versions.mjs` (existing) remains green.
- Error catalog docs: `docs/DOCTOR_TROUBLESHOOTING.md` gains the table from §3.1.3 (codes -> cause -> fix -> commands) and points to `nexus doctor --json`; `docs/LOCAL_SERVERS.md` documents llama.cpp :8080 auto-detect and `nexus setup --check`.

---

## 4. Acceptance Criteria & Regression Test Matrix

### 4.1 Acceptance criteria

1. **No opaque error:** every cataloged failure in §3.1.3 produces a structured `remediation` in `nexus run --json`/`/details`/TUI `next:`; a test fixture covers every catalog code. Config/TOML errors include file, key, and fix; `nexus doctor` diagnoses them.
2. **Onboarding:** a loopback llama.cpp fixture on `:8080` is detected by `nexus setup --check --json` and selected by `nexus setup --yes`; `--check` proves no config write; cloud keys never appear in output.
3. **TUI key parity:** every key in the shared table works in its context and appears in `?` help; `Tab`/`BackTab` both switch focus; `Ctrl+T` is the documented verbose toggle; footer never advertises an unimplemented key.
4. **Copy/jump/layout:** `y`/`Y` copy correct paths/receipt with OSC 52 success/refusal; `Ctrl+F` jump reaches commands, files, and (when present) rules; at 40×10, 60×20, 80×24, 100×35, 160×45 no overlap/clipping and chrome remains 1 top + 1 bottom idle row.
5. **Context/compaction:** `/tokens` shows the category breakdown and reserves; `session.state` includes `context_breakdown` with category sum == used and `coverage` honest; auto compaction emits one keyed in-place notice with before/after/archived; TUI inspector renders/omits gracefully.
6. **Latency:** slow stream with reasoning/tool-call fragments shows `preparing <tool> (N chars)`/`thinking (reasoning)`/`writing`; stall wording distinguishes first-token wait from mid-stream stall; no per-token protocol flood.
7. **Gate/rerun:** `gate-status` explains all `GateReason` values and `--require-match` exits correctly; merge refusal names the reason; `Ctrl+R` prefills `!<failed verifier command>` without executing or bypassing approval.
8. **Rules/goal parity:** after v1.4.2 RULES4/GOAL3, `nexus rules` and `/rules` agree in counts/order and JSON; `/goal status --json` validates schema and shows `next_action`; no goal semantics bypass.
9. **CLI parity:** `sessions`, `audit`, `models`, `export`, `rules`, changed `verify`/`doctor`/`setup` support `--json`/`--quiet` per contract; `models` failure exits non-zero; `audit --limit` rejects invalid values; `sessions` hint uses `nexus`; `completions bash|zsh|fish` emit deterministic scripts; help/doc parity test passes.
10. **Doc/version gates:** `--help`, `/help`, README, USER_MANUAL, DOCTOR_TROUBLESHOOTING, LOCAL_SERVERS, WORKTREES stay aligned; no source/config/CI files changed by this audit specification itself.

### 4.2 Regression test matrix

| Task / Workstream | Unit (TS/Rust) | TUI snapshot / headless / PTY | CLI integration / smoke |
|---|---|---|---|
| DX-01 Config errors | Extend `cli/test/config.test.ts`, `operator_config_startup.test.ts`; new cases for `nexus.toml` unknown key/type, JSON/providers invalid, config.env HOME; `doctor.test.ts` `config.toml` finding | — | `HOME=$(mktemp -d) node cli/dist/index.js run --help` unaffected; bad `nexus.toml` command prints envelope + exit 2; `doctor --json` finding has `action` |
| DX-02 Setup/endpoint | Extend `first_run_onboarding.test.ts` (llama.cpp candidate, `--check` no write, JSON schema, secret-free); `doctor_providers.test.ts`/`doctor.test.ts` endpoint compatible/hint; `client_robustness.test.ts` probe 404/HTML | — | `nexus setup --check --json` exit 0/1; `nexus setup --yes --json` writes 0600; `nexus doctor --json` check id/action; `nexus models` help lists llama.cpp |
| DX-03 Catalog/remediation | New `cli/test/remediation.test.ts` fixtures for every catalog code; `provider_recovery.test.ts`/`provider_recovery_agent.test.ts`; `run_turn`/`stage` tests; protocol formatting tests | Rust `live_state.rs` tests: `outcome_for` with remediation, `/details` includes fix/commands, notice `remediation` parse; `live_view.rs` snapshot of `next:` line; PTY scripted failures if available | `nexus run --json` fixture for TLS/refused/capacity includes `turn.remediation`; text output `Next:`; redaction test no secrets/keys |
| DX-04 Keymap | Rust `slash.rs`/`live_state.rs` table-driven tests: every key in help works, BackTab, Ctrl+T, Ctrl+F, `?` behavior; `live_view.rs` help/footer snapshots | `tui_approval_input_e2e.test.ts` approval keys unchanged; `tui_surface_e2e.test.ts` help/footer via PTY at target widths | `cli/test/tui_surface_e2e.test.ts` (or new `tui_help_e2e`) asserts `?` lists Ctrl+B/Ctrl+T/Inspector keys; no new rows |
| DX-05 Copy | Rust `live_state.rs`: clipboard queue exact text per context, toast, OSC52 off/oversize refusal, pending revert precedence; `inspector.rs` handle_key `y/Y` | Snapshot toast in footer; PTY `tui_diff_e2e.test.ts`/`tui_surface_e2e` copy path via OSC52 capture; approval overlay ignores `y` copy | `cli/test/clipboard_osc52.test.ts` unchanged for `/copy` |
| DX-06 Fuzzy/jump | Rust `slash.rs` fuzzy ranking cases; `live_state.rs` jump palette sources/selection/no rules fallback; `protocol.rs` rule summary parse if present | New TUI snapshot for Jump overlay at 40/80/120; PTY `tui_surface_e2e` open `Ctrl+F`, filter file, Enter opens review; no filesystem reads in TUI tests | — |
| DX-07 Narrow layout | Rust `live_view.rs` geometry tests at 40×10/60×20/80×24/100×35/160×45: no overlap, line widths, hit-testing `transcript_area`, header/footer truncation, focus restore; `inspector.rs` pane sizes | New/extended PTY resize scenario in `tui_surface_e2e.test.ts`/`tui_inspector.test.ts`; approval safe on too-small terminal preserved | `scripts/tui_installed_matrix.py` / manual visual QA row added where applicable |
| DX-08 Context/compaction | New `cli/test/context_breakdown.test.ts`; `tokens.test.ts` (`/tokens --json` shape, sum invariant, partial coverage); `surface_facts.ts` unit; compaction emit test in `compaction_continuity.test.ts`/new `sidecar_compaction_notice.test.ts`; `slash_router.test.ts` `/tokens --json` | Rust `protocol.rs` parse session.state with/without breakdown; `live_state.rs` store breakdown; `inspector.rs`/`live_view.rs` snapshots at 80×24/160×45/40×10; PTY auto-compaction notice (extend `tui_surface_e2e.test.ts` or new fixture) | `nexus run --json`/sidecar event recorder shows auto compaction notice fields; no prompt bodies in JSON |
| DX-09 Stream progress | New parser tests `cli/test/stream_progress.test.ts` (reasoning/tool-call fragments, no arg content); `client_robustness.test.ts`/`stream_stall.test.ts`; throttle unit; `run_turn` observer wiring | Rust `live_state.rs`/`live_view.rs` phase/stall/tool-row tests at 40/80/160; `tui_surface_e2e.test.ts` slow fixture asserts `thinking`/`preparing`/`waiting for first token` and no extra rows; help lists Ctrl+T | `stream_json.test.ts` unchanged; `/details` still redacted; CLI REPL progress unaffected |
| DX-10 Gate/rerun | Extend `worktree_gate_status.test.ts`: every reason human/JSON/remediation/`--require-match`/`--quiet`; `worktrunk_receipt.test.ts`/`worktrunk_merge.test.ts` reason-specific messages and unchanged waiver rules; Rust `rerun_command` helper tests all verification reasons | Rust `live_state.rs` Ctrl+R inserts `!command`, does not overwrite draft, no send; snapshot next line; PTY new `tui_rerun_e2e` or extend `tui_surface_e2e` (verification failure then Ctrl+R/Enter) | `nexus worktree gate-status --json` schema 1 compatibility; exit 1 with `--require-match`; merge without receipt unchanged exit/non-effect |
| DX-11 Rules/goal | Extend `goal_options.test.ts`, `goal_command_wiring.test.ts`; new schema/fixture tests for `next_action` and `--json`; `rules_*` tests + new `rules_cli.test.ts`; parity `rules list --json` vs `/rules` fixture | Rust inspector/goal/rules snapshot (legacy hides; current shows next action), jump palette rules entry; PTY `/goal status --json` output visible | `nexus rules list/show/explain --json` exit codes; `nexus rules` no writes/executions; `/goal status --json` slash result valid |
| DX-12 CLI parity | New `cli/test/cli_output_contract.test.ts`, `session_export.test.ts`/`export_cli.test.ts`, `completions.test.ts`; extend `audit_command.test.ts`, `config.test.ts`/`operator_config_startup.test.ts`, `first_run_onboarding.test.ts` | — | `HOME=$(mktemp -d) node cli/dist/index.js sessions --json` empty success; `audit --limit 0` exit 2; `models` unreachable exit 1 JSON error; `export` md/json stdout/file; `completions bash|zsh|fish` deterministic and parseable; `--quiet` leaves JSON unchanged |
| DX-13 Help/doc parity | New `cli/test/help_doc_parity.test.ts` (catalog ↔ REPL/TUI help, README table, USER_MANUAL headings, changed `--help` flags/exit text, no stale `harness`); `check_doc_versions` existing | TUI `/help` snapshot from `hello.commands` matches catalog order/usage/summary; REPL `/help` output test | `node scripts/check_doc_versions.mjs`; `nexus --help` / each changed command `--help` snapshot or assertion; docs links exist |

### 4.3 Standard verification commands

Use isolated `HOME`/XDG for every CLI/TUI test and never touch operator state. From repository root:

```sh
# Rust TUI (affected inline tests and full bin)
cargo fmt --manifest-path core/Cargo.toml --check
cargo clippy --manifest-path core/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path core/Cargo.toml --bin nexus-tui

# CLI (affected files; run on Node 22 and 24 in CI)
cd cli
npm run build
HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) node --import tsx --test test/<affected>.test.ts

# Final release-gate equivalents
cd ..
make test
# full parity/version gates
node scripts/check_doc_versions.mjs
```

For PTY TUI tests, build the release TUI and sidecar first (`make build`) and run the affected `cli/test/tui_*_e2e.test.ts` files with a disposable `HOME` and `NEXUS_E2E_EVIDENCE` only when recording evidence.
