# Nexus Code v1.3.2 (`V132-11`) — Before/After Diff Review Visual Demonstration

- **Generated:** 2026-12-05
- **Source tree:** `codex/v132-durable-execution` (uncommitted `V132-11` implementation)
- **Reproduction command:**
  ```bash
  NEXUS_DUMP_DIFF_DEMO=1 CARGO_TARGET_DIR="$PWD/core/target" cargo test \
    --manifest-path core/Cargo.toml --bin nexus-tui -- session_diff_review --nocapture
  ```
- **Specification:** `docs/v1.3.2/DIFF_REVIEW_SPEC.md`

---

## 1. Before (`v1.3.1` / Pre-`V132-11` Baseline)

Prior to `V132-11`, Nexus had only:
1. Per-operation `Edit diff · this operation only` (ephemeral single-call diff, lost across session restart and blind to cumulative session deltas), and
2. Raw `/diff` (`git diff --no-color`, `Workspace diff · unstaged changes to tracked files`):
   - **No session ownership boundary:** mixed Nexus edits with the engineer's pre-existing uncommitted work.
   - **No untracked/newly created files** in `/diff` output.
   - **Unified-only view:** no side-by-side (`split`) comparison or context compaction (`c`).
   - **No file-tree sidebar or reviewed progress (`[✓]/[ ]`)** across multi-file sessions.
   - **No validation verdict or objective requirements linkage** inside the review panel.
   - **No conflict detection or safe per-file revert.**
   - **Failed outright in non-Git workspaces** instead of showing Nexus-owned session diffs.

```text
╭ Workspace diff · unstaged changes to tracked files (git diff) ────────────── rows 1–12 of 12 ╮
│2 files changed  +5 −2   includes changes not made in this session                            │
│  Edited src/auth.ts  +3 −1                                                                   │
│  ▎ ⋯ 9 unchanged lines above · @@ −10,4 +10,6 @@ export function verifyToken(token: string)  │
│  ▎ 10 10     if (!token) {                                                                   │
│  ▎ 11    −     return false;                                                                 │
│  ▎    11 +     throw new Error("missing token");                                             │
│  ▎ 12 12     }                                                                               │
│  ▎    13 +   // Enforce expiry check                                                         │
│  ▎    14 +   return isTokenFresh(token);                                                     │
│  ▎ 13 15   }                                                                                 │
│                                                                                              │
│  Edited src/config.ts  +2 −1   (pre-existing user edits mixed with Nexus edits)              │
╰ esc back  ↑↓ scroll  ←→ pan  n p hunk  [ ] file  w wrap                                      ╯
```
*(No `src/router.ts` because newly created untracked files were omitted from `git diff`; no reviewed checkboxes, no side-by-side mode, no conflict warning, no validation status.)*

---

## 2. After (`V132-11` — Authentic Ratatui `TestBackend` Captures)

### 2.1 Wide Terminal (140×28) — Two-Pane File Tree + Side-by-Side Split View + Validation & Requirements Linkage

Captured verbatim from `live_view::surface_tests::session_diff_review_renders_two_pane_split_validation_conflicts_and_narrow_fallback`:

```text
 NEXUS   app  ⎇ main ●2 changed  model engineering/b0  auto
╭ Session Diff Review · [1:Session] 2:Turn 3:Working 4:Base ──────────────────────────────────────────────────────── split · rows 1–7 of 7 ╮
│3 files  +6 −2  ·  1/3 reviewed  ·  3 session/0 external  ·  1 CONFLICT  ·  LIVE                                                          │
│Validation: UNVERIFIED (STALE after edit) · npm test  ·  Reqs: 1/2 verified  (e receipt)                                                  │
│[ ] [M] src/auth.ts  +3 −1  [session]                                                                                                     │
│▸ Files (active)               │ ▎ ⋯ 9 unchanged lines above · @@ −10,4 +10,6 @@ export function verifyToken(token: string)               │
│▸[ ]M src/auth.ts +3 -1        │ 10     if (!token) {                                │ 10     if (!token) {                               │
│ [✓]A src/router.ts +2 -0      │ 11 −     return false;                              │ 11 +     throw new Error("missing token");         │
│ [ ]M src/config.ts ! +1 -1    │ 12     }                                            │ 12     }                                           │
│                               │                                                     │ 13 +   // Enforce expiry check                     │
│                               │                                                     │ 14 +   return isTokenFresh(token);                 │
│                               │ 13   }                                              │ 15   }                                             │
│                               │                                                                                                          │
╰ esc back  ↑↓ scroll  ←→ pan  n p hunk  [ ] file  v unified  c compact  w wrap  tab pane  m reviewed  s scope  f tree  r refresh  u revert╯
 reviewing a diff · esc returns to the transcript and your draft ───────────────────────────────────────────────────────────────────────────
```

**Visible improvements:**
- Scope tabs (`[1:Session] 2:Turn 3:Working 4:Base`) clearly separate Nexus-owned session deltas from working-tree and base-commit views.
- Left file tree sidebar displays durable reviewed state (`[✓]` / `[ ]`), status (`M`/`A`/`D`/`R`), conflict flag (`!`), and per-file `+add -del` counts.
- Header binds the diff directly to `Validation: UNVERIFIED (STALE after edit) · npm test`, `Reqs: 1/2 verified`, and `e receipt`.
- Right pane renders aligned **side-by-side (`split`)** old/new columns with explicit `−` / `+` non-color markers and paired removal/addition alignment.

### 2.2 Safe Per-File Revert — Inline Confirmation (`u` on Clean Session-Owned File)

```text
 NEXUS   app  ⎇ main ●2 changed  model engineering/b0  auto
╭ Session Diff Review · [1:Session] 2:Turn 3:Working 4:Base ──────────────────────────────────────────────────────── split · rows 1–7 of 7 ╮
│3 files  +6 −2  ·  1/3 reviewed  ·  3 session/0 external  ·  1 CONFLICT  ·  LIVE                                                          │
│Validation: UNVERIFIED (STALE after edit) · npm test  ·  Reqs: 1/2 verified  (e receipt)                                                  │
│[ ] [M] src/auth.ts  +3 −1  [session]                                                                                                     │
│  Files (tab)                  │ ▎ ⋯ 9 unchanged lines above · @@ −10,4 +10,6 @@ export function verifyToken(token: string)               │
│▸[ ]M src/auth.ts +3 -1        │ 10     if (!token) {                                │ 10     if (!token) {                               │
│ [✓]A src/router.ts +2 -0      │ 11 −     return false;                              │ 11 +     throw new Error("missing token");         │
│ [ ]M src/config.ts ! +1 -1    │ 12     }                                            │ 12     }                                           │
│                               │                                                     │ 13 +   // Enforce expiry check                     │
│                               │                                                     │ 14 +   return isTokenFresh(token);                 │
│                               │ 13   }                                              │ 15   }                                             │
│                               │                                                                                                          │
│ Revert 'src/auth.ts' to pre-session baseline?  [y] confirm   [n/esc] cancel                                                              │
╰ esc back  ↑↓ scroll  ←→ pan  n p hunk  [ ] file  v unified  c compact  w wrap  tab pane  m reviewed  s scope  f tree  r refresh  u revert╯
```

### 2.3 Conflict Detection & Fail-Closed Revert Refusal (`u` on Externally Modified `src/config.ts`)

```text
 NEXUS   app  ⎇ main ●2 changed  model engineering/b0  auto
╭ Session Diff Review · [1:Session] 2:Turn 3:Working 4:Base ──────────────────────────────────────────────────────── split · rows 1–3 of 3 ╮
│3 files  +6 −2  ·  1/3 reviewed  ·  3 session/0 external  ·  1 CONFLICT  ·  LIVE                                                          │
│Validation: UNVERIFIED (STALE after edit) · npm test  ·  Reqs: 1/2 verified  (e receipt)                                                  │
│Modified externally after Nexus's last edit; revert disabled to protect user changes.                                                     │
│[ ] [M] src/config.ts  +1 −1  [CONFLICT: session+user]                                                                                    │
│CONFLICT: file was modified externally after Nexus edited it.                                                                             │
│  Files (tab)                  │ ▎ @@ −1,2 +1,2 @@                                                                                        │
│ [ ]M src/auth.ts +3 -1        │ 1 − export const timeoutMs = 5000;                  │ 1 + export const timeoutMs = 10000;                │
│ [✓]A src/router.ts +2 -0      │ 2                                                   │ 2                                                  │
│▸[ ]M src/config.ts ! +1 -1    │                                                                                                          │
╰ esc back  ↑↓ scroll  ←→ pan  n p hunk  [ ] file  v unified  c compact  w wrap  tab pane  m reviewed  s scope  f tree  r refresh  u revert╯
```

### 2.4 Narrow Terminal (72×24) — Automatic Responsive Fallback from Split to Unified

```text
 NEXUS   app  ⎇ main ●2 changed  model engineering/b0  auto
╭ Diff · [1:Sess] 2:Turn 3:Work 4:Base ───────────────── rows 1–8 of 8 ╮
│3 files  +6 −2  ·  1/3 reviewed  ·  3 session/0 external  ·  1        │
│CONFLICT  ·  LIVE                                                     │
│Validation: UNVERIFIED (STALE after edit) · npm test  ·  Reqs: 1/2    │
│verified  (e receipt)                                                 │
│[ ] [M] src/auth.ts  +3 −1  [session]                                 │
│  Split view requires >=76 cols; showing unified (narrow terminal)    │
│ ▎ ⋯ 9 unchanged lines above · @@ −10,4 +10,6 @@ export function veri…│
│ ▎ 10 10     if (!token) {                                            │
│ ▎ 11    −     return false;                                          │
│ ▎    11 +     throw new Error("missing token");                      │
│ ▎ 12 12     }                                                        │
│ ▎    13 +   // Enforce expiry check                                  │
│ ▎    14 +   return isTokenFresh(token);                              │
│ ▎ 13 15   }                                                          │
╰ esc back  ↑↓ scroll  ←→ pan  n p hunk  [ ] file  v unified  c compact╯
```

### 2.5 Monochrome Accessibility (`Depth::Mono`)

All meaning is carried without color:
- Reviewed state: `[✓]` vs `[ ]`
- File status: `[M]`, `[A]`, `[D]`, `[R]`
- Ownership & safety: `[session]`, `[CONFLICT: session+user]`, `[external]`, `!`
- Diff changes: explicit `−` and `+` line signifiers plus dual old/new line numbers
- Split-view column separation: vertical `│` divider
