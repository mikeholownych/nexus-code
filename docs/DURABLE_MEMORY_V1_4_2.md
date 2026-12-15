# Durable memory and verified continuity for v1.4.2

**Proposed design · 15 December 2026 · no implementation or qualification claimed.**
[Priority decisions](v1.4.2/PLAN.md#operator-priorities) · [Goal lifecycle](GOAL_REDESIGN_V1_4_2.md) · [Rule resolution](RULES_SYSTEM_V1_4_2.md) · [Acceptance](v1.4.2/ACCEPTANCE.md#continuity-and-quality-qualification)

A resumed task must answer four questions before spending inference. What did the user ask for? Which candidate is on disk? Which checks still apply? What action is safe next? An old finding can guide investigation. Only the current gate can establish verification.

## Release audit

Compared `v1.4.0` (commit `83c62d7ab`) with `origin/release/v1.4.1` (`6991f7679`) using first-parent history, non-merge subjects and the 183-file delta. The planning checkout `bef36b3cb` has the same tree as that release head. The remote v1.4.2 head checked for this audit, `5e91df7f7`, adds a Yarn network allowlist entry, its test and changelog line. The unbounded execution slice is separate work in progress. Reconcile its schema versions at integration. Do not infer installed acceptance from merges. See [WP status](v1.4.1/PLAN.md?plain=1#L3), [redesign](TUI_REDESIGN_V1_4_1.md?plain=1#L7) and [changelog](../CHANGELOG.md#unreleased).

Line references below use the v1.4.1 head. TypeScript paths start in `cli/src/` and Rust UI paths in `core/src/bin/nexus_tui/`.

| Subsystem | Landed behavior or inherited foundation | Follow-on constraint |
|---|---|---|
| Terminal stream and presentation | `e0038527f`, `283c17e11`, `06803a2cd`. Sidecar events reach `protocol.rs`, `live_state.rs` and `live_view.rs`. `theme.rs:36–68` sets color policy, `diff_view.rs:28–56` styles diffs, `inspector.rs:17–31` models plan and files. `protocol.ts:534` and `sidecar.ts:786,1513` supply conservative discovery command titles for live and replay cards. | Preserve exact evidence on expansion, narrow terminal fallback, empty file state and receipt priority. A title cannot be used as a finding. |
| Delegation | `core/tool_grammar_provider.ts:15` and `core/specialist_profiles.ts` describe profile inputs. `core/delegation_preflight.ts:21–94`, `core/specialist_inputs.ts:352`, `core/spine_handlers.ts:1219–1258` and `core/run_turn.ts:1225–1261` hydrate eligible scope and diff and validate before dispatch. Durable units use `core/operation_runner.ts:443` and `core/operation_runner_execution.ts:846`. `cards.rs:274` distinguishes delegate states. | Profile and status do not preserve a source-backed takeaway. Keep rejected siblings distinct from failed workers. Apply the same policy to transient and durable execution. |
| Admission, tools and inference | WP3–11 in `docs/v1.4.1/PLAN.md:82–90` cover hooks, registered integrators, middleware, MCP, SDK events, schemas and doctor. ACP, provider recovery and sidecar lifecycle also changed. `agent.ts:3336–3343` discovers capacity. `fe37ba454` guards duplicate reads and `7394896ea` retries once after durable compaction to a smaller advertised window. | Recompute admission on a smaller window. Redact before persistence. An annotation, cached read or tool summary grants no capability. |
| Isolation and proof | WP1–2, `2f128c3c4` and `CHANGELOG.md` under Fixed cover worktree ref protection, old Git listing, seccomp and sandbox proxy lifetime. `worktrunk/verification.ts:32–39,114–155,216–262` signs HMAC-SHA256 records and captures eligible working state. `worktrunk/gate_probe.ts:1–6` reads gate status. | Recheck the actual candidate, including hidden changes and worktree identity. A prior waiver stays distinct from a pass. Process ownership must survive restarts. |
| Release engineering | WP0, WP12–13 and the release history cover CI scripts and dependencies, wire examples, setup and security guidance, package candidates, README demo, installed TUI matrix and sandbox evidence. | Carry forward partial S-2 and open installed checks separately. No release claim follows from this audit. |

### What already survives

- `session.ts:46–70,107,148–151` wraps `DurableTaskState` in `SessionData` and guards saves. `core/state.ts:209–250,916–937` already carries pending edits, operation, messages, inventory, durable notes, objective, loop and findings. `core/durable_file.ts:65–70,117–154` separates atomic replacement from optional sync. `core/operation_runner_persistence.ts:117–124,379–383,463` adds workspace binding and recovery locks. An atomic file alone cannot coordinate several stores.
- `agent.ts:1068–1073,1141–1158,1671–1692,3009–3027` saves and restores findings and checks retained objective requirements. `core/findings.ts:116–167` condenses and indexes observations. `agent.ts:4390` and `core/compaction_record.ts:17–48,87–114` retain archive provenance. `core/tool_output_mask.ts:1–13` already offers opt-in request masking and retrieval. A transcript digest cannot tell whether a historical invariant still holds on today's tree.
- `knowledge.ts:9–44,67,157–160,254–256,287–308` persists project knowledge in `.nexus/knowledge.json`. Manual entries shadow promoted suggestions by key. The trusted export iterates the visible list and labels manual source freshness unknown. `knowledge_suggestions.ts:38–90,247` and `knowledge_session_evidence.ts:155–182` support reviewed evidence. `slash/catalog.ts:135` exposes `/knowledge`. `agent.ts:4737–4799` isolates independent reviewers and marks project knowledge unverified. Missing pieces include a shared prompt quota, global scope, explicit supersession and a reliable link from child observation to current candidate.
- `index.ts:746–767` provides model-free change verification. The [goal audit](GOAL_REDESIGN_V1_4_2.md?plain=1#L18) and [rules bridge](RULES_SYSTEM_V1_4_2.md?plain=1#L122) identify separate operation, session, gate and stage identities. A single composite CI decision remains proposed.

## Bounded storage and recovery

This section defines the v1 disk and admission contract for M1–3, C3, Q1 and DX1. The existing TypeScript sidecar owns repository access, authorization, persistence and prompt assembly. Rust defines matching data types for validation and display. All paths and examples below are proposed. Memory is untrusted context. It cannot grant permissions, alter the active goal, enable a tool, register a check or prove a pass.

### Layout and ownership

Use the executing host's home and the selected worktree root. Never copy global facts to an SSH host implicitly. Count binary KiB and serialized UTF-8 bytes including escaping, delimiters and final line feeds. Token equivalents here are estimates. Prompt caps below are independent hard admission limits.

| File | Hard limit | Write owner and visibility |
|---|---:|---|
| `~/.nexus/memory/user_facts.jsonl` | 4,096 B (~1,000 tokens) | Private operator store. Explicit user facts only. No project details exported here automatically. |
| `.nexus/memory/facts.jsonl` | 16,384 B (~4,000 tokens) | Git-tracked shared facts. Parent publishes reviewed changes through the normal authorized edit path. |
| `.nexus/memory/working_state.json` | 4,096 B (~1,000 tokens) | Ignored, recoverable projection of one active session. |
| `.nexus/memory/sessions/<session_id>.json` | 1,536 B each | Ignored. Keep ten most recent completed or explicitly checkpointed sessions, one digest per ID. Recall at most two. |
| `.nexus/memory/archive/evicted.jsonl` | Excluded from admission | Ignored. One protected displaced fact per line. Proposed operational limit 1 MiB, prune oldest whole records on overflow. Never include in prompts, search-based recall, summaries or child snapshots. |

Use the existing protected operator state directory for global eviction history under `~/.nexus/memory/archive/evicted.jsonl` with the same limits. Project state never receives global evictions. Explicit deletion purges matching archive records and suppresses legacy reimport. Do not promise deletion from Git history.

**Ignore initialization.** On trusted writable initialization or the first approved memory write, automatically merge this marked block into `.nexus/.gitignore` before creating any project runtime file. Preserve unrelated lines, line endings and permissions. Update one owned block atomically and idempotently. Refuse malformed or duplicate markers. Never mutate during read-only inspection or frozen review.

```gitignore
# BEGIN Nexus memory v1
/memory/*
!/memory/facts.jsonl
/memory/working_state.json
/memory/sessions/
/memory/archive/
# END Nexus memory v1
```

Check effective Git behavior using `git check-ignore --no-index -v` and separately check tracked paths via `git ls-files`. A nested exception cannot reopen an excluded ancestor. This checkout's `.gitignore:51` ignores `.nexus/`. When that rule applies, preview an operator-approved root change that ignores all other entries while reopening only the required directories and files. For this recursive exclusion use the following replacement, retaining the nested-directory guard when it was previously present.

```gitignore
**/*/.nexus/
/.nexus/*
!/.nexus/.gitignore
!/.nexus/memory/
/.nexus/memory/*
!/.nexus/memory/facts.jsonl
```

Preserve existing nested exclusions elsewhere when replacing a recursive rule. Confirm with tracked, untracked and sensitive sibling fixtures. If unavailable, denied, already tracked runtime data or conflicting policy, report `MEMORY_IGNORE_UNSAFE` and keep runtime projections in private session state only. Never force-add, untrack or stage anything. Show both shareable files for review. In a non-Git workspace use private session state and mark sharing unavailable.

Require regular files under canonical roots. Reject links, traversal, reparse escapes, duplicate normalized paths, unknown owners and unsafe private permissions. Runtime directories and private files use 0700/0600 or equivalent ACLs. Store only redacted content. Skip untrusted project memory until workspace trust is established. Bound reads before parsing. Quarantine invalid inputs logically with path and line diagnostics, never silently repair or truncate the source. Leave unrelated memory tiers available.

### Authority and atomic checkpoints

**M1 · Working state.** Extend the next compatible `DurableTaskState` version with `workingSet`. Keep the objective, checks, operation and receipts authoritative in their existing stores. A session references an operation by workspace, operation ID and committed revision. Its projection carries the following fields.

| Field | Producer and invariant |
|---|---|
| `version, revision, sessionId, operationRef?, workspaceId, worktreeId` | Monotonic revision per owner. Include host identity and canonical root. Reject mismatched or ambiguous resume. |
| `objectiveRef, outstandingRequirementIds, stage, rulePlanDigest` | Rebuild from the ledger, GOAL3 and RULES3. Preserve explicit operator limits, charged active use, last attempt and stall history by reference. |
| `baseHead, candidateTree?, changedPaths[], invariants[]` | Recompute paths from the owned workspace. An invariant names its check ID, candidate and authenticated evidence reference. Unsupported snapshots remain unknown. |
| `blockers[], nextAction?, pendingEffectRef?, findingRefs[], pins[]` | Typed reasons and stable IDs. Distinguish pending approval, interrupted effect, stale proof, stall and failed check. A suggested action has no execution authority. |

On each settled batch, steering change, approval transition and pre-compaction boundary, acquire the existing owner lock, compare revision, protect sensitive data and commit via private atomic replacement with durable sync. Persist effect intent before dispatch and correlate completion by ID. For linked operations commit the authoritative operation first, then its session reference. Archive originals before publishing a compacted snapshot. A failed required write pauses with `PERSISTENCE_FAILED`. Never discard the previous recoverable state.

`--continue` resolves the latest eligible session in this workspace, `--resume` selects one explicitly and `/goal resume` resolves its owning operation. Reconcile the link under lock before inference. A newer committed operation can rebuild a lagging projection. A missing owner, conflicting revision or uncertain effect requires reconciliation without replay. Recompute candidate and rule bindings, authenticate current receipts, demote stale invariants and preserve unresolved obligations. Reattach the same stall controls and exclude downtime. No memory quota creates a turn or time limit. Legacy sessions rebuild known fields only. Unknown required versions open read-only.

The protected `workingSet` above is the authoritative recovery index. Its fields never expand the small public JSON schemas below. Save the snapshot digest, host, worktree, owner, source witnesses, trust decisions, fact revisions and pending effects in protected state. Use `session.ts:148–154`, `core/state_store_guard.ts:15` and `core/durable_file.ts:117–154`. Atomic rename and durable sync are distinct. Request sync at commit boundaries and surface failures, including unsupported directory durability.

Serialize project writers per canonical worktree, global writers per operator, and session writers per owner, acquiring locks in that order when combined. Compare the expected file digest under the lock. Re-read on conflict. Never merge changes over an unknown revision. Prepare complete bounded files before publishing. Journal intent and expected old/new digests privately, write same-directory temporary files, sync, rename and sync the directory. Complete the archive and rotation idempotently by transaction ID before marking the journal settled. After a crash finish matching intents or stop on conflicting bytes. No unsupported multi-file atomicity assumption.

Only the foreground lease owner may refresh `working_state.json`. Background sessions retain separate protected projections. Match session, workspace, worktree, branch and revision on activation. Regenerate wrong-session, missing or tampered mirrors from the protected checkpoint. Never restore authority from a checked-in file. A mirror failure reports degraded memory without losing the committed objective. Forks receive no write lease. Preserve GOAL3 bindings and active-only accounting per [goal resume](GOAL_REDESIGN_V1_4_2.md?plain=1#L151).

### Exact v1 JSON and JSONL

Proposed shared Rust contract in `core/src/memory.rs` exported from `core/src/lib.rs`, using existing Serde dependencies (`core/Cargo.toml:17–18`). Mirror it with strict TypeScript validators in proposed `cli/src/core/memory_schema.ts`. Ratatui only consumes the negotiated summary. Do not add a second writer.

```rust
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Category { Architecture, BuildEnv, UserCorrection, Invariant, Pitfall }

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source { UserExplicit, VerifiedFix, SubagentDistilled }

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemoryFact {
    pub id: String,
    pub category: Category,
    pub scope_paths: Vec<String>,
    pub statement: String,
    pub source: Source,
    pub confidence: f64,
    pub pinned: bool,
    pub tokens: u32,
    pub created_at: String,
    pub last_used_at: String,
    pub use_count: u32,
    pub supersedes: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkingState {
    pub session_id: String,
    pub active_goal: Option<String>,
    pub modified_files: Vec<String>,
    pub verified_invariants: Vec<String>,
    pub failed_attempts: Vec<String>,
    pub next_step: Option<String>,
    pub tokens: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionDigest {
    pub session_id: String,
    pub timestamp: String,
    pub branch: Option<String>,
    pub summary: String,
    pub touched_paths: Vec<String>,
    pub promoted_fact_ids: Vec<String>,
    pub tokens: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemoryCandidate {
    pub child_id: String,
    pub attempt_id: String,
    pub snapshot_id: String,
    pub category: Category,
    pub scope_paths: Vec<String>,
    pub statement: String,
    pub evidence_ref: String,
    pub confidence: f64,
}
```

- All fields required, including explicit `null` for absent options. Enforce presence and duplicate-key rejection before Serde option decoding. Reject extra keys, non-finite numbers, coercions, BOM, invalid Unicode and trailing content. Use UTF-8 compact JSON with one LF per object, no arrays around JSONL, no blank lines. Empty JSONL means no entries. Serialize in declared field order with canonical JSON scalar encoding shared by both codecs. Version the codec through the protected state and protocol capability `memory_v1`. Future incompatible versions require migration.
- IDs are case-sensitive opaque ASCII tokens matching `^[A-Za-z0-9_-]{1,128}$`. For unsafe legacy session filenames use a deterministic lowercase SHA-256 alias and keep the mapping private. Reject reserved filesystem names and case collisions. New fact IDs are fresh random 128-bit lowercase hex. Unique across visible tiers. Times are UTC RFC3339 with millisecond precision and Z. Require creation ≤ last use. New facts start with zero uses and last use equal to creation. Confidence is finite in [0,1]. Model-supplied provenance, pins, counters and scores have no authority.
- Category strings are `architecture`, `build_env`, `user_correction`, `invariant` and `pitfall`. Sources are `user_explicit`, `verified_fix` and `subagent_distilled`. Explicit entries start at 1.0, verified fixes at 0.9, reviewed child takeaways at 0.75. A verified fix requires current authenticated evidence. Store source hashes and expiry separately in the private index. Facts imported from Git without local witnesses require local review or revalidation. Exclude stale facts even if pinned. Default volatile environment freshness is 30 days.
- `scope_paths` uses the same relative POSIX glob grammar as RULES2. Empty means workspace-wide eligibility within trust boundaries. Empty global scope means operator-wide. Reject absolute paths, traversal and out-of-scope targets. Other path arrays contain literal relative paths. Deduplicate paths preserving recency for rolling lists, sort scope patterns by UTF-8 bytes. A detached HEAD uses `branch: null`. Strings are plain text with control characters removed. No command execution or Markdown import semantics.
- `active_goal` is a short display summary, `verified_invariants` holds current check IDs backed by authenticated evidence, `failed_attempts` stores normalized failure summaries and `next_step` is advisory. Digests contain a redacted summary and only actual promoted IDs. Never use the digest as a transcript or receipt. `tokens` records the estimated rendered item cost excluding the field itself. Recompute on admission with the selected route, including slot framing in aggregate. Never trust stored counters to admit content.
- Keep legacy `.nexus/knowledge.json` and `/knowledge` readable. Preview category mapping and source validation before explicit import. Preserve suggestion provenance, resolve conflicts by review and suppress duplicate injection through `KnowledgeGraph.exportPromptSection`. No silent writes on load.

## Deterministic writes and retention

**M2 · Reusable project and user facts.**

Apply this pipeline under the owner lock. A refused write leaves the previous store and archive unchanged.

1. **Validate signal.** Normalize to Unicode NFKC, trim and collapse whitespace for comparison. Reject empty or over 400 Unicode scalar values before and after normalization, secrets, raw stack traces (traceback header or consecutive language stack frames) and raw tool dumps. Require a concrete repository path, qualified symbol, or recognizable command with arguments in `architecture` and `build_env` statements. Validate references without executing commands. Report the exact rejection reason.
2. **Supersede.** A valid `supersedes` immediately removes the named active same-tier fact from the proposed set and inserts its successor in one transaction. Require explicit authority to replace a pinned entry or widen scope. Preserve its pin unless explicitly unpinned. Reject missing targets, cross-tier references, cycles, reused IDs and conflicting successors. Archive the old record only on success. Old facts never coexist with successors in admission.
3. **Deduplicate.** Within the same tier, category and normalized scope, case-fold the normalized statement, tokenize maximal Unicode letter, number and underscore runs and form a set of contiguous three-token shingles. For two short statements use unigram sets if either has fewer than three tokens. Compare exact text first, then `J = |A ∩ B| / |A ∪ B|`. Empty token sets require exact equality. At `J ≥ 0.80` coalesce into the existing ID without adding usage or confidence. Choose highest similarity then lexically smallest ID. Changed negation, literals, commands, symbols or path anchors require conflict review even at high similarity. A replacement colliding with a different active ID requires review. Never silently merge unrelated scopes.
4. **Enforce pins.** Pinned project records together may occupy at most 8,192 serialized bytes, including LF (50% of 16 KiB). Apply the same fraction to explicitly pinned global entries (2,048 B). All global facts remain prefix-eligible. Reject a pin or replacement exceeding its cap without displacing another pin. At publication preview prefix fit. Pins protect storage and cannot override admission or safety.
5. **Evict.** If the proposed project file exceeds 16,384 B, rank unpinned entries including the proposed entry by ascending score below, then oldest last use, then ascending ID. Evict whole records until at or below `floor(0.85 × 16384) = 13926` B. An exact-cap write does not evict. If the new fact would be evicted or no safe victim exists, return `MEMORY_FULL` with no mutation. The private user store rejects overflow with a prune suggestion. Never automatically discard explicit user guidance.
6. **Count use.** Take one UTC clock sample per transaction. Use fractional days, clamp future ages to zero and compute in f64. Round final scores to six decimal places, ties to even, before sorting. Increment once per fact per distinct admitted turn actually dispatched, saturating at u32 max. Retries, previews and parallel copies never inflate usage. Persist usage deltas in protected operator state keyed by fact ID and content digest. Fold into serialized values on the next authorized rewrite without double counting. Reads alone never dirty Git or invalidate the prefix.

```text
days_since_last_used = max(0, now_ms - last_used_at_ms) / 86400000
Score = (confidence * 2.0) + ln(1 + use_count) - (0.05 * days_since_last_used)
```

For example, confidence 0.75, zero uses and ten days idle yields 1.0. Evict it ahead of an equally fresh and equally used entry with confidence 0.9 (1.3). Archive entries remain excluded even when a query exactly matches.

**Rolling state.** Keep the newest five failed attempts and last 15 distinct modified paths in most-recent-first order. If the serialized projection still exceeds 4,096 B, discard oldest attempts, then oldest paths, then invariant references. Shorten display-only goal and next-step text at Unicode boundaries with a visible omission marker as a last resort. Keep the full private ledger. For a digest trim lowest-ranked touched paths, then promoted references, then shorten the summary to fit 1,536 B. Publish before pruning, retaining the ten newest by timestamp descending, session ID ascending on ties. Finish interrupted pruning on the next writable open. Never delete unrelated files. Disclose omissions and refuse an unrepresentable required identity.

## Prompt admission and operator control

### Three bounded slots

Integrate with `agent.ts:3045–3063` (`requestMessagesUnmasked` then `maskToolOutputs`), `4298,4390–4398` (retention and archive), and `4729–4837` (`buildSystemPrompt` and section references). Today the optional objective pin follows the first message. Preserve its gating requirements and avoid duplicating them in working memory. Build ephemeral tagged projections per request, never append them to stored chat, archive summaries or replay history.

| Slot | Ceiling | Content and placement |
|---|---:|---|
| 1 · Prefix | 2,000 tokens | At session start select eligible global facts then pinned project facts in stable ID order. Freeze exact rendered bytes adjacent to stable policy and global rules before volatile context. Omit mutable usage metadata. |
| 2 · Recall | 2,500 tokens | At each turn select unpinned project facts matching authorized active targets and up to two relevant session digests. Place after stable content before the working block. |
| 3 · Working | 1,500 tokens | Insert the latest bounded working projection immediately before the latest turn's first user message or autonomous turn boundary. Never split a tool request/result pair. Keep the user instruction authoritative. |

Across all slots enforce **6,000 tokens and 24,576 UTF-8 bytes (24 KiB)** including labels, escapes, separators and wrappers. Never borrow unused slot tokens. Count actual rendered blocks independently and check their combined serialization. Use the route tokenizer when available, otherwise a conservative one-token-per-UTF-8-byte bound with a visible estimate flag. Account for provider framing in full-request admission. Stored token hints and the four-bytes-per-token approximation cannot override either ceiling.

Take targets from explicit paths and authorized reads/edits as in RULES2. Disallow history from another principal, host, repository or worktree. Rank digests by descending count of shared target paths, same-branch preference, newest timestamp and ascending session ID. Exclude the current session and zero-overlap digests unless on the same named branch. Reserve space for the first two qualifying digests, then sort facts by matched path count, score and ID. Include whole items only. Record omissions. On no target only unscoped facts qualify. Never include archive contents.

Admission order:

1. Reserve provider output, tools, current request, policy, mandatory objective and verification obligations. Apply [RULES2](RULES_SYSTEM_V1_4_2.md?plain=1#L115) independently (32 KiB, 4,096 estimated tokens, 20% share). No memory allocation relaxes these checks.
2. Build Slot 1 once per session epoch, fitting the available bytes and tokens. Unselected pinned records remain inspectable. A new explicit correction, pin, unpin, supersession, deletion, trust change, invalid source, tool or route change starts a new epoch before the next request. Reuse the original bytes across ordinary turns and compaction. Resume only after revalidating the epoch digest. Never preserve an invalid fact for cache locality.
3. Reserve room for Working before filling Recall. On a smaller worker window or full-request overflow, drop Slot 2 first, then compact Slot 3 to `active_goal` and `next_step`. If still oversized omit the optional mirror and rebuild a smaller or empty Prefix under a new epoch. Retry standard admission and compaction using the existing capacity policy. If mandatory content cannot fit, surface `CAPACITY_REJECTED` before another inference. Record dropped slots and reasons. Never turn a memory shortage into a time or turn limit.
4. Rebuild after each compaction from validated sources. Preserve `assertLedgerRetained` and unsettled tools. Keep only provenance IDs, byte counts, estimates, hashes and omission reasons in `ContextInventoryItem` and inference manifests. Never let a retrieval tool bypass a child's profile filter.
5. After the model acts on a settled tool result over 2,048 estimated tokens, project a deterministic summary up to 512 tokens with exit, failing IDs, locations, counts, truncation, digest and retrieval ID. Retain paired calls and original protected output. Skip pending actions and retrieval results. Preserve explicit masking configuration. If retrieval is unavailable, disclose the gap and reacquire safely. Use original evidence for checks and stall comparison. Replace obsolete failures for a check with the latest attempt in the prompt.

### Child budgets and snapshot isolation

`core/roles.ts:13–16,31–39` defines `TeamRole`, `AgentRole` and `RoleProfile`. `core/specialist_profiles.ts:15–28,36–138` defines specialist contracts with existing total context limits. The budgets below apply to **all memory per child request combined**. Compute the minimum of the profile cap, slot limits, available worker input, existing specialist context and inherited restrictions. Count labels and all projected fields. Never subtract this allowance twice or multiply a parent's actual operator token allowance.

| Effective memory policy | Allowed read set | Tokens | Write and return authority |
|---|---|---:|---|
| `explorer` / `researcher` | `architecture`, `build_env` | 1,000 | Read-only. May return structured `MemoryCandidate` takeaways for parent review. |
| `implementer` / `coder` | `architecture`, `build_env`, `invariant`, `pitfall` within `authorized_scope` plus filtered Working | 2,500 | May propose an append to `failed_attempts` through the parent. Promote facts only after current candidate-bound `verify` passes and parent approval. |
| `test_writer` | `build_env`, `invariant`, `pitfall` | 1,500 | May submit `subagent_distilled` candidates at confidence 0.75 for parent review. No direct writes. |
| `security_reviewer` | `invariant`, `architecture` restricted to `authorized_scope` | 1,500 | Strictly read-only. Zero memory writes, deltas or candidates. Independent review evidence uses its separate channel. |
| Unknown or custom | Only `category == invariant && pinned == true` | 1,000 | Strictly read-only. Explicit operator configuration may change the bounded read policy. |

Map `semantic_explorer` to explorer and `researcher` and `implementer` directly. Treat `coder` and `explorer` as policy aliases. `test_writer` is a proposed task classification for a parent-authorized test-writing unit, never inferred from ordinary `tester` verification. Unmapped roles including `failure_debugger` fall back to the restricted policy. A policy match cannot create a dispatchable role, upgrade tool authority or bypass isolated reviewer mode (`agent.ts:4730–4742`). Frozen reviewers receive zero ambient memory. Only approved evidence explicitly included in their frozen contract may be shown.

For all roles intersect category, path, stage, host and tool authority. No raw digest summaries, global personal corrections, archive, sibling outputs or inherited parent prompt. Scope-filter Working down to authorized paths, permitted invariant IDs and safe task summaries. Omit ambiguous fields. Block direct memory-file access through child tools, nested delegation, injected workspace context and shell paths using existing access controls. If a backend cannot enforce isolation, refuse affected dispatch.

Example proposed operator-only `~/.config/nexus/nexus.toml` extension:

```toml
[memory.profiles.docs_reader]
max_tokens = 1200
categories = ["architecture", "invariant"]
pinned_only = true
```

Only a registered custom profile can use an exact-name override. Validate positive integer 1–6,000, known category values and boolean pin filter. Missing keys inherit restrictive defaults. Refuse invalid values, duplicate keys, project-provided overrides and attempts to grant write access or loosen built-in policies. Keep other TOML namespaces independent.

**M3 · Parallel dispatch protocol**

1. Before spawning, capture a single immutable parent revision for the whole batch including workspace, candidate, stage, rules, fact digests, working revision, role bindings and authorized scopes. Use the same snapshot for transient `core/spine_handlers.ts:1219–1272` and durable `core/operation_runner_execution.ts:846` admission. Run `prepareInputs` (`core/delegation_preflight.ts:36–100`) for `unified_diff` and `authorized_scope`. Memory cannot fill missing required evidence.
2. Derive individual filtered views before launch. On invalid required inputs, snapshot drift or scope failure apply `core/run_turn.ts:1216–1229,1283–1288` batch semantics. Launch zero affected siblings and distinguish invalid from not started. Bind each child to its admitted view for its lifetime. No late sibling writes become visible. On revocation cancel or re-admit under a fresh snapshot. A nested child can only narrow the inherited view.
3. Accept at most four candidates per successful authorized result, each with a statement of at most 400 characters and whole serialized size at most 2 KiB. Validate IDs, scope, source witness and attempt against parent-owned records. Derive source, confidence and final IDs at the parent. A failed implementer may return one sanitized failed-attempt delta even on check failure. Cancelled or malformed responses create no changes. Review dissent persists independently.
4. At the batch barrier order results by unit ID, attempt and source reference. Process each idempotency key (snapshot, child, attempt, candidate digest) once. Under the parent lock revalidate current sources, scope, receipts and target revision. Drop stale observations with a reason. Deduplicate against siblings and the latest store, present valid suggestions for review and publish approved changes as one authorized revision. A project fact edit changes the candidate and requires fresh qualification. Never let it certify itself.

### Commands and Ratatui

Extend `slash/catalog.ts:135` and `knowledge_command.ts` with `/memory`. Empty invocation aliases `list`. Require explicit confirmation of persistent edits and a fresh target digest. Inspection never initializes files. Show conflict, trust, budget and omission reasons without leaking private source bodies.

| Command | Effect |
|---|---|
| `/memory list [global\|project\|session]`, `/memory show <id>` | Display ID, tier, category, provenance, freshness, pin, scope, costs, slot and exclusion reason. |
| `/memory add <category> "<statement>" [--global] [--path <glob>]... [--supersedes <id>]` | Default project. Preview validation, duplicates and evictions. Record operator entry after confirmation. |
| `/memory pin <id>`, `/memory unpin <id>` | Persist a fact pin change after cap validation. Rebuild the next prefix epoch. Global facts stay prefix-eligible. |
| `/memory delete <id>` | Preview exact tier, fact, pin and archive matches. Require explicit confirmation even for an unpinned item. Under the owner lock recheck the revision, journal removal of the fact and matching archive records, persist the private legacy reimport tombstone and invalidate all affected snapshots. Suppress recall until recovery finishes. Report any incomplete purge. Cancel without changes. |
| `/memory prune [--dry-run]` | Preview expired, stale and redundant unpinned IDs, sizes and retained pins. Apply only on explicit confirmation with revision recheck. |
| `/memory promote <id> <AGENTS.md\|.nexus/rules/name.md>` | Preview a literal guidance diff. Require trusted confined target and explicit approval. Escape imports and frontmatter. Never synthesize executable checks. Reload RULES1–3 and invalidate affected proof. |
| `/memory inspect <subagent>` | Resolve a unique child/attempt ID. Show snapshot, profile, effective budget, redacted allowed IDs, omissions and pending disposition. Reject ambiguous, foreign or expired IDs. |

Negotiate optional `memory_v1` in `cli/src/protocol.ts` and `sidecar.ts:1609` session.state. Payload fields are `revision`, `session_id`, `estimated`, `prefix`, `recall`, `working`, `subagent`, `total_bytes` and `warnings`. Each slot supplies integer `used_tokens`, `limit_tokens` and `omitted`. Subagent is nullable and adds `child_id`. Show the selected child's own usage separately from the parent sum. Never transmit statements or commands in the summary.

Decode into `Event` in `core/src/bin/nexus_tui/protocol.rs:249,291`, retain on `live_state.rs:738` (`LiveState`), project through `live_view.rs:48` (`LivePresentation`) to `inspector.rs:31` (`InspectorData`). Example:

```text
Memory ~3,260/6,000
Prefix 1,200/2,000   Recall 1,600/2,500
Working 460/1,500    Subagent 780/1,000
```

At reduced width show total and warning count with `/memory` and the selected card's detail view. Keep goal, approval and receipt status accessible. Use plain labels in monochrome. Ignore unknown fields from newer peers, reject impossible counters and stale revisions, clear on detach, and hide unavailable data for legacy peers. Missing data never means zero use.

## Inference, delegation and review

### C3 and DX4 · Stable requests and role-based routing

Resolve the route before assembling context. Extend operator-owned `~/.config/nexus/nexus.toml` with optional entries referencing existing provider IDs. Example IDs and models below are illustrative.

```toml
[routing.roles]
planning = { provider = "local", model = "large" }
coding = { provider = "local", model = "large" }
search = { provider = "local", model = "small" }
memory = { provider = "local", model = "small" }
shell_summary = { provider = "local", model = "small" }
goal_review = { provider = "review", model = "judge" }
```

An explicit per-invocation model selection takes precedence for the role it targets. Unconfigured roles retain existing routing. Resolve provider IDs through `provider_file.ts:105–113` and validate origins and headers through `provider_safety.ts:24–95`. Reject unknown roles, inline credentials and project-supplied endpoint changes. Require explicit operator authorization for remote data transfer. An unavailable configured route returns a visible blocked reason. Never silently transfer prompts or credentials to another origin. Preserve independent review constraints. Memory extraction and shell titles remain deterministic by default. Use their routes only for explicitly enabled model-assisted summaries. Preserve source references and distrust generated text. Invoke subjective goal review only after required deterministic passes.

Keep role, model, provider ID and route revision in the request inventory. Revalidate on resume and invalidate affected review evidence on reviewer changes. Recompute capacity per route using `agent.ts:3329–3343` and existing operator overrides. Reuse existing parent accounting, cancellation and opt-in limits. Show the effective role and model without credentials.

Within a route, serialize fixed policy, global guidance, eligible pinned facts and tool definitions in stable adapter order. Preserve authorization boundaries and protocol message ordering. Move volatile counters and task deltas outside the reusable prefix. Compare exact serialized leading bytes, excluding transport headers. Scope fingerprints by host, workspace, principal, endpoint, adapter, model and active content digests. Rebuild on any mismatch. Store only digests and lengths for diagnostics. Do not persist raw prompts or transfer backend cache state between providers.

### DX3 · Live delegate inspection

Extend the existing `sidecar.ts:786` tool event and `cards.rs:274` status mapping with a negotiated child-detail stream. Enter opens the selected card and Escape restores its focus and scroll position. Show the live tool timeline, active rules and trigger reasons, redacted `authorized_scope` and `unified_diff` excerpts, hydration source, omitted data, approval, waiver and current gate. Compact mode uses a scrollable detail view with gate and waiver state pinned. Keep the composer draft intact.

Key events by session, parent call, child attempt and increasing sequence. Drop duplicates and previous-session events. On gaps request a bounded snapshot. Retain at most 128 events or 64 KiB per selected child, whichever fills first. Coalesce progress under pressure and preserve current decisions separately. Mark lost history visibly. Redact before emission and restrict each detail to the viewer's authorized scope. Unsubscribe on close. Older peers retain the summary card.

### Q3 · Hunk feedback before sealing

Bind each comment or rejection to the session, candidate, file identity, before/after digests and hunk context. Use `core/session_diff.ts:27–35,120` ownership and freshness. Ratatui sends an opaque hunk ID and intent. The workspace owner reconstructs the exact change from protected snapshots. Comments are review data. Show unresolved requests on resume and block sealing while a requested change remains open. A comment alone never applies an edit.

For rejection, preview the inverse patch and require confirmation. Under the workspace write guard, recheck ownership, file identity, index, candidate and context. Refuse stale, mixed-owner, binary, truncated, overlapping or ambiguous hunks without writing. Preserve unrelated edits and staging. Journal intent and a protected preimage before applying the exact inverse through the normal approval and sandbox path. Verify the resulting file digest. Offer undo only against the exact postimage. On interruption reconcile both digests before another write. Unknown outcomes require operator review.

Coordinate rejection and undo with Q2 under the same candidate guard. Block sealing during an unresolved edit, invalidate current proof on mutation, re-resolve rules and require new checks and applicable reviews. Historical receipts remain visible. Reopening the original tree through undo still requires fresh qualification.

## Quality and recovery contracts

**Child scope.** Exercise `security_reviewer` and `failure_debugger` from `core/specialist_profiles.ts:15–20`. Apply the test-writing policy only to explicitly classified units. The current specialist union has no `test_writer`. Derive a frozen manifest from authorized target paths, stage, rule digests and reviewed memory IDs. Revalidate before parallel admission and on new targets. A restricted child receives only its intersection. An isolated reviewer receives the authorized frozen review criteria and evidence through its existing contract, with no ambient workspace memory or instructions. Block when required criteria cannot be supplied safely. Return all required gates to the parent. A child cannot delete a gate or authorize a command.

**Composite receipt.** Extend GOAL3 and RULES3 with one canonical versioned manifest covering workspace, HEAD, final eligible Git tree, goal and rule definition digests, ordered check identities, exits and complete stream digests, required review identities and dispositions, subjective decisions and child evidence digests. Deduplicate identical executions while retaining every obligation. Require complete deterministic passes before subjective work. Reject missing, stale, denied, waived or incomplete mandatory evidence. Recheck candidate after each action and before sealing. Use the existing protected HMAC-SHA256 signer and read back the exact authenticated record. Memory and display strings cannot satisfy a gate.

Proposed `nexus verify --ci` uses the same resolver, runner and eligibility function against the same trusted inputs. Preserve ordinary model-free verify behavior. CI never prompts or silently invokes a model. Require bound authenticated review evidence when mandatory, otherwise return BLOCKED. Use existing verify exit mapping and versioned JSON reasons. Compare normalized manifests across modes, excluding run-specific IDs and timings from parity assertions. Never distribute a workstation key. A different trust domain must verify locally or report unavailable proof.

**Recovery.** Record owner, host, process identity, containment handle and operation generation before releasing a probe to run. Reap owned descendants on completion or cancel. After a crash require matching identity and exclusive ownership before cleanup. Linux PID reuse, unsupported identity on another platform or a lost SSH connection must leave uncertain resources untouched and visible. Recover through the owning host. Preserve dirty worktrees, pending approvals and failed evidence. A stale receipt causes re-verification without replaying an edit.

Roll out read-only projection first, then guarded writes, then new admission and UI. Disable optional projection on rollback. Preserve facts and archives, refuse unsupported active operations and retain all outstanding proof obligations. The [plan](v1.4.2/PLAN.md#operator-priorities) assigns implementation and negative controls.
