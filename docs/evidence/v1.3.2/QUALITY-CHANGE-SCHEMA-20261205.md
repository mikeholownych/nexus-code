# V132-09 quality evidence schema slice

**Status:** Implemented and focused deterministic checks passed on branch `codex/v132-quality-evidence-schema`. This is a persistence-schema foundation only; the V132-09 review lifecycle and merge gate remain unimplemented.

**Base:** `716a9385558d905a66eec46c542b31bdc437f91e` (`codex/v132-durable-execution` at slice creation).

## Changes

- `cli/src/core/operation.ts` adds `qualityChanges[]` to `DurableOperationState`, initialized empty for new operations. A quality record separates a frozen change binding, automated check runs, reviewer runs, finding dispositions, and delivery attempts. Reviewer roles are the agreed `ai_slop`, `security`, and `code` roles. There is no stored `accepted` or `passed` flag.
- `cli/src/core/operation_schema.ts` advances the operation schema from v15 to v16. Legacy records migrate to an empty quality collection, so migration does not infer prior quality evidence. New records validate binding and evidence shapes, digest formats, closed outcome values, unique identities, report-to-binding consistency, role-specific signal fields, findings and disposition references, and delivery references to existing operation units. A `FIXED` disposition must refer to a submitted review bound to a different candidate head; it cannot clear a finding using the original candidate's review.
- The binding digest is computed over an explicit ordered list of immutable binding fields. Digest field names stay short because Nexus's persistence sanitizer also classifies object keys; an initial round-trip test exposed that longer names such as `checkConfigurationSha256` were rewritten as high-entropy strings and made the record unreadable. The schema uses short names and tests actual `OperationStore` persistence/readback.
- `cli/test/quality_change_schema.test.ts` covers v15 migration, required current-schema shape, evidence persistence/readback, malformed and mismatched digest rejection, incomplete pass evidence, duplicate change identity, invalid finding/delivery references, and exact-head re-review for a fixed finding.

## Verification

- From `cli/`: `test_home=$(mktemp -d); HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" node --import tsx --test test/quality_change_schema.test.ts` — **6 passed, 0 failed** (Node 24.11.1). The worktree used a symlink to the existing CLI `node_modules`; no dependency installation occurred.
- From `cli/`: `test_home=$(mktemp -d); HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" npm run build` — **exit 0** (`tsc`, library typecheck, copy-data and build-info steps).
- No full suite, live provider, CI, or release-artifact test was run for this slice.

## Remaining V132-09 work

This schema does not yet create records from a Nexus Change, freeze/materialize the binding inputs, enforce append-only evidence across rewrites, launch three fresh reviewers, enforce provider-specific read-only/no-delegation boundaries, run trusted applicable checks, invalidate stale evidence, persist lifecycle intent/results, or block integration on missing/failing evidence. The pure eligibility calculation and signal-to-finding requirement are now covered by the follow-up below, but are not wired to a mandatory runtime gate. The reviewer-facing summary and bounded result routing are also open. No quality record can yet authorize a merge and V132-09 remains open.

The current operation store rewrites operation snapshots. The structural schema validates a loaded record, but cannot detect an actor who edits and recomputes the entire operation file. The existing local file-integrity properties are not a tamper-evident audit log. This slice makes no immutability or hostile-state claim.

## Follow-up: reviewer signal disposition invariant

**Inspected revision:** `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf` (`codex/v132-quality-change-gate`), with the changes below uncommitted on that branch.

Code inspection found that `evaluateQualityGate()` did not independently require a review report's positive concern signal to correspond to a finding. The operation schema already enforces this relationship when records are loaded or saved, so a malformed persisted report was already refused. The evaluator now also returns `REVIEW_SIGNAL_WITHOUT_FINDINGS` for positive AI Slop, Security, or Code signals with an empty findings list, protecting direct callers that pass an unvalidated in-memory state. The regression covers all three role variants and confirms that schema validation refuses the same malformed reports.

Verification from `cli/` (Node 24.11.1):

- `probe_home=$(mktemp -d); HOME="$probe_home" XDG_CONFIG_HOME="$probe_home/.config" node --import tsx --test test/quality_gate.test.ts` — **8 passed, 0 failed**.
- `npm run typecheck` — **exit 0**.
- `git diff --check` — **exit 0**.

This adds defense in depth to the pure eligibility calculation; it does not close a demonstrated persisted-state bypass, launch reviewers, or make the calculation a mandatory integration gate.

## Follow-up: source-unit-bound frozen context

**Inspected revision:** `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf` (`codex/v132-quality-change-gate`), with this refinement uncommitted on that branch.

The v18 quality binding identified the repository candidate and acceptance context but did not identify the operation unit that produced the candidate. Schema v19 adds optional `sourceUnitId` to the immutable binding digest and requires it for new frozen contexts. Validation requires the referenced unit to exist; the derived gate refuses records without the origin. Existing v18 digests remain readable because the digest field is only included when present, but those records cannot satisfy the source-bound gate. The quality review prompt includes the source unit identity.

Focused verification from `cli/`, with a temporary `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/quality_change_schema.test.ts test/quality_change_store.test.ts test/quality_gate.test.ts test/quality_reviewer_runtime.test.ts` — **34 passed, 0 failed**.
- `npm run typecheck` — **passed**.

This establishes schema and evaluator behavior only. It does not yet create quality records from unit completion, launch the three reviewers, run trusted checks, persist review lifecycle transitions, or gate integration. No full suite, live-provider run, CI run, or release-artifact test was run for this refinement.

## Reference coding note

XERJ located relevant operation-state and migration code, but its `nexus-cli` index was stale (it reported operation schema v8 while this worktree is at v15 before the change). I verified the current source directly and adopted no peer implementation. The required sanitized XERJ field report was submitted; the GitHub PR path was unavailable because the account could not push to `xerj-org/xerj`, so the report was accepted by the XERJ endpoint (HTTP 200).
