# Nexus Code v1.4.1 · TUI Visual Overhaul & Design System

**In progress** · [Release scope and tasks](v1.4.1/PLAN.md) · UI1–UI7. This is a source audit and implementation contract. No runtime change, captured terminal session or qualification result is implied.

An operator should be able to see what is running, where it is acting, what changed and what was verified without reading shell plumbing. Keep the actual command, output, approvals, evidence and keyboard paths available. Presentation has no authority over execution, permissions, verification or merge.

## 1. Audit and ownership

References below use release/v1.4.1 at `2bc5ec24e951fed38b0194e5b7d9b5e3a645bf5c`. Rust filenames without a directory are relative to `core/src/bin/nexus_tui/`.

| Source at audit | Finding and boundary |
| --- | --- |
| `cli/src/index.ts:228–231`, `core/src/bin/nexus_tui.rs:19–54`, `live.rs:530–542` | Live Ratatui launches with a Node sidecar. `sidecar.rs` handles transport, `protocol.rs` decodes events, `live_state.rs` reduces state and `live_view.rs` lays out the frame. `redact.rs` protects display text. |
| `cli/src/theme.ts:85–149`, `cli/src/tui.ts:26–37,127`, `core/src/bin/nexus_tui.rs:52–77,240–279,320–365` | ThemeManager looks for project then user presets (project .nexus, user .config/nexus, user .nexus theme.json). The snapshot carries a theme name and has its own accent and monochrome handling. The live launcher does not pass that snapshot. Preserve preset names and REPL behavior. |
| `theme.rs:22–55,69–101,185–263`, `live_view.rs:35–41,675`, `diff_view.rs:28–115` | The live constants use Cyan and Reset. Black can come from the terminal default. Depth detection, backend color policy, SgrWriter and final buffer reduction already exist. Diff cards have a separate Palette. Mono currently reverses cells with a background, which would invert a painted canvas. |
| `live_view.rs:444–577,2464–2715,3853–3934`, `inspector.rs:12–50,98–192` | Expanded chrome already reserves two status lines and a strip. Posture uses pills. Inspector receives a hardcoded “No plan reported”, transcript-derived files, verdict and optional receipt ID. `composer.rs` owns editing and wrapping. `models.rs`, `slash.rs`, `review.rs`, `markdown.rs` and `highlight.rs` cover pickers, completion, review, prose and syntax. Keep modal priority and review geometry. |
| `live_view.rs:91–169,187–256,2300–2425,2932,3320–3350,4024–4043`, `cards.rs:56–72,187–206` | LivePresentation syncs cards for navigation. The transcript has its own rendering and reversed selection. Changing the standalone card widget alone misses it. `spawn_subagent` maps to Delegate. Rounded blocks exist (`live_view.rs:1731–1740`). Treat double borders and bright inversion as prohibited design outcomes, not assumptions about every screen. |
| `cli/src/protocol.ts:203–218,515–522,664–700`, `cli/src/sidecar.ts:774–797`, `live_state.rs:19–49,341–356,1312–1356,3752–3756` | Subject omits profile and can flatten or cut a command at 200 characters. Command preview is the last eight rows capped at 400 characters each. Evidence is keyed by dispatch. Boolean success and interrupted rows cannot reliably express delegation causes. |
| `cli/src/core/capability_definitions/orchestration.ts:41–72`, `cli/src/core/specialist_profiles.ts:51–139,181–200`, `cli/src/core/spine_handlers.ts:733–855` | Only prompt is schema-required. Named inputs are opaque to the model. Runtime checks specialist requirements and defaults the explorer, but increments the child counter before validating argument shape. Writable roles require an established isolated worktree. |
| `cli/src/core/run_turn.ts:1088–1116,1157–1202`, `cli/src/core/agent_support.ts:618–633`, `cli/src/core/spine_handlers.ts:870–959`, `cli/src/agent.ts:5468–5534` | In-turn delegation is sequential. Only allowlisted reads batch. Parent abort is forwarded, a deadline aborts the child, and finally releases the slot and aggregates usage. The handler distinguishes more outcomes than the tool event exposes. A malformed delegate cancelling parallel siblings is not established by this code. |
| `cli/src/core/operation_runner.ts:480–504,526–613,682–706`, `cli/src/core/operation_runner_execution.ts:567–581,819–881` | Durable operations prepare assignments and acquire leases, then execute concurrently and save individual results. Specialist collection and missing-input checks still happen inside execution. Existing automatic inputs, review evidence packages and legacy resume exceptions matter. A rejected executor promise becomes a unit failure. |

## 2. Tokens and terminal policy

Give `theme.rs` one typed semantic palette per depth. Resolve roles before painting. Fill all blank cells including gutters, cleared overlays and trailing spaces with their owning surface. Reserve chroma for focus and state. No double boxes (`╔═╗`), bright fills, nested panel frames or full-row reverse. Use one-cell `─` and `│` or a surface edge. Leave literal tool output intact in evidence.

| Role | RGB | xterm index | xterm RGB |
| --- | --- | ---: | --- |
| canvas | #0D0F12 | 232 | #080808 |
| inspector | #111318 | 233 | #121212 |
| elevated card / composer surround | #14171D | 234 | #1C1C1C |
| composer input | #161920 | 234 | #1C1C1C |
| selected | #1D2129 | 235 | #262626 |
| hairline | #262930 | 236 | #303030 |
| prose / heading | #E6E8EC | 254 | #E4E4E4 |
| metadata / duration | #7D8590 | 245 | #8A8A8A |
| snippet | #9BA1A6 | 247 | #9E9E9E |
| accent | #5E9EFF | 75 | #5FAFFF |
| pass | #4FB286 | 72 | #5FAF87 |
| running / warning | #D4A359 | 179 | #D7AF5F |
| failed | #E06C75 | 167 | #D75F5F |
| dock key | #A0A8B4 | 248 | #A8A8A8 |
| dock label | #636B78 | 242 | #6C6C6C |

- Preserve detection order. A recognized `NEXUS_COLOR` wins (truecolor/24bit/24, 256, 16/ansi, none/mono/0/off). Otherwise nonempty `NO_COLOR` or `TERM=dumb` selects mono, then `COLORTERM=truecolor|24bit`, then TERM containing `256color`, then ANSI16. Empty values are unset. Preserve the documented override even in conflict tests.
- Use the explicit indices above, never 0–15 for 256 UI roles. Keep nearest-color reduction for arbitrary syntax. In 16 mode use terminal defaults, weight, rails and state words for chrome and keep classic SGR encoding. In mono emit no color, skip surface fills before reduction, preserve intentional text emphasis and use a rail plus bold for selection. Avoid reverse on every background. Keep existing monochrome preset semantics even on RGB terminals.
- A preset may change only the signature accent within this system. Keep live accent fixed unless an existing explicit setting is supplied. Never read new project config in Rust. Use prose for critical text with a semantic glyph alongside. Low-contrast labels are hints only, repeat actions in readable help. Degrade unsupported glyphs to `|`, `-`, `OK`, `x`, `o`, `>` and a numeric meter. Measure grapheme clusters in cells, reserve both cells of wide characters, never split a cluster or emit terminal controls from content.

## 3. Frame and interaction contract

**Header.** Bold NEXUS · repository/branch · profile/mode. Right align Context, percent and eight cells. Use actual context usage and effective capacity from the same session, round percentage and filled cells independently to nearest, cap the bar at eight and flag over-capacity. Unknown capacity shows `Context —`. Never substitute cumulative tokens. Second line shows actual locality, trust and sandbox scope separated by dots. Use metadata unless elevated or non-default, then amber on the affected words only. Keep unsafe, untrusted, approval, read-only and sandbox states explicit. Missing data stays unknown. Never infer trusted from local. Retain model, provider, token counts, cost where known, limits and diagnostics in status details or existing panels.

**Stream.** One blank row between narrative checkpoints, coalesced across adjacent cards. Accent `▎` on every wrapped narrative line with a space before prose. Streaming chunks extend the block. Keep user prompts distinct, retain Markdown, diff hunks, diagnostics, final outcome, unresolved requirements and crash/recovery messages. Selection changes surface and rail only. Preserve the scroll anchor by entry identity and intra-entry line through streaming, resizing, overlay return and reflow. Recompute row-to-entry mouse targets and never move a scrolled reader to the tail.

**Tool titles.** Produce bounded structured display metadata from the complete request at the sidecar projection boundary, before subject truncation. Never execute, expand, reparse for approval or modify arguments. Use a deterministic restricted lexer, maximum 4096 characters and 64 tokens. Accept literal words and balanced literal quotes. Optionally peel one literal relative `cd DIR &&` inside workspace, one `nohup` and one literal `bash -c '…'` or `sh -c '…'`. Recheck the inner string with the same grammar and no recursion. Allow a trailing literal redirect to a single filename under `/tmp/` with optional `2>&1` and background marker. Reject other redirects, substitutions, environment assignments, remaining operators, globs, newlines, traversal, ambiguous quoting and partial input. On rejection use `Run shell command` with no guessed intent. Never hide command text in an approval, denial review or evidence panel.

| Recognized literal command | Collapsed title |
| --- | --- |
| `cd cli && nohup bash -c 'npm run typecheck'` | Typecheck · cli |
| `npm test`, `npm run test` | Tests |
| `cargo clippy` with optional `--all-targets` | Clippy |
| `grep -rn` or `rg -n` followed by literal pattern and optional directory | Search · directory (omit pattern and unknown directory) |
| `git status`, `git diff`, `git log` | Git status, Git diff, Git log respectively |
| `cargo test --locked --manifest-path core/Cargo.toml --bin nexus-tui` | Tests · nexus-tui |
| Other git subcommands, chains or unrecognized shell | Run shell command |

Use recognized exact forms only. Append at most one sanitized workspace-relative directory label. Existing non-shell verbs remain. Apply the same title in stream, navigation, activity strip and replay. Legacy ambiguous subjects get the generic title. Render `✓ Typecheck · cli` and flush duration right with two clear cells minimum. Use integer milliseconds to derive hundredths below 60 seconds, then minutes and zero-padded seconds. Missing duration is `—`. Keep timeout, no exit code and nonzero exit explicit even when a preview exists.

**Preview and detail.** Show up to three trailing logical output rows indented two cells inside the card. Style a leading relative `path:line[:column]` in metadata with bold line number and snippet in muted output. Apply redaction and control filtering before highlighting. Clip long rows with an ellipsis. Compute N from total logical lines minus displayed logical lines, independent of wrapping and transport tail. Show `+N more lines (enter to expand)` only for N positive and accessible evidence. Unknown totals use `More output`, unavailable or capped evidence says so. Empty output has no footer. Enter on a focused card opens the existing scrollable detail surface with arguments, original redacted command, output, status, timing, evidence references and truncation state. Esc restores selection and scroll. Do not restore bytes stripped by policy or synthesize a full log from a preview.

**Bottom.** One run row above the full-width composer. Keep actual step position, elapsed time, active tool/profile, stall/retry and cancellation progress visible. The step denominator is a segment checkpoint, never a new lifetime limit. Pad input two cells horizontally and one row above/below where space permits. Wrap against the inner width, maintain cursor, paste, history, multiline scroll and completion anchors. Dock uses bold key and quiet label with dot separators. Only advertise the current action. Enter submits in composer, expands on cards and jumps from a selected file. Preserve Tab, Shift+Tab, bracket navigation, Ctrl+B focus/toggle, Esc priority, approval keys, slash commands, copy, mouse and all other bindings. Keep overlay ownership ahead of global shortcuts. No key remapping.

## 4. Wireframes and inspector

120 × 24, one-based cells, ambiguous glyphs width one. Trailing blanks to column 120 are implicit. Illustrative data, including a previous cancellation and an active helper.

```text
  NEXUS · demo/main · reviewer/read-only                                                         Context 40%  ▰▰▰▱▱▱▱▱
  local · trusted · workspace
                                                                                      │  Plan
  ▎ I checked the parser and found two callers.                                       │  ✓ Inspect callers
                                                                                      │  ● In Progress  Review
  ✓ Typecheck · cli                                                            5.32s  │  ○ Run verifier
    src/parser.ts:28  inferred string                                                 │  ─────────────────────────────
    src/check.ts:12  inferred string                                                  │  Modified Files
    src/main.ts:49  inferred string                                                   │  src/parser.ts          +12 −3
    +9 more lines (enter to expand)                                                   │  src/check.ts            +2 −1
                                                                                      │  ─────────────────────────────
  × Delegate · security_reviewer                                                   —  │  Verification / Receipt
    Missing input · unified_diff                                                      │  Turn              In progress
                                                                                      │  Gate                  Pending
  ▎ ⊘ Delegate · failure_debugger                                             2m 01s  │  Receipt                     —
    Cancelled with parent turn                                                        │  Pending verification
                                                                                      │
  ● Delegate · semantic_explorer                                              12.00s  │
                                                                                      │
  Delegate · semantic_explorer · 9:22 · step 12/500

  › Review the remaining callers.▏

  esc cancel · tab cards · enter expand · ^B inspector
```

Rows 1–2 span the frame. Content begins at x3 and ends at x118. Rows 3–19 have stream x1–86, hairline x87, inspector x88–120 with text x90–118. Card backgrounds x1–86 on rows 6–10, 12–13 and 18. Selection x1–86 on rows 15–16, rail x3, glyph x5, title x7. Unselected glyph x3, title x5. Times end x84. Narrative rail x3, text x5. Inspector rules span 29 cells, values end x118. Row 20 is the run strip, rows 21–23 the input surface, row 24 the dock. Header and stream use canvas, rail uses inspector, all surfaces and text use §2.

Enter on row 6 opens the following 86 × 10 detail viewport in the stream area. Enter on row 15 uses the second view. These are alternative states with the same inspector and footer. Two-cell outer inset, values start x17, width 68. Wrap continuations there, use the entire inner width for output and scroll inside detail. Preserve full-screen overlays when the inspector cannot fit.

```text
  ✓ Typecheck · cli
  Command       cd cli && nohup bash -c 'npm run typecheck'
  Duration      5.32s
  Exit          0
  Output        12 lines
    src/setup.ts:3  inferred number
    src/index.ts:9  inferred string
    src/io.ts:24  inferred string
    src/env.ts:6  inferred boolean
  ↑↓ scroll · esc back
```

```text
  ▎ ⊘ Delegate · failure_debugger
  Profile       failure_debugger
  Inputs        failure_log · supplied · redacted
                reproduction_command · supplied · npm test
  Duration      2m 01s
  Cancellation reason
    Cancelled with parent turn
  Effects       Unknown · inspect changes

  ↑↓ scroll · esc back
```

At 120+ columns retain automatic 34-cell drawer. Below 120 respect explicit Ctrl+B and use an overlay if the split would leave fewer than 40 stream cells. At 80 drop meter blocks before percent, shorten repository from the left and trim dock labels. At 40 × 10 preserve posture warnings, active state, focus and cursor. Drop padding, secondary hints and duration first. Allow long profile names a continuation row, scroll the composer within the existing six-row cap and reserve at least one transcript row. Below minimum keep the resize message. Reflow on resize without changing focus. Keep structured diff headings readable when the drawer yields a row (`live_view.rs:547–568`).

**Plan and Modified Files.** Show real ordered phases from accepted `update_plan` state via a bounded, redacted projection on initial load, change and resume. Map only recorded current, complete and pending states. Show “No plan reported” if absent. Do not derive steps from agent prose. Align per-file additions/deletions right, preserve path suffix and jump-to-diff selection. Label transcript-only data “Observed changes” until authoritative session diff data is available. Show unknown counts as —. Keep partial child attribution and recovery visible.

**Verification / Receipt.** Separate turn outcome, verifier command/result, acceptance, pending changes, evidence ID, receipt-chain checks and worktree gate. Amber `● In Progress`, slate `Pending verification`. A passing test, agent claim, turn verdict or receipt ID alone never greens the receipt. Preserve receipt detail and all existing waiver records.

- `cli/src/sidecar.ts:320–332`, `cli/src/worktrunk/verification.ts:338–389`, `protocol.rs:253–257` and `live_state.rs:1142` expose a read-only gate result currently ignored in live state. Request `gate.status` with active cwd and no branch override on open, resume and after changes/verification. Coalesce requests, never poll per frame. Clear green immediately on mutation, workspace change, disconnect or refresh. Match request ID, session, workspace generation and current branch/head/tree. Drop late replies. Show checked time and refresh on refocus for external edits.
- Only a current schema-v1 response with complete matching identity, `valid=true` and `reason=match` earns green “Verified · HMAC-SHA256”. Type-check the payload. `absent` stays pending, `stale_head` and `wrong_tree` show stale, `signature_invalid` is failed, `key_unavailable` and `registry_unreadable` are unavailable, `not_a_worktree` is N/A. Unknown, inconsistent or unsupported replies remain unverified. No client signing, key creation or merge prediction. The additive `receipt_digest` is SHA-256 of the matched MAC bytes. Older replies without it stay pending. GateStatus has no receipt ID. Never attach a turn receipt ID to that gate.
- Worktrees stay opt-in. Only the existing eligible deliverable-bound verifier and trusted baseline can produce a qualifying receipt. A MAC protects against sandboxed edits within the documented trust boundary. It does not defend against a process with operator key access. Keep explicit `--no-verify-receipt --reason` and CLI terminal confirmation by typing `waive`, preserve slash flow and other merge checks. Display a recorded waiver separately in amber with reason, never infer waiver from absence. See `docs/WORKTREES.md:79–89`.

## 5. Delegation contract and lifecycle

**Card identity.** Every row, strip, detail, history entry and accessibility label uses `Delegate · profile`. Resolve omitted profile to `semantic_explorer` at admission. For malformed/legacy records without reliable identity use `invalid profile` or `profile unavailable`, never guess. Selection is #1D2129 plus #5E9EFF rail and bold title. No inverted white, coral or state-colored fills. Detail labels Profile, Inputs (name, provenance and bounded safe value or withheld marker), Duration and Failure reason / Cancellation reason. Preserve evidence, questions and effect uncertainty. A preflight refusal has no runtime.

| Structured result | Visible state | Semantics |
| --- | --- | --- |
| running / completed | ● Running / ✓ Completed | Amber / pass, no claim of verification |
| schema error / execution failure | × Invalid inputs / × Failed | Crimson, field and actionable reason |
| parent cancellation | ⊘ Cancelled with parent turn · 2m 01s | Slate, actual elapsed time |
| deadline / interrupted link | ⊘ Deadline exceeded / Interrupted | Amber, preserve distinct cause |
| sibling blocked before launch | ○ Not started · batch invalid | Slate, no cancel or failure count |
| operator denial / needs input | Denied / Awaiting input | Explicit decision or question, never a schema error |
| unknown effect | Effects unknown · inspect changes | Amber independent flag, retained even on cancellation |

**Schema.** Generate model-facing properties and runtime validation from the same specialist descriptors. Retain existing role enum, required prompt (string ≤8000), optional profile and ignored legacy `max_steps` on input only. Reject other top-level keys. Inputs are at most 16 named strings matching `^[a-z][a-z0-9_]{0,63}$`, each ≤2000 characters on this tool. Enforce the shared validator too. Required values must be nonblank. No stringification or silent trimming of oversized evidence.

| Profile | Required effective input strings | Permitted source when omitted |
| --- | --- | --- |
| semantic_explorer | target_query, focus_directories | Existing normalized prompt and `.` in the authorized workspace |
| call_site_analyzer | symbol_name, defining_path | Explicit values |
| failure_debugger | failure_log, reproduction_command | Bound failed dependency evidence and its known verifier command where available |
| security_reviewer | unified_diff, authorized_scope | Eligible candidate diff and explicit parent task scope |
| acceptance_reviewer | raw_requirements, authorized_scope, unified_diff, verifier_evidence | Existing review evidence package when applicable, otherwise explicit evidence |

Ordinary roles keep their existing optional input map. In JSON Schema expose named string properties, lengths and per-profile branches using `if` with required profile and `const`, then `then` with required inputs and nested required keys for fields without safe defaults. Describe every effective requirement and omission condition, including the omitted-profile branch. For example the security branch names both `inputs.unified_diff` and `inputs.authorized_scope` and requires both on the wire when neither can be supplied. Emit a conservative required set if availability is unknown. For providers without conditionals flatten properties and list per-profile requirements and defaults in descriptions. Exercise serialized provider payloads and server validation independently. Never embed workspace evidence into the schema.

**Preparation.** Parse all calls first. Validate shape, profile, prompt, supplied values, depth, actor, helper window, aggregate parent capacity, read-only restrictions and contract intersection. Explicit supplied valid values win. Invalid or blank supplied values fail. For missing fields only, collect once per eligible snapshot using existing policy-aware candidate readers. Bind base, workspace, task and tree identity. Use only authorized tracked staged and unstaged changes relative to the established base. Never collect outside scope, protected files, credentials, binary data or unrelated dirty changes. Redact before projection. No shell execution, new network access or implicit worktree creation. Refuse absent, oversized, incomplete or ambiguous material with field-level remedies. Do not send a partial diff as complete. `authorized_scope` describes already granted task bounds. A workspace root is valid only for an explicitly whole-workspace task. Neither model strings nor defaults confer authority. Record source names, not sensitive payloads.

**Atomic dispatch barrier.**

1. In `cli/src/core/run_turn.ts` validate every delegate in a parsed reply before the first child. Keep normal reads and effects on their existing paths and preserve call order. Do not add spawn to READ_ONLY_TOOLS. If an intervening mutation would make derived inputs ambiguous, require a fresh reply after it. Preserve original tool admission, hooks, approval, integrator checks and revalidation after rewrites. A preparation result cannot authorize dispatch.
2. In `cli/src/core/operation_runner.ts` validate the complete due set before leasing, marking running, consuming pending messages, constructing agents or starting any execution. Move input preparation out of the per-unit executor into a shared read-only step. Keep the existing separate missing-worktree and resource checks. Preserve evidence-backed review roles and grandfathered saved units with undefined inputs. If evidence requires a yet-unprepared candidate, defer the set with a named remedy. Never use the main checkout as fallback.
3. Collect all errors in original order. On any invalid delegate start **zero** children in that group. Emit exactly one correlated result per call, invalid members receive field errors and valid siblings receive not-started. No invented starts, token charges, child-counter increments, provider calls or orphaned slots. Keep existing parent attempt accounting. Persist a recoverable blocked operation with `set_inputs` where applicable, siblings pending, and no automatic retry spin. Revalidate the whole affected set on correction or resume.
4. Freeze prepared inputs and provenance. Check cancellation and snapshot identity at commit and before each launch. Discard stale preparations. Reserve capacity atomically, release unused reservations on failure and increment started counts only on launch. Preserve sequential interactive dispatch and existing bounded operation concurrency. Atomicity covers input validation, never rollback of effects. After launch persist each settled result and retain independent siblings on ordinary failure unless existing policy stops them.
5. Use first terminal cause per dispatch. Forward parent abort to all live children, stop queued work, distinguish deadline and operator denial, drain started promises, and settle once even if abort races completion or a child throws. Preserve completed results. In finally clear timers/listeners, release each lease once, reconcile tokens, shared budgets, diff attribution and pending questions. Never turn unknown mutations into clean cancellation.

**Wire design.** Carry typed optional profile, title kind, safe scope label, outcome, reason code, duration and effect uncertainty through observer → sidecar → Rust reducer. Put input values only in existing redacted evidence detail. Use a correlated preflight disposition for unstarted calls without forging a tool start. Join by session, turn and evidence/dispatch identity, never row position or reused call ID alone. Ignore duplicate terminal events. Keep existing success, denied, exit, timing and summary fields and legacy decoders. Unknown cause stays generic. Pin observer parity against `cli/src/core/agent_support.ts:50–54` and `cli/src/core/tool_pipeline.ts:1358`. Do not parse human prose to infer cancellation. Version or negotiate incompatible additions, update schema, samples, event inventory and compatibility fixtures with each wire PR. No raw input expansion into stream JSON, ACP, logs or telemetry.

## 6. Implementation and acceptance

One PR per UI package in [the release plan](v1.4.1/PLAN.md). Use the claims and release checks there. All paths below are repository-relative except abbreviated Rust modules defined in §1. Add tests in each PR. Commands below are **future checks**, not results.

### Phase 1 · UI1 · Theme and color engine

The following four files include their own tests.

- `core/src/bin/nexus_tui/theme.rs` — roles, RGB and indexed tables, depth resolver, mono background policy, final reduction and SGR byte tests.
- `core/src/bin/nexus_tui.rs` — snapshot constants, preset accent adapter, badges and root fill. Keep default, catppuccin, nord, dracula and monochrome paths.
- `core/src/bin/nexus_tui/live_view.rs` — replace live chrome constants and initialize frame surfaces, including resize and small-terminal returns. Preserve the final depth pass.
- `core/src/bin/nexus_tui/diff_view.rs` — adapt Palette to shared roles while preserving add/remove signs, syntax, contrast, approval-safe text and mono cues.

Run R below. Assert every RGB/index pair, conflicting overrides, empty NO_COLOR, no accidental full-screen inversion, no RGB in indexed output, classic 16-color encoding, default/reset after exit and unchanged text/geometry. `live.rs` and TypeScript preset loading are compatibility boundaries, unchanged here.

### Phase 2 · UI2 · Chrome

`live_view.rs` owns layout, status, context, strip, composer and dock. `composer.rs` owns inner-width wrapping and cursor math. `live_state.rs` retains focus, telemetry and resize state. `core/src/bin/nexus_tui.rs` aligns snapshot header/footer. Audit `live.rs`, `input_sweep.rs` and `approval_sweep.rs` for dispatch and hit targets. Run R and C. Require correct unknown context, elevated posture at minimum width, six-line scroll, CJK/combining input, paste, overlay priority and unchanged shortcut actions.

### Phase 3 · UI3 · Titles and cards

`cli/src/protocol.ts` owns safe summaries and the restricted mapper, `cli/src/sidecar.ts` projects live and history metadata. `protocol.rs` decodes optional fields, `live_state.rs` keeps identity and evidence. `cards.rs` and `live_view.rs` share title, preview, expansion and selected styles. `markdown.rs`, `highlight.rs` and `diff_view.rs` use role-aware spans. Retain `redact.rs` protections. Run R, W and C. Test every §3 example, malicious controls, pipes, truncated input, secret-bearing flags, 0/3/4/8/1000 rows, absent detail, repeated IDs and unchanged approval command. Compare stream, strip, detail and replay for the same call.

### Phase 4 · UI4 · Inspector and verification

`cli/src/sidecar.ts` and `cli/src/protocol.ts` project plan and file state. `protocol.rs` validates gate data, `live_state.rs` correlates responses and invalidates state, `live.rs` routes requests through `sidecar.rs`, `live_view.rs` builds InspectorData and `inspector.rs` renders sections. Keep `cli/src/worktrunk/verification.ts` authoritative. Run R, W and G. Cover each gate reason, forged IDs, stale/out-of-order results, wrong cwd, disconnected and legacy peers, absent key with no creation, explicit waiver, plan resume, file navigation and Ctrl+B at 119/120 columns.

### Phase 5 · UI5–UI6 · Harness and delegate UX

**UI5, schema and preparation.** `cli/src/core/specialist_profiles.ts` owns descriptors, `cli/src/core/capability_definitions/orchestration.ts` generates parameters, `cli/src/core/tool_arguments.ts` and `cli/src/core/tool_grammar_provider.ts` preserve validation and provider compatibility. Extract a shared preparation function from `cli/src/core/spine_handlers.ts` and `cli/src/core/operation_runner_execution.ts` into proposed `cli/src/core/delegation_preflight.ts`. Keep `cli/src/core/roles.ts` and `cli/src/core/delegation_contract.ts` authoritative. Run H. Assert every profile and missing field, malformed maps, legacy defaults, caller precedence, safe hydration, stale/large/protected evidence, no writable child outside an established worktree and no increase in effective authority.

**UI6, dispatch and presentation.** `cli/src/core/run_turn.ts` and `cli/src/core/operation_runner.ts` apply the barrier. `cli/src/core/spine_handlers.ts`, `cli/src/agent.ts` and `cli/src/core/operation_runner_execution.ts` own abort, deadline, reservations and settlement. `cli/src/core/agent_support.ts`, `cli/src/core/tool_pipeline.ts`, `cli/src/protocol.ts` and `cli/src/sidecar.ts` carry typed dispositions. `protocol.rs`, `live_state.rs`, `cards.rs` and `live_view.rs` handle navigation, detail and replay. Run H, W, R and C. Use fake clocks, deferred children and counters. Put one malformed member first, middle and last. Assert zero starts, leases and child inference, one result per ID and a successful corrected retry. Verify valid operation overlap with a barrier, serial interactive calls, parent abort before/during/after launch, simultaneous timeout, rejection, late completion, restart and no leaked resources. Snapshot every §5 state focused and unfocused.

### Phase 6 · UI7 · Visual and terminal qualification

Extend Rust TestBackend fixtures in `live_view.rs`, `theme.rs`, `inspector.rs` and `cards.rs`. Assert glyph, foreground, background, modifiers and cursor separately. Exercise `cli/test/tui_surface_e2e.test.ts`, `cli/test/tui_maturity_e2e.test.ts`, `cli/test/tui_diff_e2e.test.ts` and related C suites against the actual release binary and sidecar. Freeze clock and spinner. Check existing text assertions individually instead of wholesale golden replacement.

Run every group below and `make test-ci` in its provisioned CI environment. Matrix: 40×10, 80×24, 119×30, 120×24, 160×48, under-minimum and resize round trips × RGB, 256, 16, mono. Include TERM=dumb, nonempty NO_COLOR, overrides, multiplexed terminal, light host defaults, Unicode and ASCII fallback. Compare raw SGR and decoded cells. Exercise approval, cancellation, diff, receipt, recovery, history, selection and every baseline key action. No leaked style after exit, stale cells, hidden warnings, false green or loss of raw evidence. Record exact head, environment, commands, fixture IDs, results and reviewed differences under `docs/evidence/v1.4.1/`. Repeat representative flows on installed Linux and WSL2 artifacts with hashes. Mark skipped checks NOT RUN. Keep platform support and release authority unchanged.

### Verification commands

From a dedicated worktree with dependencies and toolchains available, use Bash. Repeat with Node 22 and 24. Each group below is independently callable after setup. Use fresh isolated state for each run, no live inference. The target directory matches the PTY fixture lookup (`cli/test/tui_surface_e2e.test.ts:20`).

```bash
set -eu
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export HOME="$(mktemp -d)"
export XDG_CONFIG_HOME="$HOME/.config" XDG_CACHE_HOME="$HOME/.cache" XDG_DATA_HOME="$HOME/.local/share"
export CARGO_TARGET_DIR="$PWD/core/target"
node --version
make build
run_cli_tests() (cd cli && node --import tsx --test "$@")

# R
cargo test --locked --manifest-path core/Cargo.toml --bin nexus-tui
# W
node cli/scripts/gen_protocol_schema.mjs --check
node cli/scripts/check_sdk_first.mjs --base origin/release/v1.4.1
run_cli_tests test/protocol{,_golden,_parity,_schema,_wire}.test.ts test/sidecar{,_projection,_diagnostic_redaction}.test.ts
# C
run_cli_tests test/tui_{surface,maturity,diff,approval_input,multiline,model_picker}_e2e.test.ts
# G
run_cli_tests test/worktree_{gate_status,merge_waiver_tty}.test.ts
# H
run_cli_tests test/{capabilities,delegation_contract,specialist_*,subagent_delegation_authority,vc9_subagent_needs_input,operation_concurrency,operation_runner_restart,operation_tool_budget}.test.ts
```

Keep regression fixtures synthetic and sanitized. Review the diff for every changed assertion, preserve failed runs and distinguish source tests from installed evidence. If a phase regresses, revert its dependent presentation changes in reverse order through reviewed PRs. Keep fail-closed validation and old-event decoding intact. Do not roll back receipt checks or weaken sandbox policy for visual parity.
