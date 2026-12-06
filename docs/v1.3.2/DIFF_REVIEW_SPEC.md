# Nexus Code v1.3.2: Engineering Experience Gap Assessment & Session-Aware Diff Review Specification (`V132-11`)

- **Date:** 2026-12-05
- **Target Branch / Tree:** `codex/v132-durable-execution` (base commit `716a93855`, 75 commits ahead of `origin/main` `d3f034f4c`)
- **Primary Client Surfaces in Scope:** Ratatui Live TUI (`core/src/bin/nexus_tui/`) and CLI REPL (`/diff` via `cli/src/slash/workspace_commands.ts` and `cli/src/sidecar.ts`), preserving full provider neutrality across local and cloud endpoints.
- **Coordination:** Complements `V132-10` (`F-01`..`F-08` tool maturity & Git boundary confinement); does not relax policy/authority controls or alter `V132-05` (`NOT_ESTABLISHED`), `V132-06` (`BLOCKED`), or `V132-09` (out of runtime).

---

## 1. Research Grounding & Product Hypotheses (Checked 2026-12-05)

Empirical engineering studies frame *why* review and provenance matter more than raw generation speed. Survey findings are self-reported and contextual, and RCT findings vary by task, population, and methodology; we treat them strictly as **product hypotheses to validate against Nexus workflows**, not proof of universal impact:

- **Atlassian 2026 State of Developer Experience** (`https://www.atlassian.com/blog/development/developer-experience-report-2026`, accessed 2026-12-05): Among 1,500+ practitioners, 87% report shipping code faster with AI, yet **72% report the same or higher workflow friction**. Top friction sources remain finding information (51%), meetings (50%), and context switching (45%); 49% spend 4+ hours/week reviewing or correcting AI output, and 75% report greater responsibility for validating quality, security, and safety. *(Organizational coordination and meetings sit outside Nexus's control; reducing context switching during inspection and verification sits directly inside it.)*
- **Stack Overflow 2025 Developer Survey** (`https://survey.stackoverflow.co/2025/`, accessed 2026-12-05): Despite ~84% AI tool adoption, trust in AI accuracy fell to ~29% (~46% distrust). The #1 frustration (66%) is AI output that is **"almost right, but not quite"**, and 45% report debugging AI code takes longer than writing it from scratch.
- **DORA 2025 Report & AI Capabilities** (`https://dora.dev/research/2025/dora-report/`, `https://dora.dev/capabilities/`, accessed 2026-12-05): AI acts as an **amplifier** of existing engineering practices; higher local throughput correlates with instability unless review, testing, and feedback loops harden proportionally.
- **METR 2025 Experienced Open-Source Developer RCT & Feb 2026 Update** (`https://metr.org/blog/2025-07-10-early-2025-ai-experienced-os-dev-study/`, `https://metr.org/blog/2026-02-24-uplift-update/`, accessed 2026-12-05): Early-2025 RCT on mature open-source repos measured a **+19% task completion slowdown** (95% CI: +2% to +39%) largely due to reviewing, correcting, and debugging AI changes. METR's Feb 2026 update retired the old RCT format due to selection bias and multi-agent usage, warning against naive point estimates while noting that review overhead remains decisive in complex repos.

**Testable Nexus Hypotheses:**
1. *H1 (Ownership Isolation):* Separating Nexus's own session/turn changes from pre-existing and concurrent user edits eliminates manual `git diff` reconstruction and prevents accidental overwrites of user work.
2. *H2 (Fast Structured Navigation):* A navigable file tree with reviewed/unreviewed tracking, hunk jumping, and side-by-side/unified modes reduces time to locate "almost right" bugs and silent deletions.
3. *H3 (Validation Linkage):* Showing active task requirements and verification verdict/freshness alongside the exact reviewed diff prevents engineers from mistaking unverified or stale changes for validated ones.

### Interaction References (Checked 2026-12-05 — Patterns Only, No Code Copied)

- **OpenCode Diff Viewer** (`https://opencode.ai/changelog/v1.15.6`, `https://opencode.ai/docs/cli/keybinds`, `https://opencode.ai/docs/cli/config`; plus local XERJ reference index `opencode` `packages/session-ui/src/components/session-review.tsx:28`, indexed 2026-10-25): Auto-focusing the first changed file on open, file tree sidebar with `+add/−del` stats, `m` to toggle reviewed state with header progress count, `Tab` panel switching, and `unified` / `split` diff modes.
- **Cursor Agent Best Practices & IDE Release Notes** (`https://cursor.com/blog/agent-best-practices`, `https://cursor.com/docs/release-notes/ide`, accessed 2026-12-05): Never mutate files on disk when reopening pending diffs; preserve timestamps and concurrent external edits; inspect full touched-file lists for unintended edits or silent deletions; tie review directly to running tests.

---

## 2. Evidence-Based Engineering Workflow Gap Assessment

Tracing four representative real-repository tasks through Nexus's current implementation (`cli/src/file_diff.ts`, `cli/src/slash/workspace_commands.ts`, `cli/src/sidecar.ts`, `core/src/bin/nexus_tui/{diff_view,live_state,live_view}.rs`) exposes six confirmed gaps:

| Representative Task | Current Nexus Behavior (Verified from Source) | Confirmed Gap & User Pain |
| --- | --- | --- |
| **1. Diagnose & fix a reproducible bug** | Each `edit_file` emits an ephemeral single-call `file.diff` preview (`cli/src/sidecar.ts:714-736`). Running `/diff` (`cli/src/slash/workspace_commands.ts:27-43`) runs raw `git diff --no-color`, mixing in pre-existing edits and hiding untracked files. | Engineer cannot inspect the net bug fix across 3–5 iterative edits as one cohesive diff without leaving Nexus or manually mentally combining edit cards. |
| **2. Implement a bounded feature with new tests** | New test files created via `write_file` are **untracked** in Git; `/diff` reports `"No unstaged changes to tracked files; N untracked"` instead of showing the new files. `DiffReview` (`core/src/bin/nexus_tui/live_view.rs:405`) has only unified single-operation or raw `git diff` view — no file tree, no split view, no reviewed markers. | Engineer must run external `git status` / `cat` or open an editor to review newly added files and track which files they have already inspected. |
| **3. Compatibility-sensitive change + validation** | Validation verdict (`VERIFIED` / `UNVERIFIED`) lives in a separate receipt overlay (`open_receipt`), completely disconnected from `DiffReview`. | While reviewing a risky hunk, the engineer cannot see whether the exact diff currently on screen is `VERIFIED`, `UNVERIFIED`, or `STALE` after a subsequent edit, or which acceptance requirements remain open. |
| **4. Resume a partially completed task** | `live_state.rs:2874` fails with `"This edit's record belongs to an earlier agent process; the preview in the transcript is what remains."` Full per-operation diffs live only in ephemeral `SidecarServer` memory; there is no durable per-session change ledger. | After restart, compaction, or provider switch, the engineer loses full diff history and cannot tell which working-tree edits belong to this session vs their own work or another session. |
| **5. Concurrent user edit during/after session** | `/undo` (`workspace_commands.ts:124`) rolls back an entire checkpoint across all files. There is no per-file conflict detection (`diskHash !== lastAgentAfterHash`). | Reverting an unwanted agent change risks clobbering user-owned edits in the same or other files. |
| **6. Non-Git workspace or unavailable Git metadata** | `/diff` fails with `NOT_A_REPO` (`workspace_commands.ts:29`). | Engineers working in non-git folders or worktrees with restricted Git config get zero cumulative diff review even though Nexus performed the edits. |

---

## 3. Session-Aware Diff Ownership & Provenance Model (`cli/src/core/session_diff.ts`)

### 3.1 Durable Ledger Storage (Zero Breaking Schema Changes)
- Stored per session in a dedicated private (`0o600`), atomically written JSON ledger alongside existing session files: `<sessionsDir>/<sessionId>.diff-ledger.json` (using `writePrivateFile` + `ensurePrivateDir`).
- Keeps `DurableTaskState` (`cli/src/core/state.ts`) and `sidecar-v1.schema.json` untouched — zero downgrade/migration hazards and full compatibility with compaction, restart, resume, and mid-session provider switches.
- Opening or refreshing a diff review **never writes to workspace files** (preserving mtimes and concurrent edits).

### 3.2 Ownership & Provenance Invariants
1. **First-Touch Baseline Capture:** Before Nexus's first `FILE_EDIT_TOOLS` (`write_file`, `edit_file`, `patch_file`, `delete_file`) mutation to a workspace-confined path `P` in session `S`, record `baseline`:
   - `{ state: "absent" }` (new file created by Nexus)
   - `{ state: "text", content, sha256, bytes }` (capped at `MAX_SNAPSHOT_BYTES = 2 MiB`)
   - `{ state: "binary", sha256, bytes }`
   - `{ state: "oversized", bytes }`
   - `{ state: "unreadable", reason }`
   Pre-existing user modifications already in `P` before Nexus touched `P` are captured inside `baseline`, so `baseline → lastAfter` attributes **strictly** Nexus's own delta.
2. **Operation & Turn Chain:** Every succeeding file edit appends an operation record `{ turnId, callId, tool, timestamp, beforeHash, afterHash, added, removed }` and updates `lastAfter` (exact post-edit snapshot + SHA-256).
3. **Intervening Edit & Conflict Detection:** When building a review snapshot, Nexus hashes the current on-disk file (`diskSnapshot(P)`):
   - If `diskHash === lastAfterHash`: `ownership = "session"`, `conflict = false`, `revertible = baseline.state === "absent" || baseline.state === "text"` (safe to revert strictly Nexus's change!).
   - If `diskHash !== lastAfterHash`: `ownership = "session_with_user_edits"`, `conflict = true`, `revertible = false`. Both the Nexus-owned diff (`baseline → lastAfter`) and an explicit conflict banner (`disk modified externally after Nexus edit; revert disabled to protect user edits`) are shown — NEVER silently overwritten!
   - If a file was deleted externally or baseline was missing/oversized/binary: explicit `missingBaseline` / `stale` / `binary` / `oversized` state; NEVER misreported as clean/empty.
4. **Durable Reviewed State:** `reviewed: boolean` + `reviewedHash: string` per file. Marking a file reviewed (`m` or `/diff review <path>`) persists across restart; if Nexus or the user edits the file later (`hash !== reviewedHash`), `reviewed` automatically invalidates to `false` (`staleReview: true`) so new changes are never hidden behind a stale checkmark.
5. **Validation & Requirement Linkage:** Every `SessionDiffSnapshot` attaches:
   - Active objective requirements (`id`, `status`, `text`) when an objective ledger exists.
   - Latest verification status (`verdict`: `VERIFIED` | `REGRESSION_FREE` | `UNVERIFIED` | `BLOCKED` | `NONE`, `command`, `receiptId`, `verifiedAt`, and `staleAfterEdit: boolean` when any edit occurred after the last passing verification!).
6. **Workspace Confinement on Revert:** Safe file revert (`/diff revert <path>` or `u` in TUI) validates `pathEscapesRoot`, canonical symlink confinement, `securityManager.isPathProtected`, read-only mode refusal, `ownership === "session"`, and `diskHash === lastAfterHash` immediately before restoring `baseline` (atomic write or unlink if `baseline.state === "absent"`).

### 3.3 Supported Review Scopes
- **`session` (default):** All files owned/touched by Nexus in this session (`baseline → lastAfter` + live disk reconciliation). Works identically with or without Git!
- **`turn`:** Only files mutated during the most recent turn (or specified `turnId`).
- **`working`:** Full Git working-tree diff (staged + unstaged + untracked files), annotating every file with `session` / `session_with_user_edits` / `external` ownership so user changes are visibly distinguished from Nexus changes. Explicitly reports Git unavailability or errors — never looks like an empty diff!
- **`base`:** Cumulative diff against repository `HEAD` (staged + unstaged + untracked vs `HEAD`), with explicit ownership badges and Git error reporting.

---

## 4. Diff Review UI & Interaction Specification (Ratatui TUI & CLI)

### 4.1 Wire Integration (Zero Breaking Protocol Changes)
- Uses the existing stable `slash` command and `slash.result` event in `sidecar-v1` (`SIDECAR_CAPABILITIES`).
- User-facing CLI/REPL command: `/diff [session|turn|working|base|review <path>|revert <path>|--json]` (with `/diff` defaulting to `session` when session edits exist, or falling back explicitly with a clear scope note).
- Structured TUI request: `/diff --review-json [session|turn|working|base]` returns a bounded JSON envelope (`ReviewSnapshotPayload`); when total diff payload exceeds `MAX_SLASH_OUTPUT` (32 KiB), the sidecar writes the full private JSON snapshot to `<sessionsDir>/<sessionId>.review-snapshot.json` (`0o600`) and returns `{ snapshot_path, ...summary }` so the TUI loads arbitrarily large multi-file reviews without truncation!

### 4.2 Visual Layout, Accessibility & Keybindings (Rust TUI `core/src/bin/nexus_tui/`)
- **Header (2–3 compact rows):**
  - Title bar: Scope tabs (`[1:Session] 2:Turn 3:Working 4:Base`), view mode (`Unified` / `Split`), freshness badge (`LIVE` while agent busy | `FINAL` | `STALE` | `REFRESHED`), and review progress (`2/5 reviewed · +48 −12`).
  - Evidence bar: Verification badge (`VERIFIED` / `UNVERIFIED` / `STALE AFTER EDIT` / `NO VERIFIER`) + open/verified requirement summary + explicit error/warning banner if any file has conflicts, binary/oversized omission, or Git errors.
- **Responsive Two-Pane Body:**
  - Wide terminal (`width >= 100` cols): **File List Sidebar** (left ~30 cols, toggleable with `f`) + **Diff Pane** (right).
  - Narrow terminal (`width < 100` cols): Full-width Diff Pane with on-demand `f` file-list drawer and `[`/`]` file stepping.
  - **Side-by-Side (Split) View (`v`):** Available whenever diff pane width ≥ 76 cols — aligned old/new columns with line numbers, explicit `−`/`+` signifiers, syntax highlighting (`highlight.rs`), and clear divider `│`. Automatically shows a clear notice and renders unified when resized narrower than 76 cols (no garbled wrapping!).
  - **Unified View (`v`):** Aligned old/new line-number gutter, explicit `+`/`−`/` ` markers, syntax highlighting, optional wrap (`w`), and hunk context expand/collapse (`c` toggles compact hunks vs expanded context).
- **Non-Color Accessibility:** Every semantic state has a text/symbol marker (`+`, `−`, `[A]`, `[M]`, `[D]`, `[R]`, `[✓]`, `[ ]`, `[CONFLICT]`, `[EXT]`, `[BIN]`, `[>2MB]`, `[STALE]`) verified across `Depth::Mono`, `Ansi16`, `Ansi256`, and `TrueColor`.
- **Keyboard Map:**
  - `Tab`: switch focus between File List and Diff Pane
  - `↑`/`↓` or `j`/`k`: move file selection (sidebar) or scroll diff (diff pane)
  - `Enter`: open selected file & focus diff pane
  - `n`/`p`: next / previous hunk
  - `[`/`]`: previous / next file (or edit in operation scope)
  - `m`: toggle reviewed (`✓`) / unreviewed (`○`) for active file (persisted durably)
  - `s` (or `1`–`4`): cycle / select scope (`Session`, `Turn`, `Working`, `Base`)
  - `v`: toggle `Unified` ↔ `Side-by-Side`
  - `c`: toggle compact hunks vs expanded context
  - `f`: toggle file list sidebar
  - `r`: refresh snapshot from sidecar
  - `u`: safe revert of active file (only if `session`-owned, non-conflicting, not read-only; requires explicit inline `y` confirmation; refuses with explanation on conflict or external file)
  - `w`: toggle line wrap (unified)
  - `e`: open validation receipt panel
  - `Esc`/`q`: close review panel

---

## 5. Outcome Measures & Verification Plan

| Outcome Measure | How Verified |
| --- | --- |
| 1. Identify every task-owned change without confusing it with pre-existing work | Automated tests with pre-existing uncommitted user edits + new agent edits + untracked files verify `session` scope shows strictly Nexus's delta while `working` labels external vs session ownership. |
| 2. Find & understand a relevant hunk quickly with context | TUI tests verify auto-focus on first file, file sidebar navigation, `n`/`p` hunk jumping, `v` unified/split toggle, `c` context toggle, and realistic multi-file rendering at 80-col & 140-col widths. |
| 3. Determine which acceptance criteria & validation results are satisfied | Integration & TUI tests verify objective requirements + `VERIFIED` / `STALE AFTER EDIT` status appear directly in the diff review header and update immediately after edits. |
| 4. Recovery preserves diff scope & review state | Restart/reload tests verify `<sessionId>.diff-ledger.json` restores full session diff, per-turn history, and `reviewed` markers after simulated process restart & compaction. |
| 5. Zero false clean/empty states or accidental overwrite of user edits | Tests cover concurrent user edit conflict detection (`conflict: true`, revert refused), binary/oversized/missing-baseline/Git-error explicit states, and workspace-jail path confinement on revert. |
| 6. Fewer manual handoffs to complete & review | `/diff` defaults to session scope with live TUI review panel (`Ctrl+D` / `/diff`), scope switching, reviewed tracking, validation status, and safe per-file revert inside one surface. |
