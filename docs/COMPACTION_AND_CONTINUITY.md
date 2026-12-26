# Compaction and task continuity

How Nexus keeps a long task going: automatic continuation, progress judged against workspace state, tracking
that survives compaction, follow-ups and restart, a durable compaction boundary, and context sizing taken from the
provider when it advertises it. Operator reference first, then the developer reference.

Nexus works the same way with or without the homelab-ai gateway. When the gateway is the connection, Nexus reads the
capacity it advertises and counts requests through it. Without it, Nexus uses the operator's configuration or its
labelled defaults. Neither product requires the other.

## Operator reference

### Execution limits are opt-in

`--max-steps` (default 30) is the length of a **segment**. At each segment boundary the turn writes a durable
checkpoint and continues by itself. Agent execution is unlimited by default. Completion, cancellation, repeated failures
without progress and ordinary error or approval handling remain effective. Ctrl+C propagates to active children.

For a permanent opt-in, put only the limits you want in `~/.config/nexus/nexus.toml`. Example values follow.

```toml
[execution]
max_turns = 80
time_limit = 90
max_task_minutes = 180
```

`max_turns` (alias `max_steps`) counts model steps shared by the objective and its in-turn helpers.
For durable operations it also bounds work unit starts, summed across units and resumes.
`/loop` uses it as the outer iteration limit too. `time_limit` is in minutes per active invocation
and sets a cumulative active-time limit for a durable operation. `max_task_minutes` counts recorded
execution across invocations of an objective. A paused or crashed interval adds no offline time.
After a crash the portion since the last checkpoint can be unknown. Missing history stays labeled incomplete.
Omit a setting to leave that dimension unlimited. A checkout cannot supply this operator file.
The CLI takes precedence. Use `--max-turns`, `--time-limit` and `--max-task-minutes`.
For a single goal use `/goal --max-turns 10 --time-limit 60 Fix the parser`.
Per-command, verification and network timeouts, context capacity and delegation depth remain independent.
An explicit detached job `--timeout-minutes` remains an absolute deadline from submission.
Old stored numeric ceilings remain enforceable when their origin cannot be recovered.


The hard override ceilings are 5,000 steps and 4,320 minutes. Invocation time excludes prior runs. A turn ends for one of these reasons:

| Ends when | Reason on the result |
| --- | --- |
| the model calls `task_completed` or gives a final answer | `COMPLETED` (with the verifier's outcome) |
| you cancel (Esc / Ctrl-C) | `INTERRUPTED` |
| no progress for `--stagnation-steps` consecutive steps (default 12) | `STAGNATION_DETECTED` |
| the same action (or a re-read of lines already in context) gives no new information on an unchanged workspace after two recovery notes, and recovery is exhausted | `STAGNATION_DETECTED` |
| the operator's verifier fails `NEXUS_VERIFIER_CONVERGENCE_ATTEMPTS` times (default 3) in `task_completed` with the same failure, an A/B alternation or a rising failing-test count, each on a changed workspace | `VERIFIER_NOT_CONVERGING` (execution `BLOCKED`, attempt history attached) |
| the same tool call with identical arguments returns the same result `NEXUS_REPEATED_CALL_HARD` times (default 5; 10 for commands, 20 for unchanged polls) within the last 64 calls, in a step that changed nothing in the workspace; a note is injected at `NEXUS_REPEATED_CALL_SOFT` (default 3) | `TOOL_CALL_LOOP` (execution `BLOCKED`, the call and history attached) |
| inference fails and provider recovery cannot wait it out | `INFERENCE_FAILED` |
| the model's reply is cut off at the output limit twice in a row (see below) | `INFERENCE_FAILED` (`output_truncated/client`) |
| a compaction (or another record the next action depends on) cannot be written | `PERSISTENCE_FAILED` |
| objective step budget is exhausted, or the invocation time budget is exhausted | `STEP_BUDGET_EXHAUSTED` / `TIME_BUDGET_EXHAUSTED` |
| objective-wide inference request budget is exhausted, including provider retries | `INFERENCE_SUBMISSION_BUDGET_EXHAUSTED` |

The original `--max-total-steps` and `--max-turn-minutes` flags remain available. `--no-continuation` is your explicit choice of a turn that ends at
`--max-steps`.

`NEXUS_MAX_INFERENCE_SUBMISSIONS` sets a provider request ceiling (default unlimited, hard maximum 10,000). It can be set
in a project `.env`, so a project may raise the default up to that hard maximum; on resume, the saved ceiling can only
stay the same or decrease. The ceiling currently counts requests made by the primary turn's provider-recovery loop,
including retries, before dispatch; availability probes do not count. It does **not** yet cap all provider use: context
findings extraction, LLM compaction summaries and their requirement probes, delegated `spawn_subagent` calls, and
durable operation work units do not share this counter. Without durable objective state, the counter is in-memory and
resets on each turn. With durable objective state, the primary-turn count and ceiling persist with the objective.
Older saved objectives report earlier request history as unknown; only requests made after this counter was introduced
are counted exactly. Malformed persisted counters or ceilings stop before a counted inference dispatch.

The model is never told that "steps are running out" unless you set a step limit. The live status line shows
`step N` (and `step N of M` only under a limit you set).

Delegated helpers (`spawn_subagent`) consume the parent objective's total-step budget. A helper stops when it delivers
its report, when it shows no progress, when the shared step budget is exhausted, or when its parent turn is cancelled.
Each model response can request at most 16 tool calls; Nexus rejects a larger batch before executing any of it. This
caps single-response fan-out and works alongside the objective-wide step budget.

### A final answer that leaves edits unchecked

Only `task_completed` runs the verifier. When the model ends a turn that changed the workspace with plain text instead,
and a verifier exists, Nexus asks it once to call `task_completed` if the task is done, or to repeat its message if it is
blocked or needs you. The usual approval, verifier and repair steps then apply. If the model answers with text again, the
turn ends `UNVERIFIED` (`VERIFICATION_NOT_RUN`). Nexus does not ask when the model already called `task_completed` in the
turn, when an acceptance requirement is blocked, or in a delegated helper, a dry run or a read-only session.

### A reply cut off at the output limit

One reply can hold at most the output allowance (`max_tokens`: the provider's advertised `max_completion_tokens`,
8192 on the homelab-ai gateway). A reply that reaches it ends with `finish_reason=length`, usually because the model
tried to write a whole large file in one `write_file` call. Nexus never runs anything from such a reply and never
accepts it as a final answer. The first time this happens, the step is spent with no progress, and the model is told:

- which call was cut off, with its target path when the cut-off text already holds it;
- the size of the limit;
- that nothing ran;
- to write the content in parts (`write_file` with a first part, then `edit_file`).

The turn then continues. A second cut-off reply in a row ends the turn as `INFERENCE_FAILED`
(`output_truncated/client`), so a model that keeps producing the same oversized reply cannot loop. It also ends the
turn when an operator step limit leaves no step for the retry. The tracking record logs each case as an `output_truncated` intervention. Delegated
helpers recover the same way. The `write_file` tool description also tells the model to write long files in parts.

### What counts as progress

A step makes progress when any of these is true:

- the workspace reaches a state not seen before on this objective (by content, not file timestamps);
- an observing action (reading files, running a command) returns something not seen before on the current state;
- the acceptance requirements change to a state not seen before (`update_requirements` with evidence);
- your steering or a follow-up message is applied.

These do **not** count as progress:

- editing the plan;
- re-formatting the same tool arguments, or a new tool-call id;
- writing a file with the content it already has;
- returning the workspace to an earlier state;
- a command whose output differs only in timestamps, durations, request ids or temporary paths.

### Repetition and polling

Nexus compares three things before calling an action repeated: the action (tool and canonical arguments), its outcome
(normalized; for `run_command` the exit code decides success), and the workspace state it ran on. That state covers:

- file content (HEAD plus every changed and untracked file);
- the git index;
- the content of ignored dependency and environment inputs (`node_modules/.package-lock.json`, `.venv/pyvenv.cfg`,
  `target/.rustc_info.json`, `.env`, …);
- `PATH`.

How Nexus responds:

- **The same action and result on an unchanged state** is a demonstrated loop on its third occurrence. So is obtaining
  the same lines of a file a third time through any read interface (`read_file`, `batch_read`, `cat F`,
  `head [-n N|-N] F`, `sed -n 'A,Bp' F`, optionally after `cd DIR &&` with DIR inside the workspace), while the earlier output is still in the
  conversation: coverage is judged by the lines a read actually returned, not by its arguments. A narrower re-read of
  lines already in context is not progress, but different slices of a file already read are not a loop.
- **Recovery escalates instead of repeating advice.** The first loop gets an advisory note. The note that reaches
  the recovery limit (two by default) is a `RECOVERY_REQUIRED` context: the objective, the evidence already acquired
  (files and line ranges with content fingerprints), the repeated observations, the workspace state, the last
  recorded progress, the open requirements, and what is disallowed and permitted. If the specific open question is not
  recorded, the context says so and asks the agent to state it; it is never inferred. From then on recovery is
  *constrained*: an observation that would only return what the conversation already holds is refused before it
  runs, with a message naming where that output already is. Refusals are bounded (two by default); one more
  equivalent attempt stops the turn with `recovery exhausted`. Refusals are never progress, so the stagnation
  threshold keeps counting. Evidence-backed progress (a new workspace state, new information, an acceptance-ledger
  change, operator input) ends constrained recovery; a later loop on the same objective is constrained at once.
  Several looping calls in one batch are one escalation: the model always gets an inference to answer each note.
- **What is never refused**: anything but the reads above (`file_info`, `list_dir`, searches and LSP depend on more
  than the workspace state; their repeats still count as loops), mutations, commands and tests (`run_command` other than the read forms above,
  `run_tests`), completion attempts, Nexus's memory reads (`read_findings`, `read_objective`, `read_archive`), any read
  whose earlier output compaction removed, and anything on an unknown workspace state. Shell forms outside the list
  above (pipes, globs, variables, several files, `tail`, `awk`, …) are not classified and run normally. Each one is
  a distinct action, so its first run counts as new information and ends a recovery episode; its exact repeats are
  polls (spaced by backoff), so these forms are bounded by the stagnation threshold, not by refusal.
- **The same command after a real change** (an edit, a staged change, reinstalled dependencies with different
  content) is a legitimate retry. It starts a new count.
- **Polling**: an external command (`run_command`, network tools) returning the same result on an unchanged workspace
  is a poll, not a loop. Nexus waits before re-running it (1 s, 2 s, 4 s … capped at 30 s). The wait gives external
  state time to change, and stops a tight loop from burning inference. Polls make no progress, so a poll that never
  changes ends the turn through the stagnation threshold.
- **Transient failures** (connection refused, timeouts, HTTP 429/502/503/504, …) get the same backoff. They are not
  treated as deterministic loops.
- **Re-reading something compaction removed** is re-acquisition, not repetition. If the same output has to be
  re-read twice after compaction removed it, Nexus records *context thrash*: the window does not hold the working set.
  It asks the model to keep the facts it needs in its own messages.
- **Unknown state**: if the workspace state cannot be established (for example, too costly on a huge non-git tree),
  Nexus says so on the result (`continuation.stateUncertainty`) and never claims an action was repeated on an
  unchanged workspace.

The stagnation threshold (12) counts consecutive steps without progress. Any progressing step resets it, so it does
not limit how long a task can run. The repetition threshold (3) means "seen twice is a re-check, three times is a
loop".

### Tracking that survives compaction, follow-ups and restart

Each objective carries its execution tracking inside the objective ledger:

- cumulative steps;
- progress events;
- repeated actions with their evidence;
- failed approaches;
- recovery notes and backoff waits;
- compactions.

Compaction rewrites the conversation, never the ledger. `/resume` and task recovery restore the ledger with the
session, including the recovery stage, notes and refusals used: neither compaction nor resume lifts constrained
recovery. While constrained, the pinned ledger carries the `RECOVERY_REQUIRED` context on every request. The model sees demonstrated loops and recent failed approaches in the pinned ledger, so they are not
repeated after a compaction or a restart.

When a follow-up is the same objective:

- **Listed requirements** (two or more numbered items, unfinished): every follow-up continues the objective.
- **Single request, unfinished**: "continue", "keep going", "resume", "try again" and similar continue it.
- **Any other new request**: starts a new objective, with new tracking.
- **`/requirements clear` and `/clear`**: start over explicitly.

Your original wording and constraints stay pinned verbatim whatever compaction does.

### Compaction

Automatic compaction runs when a request would not fit, or proactively at 80% pressure. If two pressure compactions
in a row each free less than 5% of the window (or find nothing to remove), Nexus stops compacting on pressure alone
and waits until a request would not fit. This *compaction thrash* is recorded separately from task repetition.

`/compact --llm` asks the model for an "Executive Summary" that is added to the deterministic summary. Before it is
used, a second bounded call checks it against the pinned gating requirements: one small request (the requirements, each
clipped to 400 characters and at most 40 of them, and the summary clipped to 6,000 characters; no history and no
tools; 30 seconds) asks which requirements the summary does not carry, and treats the summary as data, not
instructions. A summary the check says dropped a requirement, and one the check could not verify (no answer, an
unreadable answer, or a failed call), is not used: the deterministic summary is, and the reply says which and why. With no
gating requirements, no check is made. This is a second opinion from a model, not proof: the guarantee that no gating
requirement leaves the request is the post-compaction check on the pinned ledger, which never asks a model. The plain
`/compact` writes no model summary and makes no check.

`/compact` and `/compact --llm`:

- **No turn running**: runs at once.
- **During work (TUI)**: queued and acknowledged at once. It runs only when nothing is in flight: after the current
  inference and its whole tool batch, approvals included, have settled, and before the next inference or tool
  dispatch. If the turn ends first, it runs at the end of the turn.
- **Duplicates**: a second identical request shares the first one's outcome. At most one request of each kind waits.
- **Cancellation and shutdown**: end waiting requests with that outcome.
- **Every request** gets a final result for its id.

Every compaction, automatic or manual, is committed in a fixed order before anything else happens:

1. the original messages are appended to the archive (`<session>.history.jsonl`, fsync), tagged with the compaction id;
2. the conversation switches to the compacted form;
3. the task state is written, then the session record. Each names the compactions it commits, and each is synced to
   disk.

If the archive cannot be written, nothing is compacted and the outcome says so. If a record cannot be written, the
compaction is applied but reported **not durable**, naming which write failed:

- an automatic compaction stops the turn with `PERSISTENCE_FAILED`, before any further inference or tool call;
- a manual one reports failure.

Mid-turn progress saves that fail are shown once and listed on the turn's result (`persistence.failures`).

After a crash at any point of a compaction, `/resume` is consistent:

- **Died before the records were written**: the resumed conversation still holds the originals, and the archive lines
  of the interrupted compaction are set aside and reported.
- **Died mid-append**: a torn archive line is counted as unreadable and not used.
- **Records disagree** (the task state names a compaction the session does not): each record is consistent with the
  archive by itself.

**The compaction record and resume checks.** The first archive line of each compaction also carries a record: the
content-addressed id of every message it covered (16 hex characters of the message's SHA-256, in order, listed up to
4,096 per compaction), one digest over those messages, where its summary block was inserted and what it was, the
trigger and the token counts before and after. It is an extra key on the line, so builds that predate it read the same
archive unchanged; a compaction archived without one is simply not auditable. On resume Nexus checks each committed
compaction's archived messages against its record:

- **A mismatch** (an altered, missing or extra archived message) is reported with the compaction id, what differs and
  the covered ids; that compaction's archived messages are not served to `read_archive`. The saved conversation is used
  as it is.
- **The compaction's own output is gone** from the saved conversation (the summary block it inserted is missing or
  altered), and every committed compaction verifies, and no archive line is unreadable or missing: Nexus resumes from the
  **full transcript**, rebuilt from the verified archive (the first system message, the originals in archive order, then
  what followed the last compaction), and says how many compactions were undone. The undone compactions are no longer
  counted as committed, so a later compaction does not archive the same messages twice. If any of those conditions
  does not hold, nothing is undone.

Compaction never replays an action. It only rewrites context, and only at a boundary where every tool call has its
recorded result. A call whose result was never recorded keeps the existing "outcome unknown" note.

### Work unit compaction and durability

Work units executed in durable workflows (`/team`, `nexus operation`) have `durable: true` and participate in the same durable compaction contract as depth-0 interactive turns:

1. **Archive append**: Replaced messages are appended to `<task-id>.history.jsonl` (with durable sync/fsync) tagged with the compaction id before switching context.
2. **Context switch & task record**: The in-memory conversation switches to the compacted form and the durable task record (`<task-id>.json`) is synced to disk, recording the committed compaction id. Work units operate without a session record, so durability commits directly through archive → task state.
3. **Failure handling**: If the archive cannot be written, compaction is aborted and stops the turn with `PERSISTENCE_FAILED`.
4. **Resume & recovery**: On resume, `readArchiveLines` reads the committed originals from `<task-id>.history.jsonl`. For legacy alpha.2 work unit records that name compactions without archive lines, recovery reports a clear notice: "this unit was compacted by an earlier version; originals before <id> are not recoverable".
5. **In-turn subagents**: In contrast, nested subagents spawned during a turn (`durable: false`) maintain compaction in memory only, write no archive lines and leave no durable task files.

### Context sizing and token accounting

At each step Nexus resolves the context window and the output allowance, and labels where each came from:

| Source | Meaning |
| --- | --- |
| `advertised` | the connection's `/models` entry (homelab-ai gateway: `context_length`, `max_completion_tokens`, `limits_version`, serving workers; vLLM: `max_model_len`) |
| `operator` | your `--context-limit` (kept when below advertised capacity) |
| `operator_capped_by_advertised` | your setting was above the advertised capacity, which applies |
| `client_default` | nothing advertised and nothing set: 65,536 tokens and an 8,192-token allowance (or a quarter of the window) |

Capabilities are re-read when:

- the model or endpoint changes;
- the provider rejects a request for capacity;
- the gateway reports a different capacity or worker on an admitted request;
- five minutes have passed.

A changed limit is announced as a notice. If the catalog cannot be read for a while, the last valid advertisement for
the same connection is kept, and the failure is labelled.

Each request's prompt is counted in one of these ways (logs `[token_count]`, `/status`, and `tokenAccounting` on
every turn result):

| Count source | Meaning |
| --- | --- |
| `exact_admitted` | the gateway's own count of the request it admitted (`X-AIHost-Prompt-Tokens`, source `exact`), after the fact |
| `exact_sampled_worker` | `/v1/tokenize` counted the exact outbound request (messages, tools, `tool_choice`, settings) on one worker of the alias; see the limitation below |
| `gateway_conservative` | the gateway could not tokenize and returned its conservative estimate |
| `client_estimate` | Nexus's own estimate: no counting capability, or it is unavailable (the reason is given) |

Request counting is used only when the connection advertises it (the homelab-ai gateway). It has these properties:

- **What it counts**: the same request body inference sends, after the same disclosure checks, egress quarantine and
  sanitization.
- **Where it goes**: only the active endpoint, with the connection's own credential. Never a fallback endpoint or
  another provider.
- **Calibration**: when the measured count does not fit, Nexus compacts further, using estimates calibrated to the
  measurement, before sending.
- **When it fails**: if counting fails (`unavailable`, `malformed`, `denied`), the request proceeds on the labelled
  estimate, and counting is retried after a minute. A connection that does not support counting is simply standalone.

`--strict-token-count` (or `NEXUS_STRICT_TOKEN_COUNT=1`) is an explicit opt-in that refuses a request no worker
counted. The result is `TURN BLOCKED - REQUEST NOT MEASURED`. It is off by default; normal standalone operation never
depends on counting.

The output allowance (sent as `max_tokens` to local endpoints) and the **tool-output headroom** are what admission
keeps free next to the prompt. The headroom is `min(4096, window/8)` unless `toolResponseReserveTokens` is
configured. It is a scheduling policy for the next tool results, not a measured or physical limit.

**Limitation (homelab-ai contract as of fb1a2cd):** `/v1/tokenize` picks the first unblocked worker of the alias. It
does not apply routing (`X-Task-Class`, affinity, load, fallback) or the reasoning policy, which rewrites
`chat_template_kwargs` before inference counts and admits. A pre-dispatch count is therefore exact for the sampled
worker and template inputs, not proven for the request inference admits. Nexus labels it `exact_sampled_worker`, and
after inference compares it with the gateway's admitted count and worker (`workerDiffers` on the result). See
`docs/reviews/2026-10-13-homelab-ai-gateway-capability-handoff.md`.

### What to look at

- `/status`:
  - `context`: window and output allowance, with sources;
  - `provider`: discovery, `limits_version`, request counting;
  - `last req`: count, source, worker, client estimate, admitted count;
  - `progress`: steps on the objective, steps since progress, compactions.
- The turn result (`/receipt`, `--json`):
  - `continuation`: segments, cumulative steps, demonstrated loops, state uncertainty;
  - `tokenAccounting`;
  - `persistence` (only when a write failed).
- Logs (the `logs` of a `--json` result, or any run with `NEXUS_DEBUG=1`; plain-text output omits them otherwise): `[provider_capabilities]`, `[context_admission]`, `[token_count]`,
  `[context_findings]`.

## Developer reference

| Concern | Where |
| --- | --- |
| Identities, progress, repetition, polling, thrash, bounded persisted record | `cli/src/core/execution_tracking.ts` |
| Tracking in the ledger; continuation prompts; pinned evidence | `cli/src/core/objective.ts` (`trackingOf`, `isContinuationPrompt`, `renderPinnedLedger`) |
| Turn loop: state identity per step, backoff, recovery notes, stops | `cli/src/agent.ts` `runTurn`, `workspaceStateIdentity`, `runSubagent` |
| Compaction commit, queue, outcomes, restore | `cli/src/agent.ts` `commitCompaction`, `compactNow`, `requestCompaction`, `drainCompactionQueue`, `restoreConversation` |
| Durable files and archive reading | `cli/src/core/durable_file.ts` (`writeFileDurably`, `withDurableSync`, `appendLinesDurably`, `readArchiveLines`) |
| Host wiring (archive sink, session as part of the commit, `/compact` queue) | `cli/src/sidecar.ts`, `cli/src/repl.ts`, `cli/src/core/app.ts` |
| Capability parsing, limit resolution, count sources, admission headers | `cli/src/core/provider_capabilities.ts` |
| Discovery, request counting, shared outbound body | `cli/src/client.ts` (`discoverAdvertisement`, `countRequestTokens`, `outboundChatBody`) |
| Sizing in admission, measurement, calibration | `cli/src/agent.ts` `refreshCapabilities`, `measureAdmission`, `noteAdmission`, `scaledBudget` |

### Bounded storage

The tracking record is bounded:

- 256 repetition records. When over the bound, the oldest record seen only once is evicted first; records showing
  recurrence are kept.
- Seen-sets of 16-hex digests, 4,096 entries each, oldest out first. The number evicted is kept in `evicted`.
- Event lists of 64 to 128 entries.

A loop must recur on the same action, outcome and state, so it shows up as a repetition record with a count. An
evicted single-count record that recurs is still recognized through the seen-set, and its count restarts at 2. That is
why eviction does not hide a demonstrated loop. Only an objective with more than 4,096 distinct observations between
two occurrences of a loop could lose the first one; the stagnation threshold still bounds that case.

### Costs

- **State identity**: about 50 ms per call on a small repository, about 140 ms on this one. It is computed once per
  step and again only after a call that may have changed the workspace. A computation over 1.5 s disables it for the
  rest of the turn (reported as uncertainty).
- **fsync**: about 50 ms per synced write on the development host. It is paid at compaction commits, segment
  checkpoints and turn ends, not on every mid-turn progress save. Those saves stay atomic (temp file and rename), so
  they survive process death but not power loss.

### Tests

| Area | Test file |
| --- | --- |
| tracking unit tests | `cli/test/execution_tracking.test.ts` |
| capability parsing and limit resolution | `cli/test/provider_capabilities.test.ts` |
| agent-level behaviour against scripted gateways, including real process death at the commit boundary (`test/helpers/compaction_crash_child.ts`) | `cli/test/compaction_continuity.test.ts` |
| the TUI's protocol path for `/compact` | `cli/test/sidecar_compact_queue.test.ts` |

Scripted gateways establish behaviour under their fixtures, not local-model task quality.
