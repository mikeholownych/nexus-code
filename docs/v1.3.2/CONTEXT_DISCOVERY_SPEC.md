# Nexus Code v1.3.2: Repository-Grounded Context Discovery Specification (`V132-14`)

**Status:** Active implementation specification for `v1.3.2` (`codex/v132-durable-execution`).
**Baseline inspected:** Worktree `/home/mike/nexus-wt/v132-durable-execution`, branch `codex/v132-durable-execution`, `HEAD` `716a9385558d905a66eec46c542b31bdc437f91e`, with pre-existing uncommitted `V132-10` (`F-01`..`F-08` + Git boundary), `V132-11` (diff visualization), `V132-12` (collaborative concurrency), and `V132-13` (verified task completion & recovery) changes preserved verbatim.

---

## 1. Objective and Scope Boundaries

Help Nexus find, verify, maintain, and use the exact repository context required to complete engineering tasks accurately — without asking users to repeatedly explain the codebase, without flooding the context window with irrelevant/generated/stale text, and without implying exhaustive repository understanding from a bounded search.

**Explicit Non-Goals:**
- No embeddings service, vector database, background daemon indexer, or external code-graph dependency.
- No competing knowledge store or parallel task ledger (extends `ObjectiveLedger` additively, reusing `DurableStateManager`, `SessionDiffTracker`, `capability_availability.ts`, `injection_scanner.ts`, and `task_contract.ts`).
- No provider-specific prompts, proprietary APIs, or large-context-window assumptions; local and cloud inference share the identical Nexus-side contract.
- Does not close `V132-05` (`NOT_ESTABLISHED`), `V132-06` (`BLOCKED`), or activate `V132-09` in runtime.

---

## 2. Evidence-Backed Audit of Current Context Discovery (`CD-01`..`CD-07`)

| Gap ID | Code Path Inspected | Observed Gap / Failure Mode | Impact |
|---|---|---|---|
| **CD-01** | `cli/src/core/context_inventory.ts:19-80`; `cli/src/core/objective.ts:207-245` | `ContextInventorySnapshot` is content-free token provenance only (no paths, symbols, line ranges, content hashes, or epistemic status). `ObjectiveLedger` has no durable task-scoped context evidence model. | Retrieved repository evidence, architectural constraints, and what was *not* inspected are lost across compaction, provider switches, and restarts. |
| **CD-02** | `cli/src/core/capability_availability.ts:107-117`; `cli/src/lsp.ts`; `cli/src/core/capability_definitions/{code_search,lsp}.ts` | Search, symbol, and LSP tools are exposed independently with no deterministic 5-stage discovery workflow and no structured LSP-availability check with explicit fallback reporting. | When LSP is unavailable (`--read-only`, untrusted workspace, `--sandbox`, or missing server), callers lack a unified fallback that distinguishes LSP-observed definitions from lexically inferred references. |
| **CD-03** | `cli/src/embeddings.ts:23-36`; `cli/src/core/capability_definitions/code_search.ts` | `tokenizeCode()` splits on `_` only (misses camelCase/PascalCase) and treats generated files (`dist/`, `*.d.ts`, `@generated`, `DO NOT EDIT`), vendored dependencies, fixtures, stale docs, and real source equally. | Discovery misses relevant implementation/test files or retrieves similarly-named generated/vendored files and stale docs, displacing task-critical context. |
| **CD-04** | `cli/src/git.ts:126-148`; `cli/src/agent.ts:3866-3871` | `getProjectRules()` injects `AGENTS.md`/`CLAUDE.md`/`CODEX.md`/`.nexusrules` without scanning via `scanForInjection()` or fencing untrusted content. `scanForInjection()` runs only on tool responses. | Malicious instructions embedded in repository docs, comments, or instruction files can enter context unlabeled; retrieved repository text must always be treated as untrusted data, never authority. |
| **CD-05** | `cli/src/core/state.ts:1163-1182`; `cli/src/core/objective.ts:1086-1125` | `recoverTaskStateLocked()` reconciles `validationChecks` on offline changes, but previously retrieved file/symbol evidence has no per-file hash or branch/worktree check and is never marked stale on edit, branch switch, or restart. | Agent acts on stale code snippets or outdated constraints after another actor edits a file or switches branches. |
| **CD-06** | `cli/src/core/session_diff.ts`; `cli/src/core/task_contract.ts` | No pre-implementation **Context Evidence Map** links relevant source, tests, constraints, callers, existing user/external edits (`V132-12`), generated-file boundaries, and explicit unknowns — nor connects post-edit changes back to initial evidence and `V132-13` validation checks. | Engineers cannot inspect why Nexus chose specific files/constraints before edits or verify what was left uninspected. |
| **CD-07** | `cli/src/slash/workspace_commands.ts:441-746` | `/context` exposes only `inspect` (token inventory) and `maturity`, with no command to run, inspect, or refresh task-scoped repository context discovery. | Users must manually locate and re-explain relevant files, tests, and constraints on every task or resume. |

### Reference Coding (XERJ)
- Queried local XERJ node (`opencode` and `goose` corpora):
  - `goose` (`documentation/docs/guides/context-engineering/using-goosehints.md:118`): loads nested `AGENTS.md`/`.goosehints` up to repo root, but treats them as trusted prompt instructions without injection scanning or workspace-root symlink confinement — **adapted Stage 1 instruction discovery concept, rejected trusted injection**.
  - `opencode`: no task-scoped evidence map or LSP-with-explicit-fallback discovery engine surfaced in the indexed corpus.
  - Sanitized field report previewed locally via `xerj feedback --dry-run` only (no external submission per constraint #5).

---

## 3. Task-Scoped Context Evidence Model (`cli/src/core/context_discovery.ts`)

Stored additively as `ObjectiveLedger.context?: TaskContextLedger` (backward-compatible v2 task state, protected by `redactTaskStateForPersistence`, and compactly pinned in `renderPinnedLedger()`):

- **`ContextEvidenceItem`:**
  - Identity & provenance: `id`, `repositoryId`, `workspacePath`, `worktreePath?`, `branch?`, `headSha?`, `path` (workspace-relative POSIX), `symbol?`, `startLine?`, `endLine?`, `contentSha256`.
  - Classification: `fileKind` (`implementation | test | config | manifest | instruction | schema_contract | dependency | doc | generated | vendor | unknown`), `generated: boolean`, `vendored: boolean`.
  - Epistemic & task linkage: `reason`, `criteriaIds?`, `epistemic` (`observed | inferred | user_provided | unresolved`), `retrievalMethod`.
  - Untrusted-data safety: `excerpt?` (bounded, secret-redacted, injection-scanned), `untrustedInjectionSuspected?: boolean`, `injectionFindings?: string[]`.
  - Freshness: `retrievedAt`, `stale: boolean`, `staleReason?`, `invalidatedAt?`.
- **`CapabilityTraceRecord`:**
  - `{ capability, status: "used" | "fallback" | "unavailable" | "failed" | "denied", reason?, fallbackUsed? }`.
  - Explicitly records every capability posture decision (via `evaluateCapabilityAvailability()` from `V132-10`) and any LSP/search failure or fallback — never represents a failed or unavailable capability as successful analysis.
- **`ContextContradiction`:**
  - Flags conflicting sources (e.g. generated copy vs canonical source file, duplicate symbol definitions across files, or doc/comment claims that disagree with implementation/tests).
- **Explicit Coverage Limits & Metrics:**
  - `notInspected: string[]` (excluded directories, file/byte/token budget caps, unreadable/symlink-escaping paths).
  - `unknowns: string[]` (untraced callers, unavailable LSP semantics, unresolved compatibility questions).
  - `metrics`: `filesScanned`, `filesExcluded`, `itemsRetained`, `irrelevantExcluded`, `estimatedTokens`, `staleItems`, `durationMs`.

---

## 4. Five-Stage Deterministic Discovery & Ranking

1. **Stage 1 — Workspace Profile & Untrusted Instructions:**
   - Identifies canonical workspace root, Git repo/branch/HEAD (graceful non-Git fallback), languages, manifests (`package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `Makefile`, `tsconfig.json`), build/test scripts, and instruction files (`AGENTS.md`, `CLAUDE.md`, `CODEX.md`, `.nexusrules`).
   - Extracts compatibility constraints and project conventions as untrusted data scanned with `scanForInjection()`; suspected prompt-injection lines are stripped/fenced and flagged without ever altering execution policy, approvals, or sandbox settings.
2. **Stage 2 — Term & Symbol Search with Source-First Ranking:**
   - Splits query terms across camelCase, PascalCase, snake_case, kebab-case, and file path tokens.
   - Walks workspace strictly within canonical root (refusing escaping symlinks, secret files `.env`/`*.pem`/`*.key`, binaries, `.git`, `node_modules`, `target`, `dist`, `build`, `coverage`, `.nexus`), respecting bounded file/byte caps and recording `notInspected` when capped.
   - Detects generated files by path and header markers (`@generated`, `DO NOT EDIT`, `auto-generated`) and down-ranks/excludes generated, vendored, and unrelated similarly-named files unless explicitly targeted.
   - Pairs matched implementation files with corresponding tests (`*.test.*`, `*.spec.*`, `*_test.*`) and relevant configuration/schema files.
3. **Stage 3 — Symbol Definition & Caller Tracing (LSP + Explicit Fallback):**
   - Evaluates `evaluateCapabilityAvailability(lspDefinitionCapability, posture)` first.
   - If LSP is authorized and a live provider responds -> records `status: "used"` and adds definitions/callers as `epistemic: "observed"`, `retrievalMethod: "lsp_definition"`.
   - If LSP is denied by posture (`readOnly`, `!trusted`, `sandboxActive`) or unavailable/fails -> records explicit `CapabilityTraceRecord` (`denied | unavailable | failed`) with `fallbackUsed: "deterministic_lexical_symbol_trace"` and traces imports/callers deterministically, marking every fallback caller edge honestly as `epistemic: "inferred"`.
4. **Stage 4 — Bounded Targeted Ranges, Deduplication & Contradiction Detection:**
   - Captures focused line windows around matched definitions/tests/constraints within a strict `maxTokens` budget (default 4,000 tokens; configurable for smaller local-model windows).
   - Deduplicates overlapping line ranges in the same file, records budget-omitted candidates under `notInspected`, and flags contradictions (e.g. generated vs source duplicate symbols, or doc claims contradicting code).
5. **Stage 5 — Pre-Implementation & Post-Edit Context Evidence Map:**
   - `buildContextEvidenceMap()` joins `TaskContextLedger`, live freshness reconciliation, `SessionDiffTracker` 4-class provenance (existing user edits, other-session changes, unknown provenance), generated-file boundaries, and `V132-13` `ValidationCheckRecord`s (showing which initial context supported edited files and which validation checks verify the result).

---

## 5. Freshness, Untrusted-Content Defense, and Runtime Integration

- **Live & Resume Freshness (`reconcileContextFreshness`):**
  - Re-checks canonical workspace path, Git branch, `HEAD` SHA, and per-file SHA-256 hashes (symlink-safe, read-only) on `/context map`, `/context refresh`, and `DurableStateManager.recoverTaskState()`.
  - Marks modified/deleted/branch-drifted items `stale: true` with exact reason; preserves external/other-actor files verbatim.
- **Untrusted Repository Content Defense:**
  - `getProjectRules()` (`cli/src/git.ts`) scans loaded project instruction files via `scanForInjection()` and fences suspected injections with `fenceSuspected()`, preventing repository prose from masquerading as Nexus authority.
  - `discoverRepositoryContext()` scans every retrieved excerpt and instruction/constraint line with `scanForInjection()`, stripping/fencing malicious directives and flagging `untrustedInjectionSuspected: true` without altering policy, approval mode, or sandbox posture.
- **CLI / Slash Integration:**
  - `/context discover <query> [--json] [--max-tokens <n>]`
  - `/context map [--json]`
  - `/context refresh [--json]`
  - Preserves `/context inspect` and `/context maturity` verbatim.

---

## 6. Honest Limits

- Deterministic lexical caller fallback (`epistemic: "inferred"`) cannot resolve dynamic dispatch, aliased re-exports, or macro-generated call sites with type-checker precision; those are explicitly marked `inferred` alongside the LSP unavailability/denial reason.
- Prompt-injection detection (`scanForInjection`) is a deterministic heuristic defense-in-depth layer alongside structural authority/policy enforcement (`ExecutionSpine`, `AuthorityAdmissionEngine`, `ApprovalPolicy`); it never replaces hard tool/policy boundaries.
- `V132-05` (`NOT_ESTABLISHED`), `V132-06` (`BLOCKED`), and `V132-09` (out of runtime) remain unchanged until real local-provider and harness gates close.
