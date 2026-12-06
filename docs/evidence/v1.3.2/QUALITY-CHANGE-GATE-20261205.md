# V132-09 derived quality gate evaluator

**Status:** Historical schema/evaluator slice superseded by the 2026-12-06 worktree follow-up below. This document's original findings describe the earlier point in the branch; the follow-up records the current isolated worktree behavior and remaining gaps. This is not landed or live-provider evidence.

**Base:** `a43f0aa71e935ddd5e6c6aa7fd1bcc525d5d0bb5` (`codex/v132-quality-evidence-schema`), which contains the operation schema v16 evidence foundation.

## Behavior added

`cli/src/core/quality_gate.ts` derives candidate eligibility from an existing operation's `qualityChanges` record. The caller supplies the expected candidate binding digest and required check list from trusted configuration. The evaluator does not persist an `eligible` flag.

`OperationStore.createQualityChange` creates one bound record under the operation lock. `appendQualityChangeEvidence` adds check runs, reviewer reports, finding dispositions, and delivery attempts without replacing prior items or changing the binding. Repeating an identical create or append is safe after a lost acknowledgement; reusing an evidence ID with different content fails closed. The write is read back and compared before returning.

These APIs coordinate with the operation driver and other callers that hold the same operation lock. Direct `OperationStore.save()` calls and external edits do not use this append contract. The operation document remains a rewriteable snapshot, not an immutable or tamper-evident log.

- Each policy-required check needs a recorded latest run. Pending, failed, skipped, unavailable, cancelled, timed-out, and error outcomes block. `NOT_APPLICABLE` satisfies a required check only when policy explicitly allows it.
- Unexpected checks marked required in the record, duplicate policy IDs, and missing policy-required checks block.
- The latest run for each AI Slop, Security, and Code role must be submitted against the expected binding. Reviewer invocation IDs must be distinct and can be rejected when the caller supplies known implementation/previous-review IDs.
- Every finding in the current candidate and its directly tree-linked prior candidates from the same repository and workspace needs a closing disposition. A high or critical finding cannot be closed as accepted risk. `FIXED` must reference a submitted report bound to the current candidate; `REJECTED_WITH_REASON` requires the schema's nonempty reason.
- Ambiguous prior-candidate links fail closed. Disposition history is evaluated by timestamp; equal timestamps use the last stored entry.

The evaluator assumes it receives a schema-validated `DurableOperationState`, an expected digest computed from the frozen candidate, and policy read from a trusted source. It cannot establish those facts itself.

## Versioned reviewer report and frozen-context contract

Operation schema v17 added the prompt-native AI Slop, Security, and Code report fields, including prompt version, frozen base/candidate revisions, context digest, review status, role-specific fields, evidence ranges, limitations, and Code navigation coverage. Schema v18 extends the immutable quality binding with sanitized repository identity, task intent, acceptance criteria, and sorted repository-relative changed paths. New quality-change creation refuses a record missing any of that context, and its digest includes every field. A complete report must match the binding's base/candidate revisions and digest. Non-blocking limits can be disclosed in a complete report; missing material context must be reported as `INCOMPLETE`, which cannot satisfy review eligibility. Complete AI Slop reports may have no findings, but both top reasons must carry source evidence.

Schema migration preserves v16 summary findings and their prior digest, and preserves v17 structured reports with their prior digest, as `LEGACY_UNBOUND`; neither kind can count as a fresh review without the new frozen context. Migration copies quality records before modifying them, preserving the caller's input. Legacy binding hashes preserve the old v16/v17 field order when the added v18 context is absent, so migration does not invent a new binding or claim missing evidence.

The checked-in prompt outputs previously could not be represented faithfully by `QualityReviewRun`: AI Slop's two `topReasons` were incorrectly conflated with exactly two findings, and Security/Code report context, evidence ranges, and Code navigation were not persisted. Schema v17 addressed that representation gap. The full reviewer input binding was still missing repository identity, intent, criteria, and changed paths; v18 adds those fields. Neither schema version launches reviewers or establishes that their prompts were followed at runtime.

## Verification

From `cli/`, with a throwaway `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/quality_gate.test.ts` — **7 passed, 0 failed** on Node 24.11.1.
- `node --import tsx --test test/quality_change_schema.test.ts test/quality_change_store.test.ts test/quality_gate.test.ts` — **16 passed, 0 failed** after adding store APIs, before the v17 report-contract additions.
- `npm run typecheck` — **exit 0**.

The deterministic tests cover accepted complete evidence, missing and nonpassing checks, explicitly allowed not-applicable checks, stale bindings, reused and duplicate reviewer invocations, unresolved/high finding behavior, review after a fix, missing/duplicate required policy checks, locked creation, exact retry after acknowledgement loss, identity conflicts, and refusal while the operation driver owns its lock. Initial fixture failures exposed a schema requirement that reviewer finding locations be present; the fixtures were corrected and the focused suite then passed.

Final v18 frozen-context/report-contract verification, from `cli/` with a temporary `HOME` and `XDG_CONFIG_HOME`, on Node v24.11.1:

- `node --import tsx --test test/quality_change_schema.test.ts test/quality_change_store.test.ts test/quality_gate.test.ts` — **24 passed, 0 failed**.
- `npm run typecheck` — **exit 0**.
- `git diff --check` — **exit 0**.

## Still required at the original schema/evaluator slice

No live Nexus Change path creates/finalizes these records or supplies the frozen binding inputs; the required-check policy is not yet sourced from the base tree by an orchestrator; reviewers are not launched; read-only/no-delegation boundaries are not enforced; snapshot rewrites are not tamper-evident; eligibility is not connected to `nexus verify`, worktree integration, or merge; and stale evidence invalidation is not integrated into change mutation. No local-provider run or V132-05 task qualification is established by this slice. The evaluator is a reusable decision function and must not be treated as proof that its inputs are authentic or complete.

## Prompt source review

The three v1 prompt files were read and compared with the operation evidence types and validation on this branch. Their review boundaries are sound: they require frozen candidate context, treat repository content as untrusted, prohibit edits/commands/network/delegation, require concise evidence-based reports, and do not claim that an empty finding set proves correctness.

The checked-in prompt outputs exposed the following schema gaps, addressed across the v17 report contract and v18 frozen-context binding:

- AI Slop separates two `topReasons` from its findings and may return no findings; the v17 type stores both independently.
- Security and Code now retain `reviewStatus`, prompt version, base/candidate revisions, context digest, evidence ranges and limitations; Code also persists navigation coverage.
- Reports retain categorical confidence and use an explicit `INCOMPLETE` outcome; those reports are persistable but not eligible.
- The immutable quality binding includes commit revisions and the v18 repository identity, task intent, acceptance criteria, and changed paths; older bindings without these fields preserve their original digest and remain ineligible.

The prompts have received source review; they are not yet runtime-approved. The schema contract alone does not establish report authenticity, reviewer independence, or runtime adherence to the prompts.

## 2026-12-06 operation-runner integration follow-up

**Inspected revision:** base `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf` on `codex/v132-quality-change-gate`, plus the uncommitted worktree changes listed by `git status` at inspection. Nothing was committed, pushed, merged, tagged, or published.

The operation runner now calls the existing dedicated quality-role executor on the exact frozen candidate before `OperationGit.integrate()`. It materializes the candidate diff and verifies base-revision `AGENTS.md` blobs before building each role prompt. For each role, it persists `PENDING` before inference, routes through the existing durable operation inference-admission boundary, settles the attempt, validates the structured report against the frozen binding, and blocks integration on absent, incomplete, malformed, failed, unavailable, cancelled, timed-out, or unknown evidence. Existing submitted reports are reused only when their binding and instruction digest still match. A pending or unknown attempt is not silently replayed. The existing verifier integration remains a separate later step. Execution-time unit-verifier candidate identity is explicitly described as not proven to match the frozen candidate; it is not represented to reviewers as candidate-bound evidence.

The runner uses the current Nexus role allowlists and `readOnly` agent configuration, but this does not prove operating-system or provider-level write isolation, and the reviewers share Nexus-managed operation/workspace resources. Model diversity is preferred when qualified resources are available; if the catalog contains only one model, separate invocation IDs and fresh conversations do not establish model/provider independence. The current runner passes no trusted required-check list to `evaluateQualityGate` (`requiredChecks: []`); existing integration verification still executes separately after merge and can roll back on failure. Thus this is a review-backed pre-integration gate, not yet the complete trusted check + review acceptance process in the plan. There is no operator disposition/retry flow for findings or ambiguous attempts, no tamper-evident store against direct state-file edits, and no crash tests after provider dispatch or around reviewer-result settlement. A real child-process regression now kills the runner after the durable `PENDING` review intent and confirms that recovery blocks without resending that review.

Verification from `cli/`, with temporary `HOME` and `XDG_CONFIG_HOME`, on 2026-12-06:

- `node --import tsx --test test/quality_reviewer_runtime.test.ts test/quality_change_store.test.ts test/quality_gate.test.ts` — **28 passed, 0 failed**.
- `node --import tsx --test test/operation_release_acceptance.test.ts` — **11 passed, 0 failed**; includes real child-process kills at enqueue, after a persisted `PENDING` review intent, and after Git merge, successful recovery without rerunning completed source work or replaying the pending review, pending-before-review-dispatch assertions, and malformed-report merge blocking.
- `npm run typecheck` — **exit 0**.

These are deterministic local tests with mocked reviewer outputs; they do not establish local-provider quality, semantically independent review, provider-enforced read-only behavior, check-policy completeness, or V132-05 task qualification. V132-09 remains open.

## Follow-up: trusted check configuration binding

**Inspected revision:** `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf`, with the evaluator and regression changes below uncommitted.

The pure evaluator previously compared check IDs and outcomes but did not require its trusted policy to identify the exact frozen check manifest or exact configuration used by each latest run. `QualityGatePolicy` now requires the expected full-manifest digest, and each `RequiredQualityCheck` requires its expected configuration digest. The exported `qualityCheckConfigurationSha256()` helper uses the same digest calculation as frozen candidate creation. The evaluator blocks when the current trusted manifest differs from the frozen binding or when the latest run for a required check used another configuration. Existing missing, failed, skipped, unavailable and not-applicable handling remains separate. This prevents a valid passing receipt under a different check configuration from satisfying the policy, provided the caller derives expected digests from trusted configuration as required by the API contract.

Verification from `cli/`, using a temporary `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/quality_gate.test.ts test/quality_change_schema.test.ts` — **31 passed, 0 failed**.
- `npm run typecheck` — **exit 0**.

This is still a pure evaluator change. No operation lifecycle currently supplies the trusted digests or runs the checks, so the policy comparison is not yet a runtime acceptance gate. No full suite, CI run, live-provider run, or release-artifact check was performed for this follow-up.

## Reference coding

XERJ was queried against `nexus-cli` for operation persistence, verification, and quality-gate patterns. The index is `origin/main` only and may not include this unmerged schema branch. It located `OperationStore` and existing verification/quality paths; current branch source was inspected directly. No peer code was copied. Search output reinforced keeping the eligibility calculation pure and distinct from operation orchestration. A later lexical query for frozen review context returned no direct analogue, and `QualityChangeBinding` symbol lookup timed out; direct branch source and tests were used. The sanitized field report for that attempt was previewed and submitted.

## 2026-12-06 finding disposition and frozen integration recovery follow-up

**Inspected revision:** base `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf` plus uncommitted worktree changes. No commit, push, merge, tag, or publication was performed.

The worktree adds `nexus operation quality status <id>` for read-only inspection of saved changes, review runs, findings, current dispositions, and pending operation decisions. `nexus operation quality disposition <operation-id> <change-id> <review-run-id> <finding-id> <decision> --reason <text>` records an actor-attributed append through the existing `OperationStore.appendQualityChangeEvidence` API. The CLI requires a trusted writable workspace and a terminal confirmation; the actor comes from the local account name, not a command-line override. `FIXED` requires a submitted same-role review on a different current frozen candidate. Critical/high Security or Code findings cannot be accepted as risk. The original reviewer record is preserved.

The first integration run exposed that offering `resume_integration` for malformed reviewer output only re-evaluates unchanged invalid evidence and cannot make progress. The option is now emitted only when every current gate failure is a finding-disposition failure. Malformed, unavailable, timed-out, cancelled, failed, incomplete, and unknown reviewer outcomes remain stop-only; no command silently retries reviewer inference. When selected for a disposition-resolvable finding, `resume_integration` re-evaluates the frozen candidate and resumes only the queued integration path.

Verification from `cli/`, with temporary `HOME` and `XDG_CONFIG_HOME`, on 2026-12-06:

- `node --import tsx --test test/quality_disposition.test.ts test/quality_gate.test.ts test/quality_change_schema.test.ts test/quality_change_store.test.ts` — **42 passed, 0 failed**.
- `node --import tsx --test test/operation_release_acceptance.test.ts test/quality_disposition.test.ts` — **13 passed, 0 failed**; includes malformed-output stop-only behavior and existing process-recovery acceptance cases.
- `npm --prefix cli run build` — **exit 0** (TypeScript build and packaging scripts).
- `git diff --check` — **exit 0**.

No PTY-level CLI invocation test, provider-backed review, local end-to-end engineering task, required-check execution wiring, or independent review was performed. The quality evidence snapshot remains rewriteable by direct filesystem edits; this change does not provide tamper-evident storage. V132-09 remains incomplete.
