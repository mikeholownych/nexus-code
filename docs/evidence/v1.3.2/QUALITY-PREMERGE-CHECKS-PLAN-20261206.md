# V132-09 pre-merge verification checks: implementation evidence

**Status:** Implemented in the current worktree and covered by focused deterministic tests. This is not release qualification or live-provider evidence.

**Inspected state:** worktree `codex/v132-quality-change-gate`, base commit `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf`, plus the uncommitted V132-09 changes.

## Finding addressed

The initial audit found the quality evaluator could validate required check IDs, outcomes, configuration digests, conditional applicability, and the frozen check-manifest digest, but the operation runner supplied an empty required-check policy. Existing typed checks ran after merge, so their receipts could not prove checks passed before integration.

## Implemented behavior

- The runner derives the required policy from persisted typed `verificationChecks`, excludes advisory checks, and applies conditional path scope. Empty required policy fails closed. The derived policy and persisted manifest digest are passed to the evaluator.
- Each applicable check runs in a disposable detached worktree at the exact frozen candidate revision. The executor verifies the candidate tree before dispatch and checks bound material inputs and the tree afterward.
- The store persists `PENDING` before calling the candidate verifier and settles the same run ID before any reviewer dispatch. Successful and failed terminal results are durable before reviewer or integration progress.
- At explicit resume after process interruption, pending candidate checks are cleaned up and settled as `UNKNOWN`. They are not replayed. If cleanup or settlement fails, recovery blocks.
- The operation schema includes the `UNKNOWN` outcome. The evidence store allows only one pending-to-terminal settlement with immutable attempt identity.
- Post-merge checks remain separate and continue to validate the merged tree.

## Deterministic verification completed

Executed from `cli/` with a temporary `HOME` and `XDG_CONFIG_HOME`:

```text
node --import tsx --test test/operation_git.test.ts test/operation_release_acceptance.test.ts test/quality_change_store.test.ts test/quality_change_schema.test.ts test/quality_gate.test.ts
```

Result: **103 passed, 0 failed**. Coverage includes exact-candidate checkout, required and conditional policy derivation, a failing check blocking reviewer dispatch and integration, terminal evidence persisted before reviewer dispatch, and a child-process interruption after durable check intent. After explicit resume, that test confirms the run becomes `UNKNOWN`, the abandoned check worktree is removed, and the dispatch marker remains at one invocation. Existing merged-tree verification and recovery regressions also pass.

Also executed `npm run build` from `cli/` with temporary `HOME` and `XDG_CONFIG_HOME`; TypeScript builds passed. `git diff --check` passed.

## Limits and remaining qualification

The focused tests do not replace the full repository suite, a live local-provider coding task, or independent review. The interruption test terminates at the verifier boundary after intent persistence; it does not establish behavior for host loss during arbitrary shell side effects. Operation records remain local rewriteable snapshots, so append-only API checks do not make direct filesystem edits tamper-evident. `toolVersion` identifies the verifier executor and Node runtime, not every test tool's own version. Live-provider, independent-review, and release qualification remain separate gates.
