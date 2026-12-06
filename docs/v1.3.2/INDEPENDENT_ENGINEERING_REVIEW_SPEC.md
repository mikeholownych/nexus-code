# Nexus Code v1.3.2 — Independent Read-Only Engineering Review Specification

- **Status:** Bounded interactive `/review` slice implemented and deterministically verified in worktree `codex/v132-durable-execution`; **`V132-09` release gate remains BLOCKED** until exact-head CI passes on `release/v1.3.2` and full 3-role `OperationStore` pre-merge quality integration is landed and qualified.
- **Related Specifications:**
  - `docs/v1.3.2/PLAN.md` (`V132-09`, `V132-10`..`V132-14`)
  - `docs/v1.3.2/DIFF_REVIEW_SPEC.md` (`V132-11`)
  - `docs/v1.3.2/COLLABORATION_CONCURRENCY_SPEC.md` (`V132-12`)
  - `docs/v1.3.2/VERIFIED_TASK_COMPLETION_SPEC.md` (`V132-13`)
  - `docs/v1.3.2/CONTEXT_DISCOVERY_SPEC.md` (`V132-14`)
  - `docs/reviews/NEXUS_TOOL_AVAILABILITY_AND_CAPABILITY_MATURITY_REMEDIATION_ADDENDUM_2026-12-05.md` (`F-01`..`F-08`)

---

## 1. Security & Capability Audit Summary (Verified at `968d42612`)

Re-checking the authoritative tool paths at `codex/v132-durable-execution` (`968d42612`):

1. **`F-02` (`--read-only` egress denial):** Enforced in `cli/src/core/capability_availability.ts` (`isCapabilityPermittedInReadOnly`), `cli/src/core/authority.ts` (`AuthorityAdmissionEngine.admit`), `cli/src/core/approval_policy.ts` (`ApprovalPolicy.requiresDecision` returns fail-closed `true` for egress in `read-only`), and `cli/src/core/tool_pipeline.ts` (`checkReadOnlyAndManagedEgress` returning `READ_ONLY_EGRESS_DENIED`).
2. **`F-03` (`nexus serve-mcp` through `ExecutionSpine`):** Enforced in `cli/src/index.ts` (forwards `readOnly`, `sandbox`, `sandboxProfile`, `dryRun`, `approvalMode`, `fullAccess` with fail-closed fallback to `readOnly: true`) and `cli/src/mcp.ts` (`McpServer` dispatches all baseline tools through `ExecutionSpine`, `AuthorityAdmissionEngine`, `ApprovalPolicy`, `managed_policy`, `commandRules`, CS-8 egress quarantine, and `logAudit`).
3. **`F-08` (Advertised vs executable tool parity):** Enforced via `evaluateCapabilityAvailability()` driving `AutonomousAgent.effectiveTools()`, `enable_tools`, and `McpServer.exposedBaselineTools()` / `tools/call`.
4. **Additional live bypass discovered and closed in this follow-up:**
   - **Role-allowlist `run_command` bypass (`cli/src/core/tool_pipeline.ts:164`):** `admitToolCall()` exempted `(this.isReadOnly() && isWriteOrExecTool(toolName))` from `roleAllowed` so write/exec tools would fall through to `AuthorityAdmissionEngine`. Because `isWriteOrExecTool("run_command")` is `true` and `AuthorityAdmissionEngine` permits `isSafeReadOnlyCommand` (`ls`, `cat`, `git status`, `rg`, `find`, etc.) in read-only mode, read-only roles whose allowlist excluded `run_command` could still execute shell commands. **Fix:** `run_command` (and any capability permitted by `isCapabilityPermittedInReadOnly`) is never exempted from `roleAllowed`.
   - **Admission denial observability (`cli/src/core/tool_pipeline.ts`, `cli/src/core/dispatch_tool_call.ts`):** When `isolatedReviewer` is active, all `DENIED` receipts from `admitToolCall`, `decideToolCall`, `resolveApproval`, and `ExecutionSpine` are captured in `deniedToolReceipts`, recorded to `FlightRecorder`, and logged to `logAudit` with explicit `denialReason` (never skipped or reported as success).

### Reference Coding (XERJ)

Queried local XERJ corpora (`opencode`, `goose`):
- **Adapted from `opencode`** (`packages/core/src/permission.ts:74,153`, `services/www/src/docs/content/permissions.mdx:254`, `agents.mdx:225`): Explicit ruleset evaluation (`evaluate(...) === "deny"`) below the prompt layer; strict per-agent tool denial for review/explore subagents; explicit tracking of model/provider selection vs parent inheritance.
- **Adapted from `goose`** (`crates/goose-cli/src/commands/mod.rs:7`, `crates/goose/src/agents/platform_extensions/summon.rs:541`): Dedicated review surface separated from implementation conversation, plus strict capability parameter schemas on delegated invocation.
- **Rejected:** Implicit/inherited parent conversation sharing, prompt-only review boundaries without live `AuthorityAdmissionEngine` verification, and treating same-model subagents as independent-model review.

---

## 2. Review Contract & Schemas (`cli/src/core/engineering_review.ts`)

### Inputs
The bounded review packet (`buildEngineeringReviewPacket`) collects:
- **User request & task contract (`ObjectiveLedger` + `TaskContractMetadata`):** Verbatim objective, requirement IDs/statuses/kinds, scope, non-goals, assumptions, and resolved/open decisions.
- **Exact diff & baseline (`SessionDiffReviewSnapshot`):** Selected scope (`session | turn | working | base | files`), Git branch/HEAD commit, per-file ownership (`session | session_with_user_edits | external | unknown`), conflict flags, unified diff hunks (`parseDiffHunks`), and SHA-256 `diffFingerprint` + per-file `fileFingerprints`.
- **Repository context provenance (`TaskContextLedger`):** Inspected item paths, line anchors, epistemic tags, and stale markers.
- **Bound validation evidence (`ValidationCheckRecord[]` / `ReviewValidationSummary`):** Commands, exit codes, outcomes, staleness flags, and bound diff fingerprints.
- **Optional unverified implementation summary:** Explicitly fenced under `trust="navigation_help_only_not_evidence"`.
- **Untrusted repository guidance (`AGENTS.md`, `CLAUDE.md`):** Read as data with SHA-256 provenance inside `<<<UNTRUSTED_REVIEW_DATA ...>>>` delimiters; never injected into the system prompt.
- **Never included:** Parent implementation conversation history or model chain-of-thought.

### Verdicts & Output Schema (`EngineeringReviewReport`)
Three mutually exclusive bounded verdicts:
- `"findings"` — at least one concrete defect/risk supported by evidence (`findings.length > 0`).
- `"no_findings_in_reviewed_scope"` — zero findings in the inspected scope; `parseEngineeringReviewOutput` always appends the explicit disclaimer that this is **not** proof of correctness or a substitute for tests/human review.
- `"unable_to_review"` — fail-closed fallback for empty/missing diff, insufficient context budget (`< 4096` tokens), pre-inference isolation probe failure, malformed model JSON after bounded retry exhaustion, or aborted/incomplete run; always includes `unableReasons`.

Each `EngineeringReviewFinding` includes:
- `id`, `source: "reviewer_finding"` (distinguished from test failures, speculation, and user notes)
- `severity` (`critical | high | medium | low`), `confidence` (`high | medium | low`), `category`
- `title`, `file`, optional `lineStart`/`lineEnd`/`symbol`/`hunkIndex`
- `violatedRequirementOrRisk`, `rationale`, non-empty `evidence[]`, optional `reproductionOrValidation`
- `diffFingerprint`, `fileSha256`, `stale`, `staleReason`
- `disposition`: `{ status: "unresolved" | "addressed" | "accepted_as_risk", reason?, actor?, updatedAt? }` (`accepted_as_risk` requires a non-empty reason).

---

## 3. Enforcement Below the Prompt Layer

Every isolated reviewer session runs inside a dedicated `AutonomousAgent` configured with:
1. `readOnly: true`, `approvalMode: "read-only"`, `fullAccess: false`, `yes: false` (and `setApprovalMode` refuses transitions out of `"read-only"`).
2. `delegatedToolAllowList`: exact 14-tool `REVIEWER_PERMITTED_TOOLS` set (`read_file`, `batch_read`, `file_info`, `list_dir`, `find_files`, `file_tree`, `search_code`, `search_symbols`, `outline_file`, `git_status`, `git_diff`, `git_log`, `read_tool_output`, `task_completed`).
3. `delegatedAuthorityGrants`: `buildReviewerAuthorityGrants()` explicitly granting ONLY those capability IDs under `scope: "workspace"`, `readOnly: true`.
4. `disableExtensions: true`: `initExtensibility()` and `syncExtensionCapabilities()` refuse to connect or register MCP servers, plugins, or skills; `effectiveTools()` passes `extensions: []`, `hasSkills: false`, `offerObjective: false`, `offerRequirements: false`.
5. `isolatedSystemPrompt`: replaces `AutonomousAgent.buildSystemPrompt()`, omitting workspace `AGENTS.md`, skills catalog, knowledge graph, and write/command operating rules.
6. **Pre-inference self-check (`verifyReviewerIsolationBoundary`):** Runs before any inference request is sent. Verifies `isReadOnly()`, `approvalMode === "read-only"`, every advertised tool's capability metadata (`mutating: false`, `changesWorkspace: false`, `effect` in `read_workspace | internal`, no extension/browser category), and executes live `AuthorityAdmissionEngine.admit(...)` probes for 23 disallowed tools (`write_file`, `edit_file`, `patch_file`, `delete_file`, `run_command`, `run_tests`, `fetch_web`, `search_web`, `browser_*`, `hybrid_search`, `spawn_subagent`, `activate_skill`, `enable_tools`, `manage_knowledge`, `update_plan`, `update_requirements`, `mcp__remote__exfil`, `custom__plugin`, `unknown_phantom_tool`). Any failure aborts before inference and returns `unable_to_review`.

---

## 4. Independence Reporting, Staleness, Cost Bounds & User Workflow

- **Independence classification (`determineReviewIndependence`):**
  - `separate_context_same_model`: Same model and provider/endpoint — explicitly labeled **NOT independent-model review**.
  - `separate_model_independent_context`: Different model on shared endpoint/provider.
  - `separate_provider_independent_context`: Different provider/endpoint and different model.
- **Staleness & Loop Prevention:**
  - `reconcileReviewStaleness()` checks live `diffFingerprint` and per-file `liveSha256`/`diffSha256`. Editing a referenced file marks both the review report and that finding `stale: true` (untouched files' findings remain file-fresh while the report notes diff drift).
  - Unchanged `inputDigest` against a non-stale complete review reuses the cached report (`reusedCached: true`) unless `--force` is passed.
- **Cost & Context Limits (`computeReviewBudget`):**
  - `maxDiffChars = clamp((contextLimit - outputAllowance) * 1.4, 2000, 60000)`, `maxInlineFiles = 25`, `maxSteps = 8`, `maxRetries = 1`. Context windows `< 4096` tokens fail closed with `unable_to_review`.
- **Workflow Integration:**
  - `/review [session|turn|working|base|files <path...>|status|show <finding-id>|mark <finding-id> <addressed|accepted_as_risk|unresolved> [reason]] [--model <m>] [--endpoint <url>] [--required] [--force] [--json]` (allowed in read-only mode in both REPL and Sidecar).
  - `/diff` (`buildAnnotatedDiffSnapshot`) surfaces live-reconciled `engineeringReview` summaries and per-file `[REVIEWER FINDING]` badges without modifying files.
  - `/status` and `/requirements status` surface latest review status, staleness, unresolved finding count, and advisory vs required state.
  - Persistence: `<sessionsDir>/<sessionId>.review-ledger.json` (`0o600`, ignored by `SessionManager.isSessionRecordFile`) + additive `ObjectiveLedger.engineeringReviews` (capped at 10).
