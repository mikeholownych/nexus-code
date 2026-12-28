# Durable memory operator control (DM2 / DX1 core)

Base `30ce1e6c6bb85d5ea7f7ad5f6a5987e0c0938ba9` (release/v1.4.2 after #1558). Implementation `f803f65f203ecea4628d5700ba7e7c9d5aaa407d`; release dependency sync merged in `e187f1873216828e717ac105df35d7dbfb11208c`.

This slice implements the operator/project fact stores, deterministic prompt slots, redaction/budgets and
`/memory` command described in `docs/DURABLE_MEMORY_V1_4_2.md` ("Deterministic writes and retention",
"Prompt admission and operator control", "Commands and Ratatui"). It builds on the landed DM1 memory_v1 codec,
ignore policy and initialization modules without changing the wire format.

## Implemented

- `cli/src/core/memory_store.ts`
  - Strict bounded reads and canonical writes (`memory_schema.encodeMemory`/`decodeMemory`) for
    `~/.nexus/memory/user_facts.jsonl` (4 KiB), `.nexus/memory/facts.jsonl` (16 KiB),
    `.nexus/memory/working_state.json` (4 KiB), and `.nexus/memory/sessions/*.json` (1.5 KiB each).
  - Logical quarantine for malformed, oversized, linked or secret-bearing records; source files are left unchanged.
  - Add pipeline: NFKC/whitespace normalization, 400-scalar limit, secret rejection via `redactForPersistence`,
    stack/tool-dump rejection, concrete-path/symbol/command check for `architecture`/`build_env`, scope validation and
    byte-order sorting, exact/shingle deduplication with conflict review for changed literals/negations/commands,
    same-tier supersession with pin preservation and archive append, pin caps (2 KiB global / 8 KiB project),
    project score-based eviction to the 13,926-byte target, and user-store overflow refusal.
  - Owner locks under `~/.nexus/memory/locks/`, atomic temp+fsync+rename writes, delete archive purge, and
    trust-gated project reads/writes. Project writes attempt DM1 ignore initialization when the workspace is a Git
    repository and surface `MEMORY_IGNORE_UNSAFE` when it is unavailable.
- `cli/src/core/memory_admission.ts`
  - Independent Prefix (2,000 tokens), Recall (2,500) and Working (1,500) slots with combined 6,000-token and
    24,576-byte ceilings including labels and separators. Conservative byte-sized token fallback is visibly flagged;
    a route tokenizer may be supplied by callers. Whole items only; omissions carry typed reasons.
  - Prefix selects global facts then pinned project facts in stable ID order; Recall selects unpinned scoped project
    facts ranked by matched targets, score and ID plus up to two relevant session digests; Working projects the
    matching session state and compacts with a visible truncation marker under pressure. Stale `build_env` records
    and secret-bearing records are excluded. Archive contents are never read for admission.
- `cli/src/agent.ts`
  - Startup system prompt inserts the bounded memory Prefix after the Markdown rules block and before skills/project
    knowledge with a `operator_memory_prefix` section reference; memory budgets never relax RULES2 budgets.
  - Per-request ephemeral messages insert Recall after stable content and Working immediately before the latest
    user message; they are never stored in conversation/archive/replay history. Subagents and isolated reviewers do
    not receive ambient memory. `refreshMemoryPromptSection` rebuilds the prefix epoch after explicit edits.
- `cli/src/memory_command.ts`, `cli/src/slash/memory_commands.ts`, catalogue/router/REPL/sidecar
  - `/memory [list [global|project|session] [--json] | show <id> [--json] | add <category> "<statement>" [--global]
    [--path <glob>]... [--supersedes <id>] [--pinned] [--dry-run] [--json] | pin <id> | unpin <id> | delete <id> |
    prune [global|project] [--dry-run] [--json]]`.
  - Read-only inspection never initializes stores; mutations refuse read-only mode; output is redacted and
    control-character safe; no absolute home/workspace paths are printed.
- Tests
  - `cli/test/memory_store.test.ts`, `cli/test/memory_admission.test.ts`, `cli/test/memory_command.test.ts` cover
    precedence/ordering, bounds, malformed/oversized/secret input, pin/eviction/supersede/delete/prune, working state
    and digests, slash routing, agent prompt ordering/rules coexistence, reset/compaction persistence and refresh.
  - Registered in `cli/scripts/test_tiers.mjs` `UNIT_FILES`.

## Scope notes / remaining durable-memory work

This slice covers the core operator control path (M2 facts stores/pipeline, bounded admission slots, DX1 CLI/sidecar
command, redaction and budgets). The following proposed pieces remain follow-up work under the DM phases:
M1 full `workingSet` durable-task integration and automatic settled-batch/compaction updates; M2 usage-delta
folding/source-witness expiry and legacy `/knowledge` promotion preview; DX1 optional `memory_v1` `session.state`
protocol payload and Ratatui inspector row; M3 parallel child finding distillation; Q1 operator memory profile config
and child snapshot isolation; Q2 composite receipt/CI parity; Q3 hunk rejection workflow.

## Independent review follow-up

`e2b3e7d6d` addresses Antigravity's review of `b548a9940`:

- Memory trust on prompt startup, request-time projection and `/memory` slash inspection now receives the effective
  read-only state, so a previously trusted workspace cannot inject project memory into read-only prompts or
  inspection; regression tests cover both paths.
- Request-time projection now receives bounded workspace-relative targets from operator deliverables and executed
  file tool calls plus the current hardened-Git branch, so scoped Recall facts and branch-matched session digests are
  eligible; request-level test covers both.
- Session directory enumeration validates every existing component under the workspace canonical root before reading,
  directory writes create only under verified non-link ancestors, and unresolved ancestry fails closed; tests cover a
  symlinked sessions directory and a symlinked `.nexus` write escape.
- Session digest retention now decodes bounded candidates and sorts by timestamp descending/session ID ascending
  before keeping ten, and writable saves prune older valid records under the project lock; test covers filename-order
  mismatch and write-time pruning.

`61af31463` addresses the second independent review of `5e18dbf33`:

- Git workspaces now require a verified DM1 ignore policy before project fact publication; unsafe or malformed
  `.nexus/.gitignore` state throws `MEMORY_IGNORE_UNSAFE` before any fact file is created. Non-Git workspaces retain the
  private-folder warning path.
- Entering or leaving read-only authority (mode change or checkpoint fallback) rebuilds the stored system prompt, so a
  previously admitted project Prefix cannot survive into read-only requests; tests cover both transition directions
  and the checkpoint fallback.
- Displaced records are published to the archive idempotently before the active store replacement; archive failure
  leaves the active store unchanged, and retry does not duplicate archived records. Test covers a failed archive
  symlink and repair/retry.
- Slash supersession leaves `pinned` unset when `--pinned` is omitted so inherited pins survive; test verifies.
- Project overflow eviction continues to the 13,926-byte retention target once triggered; test checks the target after
  each eviction and the hard cap on storage.

`55fa87883` addresses the third independent review of `af46d53ea`:

- The Git worktree probe now distinguishes confirmed non-Git (`status 128` with Git's `not a git repository` diagnostic)
  from indeterminate outcomes (timeout, missing/failing Git, checkout-verification failure, or any other non-zero);
  indeterminate probes throw `MEMORY_IGNORE_UNSAFE` before project fact publication. Regression test removes `git`
  from `PATH` in a repository fixture and verifies no fact file is created.

`de37b74ac` addresses the fourth independent review of `3af78acb5`:

- `/memory delete` is now a preview/confirmation flow: the preview reports exact tier, category, pin, archive
  matches, statement (redacted in output) and a fresh revision digest; nothing mutates without
  `--confirm <digest>`, a stale digest is rejected under the owner lock, and launch `--dry-run` never mutates.
- Deletion journals intent under the private `delete_state.json` (0600), purges and verifies archive matches before
  active removal, fails closed when the archive is unreadable instead of reporting success, persists a complete
  tombstone that suppresses the ID from admission, and leaves the active record recoverable on preflight failure.
- Launch dry-run now applies to `pin`, `unpin` and `delete` (and explicit `--dry-run` is accepted for pin/unpin), so
  writable dry-run sessions return previews without changing storage; command tests compare stored bytes.
- `add --dry-run` previews without acquiring the write lock and creates no operator/workspace memory directories on a
  fresh `HOME`; store and command tests verify the fresh-home case.
- Prefix admission excludes scoped global and pinned project facts unless target eligibility is established; tests
  cover both tiers with no targets and with matching targets.

`061a104b5` addresses the fifth independent review of `d55d0f655`:

- Startup Prefix construction now passes operator-declared `trustedDeliverableFiles` as targets, and records the frozen
  Prefix fact IDs, tokens and bytes in `memoryPrefixEpoch`.
- Request-time projection receives the frozen Prefix epoch: `memory_admission` excludes already-rendered IDs, returns
  only newly eligible scoped global/pinned project facts, reserves stored Prefix tokens/bytes in combined 6,000-token
  and 24,576-byte accounting, and preserves stable insertion order before Recall/Working.
- `agent.requestMessagesUnmasked` inserts the scoped Prefix additions ephemerally after the stable system prompt before
  volatile messages; stored `messages[0]` remains byte-identical across turns and requests.
- Tests cover matching/nonmatching request targets, frozen-period byte stability and budget accounting, plus an
  end-to-end OpenAI-compatible provider payload proving scoped global and pinned project facts reach inference for a
  read_file target, out-of-scope facts are absent, and the stored system prompt remains the provider prefix.

`a80a58289` addresses the sixth independent review of `d983ea76f`:

- Durable recovery and interactive restore now regenerate Nexus-generated system prompts from current memory
  stores/authority before the first resumed request and rebind `memoryPrefixEpoch` to the regenerated Prefix bytes.
  A pinned project fact deleted in another session, or resuming under read-only authority, cannot carry stale Prefix
  text into inference; tests cover both deletion and read-only resume plus request shaping.
- The `/memory add` tokenizer preserves quote provenance; quoted operands beginning with `--` (for example
  `"--pinned means literal text"` or `"--global"`) are stored as literal statement text rather than parsed as flags;
  regression test covers both.

`2eefad36e` addresses the seventh independent review of `70441ff33`:

- Request shaping now revalidates the frozen Prefix epoch against current stores/trust/read-only authority before every
  request and regenerates `messages[0]` when admitted facts change or lose eligibility. A second already-running
  session therefore drops deleted or superseded facts immediately; tests cover two live sessions with deletion and
  supersession.
- Optional memory under full-request or measured provider-window pressure is shed in the required order: drop Recall,
  compact Working to `active_goal`/`next_step`, omit the working mirror, then rebuild the Prefix empty under a new
  epoch. Each stage is logged with slot/reason; tests exercise the real provider admission path and all four stages.
- Session digest reads and pruning share one deterministic bounded sorted scan; overflow beyond the bound emits
  `MEMORY_SCAN_TRUNCATED` in diagnostics instead of silently disagreeing, and tests cover both complete 257-entry
  retention and visible overflow above the scan bound.

`60430e247` addresses the eighth independent review of `0afe12305`:

- Project-tier deletion, pin/unpin, pruning, working-state and session-digest writers now require the verified DM1
  ignore policy before publishing any runtime file (including delete journals/state); tests corrupt
  `.nexus/.gitignore` and verify delete state, working state, digest directories and fact updates fail closed without
  creating files.
- Tokenizer-backed slot admission now checks fit against the complete rendered candidate slot (header, lines and
  separators), not summed fragment counts, so individual Prefix/Recall ceilings cannot be exceeded; test uses a
  boundary-sensitive tokenizer and verifies whole-item omission.

`73232b2b1` addresses the ninth independent review of `1ae11ac16`:

- Request shaping records a projection digest; asynchronous request counting revalidates live memory and repeats
  admission/recount when it changed. Counting and dispatch (including provider recovery retries) reuse one bound
  message/tool projection so later live edits cannot grow an already-admitted payload; tests cover an edit during
  counting.
- Active+archive publication now journals old/new digests and prepared content, prepares both temp files before
  publishing, rolls back the active file if archive publish fails, and reconciles matching interrupted intents on the
  next writable open. Tests cover active-publish failure, archive-publish rollback, and clean retry.
- `/memory add` and `/memory prune` are preview-first with fresh revision digests; mutation requires
  `--confirm <digest>` validated under the owner lock, with stale-confirm rejection and launch dry-run behavior
  covered by command tests.
- `/memory list` and `show` now surface the memory projection estimate flag, slot admissions, and omission reasons per
  fact so operators can see whether a record was admitted or excluded by slot budget.

`082507d02` addresses the tenth independent review of `dd351a506`:

- Delete, pin/unpin and prune now reconcile pending add transaction journals under the same tier lock (with project
  ignore verification) before reading or rewriting active/archive state, so a crash between active and archive
  publication cannot strand displaced facts or poison later confirmation revisions; tests cover pin, delete and prune
  settling a pending transaction before applying.
- Journal publication failure now cleans both prepared temp files and leaves active/archive unchanged; test injects a
  transaction journal publish failure and verifies no `.tmp` copies remain.

`313820746` addresses the eleventh independent review of `505544e82`:

- Estimate-only admission now revalidates live memory unconditionally, applies the same reserves and fallback
  ceiling to the exact bound payload, and sheds/re-admits or rejects before binding; test forces an over-budget
  bound estimate with no worker counting and confirms a fitting, shed projection is bound.
- Delete journals keep every unresolved `prepared` entry until recovery and rotate only completed tombstones; when
  unresolved entries fill the journal, new deletes refuse with `MEMORY_DELETE_JOURNAL_FULL` instead of dropping
  suppression. Tests cover retention across deletion and refusal at capacity.
- Add preview output labels the provisional ID as `provisional_id` and omits it as the committed ID in text/JSON;
  tests verify committed adds return the real ID.

`e7446f045` addresses the twelfth independent review of `fc8c68202`:

- Prepared deletions include the private target fact in their journal entry and are reconciled under the tier lock before
  every mutation, including when the active record is already gone; preview/confirm recover an interrupted deletion and
  tombstone it complete. Delete journal rotation never drops unresolved entries. Tests cover interruption between active
  removal and completion plus full-journal reconciliation.
- Add preview revisions now bind the planned superseded and evicted IDs (and duplicate target), so near-tied eviction
  plans cannot change between preview and confirmation under one digest.
- Length-guarded recovery retries append the cut-response notice and now recheck/count the amended payload against
  reserves and the fallback ceiling, shedding/re-admitting if needed before sending; test verifies strict counting
  measures the amended request.
- `/memory list`/`show` label admission as an untargeted preview so command output is not mistaken for the live request
  projection's targets, branch, frozen prefix and shedding policy.

`c30bff232` and `350264d07` address the thirteenth independent review of `2e3bce309`:

- `c30bff232` narrows the amended recovery token-count catch value without an explicit `any`; `check_no_new_any`
  passes against CI base `6c19be5a18a2743ea2e71b5428ffcb032ad0fb48` (and current release base) and tsc/build/lint remain
  clean.
- `350264d07` carries the reduced admission forward in both streaming and non-streaming recovery callers after a
  length-guarded retry sheds/rebinds memory, so a subsequent recovery submission starts from the fitting reduced base.
- Delete recovery tracks archive removals per fact so single-fact confirmations report only that fact's purge count.
- Session digest directory enumeration now uses a bounded `opendir` loop (at most the scan bound of `.json` entries)
  instead of reading and sorting the entire directory before capping; overflow remains visibly diagnostic.

`14ca21337` addresses the fourteenth independent review of `2d2c4354a`:

- Delete preview and confirmation now support archive-only targets (superseded/evicted records): preview resolves tier,
  archived fact/pin, archive matches and revision digest; confirmation journals and purges the matching archive records
  and tombstones the ID without touching active facts. Command/store tests cover archive-only preview and purge.
- Private operator/runtime reads enforce owner-only metadata and mode (no group/other permissions, current uid) on the
  file and immediate memory directory; operator facts and working/digest records with unsafe permissions are
  quarantined with `MEMORY_PERMISSIONS_INVALID`. Git-shared `facts.jsonl` intentionally remains readable at normal
  permissions. Tests cover unsafe file, unsafe directory, shared project facts and runtime files.
- Session digest scan stops at the bounded entry/scan limit instead of draining the directory, with overflow still
  reported as `MEMORY_SCAN_TRUNCATED`.

`1abf0681c` addresses the fifteenth independent review of `682bf7fe9`:

- Both streaming and subagent provider-recovery submissions now refresh the admitted projection before every attempt
  (including retries after waits): if live memory differs, they re-admit and re-count before resending. The
  length-guarded amended-request recheck also detects live memory changes during async token counting, refreshes and
  recounts, and carries the reduced admission forward. Test deletes a fact between admission and retry and verifies
  the resend excludes it with a new epoch digest.
- Session digest pruning now skips destructive deletion on an incomplete scan and returns
  `{ pruned, incomplete }` from `saveSessionDigest`; incomplete overflow retains all records and is surfaced to the
  writer, while complete retention still prunes to ten.

`c66c2303e` addresses the sixteenth independent review of `6b30a0cad`:

- Delete preview now checks prepared deletion entries before active/archive lookup and reports the prepared fact,
  original revision and archive match count consistently, so a deletion interrupted after archive purge but before
  active replacement resumes through the same preview/confirm revision and settles under the lock. Command test
  covers the slash-shared path through that interruption.
- Provider recovery refresh now binds messages and tool definitions together; it re-admits/re-measures when either the
  memory projection or effective tool list changes while waiting, and amended length-guard counting detects/recounts
  tool changes and updates both caller variables before dispatch. Test covers rebinding altered tools together.
- Prefix revalidation uses `prefixOnly` loading, skipping working-state and session-digest directory traversal when
  only fact stores are needed for the Prefix; store test verifies prefix-only loads omit runtime projections.

`6528e3b19` addresses the seventeenth independent review of `9903075fa`:

- `/memory pin` and `unpin` are preview-first with a fresh revision bound to tier, current fact, current pin and
  requested pin state, and apply requires `--confirm <digest>` rechecked under the tier lock (`setMemoryPin` accepts
  `expectedRevision`). Stale confirmations are rejected; command tests cover preview/no-mutation, stale state and
  confirmed unpin, with usage catalog updated.
- Resumed deletion recovery reports total verified archive purge progress: when the archive has no matching records
  left, the original preview match count is reported as purged and no `MEMORY_DELETE_INCOMPLETE` warning is emitted;
  partial-delete command test asserts the resumed confirmation reports full purge progress.

`74b0eea18` addresses the eighteenth and nineteenth independent reviews of `939b68a7f`:

- Recovery amended-request counting now revalidates memory and tool state after every asynchronous count attempt,
  including counter rejection and estimate fallback, refreshing/re-admitting on change; test covers a failing counter
  that deletes a fact and changes tools.
- Resume preserves all non-memory system-prompt sections (including acceptance requirements) and swaps only the
  memory section while binding the Prefix epoch/digest; `request_shape` resume test passes.
- Compaction candidates that only rewrite generated system records without removing conversation messages are no
  longer accepted as fitting while being discarded by commit; generated record refreshes publish cleanly, restoring
  the `context_convergence` findings recovery test on request 19.
- Prepared delete entries persist expected pre/post active and archive digests; recovery verifies exact old/new states
  and refuses `MEMORY_DELETE_CONFLICT` on intervening edits instead of removing a newer fact. Test covers conflict.
- Stack-frame rejection inspects raw multiline structure before whitespace normalization, catching short JS traces;
  digest retention reports `incomplete` when a stale unlink fails and keeps unresolved state visible; tests added.

`58a3dc0bf` addresses the twentieth independent review of `ba0c09a43`:

- Resume memory-section replacement scans only exact generated heading candidates whose list uses generated fact-line
  format and whose end is anchored to skills/knowledge/runtime sections; multiple candidates fail closed. Rule content
  containing an example heading/list is preserved and the deleted fact is removed from outgoing requests; test added.
- Ordinary admission revalidates effective tools alongside memory after async counting and repeats bounded admission
  when either changed; live-count test changes both memory and tools.
- Delete journals reject partial digest sets and refuse legacy prepared entries lacking verified pre/post digests rather
  than deleting by ID. Archive-only preparation preserves the actual absent active digest and post-state, so retry after
  archive failure succeeds without conflict; tests cover partial/legacy refusal and absent-active retry.
- macOS/unsupported platforms now test fail-closed `MEMORY_IGNORE_UNSAFE` project publication instead of Linux-only
  success; Git-backed Recall test initializes Git only on Linux. New test code removes `as any` casts via typed
  adapters and narrowed filesystem mocks.

`3ee269bcd` addresses the twenty-first independent review of `c3dc49b3d`:

- Invalid/unreadable deletion journals now withhold the affected memory tier from full and prefix-only admission instead
  of treating the journal as empty; diagnostics/warnings report `MEMORY_DELETE_STATE_INVALID`. Tests cover partial
  digest journals withholding active project facts until repaired.
- Resume memory-section insertion and replacement are bound to generated section boundaries after the rule block using
  the skills heading+intro marker, full knowledge header+entry shape, and terminal runtime identity; heading-like rule
  content no longer misplaces the Prefix or loses rule list items. Test covers no-original-Prefix insertion with quoted
  skills/knowledge headings and byte-preserved rule content.
- Legacy/partial delete journal mismatch guidance points to removing or repairing the prepared `delete_state.json` entry
  instead of advising a repeated confirmation that cannot succeed.

`2f1cb00b4` addresses the twenty-second independent review of `08a8a8760`:

- Resume now reconstructs the generated section boundary from verified current state: the exact current project-rules
  block supplies the post-rules boundary, or the exact generated skills/knowledge/runtime tail anchors the end; the
  memory span is parsed only at that boundary and the new Prefix digest is bound after verifying resulting bytes. Rules
  quoting full skills heading+intro or knowledge header+list remain untouched, deleted facts are removed (zero copies),
  unchanged facts remain exactly one copy, and no-op restore preserves all separator bytes (test asserts exact equality).
- Error containment reports invalid/unreadable deletion journals with diagnostics/warnings and withholds the tier from
  both full and prefix-only admission; partial/legacy journal guidance points to repair/removal.

`d9c72ab15` addresses the twenty-third independent review of `e1fa102c5`:

- The system prompt message now persists verified provenance (`promptDigest`, `memoryStart`, `memoryEnd`, `insertAt`):
  resume validates the digest and span shape, replaces or removes only that verified span, and binds the fresh Prefix
  only after checking the resulting bytes. Saved rules, quoted markers, catalogs and separators stay byte-identical.
- Legacy prompts without provenance locate the last strictly formatted generated memory section and a boundary derived
  from the current rule block or generated tail; when a changed catalog/rules make that ambiguous they rebuild the
  generated prompt from current state. Tests cover metadata and stripped-legacy paths with absent, changed and shortened
  rules, quoted full skills/knowledge/memory markers and no actual catalog, no-op byte equality, and catalog changes.

`25379507d` addresses the twenty-fourth independent review of `1a431b376`:

- Legacy Prefix spans are validated against the canonical `memory_v1` fact schema: IDs accept the full
  `[A-Za-z0-9_-]{1,128}` alphabet (so `orchard-rule_1` and mixed-ID sections are parsed), every fact line is checked,
  and a partially valid/malformed span is rejected and rebuilt from current authorized state instead of leaving stale
  bytes. Tests cover non-hex and mixed-ID deleted Prefix records.
- Legacy restore verifies the span only at the boundary proven by the current rule block or generated tail; memory-like
  examples quoted inside rules are never treated as generated memory and stay byte-identical when no Prefix exists.
- Provenance offset documentation now states UTF-16 code-unit offsets (JavaScript string lengths/slices), matching the
  implementation for non-ASCII prompts.

`fca60627f` addresses the twenty-fifth independent review round of `3ac8a640e`:

- Scoped memory targets are bound to the current turn: explicit workspace file paths in the current operator request
  are extracted before the first provider call, and only current-turn user messages plus successful current-turn file
  tool calls contribute targets. The operator message marker/index is tracked per turn and earlier turns' paths/tool
  observations are excluded. Tests cover first-call scoped guidance and a second turn switching targets.
- Branch lookup is gated to trusted Recall-eligible projections (skipped when untrusted or Recall is shed) and cached
  for the turn/admission pass until workspace mutation, so synchronous candidate sizing reuses one Git branch lookup.
- Legacy Prefix restore now verifies the complete suffix after the matched rule block: it accepts only exact generated
  tail bytes or one schema-validated memory section followed by exact generated tail; otherwise it rebuilds from current
  authorized state. A line-boundary rule truncation test with deleted and retained facts asserts the serialized request
  excludes stale facts, and test labels/assertions now state the legacy rebuild rule-text behavior.

`7de1120f0` addresses the twenty-sixth independent review of `200631856`:

- Assembled facts are validated with the full persistence redaction check in both preview and publication before any fact
  bytes are written, so secret-bearing scope paths fail with `MEMORY_SECRET` and never quarantine the store; tests
  cover preview and confirm leaving no project fact file.
- Recovery-time admission `ContextBudgetError` now records the normal structured capacity block instead of rethrowing:
  the turn ends `BLOCKED` / `CONTEXT_CAPACITY_EXCEEDED` with capacity evidence, retaining prior conversation and tool
  evidence; a mid-turn recovery refusal test covers it.
- Deduplication and prune preserve case-sensitive literals, paths and symbols: exact duplicates still match
  case-sensitively, similarity remains case-folded for ranking, critical-token comparison keeps identifier case, and
  prune uses the same duplicate predicate so path-case conflicts are not removed. Tests cover conflict and prune.
- Working projection is inserted before the tracked turn's first operator message after applying ledger and prelude
  offsets, so a generated skill note never moves it after the operator submission; test covers prelude plus skill note.

`6da0bb825` addresses the companion review of `200631856`:

- Scoped memory tool targets are bound to successful receipt evidence: `read_file` requires a parsed result whose `path`
  matches the request and whose `content` is present, and `batch_read` admits only requested entries with
  `success: true` and content. Failed reads, mixed-batch failures and unexecuted/unparseable results add no target;
  tests cover a real missing-file read, a mixed successful/failed batch, and excluded failed entries.
- Explicit request paths pass their normalized token through (trailing sentence punctuation stripped) so an exact
  `src/a.ts` scope matches both `src/a.ts` and `src/a.ts.`; test covers both spellings.
- New request-message fixtures use narrowed `unknown` parsing without adding explicit `any` annotations.

`f02d8489d` addresses the remaining findings of the `22c506074`/`2472196aa` review round:

- Provider dispatch is tracked as soon as the send callback starts within the current step, so a capacity refusal during
  a recovery retry after a partial stream or 503 returns `BLOCKED / CONTEXT_CAPACITY_EXCEEDED` with `modelCalled: true`
  and retains the operator submission; zero-send admission still withdraws it. Tests cover partial stream, 503 and the
  existing zero-send control.
- Protected identifiers in duplicate/prune decisions now include root filenames (`App.ts`), dotted/qualified symbols and
  function/type symbols (`Store.load`), and command invocations with arguments (`make WarmCache`) while ordinary sentence
  capitalization still coalesces. Tests cover each conflict pair, a prose-only duplicate control and prune selection.
- Scoped tool observations validate successful receipts for every listed file tool: `file_info` activates only on a
  matching receipt with `exists: true` (absence or mismatched/unverifiable receipts never activate), `outline_file`
  requires outline content, and write/edit/patch/delete require their success result fields. Tests cover absence,
  existing-file and mismatched-path receipts.
- Remaining test-only explicit `any` annotations were narrowed to typed config/unknown fixtures.

`72dafe098` addresses the final findings of the `4e8c4cb41` review:

- The resume wire-shape test strips both `harness` and `memoryPromptProvenance` from expected provider messages, asserts
  both private fields are absent from the provider request, and preserves the saved provenance, note and exact content
  assertions; the OpenAI chat serializer is unchanged. Both Node versions pass the test.
- Command critical tokens preserve the complete case-sensitive command tail, and extensionless root file anchors such as
  `Makefile` keep case, so `git -C . switch Birch`/`birch`, `Makefile`/`makefile`, `App.ts`/`app.ts`, `Store.load`/`store.load`
  and `make WarmCache`/`make warmcache` remain conflicts and survive prune while prose capitalization coalesces; tests
  cover each pair and the prose control.
- The memory-command fixture root is canonical (`fs.realpathSync`) so macOS seatbelt workers can access it, and the mixed
  batch test asserts the actual worker receipt (one successful, one failed) before checking the next provider request.

`7d4abec9e` addresses the review of `23c36e709`:

- Prune duplicate selection excludes stale records already scheduled for removal, so a high-score stale `build_env`
  fact can no longer cause a fresh equivalent to be marked redundant and both removed; test (`f37687b62` extends it)
  seeds both rankings (old 30 uses and old zero uses), a fresh equivalent and a pinned control, then verifies preview,
  confirmed removal and reload for each.
- `/memory prune` previews now report candidate byte sizes and retained pinned records (IDs, categories, bytes and
  statements) in both text and JSON (`candidate_details` and `retained_pins` added while preserving existing `candidates`
  ID arrays); test covers text and JSON previews.

`2fc6fe3c8` addresses the review of `020dc5bd4`:

- Critical tokens now preserve signed numeric literals, comparison operators bound to their operands and unary
  negation bound to symbols/calls (`-1`/`1`, `< 10`/`> 10`, `!isReady()`/`isReady()`), with operator whitespace and
  trailing punctuation canonicalized. Add reports `MEMORY_CONFLICT` and both IDs survive prune for each opposite pair,
  while a true prose duplicate remains conflict-free/prunable; test covers add preview and confirmed prune/reload.

`b17570922` addresses the review of `88ff48ed4`:

- Critical-token comparison is now an ordered, multiplicity-preserving sequence. Comparison expressions keep their
  left operand, operator and right operand paired, signed numeric literals keep order and signs, unary negation tokens
  keep spaced/grouped forms, and negation words keep positions; swapping operators/operands or signs now conflicts on
  add and keeps both records through prune. Tests cover both paired-comparison and sign-swap cases plus spaced/grouped
  negation.
- Protected tokens no longer strip trailing punctuation, so path anchors such as `src/.` vs `src/..` and
  `src/report.` vs `src/report` remain distinct through add and prune; tests cover both pairs and confirmed reload.

`a104b1c4c` addresses the review of `c71903482`:

- Unary negation critical tokens now bind to the following identifier/call or parenthesized group (`!ready`, `!healthy`,
  `!isReady()`, `!(ready && healthy)`) instead of a bare `!`, preserving which operand is negated and its grouping.
  Moving `!` between identifiers or changing its scope conflicts on add and keeps both records through prune; identical
  rules still deduplicate through add and confirmed prune. Tests cover each case and the duplicate control.

`9f4ef59a6` addresses the review of `0566bb202`:

- Expression-bearing rules (unary negation, boolean `&&`/`||`, comparisons) now include the complete normalized
  statement as a critical token in addition to operand-bound tokens, so nested groups containing calls, changed
  grouping and `&&`/`||` swaps cannot collapse to equivalent subsets. Add conflicts and both records survive prune for
  grouped-call, boolean-operator and nested-negation cases; identical expression rules still deduplicate through add
  and confirmed prune; tests cover all.

`77874c93e` addresses the companion review of `0566bb202`:

- Unary negation tokens now preserve complete qualified operands (`!state.ready` vs `!state.active`, calls and member
  chains), alongside the complete expression-condition signature; a high-similarity add/prune regression keeps both
  facts distinct.
- Bare `/memory` (empty/whitespace args) is now a busy-safe sidecar slash command because it aliases read-only `list`;
  test drives a running turn and asserts `slash.result` succeeds without `BUSY`.

`7ba171cc2` addresses the review of `aaa9e6e52`:

- Promptless step/resume calls now record the autonomous turn boundary at `historyBeforeSubmission` even when no user
  message is appended. Request shaping for those turns excludes historical user/tool targets, includes fresh in-turn
  observations, and anchors Working at the autonomous boundary after the historical exchange. Tests cover both public
  paths with prior tool history, scoped Recall/pinned facts, a new in-turn observation, Working placement, and
  transcript isolation.
- Workspace target containment rejects only the parent segment `..` and descendants (`../...`), preserving ordinary
  filenames such as `..notes.md`; tests cover both the valid filename and parent-path rejection.
- Sidecar busy-safe `/memory` now matches empty/whitespace and case-insensitive `list`/`show` prefixes, so bare `/memory`
  and `/memory LIST` run while a turn is active; test covers both.

`cdb2e9ad8` addresses the review of `ca612e47d`:

- Compaction now maps the turn boundary onto candidate and committed message arrays: `compactionCandidate` records the
  index of the first surviving current-turn message (or the end when none survive) in a WeakMap, and request shaping
  resolves the boundary on the source array before summary labelling. Promptless resume with a queued deterministic
  `/compact` keeps Working before the surviving current-turn exchange, excludes historical scoped targets, and admits
  the fresh read observation for both short and long prior histories; tests cover both lengths, committed compaction and
  transcript isolation.

`8f11fbfe7` addresses the review of `f03c57715`:

- Mapped turn-boundary offsets are now scoped to the active turn: each new turn starts with a fresh boundary map, so
  idle or queued compaction mappings from a previous turn cannot influence a later prompt or promptless step. Within
  the current turn, compaction candidate and committed arrays keep their mapped boundaries.
- Tests extend queued-compaction coverage through a subsequent unrelated prompt and promptless step (asserting no old
  scoped facts and Working immediately before the new operator/autonomous boundary), and add an idle-compaction case
  with prior multi-turn history confirming historical scoped facts stay out and Working precedes the new prompt.

`3b56576a6` addresses the review of `57cd0402c`:

- Prefix freshness is now checked against the actual first message being shaped (validating its stored memory span digest
  against the live Prefix digest), and request shaping refreshes that source message before `labelSummaryBlocks` copies
  the array; compaction commit also refreshes the committed candidate. A Prefix fact deleted while an LLM-assisted manual
  summary is in flight is absent from the committed first message and the next provider request; test covers deletion
  during compaction and follow-up dispatch.
- The Prefix slot builder now counts the stored leading/trailing LF delimiters in its token/byte ceiling and combined
  budget; a boundary test proves an unwrapped 2,000-byte Prefix is rejected (`2,002` stored bytes) and two bytes smaller
  fits with bytes equal to rendered text plus two delimiters.

`a4e67d53d` addresses the review of `a1f3aa6b4`:

- Digest reading and retention now treat a session file as owned only when its basename equals the canonical filename
  derived from the decoded session ID; non-canonical backups are neither recalled nor counted/pruned. Retention tests use
  canonical names with reversed lexical order and assert a non-canonical backup survives reads and pruning; overflow
  scan tests use canonical names.
- `/memory list`/`show` admission labels and omission reporting are tier-qualified: slot lines are parsed as
  `tier:id`, fact omissions carry their tier, and labels use `global|project:id`, so same-ID facts across stores cannot
  share an admitted/omitted state. Tests cover global admitted vs scoped project excluded with the same ID.
- Removed the unused `findPinTarget` helper so preview pin resolution stays in the store.

`62a3762d1` addresses the runtime review of `a1f3aa6b4`:

- `saveSessionDigest` now checks an existing canonical destination under the writer lock; a destination holding a valid
  digest for a different session (or unreadable bytes) raises `MEMORY_DIGEST_CONFLICT` and preserves the bytes, while
  creating at an absent path and replacing the same session ID remain allowed. Tests cover refusal/preservation and
  positive same-ID replacement. Retention test now makes the newest session lexically last to distinguish timestamps
  from ascending filename order.
- Aggregate projection totals now measure the rendered Prefix span including its leading/trailing LF delimiters (and
  slot separators), matching single-Prefix and Prefix+Recall byte sums; tests cover both. README wording corrected to
  two bytes smaller.

`70ab2400b` (review turn at head `5d304a580`) addresses comment 7902593469:

- Fact selection, preview and confirmation carry tier plus ID:
  - `/memory show`, `pin`/`unpin` and `delete` accept `<global|project>:<id>` or `--tier global|project`;
    bare IDs that match facts in both stores fail with `MEMORY_TARGET_AMBIGUOUS` and list qualified targets. List/show
    reports carry `target: "<tier>:<id>"`; confirmation text names the qualified target.
  - Store preview/delete/mutation APIs accept an optional `tier` and reject ambiguous bare IDs across tiers. Commands
    pass the previewed tier and fact ID into confirmation, so a same-ID fact appearing in the other store between
    preview and confirmation cannot redirect the mutation.
  - Tests cover qualified show/pin/delete leaving the other tier untouched, ambiguous bare preview/show/pin/delete
    rejection, direct API rejection, and a bare preview followed by cross-tier ID appearance where bare confirmation is
    refused while qualified confirmation applies only to the previewed tier.
- Truncated digest retention no longer grows the directory: `saveSessionDigest` verifies the bounded scan (and
  directory containment) under the lock before publishing and throws `MEMORY_RETENTION_INCOMPLETE` without writing when
  retention cannot be verified. The overflow test asserts repeated refused writes leave the directory unchanged.

`cee03ffbc` (review turn at head `86f83a17b`) addresses comment 7902939334:

- Shared IDs across tiers no longer hide a matching project pin from requests: slots now carry a separate
  tier-qualified `factTargets` identity (`global:<id>` / `project:<id>`) alongside the public bare `factIds` shape.
  Startup, restore, Prefix revalidation and request admission propagate this identity; frozen Prefix deduplication
  compares tier-qualified targets, so an unscoped global fact no longer suppresses a scoped pinned project fact with the
  same ID. `projectMemory` tests cover the direct admission path and an end-to-end provider fixture verifies both facts
  reach the provider exactly once on the matching path while the stored Prefix remains unchanged.
- Digest retention accounts for the incoming digest before publication: under the lock a complete bounded scan is
  pre-pruned before writing, so saving at exactly 1,024 existing digests prunes and keeps the directory at ten, and a
  later same-session update stays writable. Overflow beyond the scan bound still refuses with
  `MEMORY_RETENTION_INCOMPLETE` without writing. Tests cover the 1,024-entry bound and repeated overflow refusal.

`fe9d53a76` (review turn at head `d999f4042`) addresses comment 7903682598:

- Recovery syncs observed post-image directories before settling completion:
  - Prepared-delete recovery fsyncs the active and archive directories whenever the visible digest is the new post-image
    before removing active state or writing the complete tombstone; archive purge and active publication already sync
    their own renames.
  - Add-transaction recovery fast path fsyncs both active and archive directories before clearing the journal, and
    fsyncs any visible new post-image before writing the missing companion file.
  - Tests interrupt the archive directory fsync after rename for both delete purge and transactional add, then verify
    recovery syncs the affected directory (and both directories for add) before completion/journal removal.
- Memory target extraction uses verified paths computed from structured successful tool receipts at dispatch time,
  before presentation notices wrap message content; a bounded-turn test (finite maxSteps) proves a successful read
  whose tool message begins with the harness step notice still activates its scoped fact on the next provider request.
- `/memory list` and `show` admission projections now use the exact loaded memory snapshot shown by inspection instead
  of rereading stores, so displayed records and admission totals cannot combine two revisions.

`c071cf093` (review turn at head `70e9aad31`) addresses comment 7904673220:

- Structured observation paths are scoped to the active turn and exact successful result:
  - The map is cleared on `resetConversation`, `restoreSession`, `restoreMemoryPrefix` (recovery/restore), at each new
    non-delegated turn, and at dispatch entry before any early duplicate/refusal return; failures also remove the entry.
  - Target extraction skips error/refused tool messages before consulting cached structured paths.
  - Regression test runs a two-turn provider fixture: first turn reads apple+pear with call IDs `call_0`/`call_1`,
    resets conversation, second turn reads apple twice with the same pair of IDs (second blocked as duplicate), and
    verifies the next provider payload contains only apple's scoped fact; step-notice coverage is retained.
- Digest saves recheck scan room before creating a new file: after pre-pruning, an absent destination is refused with
  `MEMORY_RETENTION_INCOMPLETE` when the directory is already at the 1,024-entry bound (for example ten canonical
  digests plus 1,014 non-canonical aliases), while same-session updates replace in place and remain writable. Tests
  cover preserved aliases, refused new save, and successful same-session update at the bound.

`61b833d39` (review turn at head `a5706dfe6`) addresses comment 7905159903:

- Digest publication checks both bounded scan limits before creating a new destination: the JSON-name limit (1,024) and
  the total directory-entry limit (2,048, where reading the 2,048th entry marks the scan truncated). A directory with
  ten canonical digests and 2,037 unrelated non-JSON entries now refuses a new digest with
  `MEMORY_RETENTION_INCOMPLETE` without writing or changing entry count; a same-session update replaces in place and
  remains writable. Test covers the total-entry bound, preserved count/aliases, and update.
- Route-tokenizer combined-overflow fallback now measures the same rendered Prefix text as normal admission
  (`\n` + `prefix.text` + `\n`, or `\n\n` + `prefix.text` with a frozen Prefix) and rechecks that rendered combination
  against the combined ceiling, omitting the remaining Prefix if it still exceeds. Tests cover rendered token/byte
  equality and omission of an over-budget frozen Prefix addition.

`54e2415be` (review turn at head `8647b43be`) addresses comment 7905628174:

- Chat Completions serialization preserves the turn boundary: leading system messages are still combined at the start,
  while a system message after conversation history (Working memory, etc.) stays in place as a user-role
  `[System notice]` message, matching the native wire adapters. Tests cover the unit serializer ordering and a
  request-shaping test with prior user/assistant history asserting Working appears after history and before the current
  user instruction, never hoisted into leading system content.
- Coincident operator-home workspace metadata paths are separated: when `.nexus/memory` resolves to the same directory
  for both tiers (workspace == home), project archive/delete-state/transaction use distinct project-suffixed names while
  the documented operator paths stay unchanged. Tests assert distinct paths, a pending project add transaction does not
  block a global write, project recovery archives only to the project archive, and a global tombstone does not suppress
  a same-ID project fact.
- Removed the unused `appendArchive` writer; archive publication goes only through the transactional path.

`59263b5c9` (review turn at head `32eceb3e7`) addresses comment 7905998634:

- Coincident operator/project roots are detected canonically, including symlink aliases where the path strings differ:
  `canonicalLocation` resolves the longest existing ancestor, then project archive/delete-state/transaction stay
  distinct from operator metadata. Regression tests run both alias directions (workspace alias and home alias):
  interrupted global supersession leaves the global journal pending, a project add succeeds without
  `MEMORY_TRANSACTION_CONFLICT`, project archive does not expose global eviction, and global duplicate recovery settles
  its own journal.
- Added a two-turn Chat Completions wire payload test using an intact read tool exchange: prior user, assistant tool
  call, tool result, prior assistant reply, then Working as a `[System notice]` immediately before the current user
  instruction, never in the leading system message or persisted conversation history. (The serializer fix is in
  `54e2415be`; `appendArchive` was removed there as well.)

`d4c32b426` (review turn at head `a9e3c0818`) addresses comment 7906385734:

- Working slot admission now includes the `[System notice]\n` label in the slot text and combined measurement
  (shared `SYSTEM_NOTICE_PREFIX`/`withSystemNotice` in `protocols/common.ts`); Chat Completions, Anthropic, Gemini and
  Bedrock Converse notice conversion does not double the label if it is already present. A boundary test fills Working
  to exactly 1,500 bytes/tokens and verifies Chat Completions, Responses, Anthropic, Gemini and Bedrock each serialize
  the Working content at 1,500 bytes with exactly one notice label; combined projection respects the ceilings.
- Canonical root aliases were already isolated in `59263b5c9` via `canonicalLocation`; both symlink directions and
  interrupted global-supersession/project-write transactions are covered by regression tests (see above).
- `appendArchive` remains removed; archive publication uses only the transactional path.

`1e9d7492b` (review turn at head `5f9bcb26d`) addresses comment 7906833799:

- Working notice-label accounting was fixed in `d4c32b426` across admission and all four notice adapters (covered by
  the 1,500-byte boundary test asserted through Chat Completions, Responses, Anthropic, Gemini and Bedrock).
- Untrusted loads and `/memory list` no longer resolve project memory paths: `loadMemoryState` reads operator paths
  directly from home and calls `memoryPaths` only inside the trusted branch, so workspace `.nexus` symlink canonical
  resolution is deferred until trust. Test spies `realpathSync` over full load, Prefix-only load and untrusted list and
  asserts zero workspace/project path lookups, while the external directory contains no project file access.

`761404838` (review turn at head `44b1f6a11`) addresses comments 7907446288 and 7907266449:

- Session digest saves now validate the incoming record and destination conflict before any removal, and publish before
  pruning: the bounded pre-publication scan snapshot plus incoming digest determines the ten newest records and scan
  room before writing; publication failure leaves every existing record intact. Pruning uses that known snapshot after
  publication (including at JSON-name and total-entry scan bounds), refusing only when retention cannot leave room and
  preserving non-canonical aliases. Tests cover invalid/conflict/write-failure preservation beyond ten records, both
  scan bounds, oldest-digest eviction, and same-session updates.
- Estimated prompt usage uses the exact messages and tools passed to the successful dispatch callback (including any
  length-guard amended request), not a later rebuild of live memory. Test adds memory during dispatch with a provider
  that reports no usage and asserts the estimated prompt total equals the dispatched payload estimate.
- Added the missing `ChatMessage` test type import (comment 7907266449); untrusted project path deferral remains in
  `1e9d7492b`.

`89a1a039b` (review turn at head `427bd1a7a`) addresses comment 7907681718:

- Digest publication order was corrected in `761404838`: incoming schema validation and destination conflict checks
  happen before any removal, the bounded snapshot plus incoming digest determines retained records and room, and
  publication precedes pruning. Follow-up tests in `89a1a039b` add injected publication failures at both the JSON-name
  and total-entry scan limits (asserting all existing records remain and retry succeeds) and a backdated same-session
  update (asserting newer records win retention).
- Estimated usage now captures the exact messages/tools passed to successful dispatch in both the main turn loop
  (`761404838`) and delegated subagent loop (`89a1a039b`), including amended length-guard requests.
- `ChatMessage` test type import was added in `761404838`.

`4d2ed59b5` (review turn at head `94f4eeea4`) addresses comment 7908220385:

- Digest writes recover a one-entry overflow left by an interrupted post-publication prune: under the lock a truncated
  normal scan retries with a bounded +1 allowance, deletes only stale canonical digests down to the ten newest, and
  then rechecks the normal scan/room before proceeding. Larger overflows still refuse with
  `MEMORY_RETENTION_INCOMPLETE`, and unrelated alias/non-JSON files are preserved.
- Tests extend both scan-bound cases with a single injected post-publication unlink failure, then verify same-session
  and new-save retries finish pruning, succeed, and preserve every unrelated file at each boundary.
- Delegated subagent estimated usage now captures the exact successful dispatch messages/tools (including length-guard
  amendments) in `89a1a039b`.

`aa91c42c7` (review turn at head `d1d6c1f5f`) addresses comment 7909138926:

- Add/pin/delete/prune preview revisions now hash the canonical destination store path (`storeDestinationIdentity`:
  `realRoot` of home or workspace plus the store-relative target file) alongside existing contents/actions, so two
  trusted worktrees with identical store bytes cannot confirm each other's previews. Tests create two worktrees with
  identical project fact bytes and verify distinct revision hashes and `MEMORY_REVISION_CONFLICT` on cross-store
  confirmation for all four operations.
- Known production limitation documented in source and here: request-time memory slot sizing uses the conservative
  one-token-per-byte fallback (`routeTokenizer` is not wired into `projectMemory` at `agent.ts`), while full-request
  route counting still enforces the final ceiling; route-aware slot sizing before admission remains a follow-up.

`ea1944dfb` (reviewer follow-up on head `4853a9014`) addresses two remaining blockers:

- **Recovery persistence:** regression tests verify that a prepared delete journal copied to another store fails
  recovery with `MEMORY_DELETE_CONFLICT` (destination digest bound to canonical store paths), and that completed
  tombstones do not block operations in unrelated stores. Add-journal destination digests (in `1532bf424`) and confined
  lock opening are covered by these tests.
- **Byte-preserving archive deletion:** regression tests verify that deleting one fact from the active store preserves
  unrelated archive records byte-for-byte; superseding a fact archives the displaced record without altering unrelated
  archive entries.

`e25e71c55` (review turn at head `fb47cec9a`) addresses comment 7909585820:

- Prepared delete entries persist their canonical destination store identity and recovery/preview validates it before any
  mutation (including recovery triggered by an unrelated edit). Copied journals cannot purge or settle a different
  store; legacy/prepared entries from another destination fail closed with `MEMORY_DELETE_CONFLICT`, while same-store
  retries still recover. Tests interrupt after archive purge, copy active/archive/journal into another store, verify
  preview/retry/unrelated-add refusal leaves the copy untouched, and verify same-store retry succeeds.
- Project locks now live under the canonical worktree `.nexus/memory/locks/project.lock` (with ignore verification before
  lock creation), shared across operator homes and symlink aliases; global locks remain per operator home. A test holds
  the canonical worktree lock and verifies a writer with a different home is refused, then succeeds after release.
- Global/untrusted previews and operations pass `resolveProject: false` to `memoryPaths`, avoiding workspace/project
  canonical resolution before trust; test spies `realpathSync` over untrusted global add preview, pin preview, delete
  preview, prune preview and both loads and asserts zero project lookups.

## Release/v1.4.2 operator-priority status snapshot

Status of the 13 PLAN.md "Operator priorities" roadmap items on release/v1.4.2 at the base above (source/git audit;
independent acceptance evidence remains required per PLAN/ACCEPTANCE):

| Item | Status on release/v1.4.2 | Notes |
|---|---|---|
| C1 Proactive tool compaction | Partially landed | Tool output masking, findings distillation, archive/compaction provenance, duplicate-read guard and runner stream accounting exist (`core/tool_output_mask.ts`, `core/findings.ts`, `core/compaction_record.ts`, `core/duplicate_reads.ts`, runner commits); no single dedicated C1 acceptance record. |
| C2 Child cleanup and worktree recovery | Largely landed / partial | Worktree merge/discard recovery DR85–96 and runner stream/process ownership DR143–155 are merged; full remote/SSH and installed qualification remains open. |
| C3 Stable prompt prefix | Not landed | Fixed policy/few-shot ordering exists, but the cross-turn byte-stability/serialization contract and route invalidation tests are not implemented. |
| M1 Pinned working state | Partial (DM1 foundation) | memory_v1 codec (TS/Rust), ignore policy/initialization, message journal and parity tests merged (PRs #1399, #1422, #1428, #1429, #1430); full durable working-set admission/recovery remains. |
| M2 Scoped project and global facts | Core landed in this slice / partial | Legacy knowledge graph remains; this slice adds bounded user/project fact stores, validation/dedup/supersede/evict pipeline and admission. Usage-delta folding and suggestion promotion integration remain. |
| M3 Child finding distillation | Partial / not landed | Findings/index/archive primitives exist; parallel child finding barrier, idempotent review and parent-owned promotion are not implemented. |
| DX1 Memory inspection and control | Core landed in this slice / partial | `/memory` shown above works in CLI/slash/sidecar; protocol summary and Ratatui inspector row remain. |
| DX2 Rule and goal scaffolding | Not landed | `/init` still creates only the static root template; preview/`--rules` module scaffolding and goal-check preview are absent. |
| DX3 Live delegate drill-down | Not landed | Delegate events/cards exist; bounded live child stream, inherited-rule/gate drill-down and focus/scroll behavior are not implemented. |
| DX4 Role-based model routing | Partial | Planner/coder model/provider/endpoint routing and tests exist in config/agent; full role-route config validation, surface/inspector reporting and fallback qualification remain. |
| Q1 Scoped child inheritance | Partial | Delegation preflight/specialist input scaffolding exists; memory profile/category/path intersections and isolated reviewer zero-ambient-memory enforcement remain. |
| Q2 Composite receipt and CI parity | Partial | Signed worktree receipts and `nexus verify` exist; one composite rule/goal/memory proof manifest and proposed `nexus verify --ci` parity are not complete. |
| Q3 Hunk feedback and rejection | Partial / not landed | Session diff review, hunk payload preservation and file revert exist; interactive per-hunk reject/undo with reciprocal proof invalidation is not implemented. |

## Validation

Run at the committed head of this slice with throwaway `HOME=$(mktemp -d)` and `TMPDIR=$(mktemp -d)`:

- `npx --prefix cli tsc --noEmit -p cli/tsconfig.json`: exit 0
- `npm --prefix cli run build`: exit 0
- `node cli/scripts/check_no_new_any.mjs --base origin/release/v1.4.2`: exit 0
- `node cli/scripts/check_sdk_first.mjs --base origin/release/v1.4.2`: exit 0 (no protocol/schema/ledger change)
- `cli/node_modules/.bin/tsx cli/scripts/check_critical_complexity.ts`: exit 0
- `make lint`: exit 0 (Rust sources unchanged)
- Node 24.21.0: `cd cli && node --import tsx --test test/memory_store.test.ts test/memory_admission.test.ts test/memory_command.test.ts test/knowledge_command.test.ts test/knowledge_memory_controls.test.ts test/context_inventory.test.ts test/startup_trust_prompt.test.ts test/rules_resolution.test.ts test/sidecar_initialize.test.ts test/experimental_and_readonly.test.ts test/config.test.ts test/eval_cli.test.ts test/leak_guard.test.ts`: 135 passed, 0 failed
- Node 22.22.2: same suites without `test/leak_guard.test.ts`: 111 passed, 0 failed
- Rust `cargo test --locked --manifest-path core/Cargo.toml --lib memory`: 2 passed, 0 failed (memory_v1 codec boundaries); full `--lib` suite: 80 passed, 0 failed.
- `test/sidecar.test.ts`: 68 passed, 0 failed; `test/slash_router.test.ts`: 42 passed, 0 failed (built `cli/dist` and Rust core available).
- `node cli/scripts/test_tiers.mjs` full T0 unit tier: 1408 passed, 0 failed (7 skipped, 0 cancelled).
- Tests run with throwaway `HOME`/`TMPDIR`, no GitHub/git-config injection (`GIT_CONFIG_*` unset) and built `cli/dist`.
- Latest follow-up `350264d07`: tsc/build/lint/check_no_new_any (CI base)/check_sdk_first/complexity exit 0; focused
  memory/context/rules/compaction suites 120 passed on Node 24 and 120 on Node 22.
- Follow-up `14ca21337`: same gates exit 0; focused suites 122 passed on Node 24 and 122 on Node 22.
- Follow-up `1abf0681c`: same gates exit 0; focused suites 123 passed on Node 24 and 123 on Node 22.
- Follow-up `c66c2303e`: same gates exit 0; focused suites 126 passed on Node 24 and 126 on Node 22.
- Follow-up `6528e3b19`: same gates exit 0; focused suites 127 passed on Node 24 and 127 on Node 22.
- Follow-up `74b0eea18`: same gates exit 0; focused suites 130 passed on Node 24 and 130 on Node 22; isolated
  `context_convergence` findings-recovery and `request_shape` resume tests pass.
- Follow-up `58a3dc0bf`: same gates exit 0; focused suites 132 passed on Node 24 and 132 on Node 22; isolated
  `request_shape` and `context_convergence` tests pass.
- Follow-up `3ee269bcd`: same gates exit 0; focused suites 133 passed on Node 24 and 133 on Node 22; isolated
  `request_shape` and `context_convergence` tests pass.
- Follow-up `2f1cb00b4`: same gates exit 0; focused suites 133 passed on Node 24 and 133 on Node 22; isolated
  `request_shape` and `context_convergence` tests pass.
- Follow-up `d9c72ab15`: same gates exit 0; focused suites 134 passed on Node 24 and 134 on Node 22; isolated
  `request_shape` and `context_convergence` tests pass.
- Follow-up `25379507d`: same gates exit 0; focused suites 135 passed on Node 24 and 135 on Node 22; isolated
  `request_shape` and `context_convergence` tests pass.
- Follow-up `fca60627f`: same gates exit 0; focused suites 136 passed on Node 24 and 136 on Node 22; isolated
  `request_shape` and `context_convergence` tests pass.
- Follow-up `7de1120f0`: same gates exit 0; focused suites including capacity tests 142 passed on Node 24 and 142 on
  Node 22; isolated `request_shape` and `context_convergence` tests pass.
- Follow-up `6da0bb825`: same gates exit 0; focused suites including capacity tests 143 passed on Node 24 and 143 on
  Node 22; isolated `request_shape` and `context_convergence` tests pass.
- Follow-up `f02d8489d`: same gates exit 0; focused suites including capacity tests 144 passed on Node 24 and 144 on
  Node 22; isolated `request_shape` and `context_convergence` tests pass.
- Follow-up `72dafe098`: same gates exit 0; focused suites including skill injection and capacity tests 159 passed on
  Node 24 and 159 passed on Node 22 (sequential file execution); isolated `request_shape` and `context_convergence`
  tests pass.
- Follow-up `7d4abec9e`: same gates exit 0; focused suites including skill injection and capacity tests 161 passed on
  Node 24 and 161 passed on Node 22 (sequential file execution); isolated `request_shape` and `context_convergence`
  tests pass.
- Follow-up `2fc6fe3c8`: same gates exit 0; focused suites including skill injection and capacity tests 162 passed on
  Node 24 and 162 passed on Node 22 (sequential file execution); isolated `request_shape` and `context_convergence`
  tests pass.
- Follow-up `b17570922`: same gates exit 0; focused suites including skill injection and capacity tests 162 passed on
  Node 24 and 162 passed on Node 22 (sequential file execution); isolated `request_shape` and `context_convergence`
  tests pass.
- Follow-up `a104b1c4c`: same gates exit 0; focused suites including skill injection and capacity tests 162 passed on
  Node 24 and 162 passed on Node 22 (sequential file execution); isolated `request_shape` and `context_convergence`
  tests pass.
- Follow-up `9f4ef59a6`: same gates exit 0; focused suites including skill injection and capacity tests 162 passed on
  Node 24 and 162 passed on Node 22 (sequential file execution); isolated `request_shape` and `context_convergence`
  tests pass.
- Follow-up `77874c93e`: same gates exit 0; focused suites including skill injection, capacity and sidecar tests 231
  passed on Node 24 and 231 passed on Node 22 (sequential file execution); isolated `request_shape` and
  `context_convergence` tests pass.
- Follow-up `7ba171cc2`: same gates exit 0; focused suites including skill injection, capacity and sidecar tests 232
  passed on Node 24 and 232 passed on Node 22 (sequential file execution); isolated `request_shape` and
  `context_convergence` tests pass.
- Follow-up `cdb2e9ad8`: same gates exit 0; focused suites including skill injection, capacity and sidecar tests 233
  passed on Node 24 and 233 passed on Node 22 (sequential file execution); isolated `request_shape` and
  `context_convergence` tests pass.
- Follow-up `8f11fbfe7`: same gates exit 0; focused suites including skill injection, capacity and sidecar tests 234
  passed on Node 24 and 234 passed on Node 22 (sequential file execution); isolated `request_shape` and
  `context_convergence` tests pass.
- Follow-up `3b56576a6`: same gates exit 0; focused suites including skill injection, capacity and sidecar tests 236
  passed on Node 24 and 236 passed on Node 22 (sequential file execution); isolated `request_shape` and
  `context_convergence` tests pass.
- Follow-up `a4e67d53d`: same gates exit 0; focused suites including skill injection, capacity and sidecar tests 237
  passed on Node 24 and 237 passed on Node 22 (sequential file execution); isolated `request_shape` and
  `context_convergence` tests pass.
- Follow-up `62a3762d1`: same gates exit 0; focused suites including skill injection, capacity and sidecar tests 239
  passed on Node 24 and 239 passed on Node 22 (sequential file execution); isolated `request_shape` and
  `context_convergence` tests pass.
- Follow-up review fixes for `5d304a580`: same gates exit 0; focused suites including skill injection, capacity and
  sidecar tests 242 passed on Node 24 and 242 passed on Node 22 (sequential file execution); isolated `request_shape`
  and `context_convergence` tests pass.
- Follow-up review fixes for `86f83a17b`: same gates exit 0; focused suites including skill injection, capacity and
  sidecar tests 245 passed on Node 24 and 245 passed on Node 22 (sequential file execution); isolated `request_shape`
  and `context_convergence` tests pass.
- Follow-up review fixes for `d999f4042`: same gates exit 0; focused suites including skill injection, capacity and
  sidecar tests 248 passed on Node 24 and 248 passed on Node 22 (sequential file execution); isolated `request_shape`
  and `context_convergence` tests pass.
- Follow-up review fixes for `70e9aad31`: same gates exit 0; focused suites including skill injection, capacity and
  sidecar tests 250 passed on Node 24 and 250 passed on Node 22 (sequential file execution); isolated `request_shape`
  and `context_convergence` tests pass.
- Follow-up review fixes for `a5706dfe6`: same gates exit 0; focused suites including skill injection, capacity and
  sidecar tests 252 passed on Node 24 and 252 passed on Node 22 (sequential file execution); isolated `request_shape`
  and `context_convergence` tests pass.
- Follow-up `df5f93767`: route-tokenizer fallback now also records dropped Recall/Working slots and an omitted remaining
  Prefix as `total_budget` omissions; the reset/duplicate regression keeps its two reused call IDs and provider payload
  assertions while pinning workspace identity and the duplicate guard fingerprint deterministically across platforms.
- Follow-up review fixes for `8647b43be`: same gates exit 0; focused suites including skill injection, capacity,
  sidecar and OpenAI chat protocol tests 273 passed on Node 24 and 273 passed on Node 22 (sequential files); provider
  wire matrix 170 passed; isolated `request_shape` and `context_convergence` tests pass.
- Follow-up symlink/wire regression fixes for `a9e3c0818`: same gates exit 0; focused suites including skill injection,
  capacity, sidecar and OpenAI chat protocol tests 275 passed on Node 24 and 275 passed on Node 22 (sequential files);
  isolated `request_shape` and `context_convergence` tests pass.
- Follow-up Working notice-label fixes for `a9e3c0818`: same gates exit 0; focused suites including skill injection,
  capacity, sidecar and OpenAI chat protocol tests 276 passed on Node 24 and 276 passed on Node 22 (sequential files);
  provider wire matrix 170 passed; isolated `request_shape` and `context_convergence` tests pass.
- Follow-up untrusted path-resolution fix for `5f9bcb26d`: same gates exit 0; focused suites including skill injection,
  capacity, sidecar and OpenAI chat protocol tests 277 passed on Node 24 and 277 passed on Node 22 (sequential files);
  provider wire matrix 170 passed; isolated `request_shape` and `context_convergence` tests pass.
- Follow-up digest publication/usage-estimate fixes for `44b1f6a11`: same gates exit 0; focused suites including skill
  injection, capacity, sidecar and OpenAI chat protocol tests 279 passed on Node 24 and 279 passed on Node 22
  (sequential files); provider wire matrix 170 passed; isolated `request_shape` and `context_convergence` tests pass.
- Follow-up subagent usage/scan-bound tests for `427bd1a7a`: same gates exit 0; focused suites including skill
  injection, capacity, sidecar and OpenAI chat protocol tests 280 passed on Node 24 and 280 passed on Node 22
  (sequential files); isolated `request_shape` and `context_convergence` tests pass.
- Follow-up interrupted-prune recovery fixes for `94f4eeea4`: same gates exit 0; focused suites including skill
  injection, capacity, sidecar and OpenAI chat protocol tests 280 passed on Node 24 and 280 passed on Node 22
  (sequential files); isolated `request_shape` and `context_convergence` tests pass.
- Follow-up destination-bound revision fixes for `d1d6c1f5f`: same gates exit 0; focused suites including skill
  injection, capacity, sidecar and OpenAI chat protocol tests 281 passed on Node 24 and 281 passed on Node 22
  (sequential files); isolated `request_shape` and `context_convergence` tests pass.
- Follow-up prepared-delete destination binding and worktree project lock fixes for `fb47cec9a`: same gates exit 0;
  focused suites including skill injection, capacity, sidecar and OpenAI chat protocol tests 284 passed on Node 24 and
  284 passed on Node 22 (sequential files); isolated `request_shape` and `context_convergence` tests pass.
- Follow-up `1532bf424` for reviews 7910020039, 7910084414 and 7910350896: `tsc`, build, lint, no-new-`any`, sdk-first,
  complexity and format gates exit 0; focused hidden-format, admission, `/memory`, lock, journal and compaction
  regressions pass; full focused suites including skill injection, capacity, sidecar and OpenAI chat protocol tests
  308 passed on Node 24 and 308 passed on Node 22 (sequential files); isolated `request_shape` and
  `context_convergence` tests pass. Add-journal destination digests and confined lock opening replace path-bearing
  journals and `a+` lock opens; model file tools cannot write memory roots; hidden-format text is rejected on write and
  admission and escaped in display; frozen Prefix epochs stay byte-stable for rules/skills/knowledge while destructive
  drift is patched in the verified span, including compaction candidates.
- Follow-up `e169e1ec0` for review 7923485673: `tsc`, build, lint, no-new-`any`, sdk-first, complexity and format gates
  exit 0; the Rust codec test and focused compaction/hidden-format regressions pass on Node 24 and Node 22. Revalidation
  compares each compaction candidate's verified Prefix rows with the fresh projection by tier, fact target and rendered
  text, so deleted and same-ID corrected rows are refreshed before commit and before the next provider request even
  when the live epoch advanced first. Unrelated rules, skills, knowledge and surviving memory facts stay byte-stable.
  Hidden-format policy is shared by the TypeScript schema, the Rust codec and `/memory` display: bidi overrides,
  invisible spacing and Unicode tags are rejected, while ZWJ/ZWNJ in compound emoji and Persian text are accepted.
