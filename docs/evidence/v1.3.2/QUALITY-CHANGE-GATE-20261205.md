# V132-09 derived quality gate evaluator

**Status:** Implemented as operation-store creation/append APIs plus a pure evaluator, with focused deterministic tests. This is an intermediate V132-09 slice, not a live review workflow or merge gate.

**Base:** `a43f0aa71e935ddd5e6c6aa7fd1bcc525d5d0bb5` (`codex/v132-quality-evidence-schema`), which contains the operation schema v16 evidence foundation.

## Behavior added

`cli/src/core/quality_gate.ts` derives candidate eligibility from an existing operation's `qualityChanges` record. The caller supplies the expected candidate binding digest and required check list from trusted configuration. The evaluator does not persist an `eligible` flag.

`OperationStore.createQualityChange` creates one bound record under the operation lock. `appendQualityChangeEvidence` adds check runs, reviewer reports, finding dispositions, and delivery attempts without replacing prior items or changing the binding. Repeating an identical create or append is safe after a lost acknowledgement; reusing an evidence ID with different content fails closed. The write is read back and compared before returning.

These APIs coordinate with the operation driver and other callers that hold the same operation lock. Direct `OperationStore.save()` calls and external edits do not use this append contract. The operation document remains a rewriteable snapshot, not an immutable or tamper-evident log.

- Each policy-required check needs a recorded latest run. Pending, failed, skipped, unavailable, cancelled, timed-out, and error outcomes block. `NOT_APPLICABLE` satisfies a required check only when policy explicitly allows it.
- Unexpected checks marked required in the record, duplicate policy IDs, and missing policy-required checks block.
- The latest run for each AI Slop, Security, and Code role must be submitted against the expected binding. Reviewer invocation IDs must be distinct and can be rejected when the caller supplies known implementation/previous-review IDs.
- Every finding in the current candidate and its directly tree-linked prior candidates needs a closing disposition. A high or critical finding cannot be closed as accepted risk. `FIXED` must reference a submitted report bound to the current candidate; `REJECTED_WITH_REASON` requires the schema's nonempty reason.
- Ambiguous prior-candidate links fail closed. Disposition history is evaluated by timestamp; equal timestamps use the last stored entry.

The evaluator assumes it receives a schema-validated `DurableOperationState`, an expected digest computed from the frozen candidate, and policy read from a trusted source. It cannot establish those facts itself.

## Verification

From `cli/`, with a throwaway `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/quality_gate.test.ts` — **7 passed, 0 failed** on Node 24.11.1.
- `node --import tsx --test test/quality_change_schema.test.ts test/quality_change_store.test.ts test/quality_gate.test.ts` — **16 passed, 0 failed** after adding store APIs.
- `npm run typecheck` — **exit 0**.

The deterministic tests cover accepted complete evidence, missing and nonpassing checks, explicitly allowed not-applicable checks, stale bindings, reused and duplicate reviewer invocations, unresolved/high finding behavior, review after a fix, missing/duplicate required policy checks, locked creation, exact retry after acknowledgement loss, identity conflicts, and refusal while the operation driver owns its lock. Initial fixture failures exposed a schema requirement that reviewer finding locations be present; the fixtures were corrected and the focused suite then passed.

## Still required for V132-09

No live Nexus Change path creates/finalizes these records or supplies the frozen binding inputs; the required-check policy is not yet sourced from the base tree by an orchestrator; reviewers are not launched; read-only/no-delegation boundaries are not enforced; snapshot rewrites are not tamper-evident; reports are not canonically hash-checked; eligibility is not connected to `nexus verify`, worktree integration, or merge; and stale evidence invalidation is not integrated into change mutation. No local-provider run or V132-05 task qualification is established by this slice. The evaluator is a reusable decision function and must not be treated as proof that its inputs are authentic or complete.

## Prompt source review

The three v1 prompt files were read and compared with the operation evidence types and validation on this branch. Their review boundaries are sound: they require frozen candidate context, treat repository content as untrusted, prohibit edits/commands/network/delegation, require concise evidence-based reports, and do not claim that an empty finding set proves correctness.

**Runtime dispatch must wait for a compatible persisted report contract.** The checked-in prompt outputs cannot currently be represented losslessly by `QualityReviewRun`:

- AI Slop requires `topReasons` with two evidence entries, a nullable `slopConcern`, and may return an empty `findings` array. The current validator instead requires exactly two findings, disallows a slop signal, and stores only `slopRating` plus findings (`cli/src/core/operation_schema.ts:280-285`; prompt `ai-slop.md:51-74`).
- Security and Code output `reviewStatus`, prompt version, base/candidate revisions, context digest, evidence ranges and limitations; Code also outputs navigation coverage (`security.md:42-65`, `code.md:40-69`). The current run record omits those fields and permits only a single `sourceLocation` per finding. It stores a report hash without the canonical report content needed to recompute that hash (`cli/src/core/operation.ts:513-541`).
- The prompts use categorical confidence (`low|medium|high`), while `QualityFinding.confidence` is numeric. The current outcome set has no explicit `INCOMPLETE` review state, so a correctly cautious incomplete report has no faithful representation (`cli/src/core/operation.ts:513-540`; schema `operation_schema.ts:269-285`).
- The binding stores tree IDs and digests but not the prompt-required base/candidate commit revisions as distinct fields (`cli/src/core/operation.ts:481-492`).

Mapping these reports into the current schema would either reject valid prompt output or discard evidence required by the accepted contract. The next V132-09 slice should version the persisted report contract, preserve the structured report fields and canonical hash inputs, distinguish incomplete from submitted reviews, and ensure pre-contract records cannot satisfy the gate. The prompts have received source review; they are not yet runtime-approved.

## Reference coding

XERJ was queried against `nexus-cli` for operation persistence, verification, and quality-gate patterns. The index is `origin/main` only and may not include this unmerged schema branch. It located `OperationStore` and existing verification/quality paths; current branch source was inspected directly. No peer code was copied. Search output reinforced keeping the eligibility calculation pure and distinct from operation orchestration. The required XERJ field report was submitted after dry-run preview.
