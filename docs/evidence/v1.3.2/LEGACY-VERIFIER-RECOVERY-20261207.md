# V132-09 legacy verifier recovery

**Status:** Implemented on `codex/v132-09-legacy-verifier-recovery`; local checks pass on Node 22.23.5 and 24.11.1. PR and CI have not yet completed. Base is merged release commit `c710e45e35c1d661bea4e690173a785f497fbc89` (PR #1187). This follow-up addresses only persisted legacy isolated operations without typed candidate checks.

## Root cause

At the accepted base, a legacy isolated operation is upgraded by setting `git.qualityGateRequired = true` (`cli/src/core/operation_schema.ts`, migration path), while its original verifier intent is not necessarily present as `git.verificationChecks`. A plain `operation resume` changes lifecycle status and calls the normal operation driver; it does not restore a missing verifier manifest (`cli/src/operation_cli.ts`, resume action). When a frozen candidate reaches `OperationRunner.runQualityChecks()`, the gate returns a blocking failure because no mandatory typed checks are configured (`cli/src/core/operation_runner.ts:1412-1423`).

That is a durable recovery gap, not a reason to weaken or bypass the gate. The missing original policy cannot be reconstructed safely from today's configuration: the operator may have changed verifier commands since the operation began. Automatic adoption during resume would silently change acceptance criteria. Repeatedly invoking resume also cannot fix the missing persisted data.

## Implemented correction

`nexus operation adopt-verifier-policy <id> --reason <text>` is a separate operator action. It:

1. Requires a trusted writable workspace, an unfinished isolated operation with its mandatory quality gate, no existing typed checks, and no unresolved `PENDING` or `UNKNOWN` check attempt.
2. Acquires the existing operation lock, loads the current record, and reads the current operator-owned verifier configuration.
3. Persists required typed check definitions with fresh IDs, plus the operator identity, UTC timestamp, and required reason. Fresh IDs prevent an old result from being accepted as a result for the newly adopted policy.
4. If a blocked unit has a frozen candidate, completed result, and matching quality record, adds an explicit `resume_integration` choice to that unit's saved decision. Choosing it re-evaluates only the frozen candidate; the implementation unit is not rerun. The previous stop option stays available.
5. Uses the existing operation store's schema validation and v24 pre-migration backup, then reads the operation back and compares the exact definitions and provenance.
6. Does not make a provider request, execute a tool, or resume work itself. The user must separately invoke the offered `nexus operation decide ...` action for a blocked frozen candidate, or `nexus operation resume <id>` for ordinary paused work.

Operation schema v25 records the adoption structure. The store refuses later changes to accepted verifier definitions or their adoption provenance. This is an accidental-rewrite guard within the existing snapshot store; it is not cryptographic or tamper-evident evidence.

If save or read-back fails, the command reports that the durable outcome may be unknown and instructs the operator to inspect status before retrying. It never resumes after an uncertain write.

The correction extends `OperationStore`, the current verifier configuration, and the existing frozen-candidate check path. It adds no parallel policy engine or verifier runner.

## Regression coverage

`cli/test/operation_verifier_adoption.test.ts` covers:

- A v24 legacy isolated record can adopt the current verifier policy through the CLI.
- The original v24 record is preserved before the v25 write.
- Exact checks and actor/time/reason are stored and read back.
- The action makes zero provider requests and leaves the operation paused.
- A blocked operation with a durable frozen candidate receives a separate re-evaluation decision; selecting it records `resume_integration` without discarding the frozen result or rerunning the implementation unit.
- A newly constructed `OperationStore` reloads the adopted policy and decision before explicit recovery, exercising the process-restart persistence boundary.
- Missing verifier configuration refuses adoption.
- A save failure stops before any execution and leaves the legacy operation unchanged.
- A read-back failure is reported as an unknown durable outcome; work remains paused even if the write landed.
- Later saves cannot rewrite the adopted definitions or provenance.

## Verification performed

All commands ran from `cli/` with an isolated `HOME` and `XDG_CONFIG_HOME`.

- `npm ci`: passed; dependencies installed, audit reported 0 vulnerabilities. `esbuild` displayed its install-script approval warning.
- Node `v24.11.1`: `HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) node --import tsx --test test/operation_verifier_adoption.test.ts test/operation_schema.test.ts test/operation_verifier_admission.test.ts` — **32 passed, 0 failed**.
- Node `v22.23.5`: `HOME=$(mktemp -d) XDG_CONFIG_HOME=$(mktemp -d) npx --yes node@22 --import tsx --test test/operation_verifier_adoption.test.ts test/operation_schema.test.ts test/operation_verifier_admission.test.ts` — **32 passed, 0 failed**.
- Node `v24.11.1`: frozen-candidate restart-boundary test repeated three times — **1/1 each run**.
- `npm run build` — **passed**.
- `git diff --check` — **passed**.

## First PR CI result and root cause

The first exact-head CI run for commit `bdb52cd277e829155dd774d67a384ffc4d14befa` failed four shards: Node 22 shards 1 and 4, and Node 24 shards 1 and 4. The downloaded shard logs identify one common assertion failure: `operation_origin.test.ts` and `operation_semantic_conflict.test.ts` still expected schema version 24 after this change advanced it to 25. The failing test names and assertions were `the operation document is version 24 and an attended operation has no origin` and `schema: this build writes operation document version 24...`; the latter expected `CURRENT_OPERATION_SCHEMA_VERSION === 24`. The embedded `1 == 2` examples in shard output are intentional negative-test fixtures and are not test-runner failures. The fix updates both schema-version test expectations and names to 25; no runtime behavior was changed to accommodate stale assertions.

After that correction, the five directly affected files (`operation_semantic_conflict`, `operation_origin`, `operation_verifier_adoption`, `operation_schema`, `operation_verifier_admission`) passed **52/52** on Node 22.23.5 and Node 24.11.1. The corrected exact-head full CI run is pending; do not merge until all required checks pass.

During test development, using the raw temporary workspace path in the synthetic quality binding exposed the production redactor replacing it, which correctly invalidated that synthetic digest. Production quality bindings use a SHA-256 workspace identity (`quality_gate.ts`), so the fixture was corrected to use the same non-sensitive identity. Repeated Node 24 tests then passed; this was a test-fixture mismatch, not evidence of a production persistence defect.

## Limits and remaining evidence

- No live local-provider execution was needed or performed: adoption is a persistence-only command and its regression confirms zero provider requests. This does not qualify resumed provider execution.
- The tests do not claim that the adopted verifier is semantically adequate; the operator owns that policy decision.
- Existing operation snapshots are not tamper-evident. The new record adds provenance and store-level rewrite protection, not protection against an actor who edits the snapshot file directly.
- Existing check outcomes remain preserved. Unresolved check attempts are rejected for operator reconciliation rather than silently replayed.
- Required PR checks and post-merge release-branch CI remain pending for this follow-up.
