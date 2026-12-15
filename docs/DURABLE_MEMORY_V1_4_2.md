# Durable memory and verified continuity for v1.4.2

**Proposed design · 15 December 2026 · no implementation or qualification claimed.**
[Priority decisions](v1.4.2/PLAN.md#operator-priorities) · [Goal lifecycle](GOAL_REDESIGN_V1_4_2.md) · [Rule resolution](RULES_SYSTEM_V1_4_2.md) · [Acceptance](v1.4.2/ACCEPTANCE.md#continuity-and-quality-qualification)

A resumed task must answer four questions before spending inference. What did the user ask for? Which candidate is on disk? Which checks still apply? What action is safe next? An old finding can guide investigation. Only the current gate can establish verification.

## Release audit

Compared `v1.4.0` (commit `83c62d7ab`) with `origin/release/v1.4.1` (`6991f7679`) using first-parent history, non-merge subjects and the 183-file delta. The planning checkout `bef36b3cb` has the same tree as that release head. The remote v1.4.2 head checked for this audit, `5e91df7f7`, adds a Yarn network allowlist entry, its test and changelog line. The unbounded execution slice is separate work in progress. Reconcile its schema versions at integration. Do not infer installed acceptance from merges. See [WP status](v1.4.1/PLAN.md#L3), [redesign](TUI_REDESIGN_V1_4_1.md#L7) and [changelog](../CHANGELOG.md#unreleased).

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
- `index.ts:746–767` provides model-free change verification. The [goal audit](GOAL_REDESIGN_V1_4_2.md#L18) and [rules bridge](RULES_SYSTEM_V1_4_2.md#L122) identify separate operation, session, gate and stage identities. A single composite CI decision remains proposed.

## Memory ownership and format

**M1 · Working state.** Extend the next compatible `DurableTaskState` version with `workingSet`. Keep the objective, checks, operation and receipts authoritative in their existing stores. A session references an operation by workspace, operation ID and committed revision. Its projection carries the following fields.

| Field | Producer and invariant |
|---|---|
| `version, revision, sessionId, operationRef?, workspaceId, worktreeId` | Monotonic revision per owner. Include host identity and canonical root. Reject mismatched or ambiguous resume. |
| `objectiveRef, outstandingRequirementIds, stage, rulePlanDigest` | Rebuild from the ledger, GOAL3 and RULES3. Preserve explicit operator limits, charged active use, last attempt and stall history by reference. |
| `baseHead, candidateTree?, changedPaths[], invariants[]` | Recompute paths from the owned workspace. An invariant names its check ID, candidate and authenticated evidence reference. Unsupported snapshots remain unknown. |
| `blockers[], nextAction?, pendingEffectRef?, findingRefs[], pins[]` | Typed reasons and stable IDs. Distinguish pending approval, interrupted effect, stale proof, stall and failed check. A suggested action has no execution authority. |

On each settled batch, steering change, approval transition and pre-compaction boundary, acquire the existing owner lock, compare revision, protect sensitive data and commit via private atomic replacement with durable sync. Persist effect intent before dispatch and correlate completion by ID. For linked operations commit the authoritative operation first, then its session reference. Archive originals before publishing a compacted snapshot. A failed required write pauses with `PERSISTENCE_FAILED`. Never discard the previous recoverable state.

`--continue` resolves the latest eligible session in this workspace, `--resume` selects one explicitly and `/goal resume` resolves its owning operation. Reconcile the link under lock before inference. A newer committed operation can rebuild a lagging projection. A missing owner, conflicting revision or uncertain effect requires reconciliation without replay. Recompute candidate and rule bindings, authenticate current receipts, demote stale invariants and preserve unresolved obligations. Reattach the same stall controls and exclude downtime. No memory quota creates a turn or time limit. Legacy sessions rebuild known fields only. Unknown required versions open read-only.

**M2 · Reusable facts.** Extend `KnowledgeGraph` and `KnowledgeSuggestions` with a versioned adapter. Use `.nexus/memory/facts.v1.json` for explicitly shared, reviewable project data and `~/.nexus/memory/facts.v1.json` for private operator facts on the executing host. Create files only on explicit writes. No automatic repository staging or remote transfer. Keep session observations in the private session store. A global fact requires explicit operator scope and must exclude project-specific details.

```json
{
  "version": 1,
  "revision": 7,
  "facts": [{
    "id": "f17", "scope": "project", "key": "build.workspace",
    "kind": "build", "text": "Run workspace checks from the repository root.",
    "sources": [{"path": "Cargo.toml", "sha256": "<file digest>"}],
    "status": "reviewed", "supersedes": "f11",
    "reviewedAt": "2026-12-15T10:00:00Z", "expiresAt": "2027-01-14T10:00:00Z"
  }]
}
```

- Validate UTF-8, version, unique IDs, scope, normalized lowercase ASCII keys and acyclic same-key predecessors. Support architecture, build, environment and root-cause kinds. Allow relative, contained regular sources or protected evidence IDs. Skip unsafe links, malformed data, oversized files over 1 MiB and facts over 2 KiB with diagnostics. Never follow a project pointer into a global store. Enforce existing trust and redaction on read, write, export and display.
- Compare scope, key and SHA-256 of canonical kind, normalized text and sorted source identities. Coalesce identical observations. On explicit replacement atomically supersede the prior revision. A conflicting observation becomes a pending suggestion, never a silent overwrite. Concurrent writers compare revisions and re-read on conflict. Tombstones suppress deleted legacy entries. Do not rewrite legacy data on load. Keep `/knowledge` operational through the adapter and preview any explicit import.
- Check source hashes at selection and resume. Missing, expired, unverifiable or changed references exclude a fact from automatic projection. Require an expiry for volatile environment facts, default 30 days. Show unbound legacy facts for manual review. Prefer current scoped project entries over global entries of the same key. No pin bypasses expiry, redaction, reviewer isolation or rules. Separate user assertions from observed evidence.

**M3 · Child findings.** At a settled successful child result accept up to four structured observations of 512 bytes each. Require child and attempt IDs, profile, scope digest, candidate, source locator and digest, claim text and disposition. Validate source visibility in both scopes and resolve against the frozen input. Deduplicate by attempt and source/claim digest. Sort concurrent returns by unit ID then source order. Keep only references in the working set. Missing, cancelled, stale or malformed results yield diagnostics and zero automatic facts. Preserve negative review dispositions in the gate independently of extraction. No transcript import, additional model call or automatic promotion.

## Prompt admission and operator control

1. At admission build one protected working block with current objective, obligations, blockers and candidate references. Reserve response, tool and mandatory rule capacity using existing admission. Reconstruct after compaction from the committed revision. If essential context still cannot fit, explain the capacity failure before inference. Never silently trim a requirement.
2. For optional memory use the smallest of 8 KiB, 1,024 estimated tokens and 5% of the effective input window, further limited by free space. Apply bytes and tokens independently, including headers. Sort by explicit pins, current target matches, project then global, breaking ties by stable key and ID. Admit whole entries only. Report skipped counts. Keep the RULES1 32 KiB ceiling separate and avoid double injection through the legacy exporter.
3. After the model acts on a settled tool result over 2,048 estimated tokens, project a deterministic summary up to 512 tokens with exit, failing IDs, locations, counts, truncation, digest and retrieval ID. Retain paired calls and original protected output. Skip pending actions and retrieval results. Preserve explicit masking configuration. If retrieval is unavailable, disclose the gap and reacquire safely. Use original evidence for checks and stall comparison. Replace obsolete failures for a check with the latest attempt in the prompt.
4. **C3 · KV-cache-friendly prefix.** Serialize stable policy, tool schemas and eligible global rules consistently within each adapter. Freeze selected stable facts only while trust, source, route, model, tools and scope digests match. Put changing paths, working state and usage after the stable portion. Invalidate before dispatch on drift. Measure identical leading bytes and actual provider telemetry separately. Claim no cache speedup from byte equality alone.
5. Offer `/memory` and `/memory show <id>` with scope, freshness, origin, inclusion reason and estimated cost. `pin` and `unpin` affect the session. `prune --dry-run` lists stale IDs, then confirmed prune writes tombstones. `promote <id>` previews a literal Markdown diff for `AGENTS.md` or a named modular rule. Require explicit acceptance and unchanged target digest. Escape frontmatter and imports, never synthesize executable checks. Reload through RULES1–3. Denial changes nothing.
6. Negotiate a content-free sidecar summary with revision, included count, stale count, omitted count and token estimate. Display `Memory 3 · ~410 tok · 1 stale` beside rules when space permits. Collapse to one warning and `/memory` in a compact viewport. Preserve approval, receipt and waiver rows. Drop stale session events. No new UI authority.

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

**Child scope.** Exercise `security_reviewer` and `failure_debugger` from `core/specialist_profiles.ts:15–20`. Apply the contract to any future test writer. The current specialist union has no `test_writer`. Derive a frozen manifest from authorized target paths, stage, rule digests and reviewed memory IDs. Revalidate before parallel admission and on new targets. A restricted child receives only its intersection. An isolated reviewer receives the authorized frozen review criteria and evidence through its existing contract, with no ambient workspace memory or instructions. Block when required criteria cannot be supplied safely. Return all required gates to the parent. A child cannot delete a gate or authorize a command.

**Composite receipt.** Extend GOAL3 and RULES3 with one canonical versioned manifest covering workspace, HEAD, final eligible Git tree, goal and rule definition digests, ordered check identities, exits and complete stream digests, required review identities and dispositions, subjective decisions and child evidence digests. Deduplicate identical executions while retaining every obligation. Require complete deterministic passes before subjective work. Reject missing, stale, denied, waived or incomplete mandatory evidence. Recheck candidate after each action and before sealing. Use the existing protected HMAC-SHA256 signer and read back the exact authenticated record. Memory and display strings cannot satisfy a gate.

Proposed `nexus verify --ci` uses the same resolver, runner and eligibility function against the same trusted inputs. Preserve ordinary model-free verify behavior. CI never prompts or silently invokes a model. Require bound authenticated review evidence when mandatory, otherwise return BLOCKED. Use existing verify exit mapping and versioned JSON reasons. Compare normalized manifests across modes, excluding run-specific IDs and timings from parity assertions. Never distribute a workstation key. A different trust domain must verify locally or report unavailable proof.

**Recovery.** Record owner, host, process identity, containment handle and operation generation before releasing a probe to run. Reap owned descendants on completion or cancel. After a crash require matching identity and exclusive ownership before cleanup. Linux PID reuse, unsupported identity on another platform or a lost SSH connection must leave uncertain resources untouched and visible. Recover through the owning host. Preserve dirty worktrees, pending approvals and failed evidence. A stale receipt causes re-verification without replaying an edit.

Roll out read-only projection first, then guarded writes, then new admission and UI. Disable optional projection on rollback. Preserve facts and archives, refuse unsupported active operations and retain all outstanding proof obligations. The [plan](v1.4.2/PLAN.md#operator-priorities) assigns implementation and negative controls.
