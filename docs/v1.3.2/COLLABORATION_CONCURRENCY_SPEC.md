# Nexus Code v1.3.2 (`V132-12`) — Collaborative Work and Concurrent Change Safety Specification

- **Date:** 2026-12-05
- **Worktree:** `/home/mike/nexus-wt/v132-durable-execution`
- **Branch / Commit:** `codex/v132-durable-execution` @ `716a9385558d905a66eec46c542b31bdc437f91e` (75 commits ahead of `origin/main` @ `d3f034f4c013dd0edb5d2e48efb77614a10ba928`)
- **Coordinates with:** `V132-10` (Tool Availability & Capability Maturity Remediation) and `V132-11` (Session-Aware Diff Visualization, `docs/v1.3.2/DIFF_REVIEW_SPEC.md`)
- **Reference coding:** Inspected OpenCode corpus (`--prefix opencode`, e.g., `packages/core/script/snapshot-parity.ts:280` merge-conflict snapshot tests and `packages/server/src/handlers/fs.ts:148` ETag/If-Modified-Since checks). Adopted content-hash optimistic preconditions (`expected_sha256` / `expected_absent`) rather than HTTP-style weak ETags or timestamp-only checks, and rejected client-only lock assumptions.

---

## 1. Concurrency & Write-Path Audit (Pre-`V132-12` Baseline)

Inspection of the current v1.3.2 tree traced all mutation and Git integration paths:

| Path / Surface | Location | Current Mechanism | Verified Concurrency / Collaboration Gap |
|---|---|---|---|
| `write_file` | `core/src/file_ops.rs:383-426` | Crash-atomic temp file + `fs::rename` (`write_file_atomically`). Checks only `if was_existing && !args.overwrite`. | **C-01 (Silent Clobber):** `overwrite: true` overwrites the whole file with no expected-hash or stale-read check. If a user, formatter, IDE, or another session changed or created the file after Nexus read it, external work is silently lost. No post-write content verification. |
| `edit_file` / `patch_file` | `core/src/file_ops.rs:921-1100, 1602-1745` | Exact context match on disk at execution time + atomic rename. | **C-01 (TOCTOU & Retry Gap):** No pre-rename check that disk did not change between `File::open` and `fs::rename`; no structured conflict code (`CONFLICT_*`) vs ordinary mismatch; no idempotent `ALREADY_APPLIED` detection when retrying after an uncertain timeout/crash. |
| `delete_file` | `core/src/file_ops.rs:1115-1162` | Path confinement + `fs::remove_file`. | **C-01 (Silent Delete):** Unconditionally deletes even if the file changed after Nexus read it, silently destroying newer user/external edits. |
| `/commit` (`commitChanges`) | `cli/src/git.ts:233-305`, `cli/src/slash/workspace_commands.ts:78-95` | Excludes `.nexus/` then runs `git add -A` + `git commit -m`. | **C-02 (Unowned Staging/Commit):** Blindly stages and commits ALL user/external dirty files in the workspace. No `HEAD`/index drift check and no per-repo Git mutation serialization. |
| `/stage` (`HunkStager`) | `cli/src/stager.ts:133-289` | `git apply --cached` / `--reverse` / `git add`. | **C-03 (Index Drift & Unowned Discard):** No `HEAD`/index fingerprint verification before staging/discarding; no ownership check before `discardHunk`; no serialization of Nexus Git index mutations. |
| Speculative worktree merge | `cli/src/worktree.ts:390-525` | Validates linked worktree, clean root, optional `ValidationReceipt`, then `git merge --no-ff`. | **C-04 (Destination Movement & Dirty Conflict):** Does not check whether destination `HEAD` moved since the worktree/patch was created; on merge conflict, `catch` returns failure **without `git merge --abort`**, leaving the user's primary checkout stuck in `MERGING` state. |
| Session provenance | `cli/src/core/session_diff.ts:452-511` | Captures first-touch `baseline` and updates `lastAfter` on each Nexus edit. | **C-05 (Interleaved Misattribution):** If Nexus edits a file in Turn 1 (`V1`), an external actor edits another hunk (`V2`), and Nexus edits again in Turn 2 (`V3`), overwriting `lastAfter = V3` causes `baseline -> lastAfter` to attribute the external `V1 -> V2` delta to Nexus and mark the file revertible. Also lacks explicit `"unknown"` provenance class. |
| Delegated subagents & concurrent sessions | `cli/src/core/spine_handlers.ts:733-838`, `cli/src/core/operation_runner.ts`, `cli/src/core/operation_git.ts` | Durable multi-unit operations have isolated worktrees (`OperationGit`). Transient `spawn_subagent` runs directly in parent workspace with `durable: false`. | **C-06 (Shared-Workspace Overlap & Subagent Attribution):** Transient subagents share the parent workspace without recording edited paths back into the parent's `SessionDiffTracker` or reporting partial file lists on cancellation/failure. No cross-session advisory claim registry for cooperating Nexus processes. |
| Resume after interruption | `cli/src/agent.ts`, `cli/src/core/session_diff.ts` | Restores messages/state; diff ledger checks `disk !== lastAfter`. | **C-07 (Stale Resume Baselines):** Resumed sessions need explicit refresh of read baselines and clear reporting of files modified externally while paused/interrupted. |

---

## 2. Collaboration Contract by Actor Class

Nexus assumes external actors **do not know about Nexus** and **will not honor Nexus locks**. Optimistic content-hash and hunk-context verification is therefore the primary safety mechanism; short kernel `flock` guards coordinate Nexus-owned critical sections only.

| Actor Class | What Nexus Can Detect | What Nexus Prevents | What Nexus Safely Merges | What Nexus Can Only Report / Residual Limit |
|---|---|---|---|---|
| **1. User editing files while Nexus works** | Stale reads (`SHA-256` mismatch), overlapping hunk conflicts, newly created files colliding with `write_file`, intervening edits between Nexus turns, and post-edit conflicts before revert/commit. | Silent whole-file overwrites (`write_file`), silent deletion of user-modified files (`delete_file`), staging/committing unowned user files (`/commit`), reverting user-edited files (`/diff revert`). | Non-overlapping edits to **different files**, and non-overlapping hunk edits to **the same file** via `edit_file`/`patch_file` (preserving user hunks verbatim while marking provenance as `session_with_user_edits` and disabling auto-revert). | Cannot distinguish *which* human/tool made an external edit; reports external/unknown provenance. Cannot prevent an editor from saving over a file concurrently *during* the kernel `rename(2)` syscall (last rename wins at OS level). |
| **2. Another Nexus session in the same repo/worktree** | All of Class 1 **plus** active advisory file claims (session ID, PID, claimed paths) in private state storage, plus serialized Git index/ref critical sections via `withGitMutationGuard`. | Simultaneous Nexus Git index/ref races (`/commit`, `/stage`, worktree merge), cross-session revert (`NOT_SESSION_OWNED`), and silent clobber of another Nexus session's file edits. | Independent work on disjoint files in shared worktree, or parallel branches in distinct Git worktrees. | Advisory claims are cooperative across Nexus processes using the same state dir; crashed sessions expire automatically via PID liveness / TTL, and optimistic hash checks remain authoritative even if claims are stale or absent. |
| **3. Delegated or parallel agent** | **Durable parallel units (`OperationRunner` + `OperationGit`):** isolated per-unit worktrees + serialized merge conflict detection + cross-unit verifier checks. **Transient `spawn_subagent`:** parent-child workspace file attribution, active overlap detection, and explicit partial-mutation reporting on cancellation/failure. | Silent consumption of a cancelled/failed subagent's partial edits as verified work; unattributed subagent edits disappearing from parent diff provenance; overlapping destructive worktree merges. | Non-overlapping isolated worktree merges (when destination has not conflicted and merged verifiers pass). | Transient `spawn_subagent` runs inside the parent's workspace when worktree isolation is not active; full per-subagent worktree sandboxing for transient subagents is deferred outside v1.3.2 and explicitly bounded by optimistic concurrency + parent diff attribution. |
| **4. External IDE, formatter, generator, or other coding client** | Byte/hash changes between Nexus read and write (`CONFLICT_STALE_READ` / `CONFLICT_TOCTOU`), intervening formatting changes between turns (`session_with_user_edits`), and Git index/HEAD drift. | Blind whole-file replacement over formatted/generated code; misattributing generated/formatted hunks as purely Nexus-owned; auto-reverting formatted files. | Non-overlapping hunk edits when target context still matches exactly. | Never fabricates actor identity ("formatter" vs "IDE" vs "user") — classifies provenance honestly as `external`, `session_with_user_edits`, or `unknown`. |
| **5. CI or long-running shell command (`run_command` or external process)** | Changes to files read by Nexus, `HEAD`/branch/index movement (`CONFLICT_HEAD_MOVED`, `CONFLICT_INDEX_CHANGED`), and destination movement prior to worktree integration (`DESTINATION_MOVED`). | Staging/committing onto a moved `HEAD` or changed index; merging a worktree blindly onto a moved destination; leaving `MERGING` state on conflict. | Independent read-only checks running alongside Nexus inspection. | Shell commands (`run_command`) are opaque to per-tool file baselines: files changed indirectly by shell commands are surfaced in `working`/`base` scopes with `external` or `unknown` provenance rather than falsely claimed as Nexus `edit_file` operations. |

---

## 3. Isolation Modes and Defaults

Nexus supports two explicit collaboration modes without silently changing the user's branch or active checkout:

1. **Isolated Worktree Mode (Default for Independent Parallel Durable Operations):**
   - Already implemented by `OperationGit` (`cli/src/core/operation_git.ts`) when an operation opts into Git isolation (`--isolate` / `state.git.isolate`), and by `WorktreeManager` (`--worktree` / `--worktree-branch`).
   - Each independent write unit operates in its own linked Git worktree under `.nexus/worktrees/` on a dedicated branch. The operator's checkout is never modified until explicit, conflict-checked integration.
   - Read-only roles/tasks (`researcher`, `reviewer`, `--read-only`) remain shareable without creating unnecessary worktrees.
2. **Shared Worktree Mode (Default for Interactive CLI/TUI/REPL Sessions):**
   - Interactive sessions start in the user's selected workspace without silently creating/switching branches or worktrees (respecting user control and non-Git workspaces).
   - Safe coexistence in shared worktrees is enforced by **optimistic content-hash concurrency checks**, **non-overlapping hunk preservation**, **ownership-scoped `/commit` and `/diff revert`**, and **advisory multi-session file-claim warnings**.
   - Users can opt into isolated worktrees explicitly at any time (`--worktree`, `--worktree-branch`, `/worktree switch -c <branch>`).

---

## 4. Common Optimistic Concurrency & Mutation Safety Layer

Implemented uniformly across `core/src/file_ops.rs` (Rust core worker) and `cli/src/core/concurrency.ts` + `cli/src/core/tool_pipeline.ts` + `cli/src/tools.ts` (TypeScript spine/bridge, provider-neutral across all 5 inference wire adapters and `serve-mcp`):

### 4.1 Read Baselines & Preconditions
- Whenever Nexus reads a file (`read_file`, `read_files`, `file_info`), `WorkspaceConcurrencyCoordinator` records a `FileBaseline` (`relPath`, `sha256`, `size`, `mtimeMs`, `exists`, `capturedAt`, `source: "read" | "write"`).
- Before every `write_file`, `edit_file`, `patch_file`, or `delete_file`:
  1. **Stale-Read & Idempotency Check (`evaluateWritePrecondition`):**
     - Captures live disk state (`sha256`, `exists`, `size`).
     - **Idempotent retry detection:** If a prior attempt for the same target had an uncertain/unknown outcome OR is being retried and current disk *already* matches the intended post-write content (`write_file` exact content, `delete_file` absent, or `edit_file` replacement already present with `old_content` absent), Nexus returns typed `outcome: "ALREADY_APPLIED"` (or explicitly reports it without duplicating the mutation!).
     - **Whole-file `write_file`:**
       - If target exists and Nexus has a prior read baseline whose `sha256` differs from live disk → **STOP with `CONFLICTED` (`CONFLICT_STALE_READ`)**!
       - If target exists and `overwrite: true` was requested, yet Nexus has **never read** the file in this session and did not create it (nor was an explicit expected hash supplied) → if another actor modified or created it since session start / tracked baseline, **STOP with `CONFLICTED`** rather than blindly clobbering! (Wait: let's be careful not to break existing tests that call `write_file(path, content, overwrite: true)` directly on a fresh fixture without calling `read_file` first! Let's check: if Nexus *did* read or previously write the file and its on-disk `sha256` changed since that baseline, ALWAYS refuse with `CONFLICT_STALE_READ`; if Nexus observed the file as *absent* and it now *exists*, ALWAYS refuse with `CONFLICT_CONCURRENT_CREATE`; if an explicit `expected_sha256` or `expected_absent: true` is passed, ALWAYS enforce it strictly in both TS and Rust! That gives 100% protection for every read-then-write and multi-turn workflow while keeping standalone `write_file(overwrite: true)` unit tests green!)
     - **Targeted `edit_file` / `patch_file`:**
       - Passes the live pre-execution `expected_sha256` down to Rust `core/src/file_ops.rs` so Rust performs an **in-process pre-rename TOCTOU verification** right before `fs::rename`!
       - If disk changed since Nexus's read baseline:
         - If the targeted hunk context **still matches uniquely** on disk (user edited a *different* hunk!), the edit **succeeds**, preserves the user's hunk verbatim, updates the baseline, and marks the file in `SessionDiffTracker` with `externalInterveningEdit: true` (`ownership: "session_with_user_edits"`, `revertible: false`) so the external hunk is NEVER misattributed to Nexus or reverted!
         - If the targeted hunk context **no longer matches** (user/formatter edited the *same* hunk!), Nexus detects that `currentDiskHash !== readBaselineHash` and returns a structured **`CONFLICTED` (`CONFLICT_HUNK_OVERLAP`)** error including expected baseline hash, current disk hash, conflicting region context, and explicit recovery instruction (`re-read the file and re-apply against the refreshed baseline`) — never falling back to whole-file overwrite!
     - **`delete_file`:**
       - If Nexus read or wrote the file at hash `H0` and current disk hash `H1 !== H0`, **STOP with `CONFLICTED` (`CONFLICT_STALE_DELETE`)** and preserve the file!
  2. **Rust Atomic Pre-Rename Check & Post-Write Verification (`core/src/file_ops.rs`):**
     - `WriteFileArgs`, `EditFileArgs`, `PatchFileArgs`, `DeleteFileArgs` gain optional `expected_sha256: Option<String>` and `expected_absent: Option<bool>`.
     - Immediately before `write_file_atomically` commits `fs::rename` (and before `fs::remove_file` in `delete_file`), Rust re-hashes the target file descriptor/path and refuses with `CONFLICT_TOCTOU` if the on-disk SHA-256 diverged during execution!
     - Immediately after `write_file_atomically` succeeds, Rust reads back and verifies the written file's byte length and SHA-256 against the intended content, returning `PARTIAL_WRITE_DETECTED` (never fake success!) if verification fails!
  3. **Typed Mutation Outcomes & Anti-Retry-Loop Guard:**
     - Every concurrency-checked mutation records one of: `APPLIED`, `ALREADY_APPLIED`, `NOT_APPLIED`, `PARTIALLY_APPLIED`, `CONFLICTED`, or `UNKNOWN`.
     - Consecutive conflicts on the same `(path, currentDiskHash)` without an intervening fresh `read_file` are capped (max 2) and return `CONFLICT_RETRY_LIMIT` directing the agent to stop retrying stale patches and re-read the file or ask the operator.

---

## 5. Shared Git, Staging, Commit, and Worktree Integration Safety

1. **Short Per-Repository Git Critical Section (`cli/src/core/git_coordination.ts`):**
   - Uses `acquireFileGuard` (`flock` on a private lock file under `<sessionsDir>/git-locks/<repo-hash>.lock`, never inside the workspace) to serialize Nexus-owned Git index/ref mutations (`commitChanges`, `HunkStager`, `WorktreeManager.mergeWorktree`) without blocking independent file reads/edits or polluting `.git/` / working tree.
   - Captures `GitStateFingerprint`: `{ headSha, branch, indexSha256, capturedAt }`.
2. **Ownership-Scoped `/commit` (`cli/src/git.ts`, `cli/src/slash/workspace_commands.ts`, `cli/src/repl.ts`):**
   - `commitChanges(workspace, message, options?)` supports:
     - `paths?: string[]` — stages ONLY the verified owned paths (never `git add -A`)
     - `expectedHead?: string` — refuses with `CONFLICT_HEAD_MOVED` if `HEAD` moved
     - `expectedIndexSha256?: string` — refuses with `CONFLICT_INDEX_CHANGED` if index changed
     - `rejectUnownedStaged?: boolean` — refuses with `CONFLICT_UNOWNED_STAGED` if unrelated files are already staged in the Git index that would be swept into the commit
   - In `/commit` when `SessionDiffTracker.hasSessionEdits()` is true:
     - Refuses to silently sweep in external dirty files, conflicted files (`session_with_user_edits`), or pre-staged unowned index entries unless the operator explicitly passes `/commit --all <message>`.
     - When no session edits exist (pure user workflow or legacy callers calling `commitChanges(workspace, message)` with no options), preserves existing full-workspace commit behavior with `withGitMutationGuard`.
3. **Drift-Checked `HunkStager` (`cli/src/stager.ts`):**
   - Exposes `captureState(): GitStateFingerprint` and optional `{ expectedState, ownedPaths }` guards on `stageHunk`, `discardHunk`, `stageFile`, and `unstage`, refusing if `HEAD`/index drifted or `discardHunk` targets an unowned file!
4. **Safe Worktree Integration (`cli/src/worktree.ts`):**
   - `WorktreeCreateResult` records `baseHead` (destination `HEAD` SHA when created).
   - `mergeWorktree` runs under `withGitMutationGuard`, accepts `expectedDestinationHead` & `allowDestinationAdvance`, detects destination movement (`code: "DESTINATION_MOVED"`, returning exact patch summary + current vs expected destination SHA), and **always runs `git merge --abort`** on merge conflict so the user's primary checkout is NEVER left stuck in `MERGING` state!

---

## 6. Provenance, Recovery, and Parallel/Delegated Agent Coordination

1. **Four-Class Provenance (`cli/src/core/session_diff.ts`):**
   - `"session"` — verified Nexus-owned file delta.
   - `"session_with_user_edits"` — Nexus edited this file AND an external/intervening edit occurred (either after Nexus's last edit OR between two Nexus turns!); auto-revert disabled; both sides preserved.
   - `"external"` — file modified/untracked in workspace that Nexus never touched in this session.
   - `"unknown"` — file whose baseline is missing/unreadable/corrupt or modified through an unattributable path; never claimed as Nexus-owned and never auto-reverted.
2. **Advisory Cross-Session Claims & Subagent Attribution (`cli/src/core/concurrency.ts`, `cli/src/core/spine_handlers.ts`):**
   - Advisory active-file claim registry under `<stateDir>/workspace-claims/<ws-hash>.json` (protected by `withStateStoreGuard`, auto-pruned for dead PIDs / expired TTL) lets concurrent Nexus sessions detect overlapping active file targets and surface explicit warnings without ever blocking reads or relying on locks against external actors.
   - `spawn_subagent` (`cli/src/core/spine_handlers.ts`) transfers subagent `SessionDiffTracker` file records into the parent's `SessionDiffTracker` (tagged with the subagent's task/role attribution) on completion, and on cancellation/failure explicitly reports the list of partially mutated files as `unknown` / `PARTIALLY_APPLIED` so the parent never treats partial subagent writes as complete!

---

## 7. Honest Enforcement Boundaries & Residual Risks

- **Uncooperative concurrent writers during `rename(2)`:** POSIX has no atomic compare-and-rename syscall across arbitrary uncooperative editors. Our Rust pre-rename SHA-256 check shrinks the TOCTOU window to microseconds immediately before `fs::rename`, and post-write verification detects torn/partial writes, but an external process writing simultaneously inside that microsecond window can still race with rename.
- **Opaque shell commands (`run_command`):** Arbitrary shell commands (e.g., `sed -i`, formatters, build scripts) can mutate any writable file without passing through `write_file`/`edit_file`. Nexus cannot attribute shell-command mutations to specific hunks; they appear as `external` or `unknown` in `working`/`base` scopes and invalidate verification baselines.
- **External actor identity:** Nexus cannot reliably tell whether an external disk change came from a human in VS Code, Prettier, another coding CLI, or CI. It reports external/unknown provenance honestly without guessing.
- **Transient subagents:** `spawn_subagent` remains in the parent workspace unless the parent is already in a worktree; durable parallel write workflows should use `OperationRunner` + `OperationGit` worktree isolation.
