# Implementation Spec: Frontier TUI Polish (`v1.4.2`)

## Objective
Elevate `nexus-tui` from a multi-line, boxed dashboard layout (`v1.4.1`) to a borderless, ultra-quiet, single-line timeline aesthetic modeled on frontier terminal clients (Grok Build / Claude Code).

## Execution Rules & Guardrails
- **Scope**: Modify only TUI rendering, state aggregation, theme tokens, and TUI tests/docs (`core/src/bin/nexus_tui.rs`, `core/src/bin/nexus_tui/**`, `docs/v1.4.2/TUI_FRONTIER_V1_4_2.md`, `docs/v1.4.2/PLAN.md`). Do **not** alter core runtime execution policies, loop-detection thresholds, or receipt signing logic.
- **Verification**: All changes must pass `cargo fmt --manifest-path core/Cargo.toml --check`, `cargo clippy --manifest-path core/Cargo.toml --all-targets -- -D warnings`, and `cargo test --manifest-path core/Cargo.toml --bin nexus-tui` before completion.

---

## Work Packages

### WP-1: Tonal Surface Hierarchy & Border Elimination (`theme.rs`, `nexus_tui.rs`)
1. **Remove Interior Hairline Dividers**:
   - Eliminate vertical split rules between the transcript viewport and right rail, as well as horizontal divider lines separating header, status stack, and composer.
   - Use pure tonal background shifts instead of Unicode box-drawing characters (`│`, `─`, `┌`, `┐`) for layout separation:
     - Base transcript canvas: `#121316`
     - User prompt strip & composer fill: `#1A1C21`
     - Right inspector drawer (when toggled open): `#15171C`
2. **Desaturate Semantic Palette**:
   - Replace bright green `✓` success checkmarks on standard tool calls with muted slate bullets (`•` in `#6E7681`). Reserve green (`#56A36C`) strictly for positive diff additions (`+N`) and final verified receipt badges.
   - Replace saturated pink/magenta `> Ask Nexus` prompt styling with calm neutral text (`#8B949E` placeholder, `#E6EDF3` active input, `#58A6FF` cursor).
   - Restyle `Blocked` / loop-guard notices from full-width bright red alarm banners into quiet amber/rose inline callouts (`#D29922` / `#C9515C` on `#1F191C` surface) with clean line wrapping.

### WP-2: Strict 1-Line Tool Row Compression (`live_view.rs`)
1. **Default Single-Line Render Mode**:
   - Render every successful tool execution on **strictly 1 line** in the primary transcript:
     `• <ActionSummary> (<optional_range_or_target>)` with right-aligned muted duration (`0.55s` in `#5A626E`).
   - Suppress raw `cwd` paths, raw command strings, stdout previews, and `EXIT=0` lines by default when `exit_code == 0`.
   - **Auto-Expand on Failure or Verbose Toggle**: Automatically expand stdout/stderr (up to 6 lines, truncated cleanly) **only** when `exit_code != 0`, or when the user toggles verbose trace mode (`Ctrl+O` / `Ctrl+T`).
2. **Semantic Action Summarizer**:
   - Map raw tool payloads to concise human verbs:
     - `read_file` -> `Read <relative_path> (<start>-<end> of <total>)`
     - `search` / `rg` -> `Searched "<pattern>" in <scope> (<N> matches)`
     - `run_command` -> `Ran <human_summary> in <repo_name>` (e.g., `Ran python snippet in aihost`, `Ran cargo test in sample-project`)
     - `edit_file` / `write_file` -> `Edited <relative_path> (+<add> -<del>)`

### WP-3: Live Consecutive Tool Deduplication & Exploration Rollups (`live_view.rs`, `state.rs`)
1. **Live Loop & Repeat Collapsing**:
   - Track a canonical signature `(tool_name, normalized_args_summary)` for consecutive tool events within the active turn.
   - When a new tool call matches the immediately preceding tool call's signature, **update the existing row in place** with a live repeat counter (`• Ran python snippet in aihost ×17 (0.65s avg)`) instead of appending duplicate blocks to the transcript.
2. **Exploration Step Grouping**:
   - Group consecutive read-only `Searched` / `Read` steps under a subtle summary header (`• Explored <N> files, <M> searches`) when 3 or more read-only steps occur consecutively, keeping individual 1-line items indented by 2 spaces underneath.

### WP-4: Opt-In Right Inspector Drawer & Compact Receipt Footer (`nexus_tui.rs`, `inspector.rs`)
1. **Collapse Inspector by Default**:
   - Set initial `inspector_visible = false` on startup so the main conversation canvas spans 100% of terminal width and eliminates mid-word truncation (`…/op/src/fleet/console.rs`, `…n (lin`).
   - Render a clean `[Inspector ^B]` toggle pill in the top-right header bar (highlighted softly when active or when unread plan/file changes occur).
2. **Inline Turn Receipt Footer**:
   - Because the inspector is hidden by default, render a single-line turn footer at the end of completed assistant turns when verification state is available:
     `• Receipt: <verdict> • <worktree_status> [v to inspect]`

### WP-5: Ultra-Minimal Top & Bottom Chrome (`nexus_tui.rs`)
1. **Single-Line Top Header**:
   - Collapse the current 2-line header (`NEXUS • aihost/main • workspace/auto` + `local • trusted • bwrap • workspace`) into **1 quiet top bar**:
     - Left: `<branch> ~/<repo_name>` (e.g., `main ~/aihost`)
     - Right: `<used_tokens> / <max_tokens>  [Inspector ^B]` (e.g., `49.6k / 131k  [Inspector ^B]`)
   - Move sandbox/trust details (`local • trusted • bwrap • workspace`) inside the `[Inspector ^B]` drawer header.
2. **Integrated Composer Border Metadata**:
   - Eliminate the redundant 3-line status stack above the input box (`next: v shows the receipt` / `idle • engineering/auto • 49.6k/131k • session_...`).
   - Embed the active mode and permission profile directly into the bottom-right edge of the composer frame (`engineering/auto • workspace/auto`) and show live turn elapsed time + cancel affordance (`2m11s • ↓21k [Esc stop]`) right-aligned above the composer only while a turn is actively running.
   - Keep a single ultra-quiet keybind row below the composer:
     `Enter send • Ctrl+J newline • ^B inspector • v receipt • ? shortcuts`

---

## Acceptance Criteria
1. **Zero Multi-Line Spam on Success**: Running 15+ consecutive successful shell or read commands produces either a single deduplicated row (`×15`) or clean 1-line rows with zero raw `EXIT=0` or `stdout` lines in the default view.
2. **Full-Width Default Canvas**: Launching `nexus` opens with the right inspector collapsed and `[Inspector ^B]` visible in the top-right corner; pressing `Ctrl+B` toggles the inspector drawer smoothly without clipping text.
3. **2-Line Chrome Budget**: Top chrome occupies at most **1 row**, and bottom chrome (outside the input box itself) occupies at most **1 keybind row** when idle.
4. **Tests**: Add unit/snapshot tests in `core/src/bin/nexus_tui/` covering:
   - 1-line tool formatting (`exit == 0` vs `exit != 0` auto-expansion).
   - Consecutive identical tool call deduplication (`×N` counter).
   - Default collapsed inspector state and `Ctrl+B` toggle behavior.

---

## Visual Smoke-Test & Manual QA Gate

- [ ] **Viewport & Chrome Geometry (`WP-1`, `WP-4`, `WP-5`)**: Verify default collapsed inspector, zero interior hairline borders, tonal surface separation (`#121316` canvas / `#1A1C21` prompt & composer), 1-row top header (`<branch> ~/<repo_name>` left, `<used> / <max>  [Inspector ^B]` right), mode/permission tags embedded on bottom-right composer border, and 1 idle keybind row underneath.
- [ ] **Responsive Terminal Widths (`WP-4`, `WP-5`)**: Verify clean layout, ellipsis truncation without mid-word clipping, and `Ctrl+B` inspector drawer toggling across wide (`160×45`), medium split-pane (`100×35`), and narrow (`80×24`) terminal dimensions.
- [ ] **1-Line Tool Compression & Verbose Toggle (`WP-2`)**: Verify `exit_code == 0` tool calls render strictly on 1 line with suppressed `cwd`/`stdout`/`EXIT=0`, `exit_code != 0` calls auto-expand up to 6 lines of output, and verbose trace mode (`Ctrl+O` / `Ctrl+T`) cleanly expands and collapses details on demand.
- [ ] **Loop Deduplication & Exploration Rollups (`WP-3`)**: Verify consecutive identical tool calls update in place (`×N` + avg duration) with a quiet inline callout on loop guard, and 3+ consecutive `Read`/`Search` calls group under `• Explored <N> files, <M> searches`.
- [ ] **Live Telemetry & Receipt Footer (`WP-4`, `WP-5`)**: Verify active turn pulse (`<elapsed> • ↓<tokens> [Esc stop]`) appears right-aligned above the composer only while running, and completed turns render the 1-line `• Receipt: <verdict> • <worktree_status> [v to inspect]` footer with `v` inspection working.
