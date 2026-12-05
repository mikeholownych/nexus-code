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

This schema does not yet create records from a Nexus Change, freeze/materialize the binding inputs, enforce append-only evidence across rewrites, verify canonical report hashes, launch three fresh reviewers, enforce provider-specific read-only/no-delegation boundaries, run trusted applicable checks, derive eligibility, invalidate stale evidence, persist lifecycle intent/results, or block integration on missing/failing evidence. It also does not provide the reviewer-facing summary or bounded result routing. Until those behaviors and their failure tests are implemented, no quality record can authorize a merge and V132-09 remains open.

The current operation store rewrites operation snapshots. The structural schema validates a loaded record, but cannot detect an actor who edits and recomputes the entire operation file. The existing local file-integrity properties are not a tamper-evident audit log. This slice makes no immutability or hostile-state claim.

## Reference coding note

XERJ located relevant operation-state and migration code, but its `nexus-cli` index was stale (it reported operation schema v8 while this worktree is at v15 before the change). I verified the current source directly and adopted no peer implementation. The required sanitized XERJ field report was submitted; the GitHub PR path was unavailable because the account could not push to `xerj-org/xerj`, so the report was accepted by the XERJ endpoint (HTTP 200).
