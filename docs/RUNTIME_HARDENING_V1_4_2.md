# Runtime hardening for v1.4.2

**Planning only · 16 December 2026 · no runtime changes in this specification.**

Audit base: `origin/release/v1.4.2` at `415c39d72a90e98cf37661569cb0a1fe90b41008` (merge of PR #1399). Line numbers below are that commit. The indexed XERJ `nexus-*` corpora and the workspace graph track `origin/main`, not this tip, so this audit used `git show` / `git grep` on `415c39d72` only.

This document specifies net-new runtime, TUI, and CLI work. It does not replace or restate [the v1.4.2 plan](v1.4.2/PLAN.md), [goal redesign](GOAL_REDESIGN_V1_4_2.md), [rules](RULES_SYSTEM_V1_4_2.md), [durable memory](DURABLE_MEMORY_V1_4_2.md), or [stream-json](STREAM_JSON.md). Where those specs already own a behavior, the row below says so and adds only the missing contract.

Appendix A is applied in `docs/v1.4.2/PLAN.md` on this branch. There is no repository-root `PLAN.md`. `FILE_docs_v1.4.2_PLAN.md` was still held by `codex` on `codex/v1.4.2-dr56` when this section was added (claim since `2026-12-16T11:32:18Z`, scope D104/D105). That branch inserts four lines before "Goal redesign" and does not overlap this section. The code audit remains `415c39d72`; the branch tip after fast-forward is `da4ac8588` (PR #1419), which does not change the files cited below.

## Current state audit matrix

| Area | Current behavior | Code locations | Identified gaps | Priority |
|---|---|---|---|---|
| 1. Subagent steering and nesting | One child depth. Parent abort and deadline are distinct outcomes on the live card. No steer into a live child, no sibling channel, no stable id during the run. | `cli/src/core/delegation_contract.ts:57-66`, `cli/src/core/spine_handlers.ts:733-840` and `:1225-1230`, `cli/src/agent.ts:3166`, `core/src/bin/nexus_tui/cards.rs:274-285`, `core/src/bin/nexus_tui/live_state.rs` `ToolEnd`, `core/src/bin/nexus_tui/live_view.rs:2346-2366` and `:3716-3730`, `cli/src/evidence.ts:108-114`, `cli/src/core/tool_pipeline.ts:1359` | Live card uses `DelegateResult.outcome`; the recorded-call modal uses evidence `status`, which is only `succeeded`/`failed`, so a cancel reads as Failed there. Child id is minted after `runSubagent` returns. DX3 covers inspection, not injection. Depth cannot exceed 1. | P1 steer and modal outcome. P2 hierarchy and status fan-out, blocked on the depth cap and on DM4's no-sibling-leak rule. |
| 2. Queue, steer, compaction, goal pause | Steer and follow-ups are text. Text is returned on reject, refuse, and cancel. Duplicate `/compact` shares one outcome. Compaction ids survive save and a matching `/fork`. `/goal` CLI already prints `pauseReason`. Stall stops already ask a question. | `cli/src/sidecar.ts:196`, `:559-642`, `:676-688`, `cli/src/protocol.ts:318`, `cli/src/agent.ts:2865`, `:407`, `:2849-2852`, `:4618-4632`, `cli/src/session.ts:403-448`, `cli/src/goal_command.ts:17`, `cli/src/core/operation_runner_execution.ts:1191-1227`, `cli/src/agent.ts:5348-5353`, `cli/src/acp/mapping.ts:87` | Attachments cannot ride a steer. There is no `/rewind`. GOAL2 pause codes are specified and not implemented; the TUI has no dedicated pause line. ACP drops `steer.ack`. | P1 attachment refusal-or-carry, and TUI rendering of the existing pause sentence once GOAL2/GOAL3 land. Do not add `/rewind` or a second compaction queue. |
| 3. Context and rules | `/context` is a content-free inventory. `/init` writes a missing rules file. `/onboard` writes `AGENTS.md` on a separate path. No turn counter. | `cli/src/slash/catalog.ts:107`, `:131`, `docs/RULES_SYSTEM_V1_4_2.md:142-164` | Active rule files are RULES4 (`/rules`, `/init --preview`, `/init --rules`), not a new command. Nothing records settled turns after an abort. | P2 settled-turn counter only. Do not add `generate-rule` or a second `/init`. |
| 4. Fork, worktrees, overwrite, undo | Fork copies staged and unstaged diffs plus non-ignored untracked files, size-capped, and discards the new worktree if apply fails. `write_file` and `delete_file` refuse a changed hash. `edit_file` / `patch_file` allow a non-overlapping external edit and classify overlap only after a failed match. `/undo` restores the newest checkpoint, then `git clean -fd`. | `cli/src/worktree.ts:188-230`, `:669`, `cli/src/session.ts:429`, `cli/src/core/concurrency.ts:347-399`, `:425-463`, `:492`, `:252`, `cli/src/checkpoint.ts:1278`, `:1354`, `:1360` | No TUI-exit reaper, so there is also no active-agent protection. A write with no baseline is allowed. Legacy checkpoints leave untracked files, and `git clean -fd` can remove untracked files the turn did not create. Ignored files and out-of-band attachments are not copied by a fork. | P1 no-baseline refusal. P2 exit sweep (after C2) and turn-scoped undo. |
| 5. Startup and doctor | The first turn awaits plugin load and MCP connect. A thrown connect is swallowed and the next turn waits again. Doctor parses MCP config, hooks, and the sandbox profile and does not start servers. | `cli/src/core/run_turn.ts:142`, `cli/src/agent.ts:1282-1313`, `cli/src/mcp.ts:209`, `:220`, `:244`, `:715`, `cli/src/doctor.ts:629`, `:1229-1272`, `:1319`, `cli/src/index.ts:1169`, `cli/src/repl.ts:708` | Headless `-p` / `run` and the first interactive send block on the sum of connect timeouts. Connect failure is silent. Doctor cannot see an offline server. The MCP subcommand is supposed to block; plain run is not. | P0 |
| 6. `stream-json` | NDJSON schemaVersion 1 already emits assistant deltas, tool start/end, injection notices, `notice`, `result`, and `error`. Arguments, outputs, file contents, and the prompt are omitted on purpose. A missing final event is a failure. | `docs/STREAM_JSON.md`, `cli/src/stream_json.ts:32`, `cli/src/index.ts:573-611` | No child id, depth, or `DelegateStatus`. A catchable mid-run failure can end without a final event that says work was partial. | P1 additive events. Do not bump `schemaVersion`. Do not stream arguments or outputs. |

## What is already true and must stay

- `delegationRuntimeLimits` hard-caps `NEXUS_DELEGATION_MAX_DEPTH` at 1 (`delegation_contract.ts:61`). `prepareTransient` refuses when `this.depth >= limits.maxDepth` or the actor is already a subagent (`spine_handlers.ts:1225-1230`). `agent.ts:3166` states that subagents cannot spawn subagents. v1.4.2 does not raise this cap.
- Fan-out is `NEXUS_DELEGATION_MAX_CHILDREN` default 4, range 1–16, and `NEXUS_DELEGATION_MAX_ACTIVE` the same (`delegation_contract.ts:62-63`). The active slot is a process-global counter (`acquireTransientDelegationSlot`, `delegation_contract.ts:69`).
- `spawn_subagent` links the child abort to the parent signal, applies an optional deadline, and returns `success: false` with a `DelegationOutcome` of `INTERRUPTED` (deadline), `CANCELLED` (parent abort), `UNKNOWN_EFFECT` (mutations then stop), or `FAILED` (`spine_handlers.ts:802-826`). The `finally` sets `DelegateResult.outcome` to `deadline`, `cancelled`, `needs_input`, `completed`, or `failed` (`spine_handlers.ts:836-840`).
- The live delegate header prefers that outcome string (`live_view.rs:3716-3730` into `cards.rs:274-285`). `ToolStatus` is still `Failed` when `success` is false. That enum is for non-delegate rows. The delegate header is correct when `outcome` is present.
- Operator steer never drops text without an ack that returns it (`sidecar.ts:559-642`). A refused follow-up returns every later follow-up in order. Duplicate `/compact` and `/compact --llm` share one outcome (`agent.ts:4629`, `sidecar.ts:676`). Cancel and shutdown end waiting compactions with `slash.result` (`sidecar.ts:642`, `:688`, `:722`).
- Committed compaction ids reload with the session (`agent.ts:2849-2852`, sidecar resume audit at `sidecar.ts:1403-1423`). `forkSession` keeps a compaction record only when its inserted block is still in the sliced messages (`session.ts:403-407`).
- `/fork` and `--fork-session` already copy dirty tracked state and non-ignored untracked files. Ignored output stays behind. Over the snapshot cap, the fork throws and does not write the source (`worktree.ts:188-224`).
- `write_file` refuses `CONFLICT_STALE_READ` and `CONFLICT_CONCURRENT_CREATE` / `CONFLICT_CONCURRENT_DELETE` (`concurrency.ts:347-399`). `delete_file` refuses `CONFLICT_STALE_DELETE`. `edit_file` / `patch_file` allow a non-overlapping external edit and, after a failed match, classify `CONFLICT_HUNK_OVERLAP` (`concurrency.ts:492`). That hunk policy stays. Q3 is review-time hunk rejection (`DURABLE_MEMORY_V1_4_2.md:306-312`), not this write guard.
- Doctor already tells the operator what to fix for a bad MCP config (`doctor.ts:1270-1272`), hooks (`doctor.ts:1319-1321`), and a missing sandbox engine (`doctor.ts:646` and `:653`). Those sentences are the remediation vocabulary RH-START reuses. Doctor stays non-connecting.
- `stream-json` readers must ignore unknown fields. New event types do not bump `schemaVersion` (`STREAM_JSON.md` envelope). Tool arguments and outputs stay out of the stream.

## Detailed design

Identifiers are `RH-*`. None of them is a new slash command name that RULES4, DX1, or GOAL already reserved (`/rules`, `/init`, `/memory`, `/goal`, `/compact`, `/context`, `/fork`, `/undo`).

### RH-START · Non-blocking extensibility (P0)

**Problem.** `run_turn.ts:142` awaits `Agent.initExtensibility` (`agent.ts:1282`) before the turn body. That awaits `pluginManager.loadPlugins()` then `mcpManager.loadAndConnect()` (`mcp.ts:715`) in order. Connect uses a 2s abort on the stdio paths (`mcp.ts:209`, `:220`) and a 5s WebSocket timeout (`mcp.ts:244`). The `catch` at `agent.ts:1310-1312` ignores the error and does not set `extensibilityInitialized`, so the next turn waits again. `nexus run -p` and the first TUI send therefore block on offline or slow servers. Invalid JSON is ignored by the loader and reported only by doctor. `index.ts:1169` awaiting connect on the MCP subcommand stays as it is. `repl.ts:708` `probeStartupEndpoint` stays a separate provider warning and is not the MCP wait.

**Behavior.**

1. Session start (TUI first paint, and `nexus run` / `-p` before the first model request) may spend at most 200ms joining extensibility. After that the turn proceeds with whatever has connected. Remaining connects continue in the background.
2. One attempt per process. A failure does not retry on the next turn. A later explicit reload (existing extension reload, or the operator fixing config and restarting) may try again. Do not set `extensibilityInitialized` on failure; do set a terminal `extensibilityDegraded` so the turn does not re-enter the await.
3. The operator-visible notice uses doctor's wording, not a new paraphrase:
   - invalid JSON, command not on PATH, missing command/url, untrusted workspace: the `mcpCheck` problem line plus `Fix the listed configuration entries.` or the existing `nexus trust` sentence (`doctor.ts:1266-1272`).
   - connect timeout or connection refused: `MCP server <name> did not connect (<timeout or error>). Tools from it are unavailable. Servers were inspected from configuration only by doctor; this process tried once.`
4. Headless `stream-json` emits that text as a `notice` (already redacted, ≤500 characters). Text mode prints it on stderr. The TUI shows it as the existing notice line. It must appear before the first `assistant.delta` when the 200ms budget expired with a known failure, or as soon as the background attempt fails if the turn has already started.
5. An offline server must not change tool authorization for servers that did connect. Tools from a failed server are absent, not stubbed.
6. Doctor is unchanged: it still does not start servers (`doctor.ts:1270`). A new runtime finding is not a doctor check. `/doctor` remains the static report.

**Non-goals.** Do not connect MCP during doctor. Do not parallelize connects in a way that raises the per-server timeout. Do not hide a trusted-workspace refusal.

**Edge cases.** Local-model context limits are unrelated; a small context window does not skip the notice. Two TUI sessions are two processes and each has its own attempt. Two sidecars in one process share one `McpClientManager` and one attempt. A server that connects after the first request exposes tools on the next turn only, via the existing `syncExtensionCapabilities` refresh path (`agent.ts:1288-1291`), and emits one notice that it became available.

### RH-BASELINE · Refuse a mutation with no read baseline (P1)

**Problem.** After `resetBaselinesOnResume` (`concurrency.ts:252`, called from `agent.ts:1191` and `:1717`) this process has no hash. `prepareWrite` then allows `edit_file`, `patch_file`, and a whole-file overwrite of an existing file. The stale-hash guards only run when a baseline exists.

**Behavior.** If the target exists and this process has no baseline for it, `edit_file`, `patch_file`, `write_file`, and `delete_file` return `allow: false`, outcome `CONFLICTED`, code `CONFLICT_NO_BASELINE`, and the same "No changes written; re-read" shape as `CONFLICT_STALE_READ` (`concurrency.ts:352`). Creating a path that is absent remains allowed. An explicit `expected_sha256` argument still wins and is checked against the live file, as today.

Non-overlapping external edits stay allowed once a baseline exists (`concurrency.ts` section 6). Overlap after a failed match stays `CONFLICT_HUNK_OVERLAP`. Do not require a clean tree before every hunk. Q3's refuse-on-stale-hunk rule is the review path and is not tightened here.

### RH-STREAM · Additive headless events (P1)

Keep `schemaVersion: 1`. Readers ignore unknown fields (`STREAM_JSON.md`). Do not put tool arguments, tool outputs, file contents, or the prompt in any new event.

| `type` | Fields | When |
|---|---|---|
| `tool.start` | existing fields, plus `profile` and `child_id` when `tool` is `spawn_subagent` | Unchanged otherwise. `profile` is the same subject the TUI already sends. |
| `tool.end` | existing fields, plus `status` when `tool` is `spawn_subagent` | `status` is `DelegateStatus`: `completed`, `failed`, `cancelled`, `deadline`, `needs_input`, `invalid`, `not_started`, `denied` (`delegation_preflight.ts:11`). `success` stays the boolean. `error` stays redacted and ≤500 characters. |
| `error` | existing fields, plus `partial: true` when any `tool.start` in this run has no matching `tool.end` | Still the last event, still seq-contiguous, still redacted. Emitted on a catchable failure. SIGKILL still produces no final line; a missing final event remains a failure. |

`streamObserver` (`stream_json.ts:32`) today drops `delegate`. It must copy `status` from `delegate.outcome` and must not copy `output`. No `subagent.start` type beyond the fields on `tool.start` / `tool.end`: a second event would fork consumers that already key on `tool.*`. Child lifecycle is those two events plus `child_id`.

### RH-STEER · Steer the selected child without killing it (P1, after DX3)

**Depends on** DX3's selected-card focus (`DURABLE_MEMORY_V1_4_2.md:300-304`, plan row DX3). Enter and Escape keep DX3's meaning. This slice does not open the card.

**Stable id.** Allocate `subagentId` before `runSubagent`, not after it returns (`spine_handlers.ts:791` today). Put it on `tool.start` as `child_id` and on `DelegateResult`. The id does not change if the child is cancelled.

**Protocol.** Additive sidecar command, same peer-ignore rule as other unknown commands:

```ts
{ type: "child.steer"; id: string; child_id: string; text: string }
```

Ack is the existing `steer.ack` statuses (`applied`, `queued`, `deferred`, `duplicate`, `rejected`, `held`, `cancelled`) plus the child id. ACP continues to drop `steer.ack` (`acp/mapping.ts:87`). Child steer is not exposed over ACP.

**State machine.**

| Child state | Result |
|---|---|
| No such `child_id`, or it already finished | `rejected`. Text returned. Child untouched. |
| Running, no steer waiting | `queued`. Delivered at the child's next step boundary through the child's `queueSteering` (`agent.ts:2865`). Parent turn is not aborted. |
| Running, a steer is already waiting | `deferred`. One waiting steer per child. A third distinct id is `rejected` with text returned so the queue cannot grow without bound. |
| `needs_input` | `queued`, and the text is the operator answer for that question, not a second prompt. |
| Parent turn already aborted, or deadline already fired | `rejected`. Do not start the child again. |

Text cap is 2,000 characters. Over the cap: `rejected`, nothing queued. Duplicate `id` is `duplicate` and is not applied twice, matching parent steer (`sidecar.ts:559-562`).

**TUI.** With a DX3 card open: `s` focuses a one-line steer field. Enter sends `child.steer`. Escape closes the field and restores the card scroll without sending. The composer draft is left intact (DX3 already requires that). Ctrl-C still cancels the parent turn, which still aborts the child. There is no tasks-pane binding in this slice.

**What this is not.** It is not a mailbox the child reads as a tool. It is not sibling chat. It does not raise `maxDepth`.

### RH-STATUS · Parent-owned child status (P2, after RH-STEER and Q1)

DM4 and the memory contract forbid sibling transcript leaks (`DURABLE_MEMORY_V1_4_2.md` child scope: a restricted child receives only its intersection). v1.4.2 therefore does not add an inter-agent message tool.

The parent may record one status enum per live child: `running`, `needs_input`, `blocked`, `completed`, `cancelled`, `deadline`, `failed`. The TUI tasks list (RH-TREE) and DX3's card may show that enum. A child does not receive another child's prompt, diff, or status text. `blocked` is the parent's summary when `prepareTransient` refused (depth, fan-out, full slot, helper window), not the child's own words.

### RH-TREE · One-level delegate list (P2, after DX3)

Because `maxDepth` is 1, the tasks pane renders the parent session and that session's live children as one indented level. It does not render grandchildren. Rows use `cards::delegate_state` on `DelegateResult.outcome`, not on evidence `status`. Selecting a row is DX3 Enter. There is no separate tree mode.

The recorded-call modal (`live_view.rs:2346-2366`) must pass `record.delegate.outcome` when present. Today `evidence.end` stores only `succeeded` or `failed` (`evidence.ts:114`), and the modal's "Cancellation reason" branch looks for `record.status` of `cancelled` or `deadline`, so a parent cancel is labeled Failed. Persist the outcome on the evidence delegate (sidecar already assigns `record.delegate` at `sidecar.ts:801`) and read that field in the modal. Do not change `record.status` for non-delegate tools.

### RH-QUEUE · Attachments on steer (P1)

`followUps` is `{ id, text }[]` (`sidecar.ts:196`). The steer command is `{ type: "steer"; id; text }` (`protocol.ts:318`). A client that puts only text on the wire cannot drop attachments it never sent. The gap is a client that clears the composer, including attachments, after a steer ack.

**Contract.** Optional `attachment_ids: string[]` on `steer` and on `child.steer`. Each id must already be stored on the session. Unknown id: `rejected`, text returned, attachments not consumed, nothing started. Absent field: today's text-only behavior. Accepted ids move with that steer or follow-up and are not also left in the composer. Cap 8 ids. This does not create a second queue and does not join follow-ups (D-18, `sidecar.ts` `startFollowUp`).

Model-switch failure and send refusal already return the text (`gatedTurn` refused hook). They must return the same `attachment_ids` so the client can restore them. Cancel already returns follow-up text; it must return those ids too.

### RH-FORK · Compaction, fork, and undo stay the primitives (no new command)

There is no `/rewind` in the slash catalog. Do not add one. It would compete with `/fork [n]`, `--fork-session`, `--fork-at`, and `/undo`.

| Operator intent | Command that already exists | Survival rule |
|---|---|---|
| Continue from a message prefix, including dirty files | `/fork` or `--fork-session` | Compaction records whose inserted block is still in the slice (`session.ts:403-407`). Objective is copied only for a whole-transcript fork. |
| Reload this session | resume | `committedCompactions` (`agent.ts:2849-2852`). |
| Put workspace files back | `/undo` | Newest checkpoint only (`checkpoint.ts:1278`). |

`/undo` is not a per-turn inverse. `restore` runs `git clean -fd` (`checkpoint.ts:1354`). A legacy checkpoint with no untracked snapshot says so and leaves those files (`checkpoint.ts:1360`). A later user edit after the checkpoint is inside the restored tree.

**RH-UNDO (P2).** A checkpoint records the turn id and the relative paths that turn created, modified, or deleted, including untracked creates. `/undo` of that checkpoint restores only those paths. It does not `git clean` a path the turn did not create. Legacy checkpoints keep the current message and the current `git clean -fd` behavior. No conversation rewind is attached.

**Fork carryover, stated so it is not re-specified as missing.** Staged binary diff, unstaged binary diff, and `ls-files --others --exclude-standard` are copied (`worktree.ts:207-221`). Ignored files are not. Over `MAX_FORK_SNAPSHOT_BYTES`, the fork fails before creating a lasting checkout. Sessions with no worktree binding fork the transcript in the same workspace (`session.ts` only calls `createSessionForkWorktree` when the source has a binding). Citations that live only in the composer, not in a message, are not part of the transcript and are not copied. That matches RH-QUEUE: unsent composer state is the client's.

### RH-WT · Exit sweep that will not take a live worktree (P2, after C2)

C2 already requires that dirty worktrees remain intact across crash, PID reuse, and disconnect (plan row C2; memory recovery in `DURABLE_MEMORY_V1_4_2.md:322`). This sweep is a different event: a clean TUI or CLI exit.

On exit, consider only worktrees this process created and recorded on a session binding. Remove one only when all of the following hold: no active turn, no follow-up, no non-terminal operation, and a clean worktree (no staged, unstaged, or untracked difference from the branch). Anything else is left in place and named in one notice: `Left worktree <id>: <active turn|queued follow-up|operation <id>|uncommitted changes>.` Never scan or delete another process's worktrees. Never call this from the crash path C2 owns. A failed `discardWorktree` during fork prepare (`worktree.ts:224`) stays the failure path it is and is not this sweep.

### RH-GOAL · Show the pause sentence the runtime already has (P1, after GOAL2 sets the code and GOAL3 draws the rail)

Do not add a pause enum. GOAL2 already names `STALLED_DIFF`, `STALLED_ERROR`, `THRASH`, `CONTEXT_LIMIT`, and the other circuit breakers (`GOAL_REDESIGN_V1_4_2.md:115` and `:130`). The CLI already appends `Paused: ${operation.pauseReason}` when the result text does not contain it (`goal_command.ts:17`). Unit stops already ask a question that includes `STAGNATION_DETECTED` or `VERIFIER_NOT_CONVERGING` and a short evidence tail (`operation_runner_execution.ts:1191-1227`). `agent.ts:5348-5353` already maps those reasons to a next action.

When GOAL2 writes `pauseReason`, that string is the one-liner. The TUI inspector (GOAL3) prints it in the goal rail: `Paused: STALLED_DIFF · <one next choice>`. If the rail is hidden, one notice points at `/goal`, the same way RULES4 points at `/rules` when its rail is hidden. Ordinary resume of an unchanged stall still returns the same pause (GOAL2). A local model that cannot fit mandatory content uses GOAL2 `CONTEXT_LIMIT`, not a second code. RH-START's MCP notice is not a goal pause.

### RH-TURNS · Settled-turn count (P2, after RULES4)

`/context` does not list rule files and does not have a turn count. RULES4 owns `/rules list`, `/rules show`, `/rules explain`, `/rules list --json`, `/init --preview`, and `/init --rules` (`RULES_SYSTEM_V1_4_2.md:142-164`). Do not register `nexus generate-rule` or a second `/init`. `/onboard` remains the separate AGENTS.md writer RULES4 already warns against for overwrite.

Add `settledTurns` to the existing content-free context inventory: the number of user turns that reached a terminal result. Do not count the in-flight turn. Do not count a turn refused or cancelled before admission. An abort after admission counts as settled only when a terminal tool result or an operator cancel was recorded; a kill with no record does not increment. `/fork` of a prefix sets the forked session's count to the settled turns inside that prefix. `/context inspect --json` includes the number. The RULES4 inspector line may append `· turns N` when width allows and must drop it before it pushes receipt or waiver out of a short drawer.

## Edge cases

| Situation | Required behavior |
|---|---|
| Local model, context too small to compact further | C1 and GOAL2 `CONTEXT_LIMIT`. RH does not add a summarizer. The pause line is RH-GOAL. |
| MCP server offline or hung | RH-START: one attempt, 200ms before the turn proceeds, doctor-equivalent notice, no per-turn retry. |
| Invalid MCP JSON | Doctor warns today. Runtime notice uses that sentence. The file stays unloaded. |
| Untrusted workspace MCP | Existing skip plus `nexus trust` sentence. RH-START must not connect those servers in the background. |
| Two TUI processes | Separate delegation counters and separate worktree sweeps. Neither deletes the other's trees. |
| Two sidecars, one process | They share `activeTransientChildren` and one MCP attempt. Documented, not changed. A full slot still returns `Subagent not started: the active delegated-child limit is full.` (`spine_handlers.ts:743`). |
| Child steer during parent cancel | `rejected`. Parent abort still wins. |
| Steer with attachments the session does not have | `rejected`, text and ids returned, composer restored. |
| `/compact` twice | Existing duplicate share. No third queue. |
| `/fork` over the snapshot cap | Existing throw. Source untouched. |
| Exit while a child is in `needs_input` | Worktree kept. Notice names the waiting child. |
| `stream-json` consumer from before this spec | Ignores `profile`, `child_id`, `status`, and `partial`. |
| SIGKILL during a tool call | No final event. Still a failure. `partial` is only for catchable exits. |

## Verification and test plan

Tests are deterministic and use a throwaway `HOME`. No live MCP process is required: stub the connect function. No inference is required for the queue, baseline, and protocol tests.

| ID | Layer | Assert |
|---|---|---|
| RH-START-1 | unit, `agent` + fake MCP | A connect that never resolves does not block `run_turn` past 200ms. The turn's first model call is allowed to start. One `notice` contains `did not connect` and the server name. |
| RH-START-2 | unit | A thrown connect sets degraded, does not set initialized, and the second turn does not call `loadAndConnect` again. |
| RH-START-3 | unit | Untrusted workspace files are not passed to connect. The notice contains `nexus trust`. |
| RH-START-4 | unit, doctor | `mcpCheck` still performs no connect and still ends with `Servers were inspected from configuration only; none was started.` |
| RH-BASE-1 | unit, `prepareWrite` | Existing file, empty baseline map: `edit_file`, `patch_file`, `write_file`, and `delete_file` return `CONFLICT_NO_BASELINE` and do not write. |
| RH-BASE-2 | unit | After `recordRead`, a non-overlapping external edit is still `allow: true` with `interveningExternalEdit`. A failed match still classifies `CONFLICT_HUNK_OVERLAP`. |
| RH-BASE-3 | unit | `resetBaselinesOnResume` then `edit_file` without a new read is `CONFLICT_NO_BASELINE`. |
| RH-STREAM-1 | unit, `streamObserver` | `spawn_subagent` `tool.start` has `child_id` and `profile` and no argument payload. `tool.end` has `status: "cancelled"` and no output body. |
| RH-STREAM-2 | unit | A thrown run after an open `tool.start` emits one final `error` with `partial: true`. Seq has no gap. `schemaVersion` is 1. |
| RH-STREAM-3 | unit | A `tool.end` event's JSON, serialized, does not contain the tool output string. |
| RH-STEER-1 | unit, sidecar | `child.steer` to a running child returns `queued`, the parent abort controller is not aborted, and the child receives the text at its next step boundary. |
| RH-STEER-2 | unit | Unknown `child_id`, finished child, and a third waiting steer return `rejected` with the text. |
| RH-STEER-3 | unit | `subagentId` on `tool.start` equals the id on the later outcome. |
| RH-MODAL-1 | TUI state | Evidence delegate outcome `cancelled` renders `Cancelled with parent turn` in both the live header and the tool modal. Outcome `deadline` renders `Deadline exceeded`. Outcome `needs_input` renders `Awaiting input`. |
| RH-QUEUE-1 | unit | Steer with an unknown `attachment_id` is `rejected` and the text is in the ack. A known id is on the follow-up record after `no_active_turn`. |
| RH-QUEUE-2 | unit | Cancel acks every follow-up with its text and its attachment ids. Pending compaction still gets `/compact was not run:`. |
| RH-QUEUE-3 | unit, existing | A second `/compact` and a second `/compact --llm` do not enqueue a second run. |
| RH-FORK-1 | unit, existing fork tests | A committed compaction whose block remains in the first N messages is on the fork; one whose block was sliced off is not. |
| RH-UNDO-1 | unit | A turn checkpoint's path list is restored and an untracked file outside that list is still present after `/undo`. A legacy checkpoint still reports `legacy untracked files were not captured`. |
| RH-WT-1 | unit | Exit removes a clean worktree this process created with no turn and no operation. It leaves a dirty worktree and a worktree whose session has a follow-up, and the notice names the reason. A worktree id not in this process's bindings is not passed to `discardWorktree`. |
| RH-GOAL-1 | unit, after GOAL2 | A stall pause's CLI row and the inspector line are the same `Paused: <code> · <next choice>` string. Resume without a change returns that same string. |
| RH-TURNS-1 | unit | An admitted-then-cancelled turn increments `settledTurns`. A refusal before admission does not. A prefix fork's count equals the settled turns in the slice. |

TUI state tests feed protocol events into `LiveState` and assert the rendered label. They do not open a terminal. Node 22 and 24 both run the TypeScript tests that touch the turn runner, matching the existing runner split.

## Cross-spec overlaps

| Existing item | Relationship |
|---|---|
| DX3 | Inspection, bounds (128 events or 64 KiB), Enter/Escape, redaction, unsubscribe. RH-STEER and RH-TREE sit on that focus. They do not add a second detail stream. |
| DX2, RULES4 | `/init --preview` and `/init --rules` and `/rules`. RH adds no initializer. |
| GOAL2, GOAL3 | Stall codes and the inspector rail. RH-GOAL only requires the pause sentence to be visible. |
| C1 | Tool-output compaction. Not this spec. |
| C2 | Crash and PID-reuse recovery. RH-WT is clean exit only and must not run on that path. |
| Q1, DM4 | No sibling content. RH-STATUS is an enum on the parent. |
| Q3 | Hunk reject before seal. Independent of `CONFLICT_NO_BASELINE`. |
| `/memory`, `memory_v1` | Unchanged. |
| `[routing.roles]` | Unchanged. |
| `STREAM_JSON.md` | Additive fields only. Update that doc in the same PR as RH-STREAM so the event table matches the code. |

## Recommended implementation order

1. **RH-START** and **RH-BASELINE** first. They do not wait on GOAL, RULES, or DX3, and they touch different files (`agent.ts`, `mcp.ts`, `run_turn.ts` versus `concurrency.ts`).
2. **RH-STREAM** with the stable `child_id`, because RH-STEER's protocol needs that id and the stream change is additive.
3. **RH-MODAL** outcome label in the same change as the id, so cancel and failure stop sharing the Failed modal.
4. **RH-QUEUE** attachment ids on the existing steer ack.
5. After DX3: **RH-STEER**, then **RH-TREE** and **RH-STATUS**.
6. After GOAL2 and GOAL3: **RH-GOAL**.
7. After C2: **RH-WT**. **RH-UNDO** and **RH-TURNS** after RULES4's inspector has a place to show the count.

Do not raise `maxDepth`. Do not add `/rewind`, `generate-rule`, or a sibling message tool.

## Appendix A · Insertion for `docs/v1.4.2/PLAN.md`

Applied on this branch. Do not paste it a second time. Do not rewrite the 15 December base paragraph. The applied row in the "If you are working on…" table is:

```markdown
| Runtime hardening | [Runtime hardening](../RUNTIME_HARDENING_V1_4_2.md), [phases](#runtime-hardening) | RH-START, RH-BASELINE, RH-STREAM, RH-STEER evidence |
```

Add this section after "Integration order" and before "Coordination and review":

```markdown
## Runtime hardening

**RH · Planned · No runtime changes in this specification.** Follow [the audit](../RUNTIME_HARDENING_V1_4_2.md), taken at `415c39d72`. These rows are net-new. They do not replace GOAL1–4, RULES1–4, C1–C3, M1–M3, DX1–DX4, Q1–Q3, or DM1–5.

| ID | Tier and stage | Dependencies | Target files | Acceptance |
|---|---|---|---|---|
| RH-START | P0 · stages 1–2 | None. Do not connect from doctor. | `agent.ts`, `mcp.ts`, `core/run_turn.ts`, `stream_json.ts` | RH-START-1–4. First model request is not blocked past 200ms by MCP connect. One degraded notice, no per-turn retry. Untrusted servers stay unloaded. Doctor still does not start servers. |
| RH-BASELINE | P1 · stages 1–2 | None. Independent of Q3. | `core/concurrency.ts` | RH-BASE-1–3. Existing file and no baseline refuses with `CONFLICT_NO_BASELINE`. Non-overlapping hunks stay allowed after a real read. Resume clears baselines and then refuses until a new read. |
| RH-STREAM | P1 · stages 1–3 | Stable `child_id` from the spawn path. | `stream_json.ts`, `docs/STREAM_JSON.md`, `core/spine_handlers.ts`, `core/tool_pipeline.ts` | RH-STREAM-1–3. `schemaVersion` stays 1. `spawn_subagent` start/end carry `child_id` and `status`. No arguments or outputs. Catchable incomplete runs emit `error.partial`. |
| RH-MODAL | P1 · stages 2–3 | Same outcome string as RH-STREAM. | `evidence.ts`, `sidecar.ts`, `TUI/live_view.rs`, `TUI/cards.rs` | RH-MODAL-1. Modal and live header agree on cancelled, deadline, and needs_input. |
| RH-QUEUE | P1 · stages 2–3 | Existing steer ack. | `protocol.ts`, `sidecar.ts` | RH-QUEUE-1–3. Unknown attachment id returns the text. Cancel returns ids. Duplicate compact still shares one outcome. |
| RH-STEER | P1 · stages 3–4 | DX3 selection. Q1 isolation stays. | `protocol.ts`, `sidecar.ts`, `agent.ts`, `core/spine_handlers.ts`, `TUI/live.rs` | RH-STEER-1–3. `s` sends `child.steer`. Parent abort controller stays unsignaled. Depth cap stays 1. ACP still drops `steer.ack`. |
| RH-GOAL | P1 · stages 3–4 | GOAL2 pause codes and GOAL3 rail. | `goal_command.ts`, `TUI/inspector.rs` | RH-GOAL-1. CLI and inspector show one `Paused:` line. Unchanged resume repeats it. |
| RH-TREE / RH-STATUS | P2 · stages 3–4 | DX3, RH-STEER, Q1. | `TUI/live_view.rs`, `TUI/live_state.rs` | One indented level of children. Status is the parent enum only. No sibling text. |
| RH-TURNS | P2 · stages 3–5 | RULES4 inspector width rules. | `core/context_inventory.ts`, `slash/workspace_commands.ts` | RH-TURNS-1. No new slash command. |
| RH-UNDO | P2 · stages 3–4 | Checkpoint path list. | `checkpoint.ts` | RH-UNDO-1. New checkpoints do not `git clean` paths the turn did not create. Legacy checkpoints keep today's message. |
| RH-WT | P2 · stages 3–4 | C2 recovery must not call this sweep. | `worktree.ts`, `repl.ts` | RH-WT-1. Clean exit removes only this process's clean, idle worktrees and names every one it left. |
```

Record evidence under `docs/evidence/v1.4.2/RH-<id>/<attempt>/`. Failed controls land with the phase that changes the behavior.
