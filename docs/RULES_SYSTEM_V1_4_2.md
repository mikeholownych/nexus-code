# Nexus Code v1.4.2 — global and project Markdown rules

**Proposed design · Documentation only · Audited release/v1.4.2 at `bef36b3cb31a8d0f1bcae845be040c5a78996971`**

[Release plan](v1.4.2/PLAN.md#markdown-rules) · [Goal contract](GOAL_REDESIGN_V1_4_2.md) · [Qualification](v1.4.2/ACCEPTANCE.md#rules-qualification)

A developer should be able to ask which instructions reached the model, why a file activated a rule and which checks must pass before Nexus records verification. Use one resolver for those questions. Keep **discovery**, **prompt inclusion**, **check obligation** and **permission to execute** separate. A repository may declare a required check. Only the operator and applicable execution policy can authorize it.

## 1. Existing behavior and integration points

These are source observations at the audited commit. All new names, limits and behaviors in later sections are proposals.

| Area | Current implementation | Change required |
|---|---|---|
| Startup and discovery | `cli/src/startup_trust.ts:22–25,110–114,144` identifies the first candidate for the trust prompt and gates `trustedProjectRules`. `cli/src/git.ts:127–153` concatenates every nonempty AGENTS.md, CLAUDE.md, CODEX.md and .nexusrules at the workspace root, expands imports, scans and fences suspicious content and silently ignores read failures. | Share a metadata inventory between prompt and loader. Preserve trust and injection defenses. Surface unreadable and excluded sources. |
| Imports | `cli/src/project_rules.ts:5–18,24–41,63–88` defines `ExpandedRules` and `expandImports`. Trusted @path imports honor code fences, containment, cycles, depth 5, 64 KiB per import and 256 KiB total per expansion. | Extend confinement to direct sources and the global tier. Import limits alone do not cap assembled context. |
| Configuration | `cli/src/config.ts:85–119,442–451,523,693,730–758` loads environment and operator config.env/config.json, applies managed policy and separates workspace trust from authority. `cli/src/types.ts:87` defines `HarnessConfig`. No Nexus nexus.toml reader was found in cli/src or core/src. | Add a rules-only TOML reader. Do not grant a project control over operator settings. |
| Prompt and inventory | `cli/src/agent.ts:2049,4729–4745,4797,4836–4837` builds the system message, bypasses ordinary rules for isolated prompts and records one project_rules section as persisted_unverified. `cli/src/core/context_inventory.ts:4–38` defines `ContextInventoryItem`, trust, version, reason and token estimate. | Produce one traceable contribution per source, preserve isolated prompts and recalculate section digests. |
| Discovery and tools | `cli/src/core/context_discovery.ts:43,157,481,888` recognizes legacy instruction artifacts in task evidence. `cli/src/core/tool_pipeline.ts:120,403,703,1028,1228,1237` admits, confirms and executes tools and invalidates changed context. | Avoid double inclusion and activation from scanning alone. Resolve authorized targets before mutations and reconcile actual effects afterwards. |
| Compaction and review | `cli/src/agent.ts:3860–3877,3933,4260–4287` retains the system message and commits compaction during admission. `cli/src/core/quality_review_prompts.ts:43–68` independently freezes root and ancestor AGENTS.md from the base revision. | Replace the rule projection before admission. Never inject mutable candidate instructions into a frozen reviewer. |
| Commands | `cli/src/slash/catalog.ts:131`, `cli/src/repl.ts:465,1494`, `cli/src/slash/session_commands.ts:489–501` already expose /init. `cli/src/git.ts:156–176` creates a static template when absent. /onboard has a separate writing path in `cli/src/onboard.ts:145–148`. No /rules registration was found. | Extend the existing command and share a non-writing manifest scanner. Avoid the onboarding overwrite path. |
| Verification | `cli/src/goal_command.ts:52–104`, `cli/src/goal.ts:40–78,234–265` orchestrate a team and check ledger, tester and independent review. `cli/src/core/spine_handlers.ts:355–380,581–610` wraps command execution and calls the receipt eligibility helper. `cli/src/worktrunk/verification.ts:32–39,277–331,345–413` signs and validates worktree evidence. | Register checks in the proposed goal plan and in the shared receipt path. A slash handler alone cannot enforce either. |
| Inspector | `cli/src/sidecar.ts:1609` emits session.state. In `core/src/bin/nexus_tui/`, `protocol.rs:291–292`, `live_state.rs:738,1306`, `live_view.rs:48,542` and `inspector.rs:13–14,31–65,104–136,252–285` map session state to a 34-column rail auto-shown at 120 columns. | Add one compact summary next to the planned goal display. Preserve waiver, receipt and focus behavior. |

## 2. RULES1 — discovery, priority and configuration

### Resolution order

Anchor at the selected canonical workspace root, not the process cwd. Do not walk above that trust boundary even when the Git repository is larger. Resolve on the execution machine. For SSH this means the Linux user's home and remote workspace, without copying workstation rules or credentials. Each scope has a logical identifier and a host-native containment check.

| Priority, low to high | Source | Selection |
|---|---|---|
| 1 · Global | `~/.nexus/AGENTS.md`, then `~/.nexus/rules/*.md` | Use the recorded operator home. Only immediate lowercase .md children in the rules directory. |
| 2 · Project | `<root>/AGENTS.md`, then `<root>/.nexus/rules/*.md` | Apply configured compatibility names at this primary-file slot. Never recursively flatten nested projects. |
| 3 · Subpath | `<root>/<ancestor>/AGENTS.md` | Walk from the first directory below root to the target's containing directory. Inherit outer advice. Nearest applicable ancestor wins conflicts for that target. |
| 4 · Local | `<root>/AGENTS.local.md` | Load only when untracked and Git confirms it is ignored. Warn and skip tracked or unignored copies. Outside Git require an explicit operator-local opt-in. |
| 5 · Explicit | Current user instruction and authorized CLI selections | User intent wins guidance conflicts. Explicit flags win over inferred settings. Only typed controls change enforced policy. |

Within a module directory sort relative names by UTF-8 byte order, independent of locale and filesystem enumeration. Later guidance at the same scope wins if incompatible. Combine non-conflicting guidance. Preserve distinct path scopes for multi-file prompts. For sibling paths, do not let the order of reads decide precedence. Label path-specific blocks with their applicable roots. Coalesce identical source identities and sort applicable paths deterministically. Never infer a permission, waiver, wider sandbox, network access or reduced mandatory check set from prose. System constraints, managed policy and authorization remain binding above the entire guidance hierarchy.

Example for `src/api/router.rs` with `src/AGENTS.md` and `src/api/AGENTS.md`: both contribute under the project tier's inherited guidance, with the API file more specific. `src/ui/view.rs` never inherits the API file. If both are targeted, renderer labels and rule IDs must distinguish them. The local override and explicit prompt apply last.

### Proposed TOML schema

Operator defaults live in `~/.config/nexus/nexus.toml`. Trusted projects may provide `<root>/nexus.toml`. Both use the same section. These additions do not replace config.env, config.json or managed policy.

```toml
[rules]
instruction_files = ["AGENTS.md", "CLAUDE.md"]
max_bytes = 32768
max_tokens = 4096
```

- Parse a bounded, strict TOML document with a maintained parser. Validate only the rules namespace, reject duplicate or unknown rules keys and malformed input, report source and line without file bodies. Ignore unrelated tables without treating them as Nexus settings. No interpolation, environment writes, imports or executable values.
- Without an explicit list keep all four legacy root sources in their existing order. With a list, use only the first existing nonempty primary candidate at the project root and each eligible subdirectory. AGENTS.md must be first. Accept 1–8 unique literal basenames of 1–128 bytes. Disallow separators, globbing, traversal, AGENTS.local.md and config names. A read or decoding failure on a selected file is an error, never a silent fallback. Global primary stays AGENTS.md. Nested defaults are AGENTS.md only. Modules remain additive in both modes.
- Introduce `HarnessConfig.rules` with typed effective values, origin per field and a configuration digest. Read operator settings from the recorded home before any project source. Resolve defaults → operator → trusted project → explicit operator flags, then apply stricter managed ceilings. A project cannot expand an operator filename allowlist, change the home, grant trust, raise a limit, disable mandatory checks or select another root. Resolve each limit by minimum of applicable ceilings. Proposed CLI caps are `--rules-max-bytes` and `--rules-max-tokens`. Positive integers only, up to 262144 bytes and 32768 tokens respectively. Zero is invalid.
- No TOML or YAML parsing changes belong in the configuration environment loader. Failure in a relevant rules configuration leaves inspection available, blocks affected execution and identifies the invalid field. No silent downgrade to a smaller set of obligations. A permissions failure is distinct from an absent optional file.

### Resolver and trust boundary

Proposed TypeScript ownership under `cli/src/`: keep `project_rules.ts` as a compatibility facade, factor new modules under `rules/` for configuration, discovery, header validation, selection, projection and check planning. Use immutable records with runtime validation.

| Record | Required data |
|---|---|
| RuleSource | Stable ID from host/workspace scope, tier and relative path, root identity, origin, source and import digests, priority, trust, availability, diagnostic codes |
| RuleScope | Validated path globs, stage, ancestor root, ordered command definitions and schema version |
| RuleSelection | Generation, stage, normalized targets, per-source match reasons, active IDs, skipped/invalid IDs and check obligations |
| RuleProjection | Ordered source references, included bytes, token estimates, truncations, omissions, prompt section digest and warning reason |
| RuleCheckPlan | Frozen plan revision, stage history, triggering paths, source/command/approval digests, candidate binding, check IDs and mapped evidence |

Before trust, enumerate only safe project candidate names for the startup prompt. Do not read repository Markdown, project TOML, local overrides or imports. Global user guidance may apply independently, but cannot establish project trust. Use bounded regular-file reads, recheck opened identity and reject direct symlinks, reparse escapes, devices and path aliases into private state. Apply the existing scan and fencing policy to expanded content. Keep project and local text tagged as unverified input. Preserve restricted isolated system prompts and the independent reviewer's base-revision manifest. Never substitute live host or candidate files into those channels.

Retain @path syntax in instruction bodies, cycle detection, depth and code-fence behavior. Constrain project imports to the authorized root and global imports to the designated global rules directory. Deny credential, operation state and key material. Imports contribute prose only, never additional YAML commands or broader scope. A scoped module cannot be imported to evade its selector. Report refused or missing imports. Include imported byte digests in freshness checks. Do not treat global files as safe to expose to a remote model without the existing provider and privacy controls.

Bound enumeration to 256 module files per tier, 64 ancestor levels, 64 KiB per source, 8 KiB of header and 4 MiB total source reads per resolution. These are proposed input safety limits, separate from the rendered prompt allowance. Fail closed on an incomplete inventory that could hide required checks. Cache immutable metadata by host, workspace, authority and content identity. Revalidate on trust changes, watcher overflow, branch/worktree change, resume, profile change and before execution or sealing. Do not depend on mtime alone.

## 3. RULES2 — YAML scope and lazy activation

Example `<root>/.nexus/rules/20-api-tests.md`:

```markdown
---
paths: ["src/api/**/*.rs", "Cargo.toml"]
stage: test
verify:
  - "cargo test --workspace"
  - "cargo clippy -- -D warnings"
---
Preserve the API error format. Check both successful and rejected requests.
```

Only files in the two modular rules directories interpret frontmatter. Primary, fallback and local instruction files remain ordinary Markdown. Recognize an optional UTF-8 BOM, then an exact opening line of three hyphens and a matching closing line. Support LF and CRLF. No header means unrestricted paths, stage always and no checks. Strip the header before rendering, scanning and expanding body imports. Never interpret a later horizontal rule as metadata.

| Field | Validation and semantics |
|---|---|
| paths | Optional nonempty sequence of at most 64 nonempty strings of up to 512 bytes. Any match suffices. Match normalized workspace-relative paths with slash separators. `*` and `?` stay within a component. `**` as a whole component matches zero or more directories. Use case-sensitive matching on every host. Include dotfiles. Reject absolute paths, parent traversal, empty components, backslashes, negation and unsupported glob syntax. |
| stage | Optional single lowercase string `dev`, `test`, `release` or `always`. Default `always` bypasses the stage filter only. Path filtering still applies. |
| verify | Optional ordered nonempty sequence of at most 16 nonblank single-line command strings, each at most 4096 UTF-8 bytes. Only valid for test or release. Reject control characters, embedded NULs, aliases and dynamic templating. Parse as data. A command string is never evaluated during discovery. |

Use a restricted YAML parser supporting explicit scalar strings and block/flow sequences. Reject multiple documents, duplicate and unknown keys, nested mappings, anchors, aliases, tags, implicit non-string values and malformed delimiters. Do not reuse the scalar-only SKILL.md reader in `cli/src/skills.ts:396–403`. Report a safe relative filename, location and reason. Invalid headers must never turn into always-on text or make required checks disappear. Block affected verification on invalid or unreadable metadata. When scope cannot be determined, block certification for the workspace pending repair.

### Activation transitions

1. **Start.** Use dev for ordinary work. Explicit `--stage dev|test|release` selects the initial workflow. Use a typed workflow transition for test execution, /goal deterministic verification and release qualification. A release workflow visits test and then release, retaining the union of obligations. A dev or test flag cannot lower a required release workflow. Prose, filenames, pasted commands and tool output never trigger executable authority.
2. **Select.** Resolve explicit structured file references, declared deliverables and actual authorized tool targets. The predicate is stage match AND (no paths OR any target matches) AND ancestor applicability. Root and unscoped always rules are active at start. A declaration alone incurs no model tokens. Do not activate every file returned by search, directory listing, repository indexing or Git status.
3. **Read.** On a successful read, attach newly matched prose before the next model request that consumes the result. Record a failed read as a diagnostic, not a successful observation. For an explicit authorized target, activation can occur before the first request.
4. **Edit.** Resolve create, patch, delete and both sides of rename before mutation. If a newly relevant rule was absent when the model proposed a write, suspend that proposal, project the rule and obtain a fresh proposal under the updated context. Preserve tool-message pairing. Never execute the stale request automatically. Resolve missing paths via their nearest existing parent and reject root escapes. Denied targets never trigger out-of-scope reads.
5. **Reconcile.** Opaque shell actions may touch files unknown at admission. Compare the actual candidate delta to the baseline and incorporate newly affected paths before any further verification. Project newly triggered prose before the next model request. Invalidate prior acceptance and require fresh review of the changed candidate under these rules before certification, even when no further edit is planned. If affected paths cannot be established, block certification. Do not infer a complete target set by splitting shell text. Run a final full check of changed, untracked, renamed and deleted paths.
6. **Expire.** Retain a path match for the current turn while relevant. On compaction or a new turn rebuild from still-pinned targets and the current stage. Reattach a dormant match when touched again. Preserve the accumulated verification target set for the entire candidate even after prose expires.

### Budget and compaction

Rule text limits govern prompt capacity only. Rule activation must never install time or turn ceilings. Execution defaults to unlimited across goals and their delegated work. Preserve explicit operator limits, Ctrl+C and deterministic stall detection.

One shared default ceiling is **32768 UTF-8 bytes and 4096 estimated tokens**, whichever binds first. Reserve generation, tool results, the latest operator request, mandatory policy and pinned goal state first. Limit the actual rules share further to at most 20% of remaining input capacity. Use the active model's admission estimator with a conservative byte-based fallback. Count actual rendered headers, labels, separators, fences, imports and warnings. Never double-charge identical rendered contributions. Report both per-source estimates and the measured aggregate.

- Resolve metadata and required checks independently of the prose allowance. Reserve admitted unscoped always instructions first. Within each retention class allocate higher-priority relevant material first, then render in low-to-high precedence order. Prefer whole sections. At a safe paragraph boundary truncate only advisory prose, with an explicit omitted-byte marker. Never split UTF-8 characters, code fences or injection wrappers. Omit a whole block if safe truncation is impossible.
- Reserve warning space before fitting text. Report INCLUDED, PARTIAL, OMITTED or INVALID per source. If a required always block or essential safety wrapper cannot fit even after compaction, pause with RULES_CONTEXT_LIMIT before inference. Never silently discard pinned instructions. If no safe warning fits in the prompt, show it through the CLI and inspector. A check remains due even when its prose is omitted.
- Rebuild one tagged rules section on admission, replacing its previous projection. Do not append rules to ordinary history. Preserve pinned always blocks across compaction. Re-evaluate path-scoped always rules by target. Recompute system-section references, prompt digest and `ContextInventoryItem` entries before committing admission. Keep inventory content-free with source version, freshness, trust, activation reason and estimated tokens. Exclude inactive rule bodies from summaries and passive repository context.
- Archive before committing compacted history. Restore metadata and recompute from authorized files on restart or model switch. A changed source invalidates the prior projection and any dependent verification. Prevent duplicate injection during repeated compaction. Avoid storing local or global rule text in exported traces.

## 4. RULES3 — deterministic verification and receipt binding

Integrate with the [goal state machine](GOAL_REDESIGN_V1_4_2.md#3-g1--state-machine-and-hybrid-verification), its [signed completion contract](GOAL_REDESIGN_V1_4_2.md#hmac-sha256-binding) and the normal verification path. This requires implementation of the proposed GOAL1 and GOAL3 interfaces. Current `goalStatus` does not perform these checks.

1. **Register automatically.** At admission, enumerate rule metadata independently of the prompt. At every test or release transition, resolve matching checks over the union of explicit targets, relevant reads, planned edits and actual candidate changes. Convert entries into required `OperationVerificationCheck` definitions using `cli/src/core/operation_verification.ts:11–22,33,79`. Use the workspace root cwd, effective verifier deadline and a stable rule ID plus ordinal. Preserve scope, command and trigger provenance. A release candidate must satisfy its applicable test checks too.
2. **Freeze and extend.** Freeze identities, source and import digests, stage, effective configuration, plan version, exact commands and their approved origin before execution. Resolve in policy order, then explicit goal checks, then applicable rule source order and YAML list order. Deduplicate only identical execution semantics including cwd, command bytes, environment, authority, timeout, candidate, purpose and coverage. Keep every referring requirement. Neither local prose, `--verify` nor a model can remove a mandatory check.
3. **Authorize separately.** Rule metadata requests work. Folder trust admits instructions, not arbitrary execution. Reuse existing execution policy, sandbox, approval and hook checks. Show source, command, cwd, host, scope, effect and reason. Bind authorization to the reviewed definition and approved context. A new or changed command needs fresh authority. Noninteractive, denied or unavailable authority yields BLOCKED / RULE_CHECK_UNAPPROVED. Never run checks during /rules, /init, status, history replay or prompt construction.
4. **Protect the oracle.** Compare current definitions with a trusted pre-edit baseline, including removed files, changed globs, local/global changes and imports. A candidate cannot remove its own check by editing the rule. New matches extend the plan and invalidate the prior verdict. Changed, weakened or missing definitions produce RULE_PLAN_CHANGED pending explicit reconciliation. Keep old obligations until a reviewed replacement revision exists. Store amendments durably. No rerun of checks on an uncertain candidate until recovery resolves effects.
5. **Execute once per qualifying candidate.** Use the goal deterministic runner or the same shared pre-receipt coordinator for ordinary turns. Run required checks sequentially on the frozen deliverable with cancellation, time limits, redaction and bounded evidence. Check identity and material inputs before and after each command. Persist exit, signal, timeout, stream digests, execution counts and reasons as defined by GOAL1. Exit zero is required. No tests, filtering or reduced coverage cannot discharge a test obligation. Build/lint success has only its declared meaning. No model evaluator on a failed or incomplete deterministic plan.
6. **Seal only valid proof.** Introduce one mandatory decision before any relevant call to `recordVerificationIfEligible` or other worktree record writer. Reject incomplete inventory, unapproved, failed, skipped, timed out, unknown or stale obligations. Recompute current scope under the same worktree identity before signing. Include a canonical rules-plan digest, ordered results and evidence bindings in the goal manifest. For non-goal proof use an equivalent versioned, domain-separated manifest linked to the signed verifier identity. Never use an unsigned optional metadata field as authority. Keep existing deliverable, key, signature and worktree checks.
7. **Revalidate on reads.** Validate the authenticated manifest against current effective global, local, stage and project rules as well as branch, HEAD and tree. A changed ignored override or user rule may leave Git identity unchanged. Report RULES_STALE or RULE_PROOF_MISSING and refuse current qualification when required obligations cannot be proved. Old records remain historical. Where no rule checks apply, preserve existing eligibility and do not manufacture a new requirement. A test receipt cannot satisfy release-only obligations. Never send the signing key to the UI.

Example: an agent edits `src/api/router.rs` during dev. The example module stays out of the dev prompt. The test transition registers both Cargo commands. If tests pass and Clippy fails, the attempt records one pass and one failure, performs no subjective evaluation and issues no successful receipt. Removing the module before retry triggers reconciliation. A docs-only candidate that never targeted the API has neither command from this module.

## 5. RULES4 — developer commands and Ratatui

### Inspection

```text
/rules
/rules list
/rules show <id>
/rules explain <relative-path> [--stage dev|test|release]
/rules list --json
```

The default reports current contributors, active check obligations, exclusions and totals. List includes available, inactive, shadowed, invalid and omitted entries. Enumerate nested candidates lazily on explicit list requests only, with bounded pagination and an incomplete-inventory indicator. Never claim complete enumeration after an error. Show displays the source's sanitized metadata, import chain, effective scope, approval state and footprint. Explain simulates a target and stage without changing activation, granting trust, persisting decisions or running commands. Restrict inspection to the authorized root and redact sensitive paths. Use one shared handler and consistent read-only routing in both REPL and sidecar.

```text
Rules 3 active / 5 available · 920 est. tokens · 1 warning
global   AGENTS.md                    always          210
project  AGENTS.md                    always          470
project  rules/20-api-tests.md        test + path     240
subpath  src/ui/AGENTS.md             inactive          0
local    AGENTS.local.md              not ignored       0
Checks   2 required · 1 awaiting approval
```

JSON schema v1 contains generation, stage, normalized targets, status, available/active/included counts, known-complete flag, byte/token totals and caps, warnings and entries. Each entry contains ID, tier, sanitized relative source, applicable roots, reasons, stage, matched paths, trust, projection status, estimated tokens, check IDs and disposition. No raw content, private key material, secrets or absolute home paths. Distinguish an inactive rule from an active rule whose prose did not fit.

### Initialization

Extend existing /init rather than registering another handler. Preserve creation of a missing root AGENTS.md and the no-overwrite guarantee. Add `/init --preview` for read-only inspection and `/init --rules` for explicitly creating missing module templates in an existing project. For a fresh workspace, propose the root and modules together. On an existing root, plain /init reports what exists and offers the missing-module action.

- Read bounded Cargo.toml, package.json, workspace manifests, lockfile names and CI configuration as data only. Identify available scripts, language roots and CI steps. Never execute build scripts, interpolate workflow expressions, call a model or download dependencies during scaffolding.
- Present a deterministic proposed file list and source of recommendations. Generate root guidance and relevant `.nexus/rules/10-development.md` and `20-tests.md` examples. Include release instructions only when supported by observed inputs. Keep uncertain commands commented in prose. Require explicit review before writing executable verify metadata. Scaffolding never constitutes execution approval.
- Offer a separate preview to ignore `/AGENTS.local.md` in repository ignore rules or Git's local exclude file. Never create a local override, modify tracked ignore files or write global configuration silently. Refuse writes without trust and workspace write permission. Use exclusive creation, check containment at open, reject links and races, preserve existing bytes, report individual outcomes and allow safe rerun after partial failure. No deletion of pre-existing files.

### Inspector

Add an optional, capability-negotiated `rules` summary to `session.state` (`cli/src/protocol.ts:122–146`). Carry generation, workspace/session identity, sequence, active count, estimated tokens, warning count, omitted count and budget state. Omit file text and command bodies. Recompute on stage, target, trust, source, compaction and budget transitions. Coalesce repeat values. Ignore stale generations and out-of-order messages. Unknown or unsupported peers must not show zero active rules.

Decode into optional Rust session state, retain it on LiveState and project it via LivePresentation into InspectorData. Show one line such as `Rules 3 · ~920 tok · !1` adjacent to the goal block. Use text plus existing warning tone. Prefer `Rules 3 · ! budget` at reduced width. Never push receipt or waiver information out of a short drawer. Use a deduplicated status notice pointing to /rules when the rail is hidden. No focus changes, automatic expansion or additional navigation mode. Clear on detach or session change.

## 6. Delivery, migration and acceptance

Implement behind a versioned rules capability. Start with read-only parity comparisons against the existing root loader. Roll out discovery before prompt changes. Do not advertise executable rules until every applicable receipt path enforces the plan. Before that point, a detected executable obligation must visibly block affected qualification. Rollback preserves rule files and frozen task records. An older writer must refuse an unsupported rules-bound goal rather than completing it without its required checks.

| Case | Planned coverage | Pass condition |
|---|---|---|
| R01 | Existing and fallback modes, conflicting globals, multiple ancestor levels and sibling targets, shuffled directory enumeration | Byte-stable ordering, nearest rule by target, no cross-project or cross-host leakage |
| R02 | Trust refusal, ignored versus tracked local files, imports, cycles, direct and indirect escapes, changing file identity, configuration errors | No unauthorized content read or elevation. Explicit failure diagnostics. Legacy compatible sources preserved |
| R03 | Exact byte and token boundaries, multibyte text, fenced content, tiny context, repeat admissions | Both limits held, each source charged once, omissions visible, pinned overflow pauses |
| R04 | YAML block and flow lists, CRLF, duplicate keys, tags, aliases, malformed metadata and glob cases | Identical host decisions, valid example matches direct and nested API files, invalid input never grants execution |
| R05 | Reads, staged edits, rename/delete, unrelated search hits, stage transitions and shell-detected changes | Lazy projection at the right boundary, no stale write dispatch, no missed obligation |
| R06 | Compaction, restore, branch/model switch, scope expiration and frozen reviewers | Always guidance survives exactly once, paths reattach on touch, stale and candidate-controlled instructions excluded |
| R07 | Goal and ordinary verification, duplicate commands, refusal, no tests, partial failure, timeout, cancellation, changed definitions | Every mandatory check mapped, no unauthorized execution, no evaluation or seal on failure |
| R08 | Real linked checkout, changed ignored local or global rule, restart, tampered manifest, previous peer and different stage | Exact signed binding required. Tree match alone is insufficient. No silent downgrade |
| R09 | REPL/sidecar inspection parity, JSON, untrusted manifest, dry run, concurrent initialization and repeated invocation | Stable redacted inspection, no command execution and byte-identical existing files |
| R10 | Rust state and rendered frames, installed PTY widths 85/119/120/140, short heights, NO_COLOR, stale events and goal coexistence | Correct count and warning, no clipped proof, preserved focus and graceful older-peer behavior |

Extend the existing suites in `cli/test/` for project_rules_imports, startup_trust_prompt, context_discovery, context_inventory and goal lifecycle. Add dedicated schema, permissions, shell-effect, protocol and PTY fixtures. Run affected TypeScript files on Node 22/24 with isolated homes, compile, run affected Rust tests and clippy, then repeat operator scenarios on exact installed artifacts. Update user manual, command help, TOML examples, protocol ledgers, migration guidance and trust/verification documentation. Preserve every failed attempt. See [release tracking](v1.4.2/PLAN.md#markdown-rules).
