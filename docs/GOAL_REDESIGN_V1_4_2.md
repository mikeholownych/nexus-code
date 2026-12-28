# Nexus Code v1.4.2 — durable, verifiable /goal

**Proposed design · Planning only · release/v1.4.2 · Source audit at `bef36b3cb31a8d0f1bcae845be040c5a78996971`**

[Release specification](v1.4.2/SPEC.md) · [Four-phase plan](v1.4.2/PLAN.md#goal-redesign) · [Qualification](v1.4.2/ACCEPTANCE.md#goal-qualification)

A developer can specify what must run, how much work Nexus may spend and exactly what success means. A failed check produces actionable evidence before another model call. Restart preserves that contract. Completion requires proof for the actual deliverable. This document proposes behavior, defaults and types. No implementation, test execution or compatibility sign-off is implied.

## 1. Read-only audit

References are relative to the repository at the audited SHA. This is source inspection. The [December audit](v1.4.2/DEFECT_REMEDIATION_PLAN.md#batch-72-respect-goal-lifecycle-during-operation-resume) contains earlier reproductions that must be rechecked on the implementation base.

| Area | Existing code and behavior | Design consequence |
|---|---|---|
| Command entry | `cli/src/slash/catalog.ts:145`, `cli/src/repl.ts:120–123,1890–1902`, `cli/src/slash/extension_commands.ts:264–270,340`, `cli/src/sidecar.ts:1165–1203`. Both routes use `executeGoalCommand` and buffer up to 200 operation messages. | Preserve read-only routing and Ctrl-C. Final `slash.result` text alone cannot drive a live inspector. |
| Grammar | `cli/src/goal_command.ts:11–41,52–105` defines usage, rendering, subcommands and `GoalCommandResult`. `parseBatchWords` in `cli/src/batch.ts:50` handles command words. A leading unknown option is rejected. Other text becomes the objective. | Add a lossless option prefix for starts only. Never reinterpret command-like text later in a prompt. |
| Scheduling | `cli/src/goal.ts:169–179,234–287` builds `GoalOrchestrator`, limits child maxSteps to 15 or less, stamps the driver, saves a ledger and calls `driveOperation`. `cli/src/team.ts:33–63,127–141` defines research → design → implement → verify, plus independent review. Goal overrides review to depend on verify. | Keep the operation scheduler. A unit, an agent step and a goal iteration have different meanings. `LoopOrchestrator` in `cli/src/loop.ts:190` is a separate command. |
| Execution and evidence | `cli/src/core/operation_runner.ts:227–267,2482`, `core/operation_runner_execution.ts:256,482,693,766–807` under cli/src, and `cli/src/core/operation.ts:794–804`. `AgentWorkUnitExecutor` runs child turns, extracts a `UnitVerificationReceipt` and returns a unit result. | A tester can itself spend inference. A condensed result does not preserve both byte streams or constitute an authenticated gate. |
| Completion | `cli/src/goal.ts:40–78,90–149,201–230` requires a matching ledger, independent model and ACCEPT prefix, completed tester with PASSED, tests run and definitionBound not false, then `requirementDone`. The predicate omits filtered and deliverable binding checks. `cli/src/core/objective.ts:63–73` accepts ordinary implemented items. | Preserve independent mandatory review and make evidence coverage explicit. Separate scheduler completion, acceptance and current gate. Reading status can currently fold and persist child progress. |
| Command capture | `core/src/runner.rs:132–149,739–773` exposes `RunCommandResult` with nullable exit, separate bounded stdout/stderr, duration, timeout and cancellation. The pipe reader currently ends on EOF or error. `cli/src/tester.ts:816–839` derives a summary from raw output. `cli/src/goal.ts:428–441` renders condensed unit evidence. | Compute per-stream counts and digests before truncation on the non-PTY path. Distinguish EOF, read error and drain timeout at the producer. Propagate them through the bridge. Never hash a display excerpt as the whole stream. |
| Existing controls | `cli/src/core/operation.ts:209–210,269–314,744–758`, `core/operation_runner.ts:310–397,597,733–736,1117–1198,1254–1323`, `core/operation_usage.ts:10–17,79` under cli/src. The engine already accounts for active time, reservations, aggregate tokens and submissions. `goal_command.ts:61` sets a 60 s in-process wait. | Reuse these counters. That wait is not an end-to-end goal deadline. Child segment limits do not bound all candidate iterations. |
| Stalls and context | `cli/src/core/scheduler.ts:31–45,518–556,698–716` records consecutive unit failures by failing tests, check/exit or reason. The baseline threshold was three. The new default is two. `cli/src/core/operation_runner_execution.ts:253–256,387,615–634` restores child history. `cli/src/agent.ts:402–409,3860,4537–4576` handles generic compaction and archives. | The scheduler lacks a goal-wide comparison of tested content and progress. Restoring history can reintroduce obsolete diagnostics. Generic model-based compaction costs inference. |
| Storage and resume | `cli/src/core/operation.ts:700`, `core/operation_schema.ts:63` (version 25), `core/operation_runner_persistence.ts:118–163,276,385,463–465`, `core/state.ts:169,403` under cli/src. `OperationStore` locks and persists `DurableOperationState` in `DurableTaskState`. `cli/src/session.ts:46–52,107,235` and `cli/src/sidecar.ts:1385–1437` handle conversation identity. | `/goal resume` loads an operation. `--resume` selects a session in the interactive CLI (`cli/src/index.ts:429,512`). No equivalent interactive `--continue` was found. An explicit durable link is needed. |
| Conflicting restart paths | `cli/src/goal.ts:185–199,268–343` rejects cancelled resume. `cli/src/operation_cli.ts:607–625` can set CANCELLED back to RUNNING and clear PAUSED. Its status route starts at line 713. | Dispatch goal records through one lifecycle policy on every entry. A status read cannot authorize work. |
| Oracle and gate | `cli/src/core/spine_handlers.ts:355–380,581–610` invokes hooks, captures state, runs `runTestSuiteWithExecutor` (`cli/src/tester.ts:816`) via the bridge and checks eligibility. `cli/src/worktrunk/verification.ts:32–39,254–331,345–413` signs and checks a registry record. | A generic PASSED result or transcript cannot replace the current worktree proof. The registry signer excludes the main checkout. |
| Ratatui | `core/src/bin/nexus_tui/protocol.rs:291–292,450–451`, `live_state.rs:738,1306,1753`, `live_view.rs:48,163,542`, `inspector.rs:13–15,31–65,104–136,252–285` in that directory. `LiveState` feeds `LivePresentation`. `InspectorData` has plan, files, gate, waiver and receipt fields. `InspectorState` controls visibility and selection. | No structured active goal snapshot. Keep 34-column width, automatic visibility from 120 columns, file focus and the existing gate/waiver section. |

Preserve the single-store model in [PA-3](v1.3.0/PA3_GOAL_LIFECYCLE.md) and objective identity in [PA-4](v1.3.0/PA4_GOAL_LEDGER_PROPAGATION.md). Reconcile DR139–142 before enabling the new terminal verdict. D280 covers reconstructed tests, D281–282 lifecycle, D283–285 evidence and acceptance, D286 scope preservation. Do not renumber these items or count this design as remediation.

## 2. Operator contract

```text
/goal --verify "npm test" --verify "npm run build" --max-turns 6 --max-tokens 120000 --timeout 30m -- Fix parser failures and preserve documented API behavior
/goal --verify "cargo test --locked" --check-timeout 3m -- Fix the regression
/goal -- status should report the actual worker
/goal status [id] | list | show <id> | evidence [id]
/goal pause [id] | resume [id] | cancel [id]
```

Keep bare objectives, all existing requirements forms and their authorization rules. Parse leading flags before consuming objective text. A standalone `--` ends option and subcommand recognition. Preserve the remaining text including quotes, case and newlines, subject to current trim and 24,000-character limit. Neither parser nor planner runs shell expansion. Decode the quoted option value exactly once. Reject missing or empty commands, NULs, unmatched quoting, unknown leading flags, duplicate singleton options, surplus subcommand operands, malformed durations, unsafe integers and overflow before creating a task. Read-only contexts allow inspection only. Do not overload existing noninteractive task resume options.

| Input | Proposed default and validation | Meaning |
|---|---|---|
| `--verify "<command>"` | Ordered, repeatable, 1–16 checks of at most 4096 UTF-8 bytes each when specified | Replace optional project defaults. Always retain mandatory operator and policy checks. |
| `--max-turns N` | Unlimited, optional decimal 1–5000 | Maximum reserved candidate attempts, including resumed attempts exactly once. |
| `--max-tokens N` | Unlimited, optional positive decimal bounded by `MAX_TOTAL_TOKENS` in cli/src/core/operation_schema.ts:1145 | Total input and output across every contributing model call. |
| `--timeout D` | Unlimited, optional positive integer with s, m or h, at most 72h | Cumulative active execution. Exclude suspension, stopped processes and time before reattachment. |
| `--check-timeout D` | 5m, same units, at most 1h | Per-command ceiling, clipped to remaining goal time and stricter verifier policy. |

The proposed user-owned project profile is keyed by canonical repository/worktree identity and holds a versioned `goal` object. Example:

```json
{"goal":{"verify":["npm test"],"checkTimeout":"3m"}}
```

For execution ceilings use explicit flags then operator TOML. For check selection use flags then approved profiles. Preserve the token ceiling from `NEXUS_OPERATION_MAX_TOTAL_TOKENS` (cli/src/config.ts:683). A generic budget edit must not remove a goal-specific cap. Retain `HarnessConfig.authoritativeVerifierCommand` (`cli/src/types.ts:134`, `cli/src/config.ts:584,647`) and mandatory hard requirement verifiers. Show resolved commands, source, working directory, authority and caps before first launch. Never silently promote repository text, model output or a discovered command to trusted policy. Bind approval to the command, runner, environment policy, cwd and material inputs. Changed definitions invalidate reuse and require explicit reapproval. Keep protected executable definitions separate from redacted display strings. Refuse secrets embedded in command arguments and support approved environment references. Missing required authority or no eligible deterministic oracle yields BLOCKED before inference.

## 3. G1 — state machine and hybrid verification

Add one versioned goal record to the existing operation. Keep public `GoalStatus` values. Proposed internal phases are ADMIT, PLAN, IMPLEMENT, CHECK, EVALUATE, SEAL and SETTLED. A phase is a checkpoint within an operation. `WAITING` still describes resource delay, `PAUSED` needs an operator decision, `BLOCKED` needs a prerequisite or correction. `CANCELLED` is terminal. Every driver uses the same transition reducer under the operation lock.

1. **Admit.** Freeze the objective hash, ordered checks, effective bounds, trusted definitions, requirement IDs, evidence class for each requirement and independence policy. Reject a missing or ambiguous binding. Research and design may refine subrequirements, never weaken the operator's checks or scope. Refresh the ledger version before every dispatch.
2. **Implement.** Reserve a turn durably before dispatching the first candidate-producing agent invocation. A turn spans one implementation attempt and its end-of-turn checks. Internal tool calls, segment continuations, waiting and recovery of the same attempt consume no additional turn. Every model request still incurs its own token and submission budget. Reconcile the child result before scheduling another candidate. A failed or interrupted child cannot declare success.
3. **Check.** On every settled candidate-producing turn, before another edit or completion, run the frozen deterministic plan on the actual deliverable. Replace the goal graph's default model tester with a deterministic executor for the verify unit. Preserve any separate mandatory test-authoring work before freezing the candidate. Do not change ordinary /team graphs. Run prerequisites and checks serially, stop at the first required failure and mark later checks NOT_RUN. Never ask an evaluator to explain a failing command. Persist the failure, run G2 and retry only when authorized and within budget. On retry retain immutable attempt evidence, invalidate dependent verify/review results, and return the implement unit to the existing scheduler through a recorded retry decision. Never restart the entire team or silently retry an unresolved side effect.
4. **Evaluate.** After every required deterministic check qualifies for this candidate, subtract criteria already proved from the accepted ledger. If the residual set is empty and no independent review obligation remains, record NOT_REQUIRED and make zero evaluator calls. Treat policy-mandated independent review as an explicit residual criterion at admission. Existing goals retain their mandatory independent review. A machine-only policy for new goals requires explicit product approval. Never infer that silence waives review.
5. **Seal.** Require complete evidence, valid scope, no pending decision, consistent candidate, unexpired time and settled accounting. Commit proof using G3. Only then project COMPLETE. All callers present `schedulerStatus` separately from `goalStatus`. A completed graph with failed acceptance is BLOCKED even from generic operation commands.

### Check execution and evidence

Adapt `OperationVerificationCheck` and its definition digest (`cli/src/core/operation_verification.ts:11–22,33,79`) and `verificationMaterialDigest` (`cli/src/core/operation_verification_material.ts:54`). Use existing verifier hooks, approval, sandbox, environment filtering, cancellation and descendant cleanup. Normalize cwd under the selected worktree. Never invoke an unrestricted fallback shell. Record actual runner output before projection to `UnitVerificationReceipt`. A runner which merges streams must gain separate capture or report evidence unavailable. Do not fabricate stderr or translate an unknown exit to zero.

| Persisted group | Required fields |
|---|---|
| Identity | schema, goal ID, session ID, attempt ID, turn, ordinal, check ID, requirement IDs, plan digest, command definition digest, sanitized display, cwd, executor and policy digest |
| Candidate | repository/worktree ID, branch, HEAD, tree and material hashes before and after, candidate ID, scope revision |
| Process | intent ID, start/end UTC, monotonic duration, exitCode (integer or null), signal, timeout, cancellation, spawn error, enforcement and cleanup outcome |
| Streams | independent stdout and stderr byte counts, SHA-256 over original bytes, redacted UTF-8 head/tail excerpt, truncation and decoding flags, protected evidence references |
| Verdict | status, failure kind, executed/passed/failed/skipped counts when meaningful, filtering, definition and deliverable binding, diagnostic signature |

Drain both pipes concurrently. Keep at most 8 KiB head and 8 KiB tail per stream after redaction, with explicit byte gaps. Bound private evidence storage separately and retain evidence needed by active receipts. Treat output as untrusted data. Complete hashing and accounting before verdict. Distinguish missing, empty, truncated and incomplete output. Never accept truncated report parsing as proof.

Exit 0 is necessary. Require actual execution, unchanged definitions and deliverable, approved scope and applicable evidence. Test commands require positive executed counts, complete selected coverage and no disallowed filtering. A build or lint command may discharge its declared non-test predicate but cannot impersonate a test or satisfy a mandatory test obligation. No-op commands cannot mint proof. Missing execution, timeout, cancellation, signal, unknown exit, stale tree, policy refusal or absent evidence always prevent evaluation and sealing. A setup error blocks. A reproducible product failure can enter the next repair turn.

### Subjective review and closure

Send a fresh, read-only independent reviewer only the unresolved IDs with rubrics, frozen candidate diff, relevant files, deterministic digest and bounded evidence. Require distinct implementer/reviewer identities and current independence checks. Require exact candidate and scope digests plus one structured PASS, FAIL or INSUFFICIENT decision per requested ID with evidence references. Reject missing, duplicate, extra or stale IDs and unsupported claims. Do not parse prose prefixes as proof. FAIL with actionable defects returns to G2. INSUFFICIENT or unavailable independence blocks for operator input. No permission to modify files, rerun tools with elevated rights or descope requirements. Recheck candidate identity after evaluation.

Resolve D285 for the proposed goal schema by requiring an evidence mapping for every in-scope requirement. Ordinary implemented items need a matching overall check explicitly covering that ID or an independent subjective verdict. Hard predicates require their specific operator-bound verifier. An accepted descope records who changed scope, why and the revision. Pending descopes remain open. Never generalize this to global `requirementDone`. Require explicit migration and review of the legacy test at `cli/test/goal_lifecycle.test.ts:462–485` and manual promise at `docs/USER_MANUAL.md:609–611`.

### Circuit breakers

Execution defaults to unlimited across interactive, headless, delegated, detached, loop and goal runs. The operator can set `[execution]` in `~/.config/nexus/nexus.toml` or pass `--max-turns` and `--time-limit` (minutes). CLI wins. A checkpoint is never an execution ceiling. Display usage alone or “unlimited” for absent bounds. Preserve cancellation and pause on repeated candidate or normalized failure without progress. Keep command-specific timeouts separate. The current team driver counts work unit starts and child model steps. Candidate reservations below describe the proposed verification engine.

Reuse `OperationPolicy.maxTotalTokens`, active time, per-unit and inference limits. Add goal-turn reservations and checkpoint active time only when explicitly bounded. Never synthesize a deadline from record age. Apply the earliest applicable limit. Check before planning, every child request, evaluation, retry, command launch, wait and seal. Use one parent abort signal with child deadlines. Terminate and reap owned descendants on expiry. Persist the first cause plus secondary events. A timeout during finalization cannot publish success.

When a token limit is configured, reserve bounded input plus maximum output atomically across all children before submission. Include planner, retries, tool follow-ups, compaction, delegated work and evaluator. Reconcile actual usage by request ID once. Keep reported, conservatively estimated and reserved amounts distinct. If a reliable upper bound or enforced generation cap is unavailable, pause before dispatch. On lost replies keep the reservation charged until reconciled. At exact equality permit only non-inference completion of already reserved work. Never reset totals on restart or on model change.

Display used, reserved, remaining, limit, last check and recovery action. Use PAUSED with TURN_LIMIT, TOKEN_LIMIT, USAGE_UNKNOWN, DEADLINE or existing stricter operation reason. CHECK_TIMEOUT records the specific command and pauses for review. CANCELLED and durable operator pause retain precedence over retry. No automatic extension. Plain resume cannot clear an exhausted cap. Use an authorized audited budget amendment for supported fields or start a new goal. Never silently extend a deadline. On restart charge only recorded active time. Flag an incomplete history and discard stale active markers.

## 4. G2 — progress and context between iterations

### Deterministic comparison

Freeze a baseline once, before implementation. Use the certified Git snapshot machinery (`cli/src/worktrunk/verification.ts:155–226,254–275`) to identify the candidate in the same checkout without writing the user's index. Hash length-prefixed, versioned records with SHA-256. Keep three distinct identities.

- **Candidate** binds repository, worktree, branch, HEAD, working tree, verifier material, plan and ledger revision. Include staged and unstaged effects, untracked deliverables, modes, deletions and link targets. Treat hidden modifications, dirty submodules or missing identities as uncertifiable. Never use a sentinel hash for failure.
- **Delta** hashes the sorted base-to-candidate path records with exact path bytes, old/new modes and blob IDs. Include binary changes. Use tree comparisons with rename heuristics disabled. Keep a separate index identity to detect staging drift. Never compare only the last command's patch, timestamps or a truncated rendered diff.
- **Failure** hashes the failed check ID, normalized exit/signal class, diagnostic codes, workspace-relative paths, sorted unique failing test IDs and redacted stable message lines. Normalize ANSI, CRLF, known temporary root prefixes, timestamps, duration tokens and process IDs. Preserve meaningful numeric values, assertions, error codes and distinct test parameters. Prefer structured reports. Fall back to bounded canonical text with an explicit confidence flag. Unknown or incomplete evidence pauses as EVIDENCE_INCOMPLETE. Never equate two empty signatures.

Compare settled unsuccessful attempts only within the same finish-line revision. Progress is a strict increase in proved criteria or passed required checks with no regression, or a strict subset of comparable failing cases with no new failures, reduced coverage or changed check definitions. Changed text, larger diffs, model confidence or elapsed work do not establish progress. A changed successful candidate always enters the ordinary evidence gate.

| Comparison with prior settled attempt | Decision before further inference |
|---|---|
| First actionable failure | Save baseline, summarize and permit a bounded retry. |
| Same delta, no progress | PAUSED / STALLED_DIFF on the second attempt, even if noise changed the message. |
| Same failure signature, no progress | PAUSED / STALLED_ERROR on the second attempt, even if files changed. Record both reasons if both match. |
| A → B → A repeats a prior delta and error pair without cumulative progress | PAUSED / THRASH. Keep the last eight comparable attempts for cycle detection. |
| Fewer actual failures at equal coverage | Continue within budget and retain both fingerprints. |
| Changed baseline, oracle or scope outside a recorded transition | BLOCKED / INPUT_CHANGED. Show the mismatch and require reconciliation. |

Keep the scheduler's existing per-unit safety checks. Distinguish a repairable failed assertion from an unresolved tool effect, approval or explicit scheduler block. Only the former may enter automatic repair. The goal-level rule runs before resubmission. Persist the pause, paired attempt IDs, changed paths, normalized signature and budget balance. Explain the next choice in one line. Ordinary resume of an unchanged stall returns the same pause. Require a recorded corrective instruction, externally reviewed input change with new baseline, or an explicit operator retry decision for one more attempt. Never erase counters, historical failures or scope decisions.

### Prompt projection and archive

Before the next child prompt, reduce completed attempts deterministically. Archive the original message groups and evidence references using existing protected task storage. Commit the new projection only after durable archive success. Keep the prior projection intact and pause on failure. Apply this after restore too, keyed by attempt ID, so repeated loads cannot append duplicate summaries.

1. Pin the immutable objective, effective verifier plan, open hard requirements, current scope decisions, remaining caps, outstanding approvals and current candidate identity. Keep system and trust instructions intact.
2. Include the latest failure's redacted excerpt, actionable locations, test names, delta summary and evidence handle. Keep one short row per older distinct cause with first/latest attempt, occurrence count and resolution. Drop superseded compiler dumps from the model prompt, never from required evidence.
3. Preserve tool request/result pairing. Never compact an unsettled tool, unanswered operator question or approval into an apparent success. Invalidate duplicate-read reservations for removed observations so the agent can reacquire current files. Preserve independent reviewer isolation.
4. Proposed diagnostics allowance is the smaller of 4096 tokens and 15% of negotiated input capacity after reserving generation and tool envelopes. Prefer the latest failure, then prior summaries, then references alone. Count using the selected model's admission path before submission. If mandatory content cannot fit, pause with CONTEXT_LIMIT. No extra summarizer inference is required.
5. Record projection version, source attempt IDs, archive references, before/after token counts and pruning reason. A smaller model on resume recomputes the projection under its new bound. Rebuilding context never credits consumed tokens back.

## 5. G3 — persistence, recovery and authenticated completion

### Durable data ownership

Extend `DurableOperationState` with a validated goal-only payload. Allocate the next compatible operation document version at implementation time. Retain legacy backups and the existing rejection of newer records. Do not create an independently writable second goal store. Persist through `OperationStore.save` under its existing driver lock with revision checks.

| Group | Minimum persisted content |
|---|---|
| Identity | goal ID, parent session ID, workspace identity, Git common directory and worktree identity, branch, initial HEAD/tree, owner and driver generation |
| Contract | objective and hash, effective ordered verifier definitions and digests, trusted origins, obligation mappings, reviewer policy, scope revision and accepted/pending operator decisions |
| Progress | phase, scheduler state, attempt ID, iteration, last settled attempt, child task IDs, pending action intent, decision IDs, failure summary, fingerprints, projection and evidence references |
| Limits | fixed and amended caps, used and reserved turns/tokens, provider request IDs, active elapsed time, startedAt, optional active allowance, last active checkpoint and stop reason |
| Proof | candidate identity, deterministic evidence digest, subjective disposition and digest, sealed record reference, receipt digest and last independently observed freshness |

Store a versioned active goal reference in the owning session. A session fork starts detached from write authority. The operation record is canonical. If the session link write fails, recover by exact owner session and workspace under lock, never by newest goal alone. Reject ambiguous matches. Store no signing keys in task state, UI events or model context.

### Restart protocol

- `/goal resume <goal-id>` selects the exact operation. Interactive `--resume <session-id>` uses existing session resolution first. Proposed interactive `--continue` selects the latest eligible conversation for the workspace, mutually exclusive with `--resume`. Neither changes headless task resume semantics. A session with no goal restores normally. An explicit dangling reference is an error, never a fresh objective.
- Restore status immediately on attach. Continue only a previously active, authorized and reconciled goal with unchanged identity, available caps and no live competing driver. Respect waiting deadlines. Never wake intentionally paused, blocked, complete or cancelled records by implicit selection. A stale driver retains PA-3's pause until explicit recovery. Show the exact goal ID and next safe action.
- For generic `operation resume/status`, detect goal ownership before selection and again after lock acquisition. Route goal records to the same reducer and acceptance projection. Exclude paused and terminal goals from implicit resumption. Preserve unrelated operation semantics. A competing live driver yields a read-only view. Status, list and evidence must be pure projections. Fold same-objective child evidence at write boundaries and preserve explicit scope decisions.
- Validate repository, worktree, branch, saved candidate, verifier inputs, policy, ledger and key availability before dispatch. A renamed checkout, switched branch, missing worktree or changed oracle surfaces the mismatch. Never guess a replacement target, discard local edits, silently weaken policy or copy signed status into another checkout.
- Old records without the new payload stay inspectable. Never synthesize usage, authority, a historical pass or a zero counter. On explicit migration preserve the original, validate reconstructible fields and require a reviewed finish line. If the remaining spend or prior effect cannot be established, block and guide the operator to a fresh goal.

### Crash boundaries

| Last durable marker | Recovery |
|---|---|
| Reserved attempt, no dispatch intent | Continue that reservation once after validating the driver generation. |
| Dispatch intent without durable outcome | Reconcile child, process identity, evidence and workspace. Do not blindly repeat a command, edit, approval or provider submission. Pause UNKNOWN_EFFECT if uncertain. |
| Check result committed, projection missing | Rebuild from evidence without double charging or rerunning the check. |
| Evaluation dispatched or returned | Reconcile by invocation ID. Reuse only a complete persisted verdict for the same candidate and criteria. |
| Seal intent committed, registry write uncertain | Locate the exact authenticated record and validate every binding. A different matching-tree receipt cannot substitute. If unresolved, block and reverify. |
| Goal committed, session link stale | Repair the reference from the owned operation. Never submit another turn. |

### HMAC-SHA256 binding

The existing `VerificationRecord` (`cli/src/worktrunk/registry.ts:28`) signs length-prefixed branch, HEAD, tree, verifier and timestamp. The gate returns a digest of the validated MAC, not the private key. Records for the same branch/head/tree can replace each other (`cli/src/worktrunk/verification.ts:277–310,345–363,383–412`). A digest copied into mutable goal JSON alone does not authenticate the goal.

1. Suppress premature goal-owned gate publication by individual child passes. Capture certified state before checks and compare after each check, after review and immediately before seal. Require qualifying deterministic evidence for the delivered candidate, explicit positive definition and deliverable binding, no filtered pass and no outstanding obligations. Never use a dry run, waiver, generic discovered verifier or incomplete run.
2. Persist a unique seal intent. Reuse the existing signer, eligibility checks and key location. Bind the registry's signed verifier field to a compact versioned identifier such as `goal-v1:<hex digest>` over a canonical, domain-separated manifest containing the intent ID, goal ID, objective, ledger revision, plan digest, worktree identity, branch, HEAD, tree, attempt, ordered evidence digests and review disposition. Record sanitized human-readable commands separately. Verify the identifier round-trips redaction and length limits. If it cannot, fail closed and require a reviewed versioned signing format. Do not change the existing MAC input format silently.
3. Extend the trusted signing path to return the exact signed record identity. Re-read and authenticate it, recompute the manifest from protected evidence, require the current gate to match its receipt digest and candidate, then persist SETTLED/COMPLETE. Keep key access in the trusted host. A valid gate alone never authorizes an automatic merge. Historical acceptance and current freshness are separate.
4. Main or detached checkout, unavailable key, unrecordable worktree, dirty submodule, changed tree, missing manifest or uncertain store yields BLOCKED with a specific reason. Preflight eligibility before spending inference. Offer a managed linked worktree explicitly. Never silently relocate the user's work. Expanding main-checkout signing would require a separate security decision.
5. On later reads report the sealed historical outcome and current gate independently. A changed HEAD, tree, replaced record, pruned proof, key rotation or invalid MAC cannot display a current verified badge. A historical proof whose authenticity cannot be checked is labeled unconfirmed. Never resign from a status read.

## 6. G3 — Ratatui inspector

Propose an optional `goal` snapshot on `session.state` in `cli/src/protocol.ts:122–146`, advertised via a negotiated `goal.progress` capability. Emit from `cli/src/sidecar.ts:1609` on attach, admission, phase/counter transitions, pause, cancellation and seal. Add a bounded live callback from the slash host instead of waiting for the buffered command log. Coalesce intermediate updates, never terminal transitions. Preserve legacy `slash.result` and plain REPL output. Update protocol schema, ledgers, fixtures and SDK compatibility tests together.

Required snapshot fields are session, goal, generation, monotonic sequence, phase, goal status, stop code, turn/limit, checks passed/total/current state, subjective state, consumed/reserved/remaining tokens, remaining turns, deadline and independently checked gate reason. Send no prompt, raw output, verifier secrets, MAC or key. Missing capability means unsupported. Explicit null clears the snapshot. Drop stale generations, foreign sessions and older sequence numbers. Clear on session change and mark disconnected data stale. Display unknown usage as unknown. An absent limit means unlimited. Show only the used count for an unbounded dimension. The following example has explicit turn and token limits.

```text
Goal  3/8 · 5 turns left
Checks  1/2 · running
Review  waiting for checks
Tokens  42k left · 120k cap
```

Decode in Rust `protocol.rs`, store on `LiveState`, project through `LivePresentation` to `InspectorData`. Keep `InspectorState` responsible for visibility and file selection. Render at most four rows above the existing verification section. On pause replace the review row with a short reason and show the full explanation in `/goal status`. Distinguish pending, not required, failed and unknown. Use text plus existing tone roles. Round remaining tokens down with an approximation marker. Exact figures belong in details. Preserve receipt and waiver space first. Short layouts collapse to one line, then use a transcript notice when hidden. Never force the rail open, steal composer focus or leave invisible file selection active after resize. Keep historical success separate from the green authenticated gate.

## 7. G4 — regression and qualification matrix

All tests below are planned. Start each behavior with a failing case in its owning phase. Phase 4 consolidates integration and installed evidence. Use isolated HOME/XDG, a per-worktree Cargo target, disposable repositories, fake clocks, a counted scripted provider and controlled command fixtures. No live inference is necessary for these assertions.

| Case | Proposed coverage | Passing oracle |
|---|---|---|
| G01 | Extend `cli/test/goal_lifecycle.test.ts` through REPL and sidecar for quoting, flag order, malformed limits, subcommand collisions, unknown defaults and read-only calls | Identical parsing and rejection with no task, command or request on invalid input |
| G02 | Extend `cli/test/goal_pa3_completion.test.ts` with exit 0/no tests, false binding flags, filters, nonzero, signal, timeout, setup denial, huge split streams and changed definitions | Exact exit and stream evidence. Zero evaluator calls on every unqualified result. No receipt |
| G03 | Deterministic-only eligible case, mixed rubrics, same-model review, missing IDs, wrong candidate and mandatory review | Zero calls for permitted machine-only success, one eligible independent evaluation for mixed success, all invalid replies blocked |
| G04 | Boundary values N−1, N, N+1 for turns, tokens, timeout, child retries, reservations, lost usage and restart | No extra dispatch or budget reset. Correct stop reason and no late seal |
| G05 | Noise-only repeats, changed code with same error, same diff with different errors, A/B/A, fewer failures, changed coverage and missing Git evidence | Second identical nonprogress attempt pauses immediately. No extra model request. Progress and unavailable data distinguished |
| G06 | Long compiler output, archived tool groups, tiny context, smaller resumed model and failed archive writes | Prompt stays bounded, exact evidence recoverable, no orphan tool results or duplicate summaries |
| G07 | Extend `cli/test/goal_driver_identity.test.ts`, `goal_ledger_propagation.test.ts` and `operation_entry_integrity.test.ts` for operation/session restart, old schemas, concurrency and every crash boundary | Same finish line and counters, immutable scope decisions, no unintended resume or duplicate effects |
| G08 | Real disposable linked worktrees, wrong root/branch/HEAD/tree, hidden edits, changed manifest, replaced receipt, missing key and tampered MAC | Only the exact eligible tree and authenticated goal manifest yield current success. No key exposure |
| G09 | Rust protocol, live state/view and inspector tests plus installed PTY at 85, 119, 120 and 140 columns, short heights, explicit overrides, NO_COLOR and older peer | Correct snapshot ordering, compact display, visible waiver, safe focus and no false verified state |
| G10 | Clean combined build and exact installed CLI/TUI/worker with scripted provider, crash, restore, denial, successful seal and later drift | Match goal status, operation status, evidence, exit behavior and current gate. Preserve all original failures |

Publish command help, configuration trust and precedence, budget accounting, migration, worktree constraints, error recovery and accessibility instructions in the user manual, protocol reference, execution convergence guide and release notes. Update the earlier PA-3/PA-4 documents with compatibility links. Keep fixtures, source tests, merge CI and installed acceptance distinct. Do not mark this work implemented until the [release gates](v1.4.2/ACCEPTANCE.md) are satisfied.
