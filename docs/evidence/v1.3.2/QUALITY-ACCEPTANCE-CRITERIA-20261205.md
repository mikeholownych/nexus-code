# V132-09 declared acceptance-criteria input

**Status:** Implemented as a context prerequisite; not a runtime quality gate.

**Inspected revision:** `b568b73c85a2c2e531f1c88dc9f4018988a6e9cf` (`codex/v132-quality-change-gate`), with this addition uncommitted on that branch.

Operation work units now accept optional `acceptanceCriteria` through `WorkUnitSpec` and the JSON operation CLI. The values are copied into durable unit state and checked again on load. Validation requires 1–32 non-empty strings, each at most 2,000 characters. New quality records can be created only when their frozen criteria exactly match that unit's declared list; the evaluator independently checks the same relationship. A mismatched older record remains readable but cannot satisfy the gate. This gives the forthcoming frozen quality binding a structured source and avoids treating model-written summaries as acceptance requirements.

The criteria remain optional for existing operations and ordinary work. Their presence does not prove who authored or approved the operation spec, nor that a criterion is measurable. The V132-09 lifecycle must refuse to construct an eligible quality binding when criteria are absent; this change does not yet construct that binding, launch reviewers, or block integration.

## Verification

From `cli/`, with a temporary `HOME` and `XDG_CONFIG_HOME`:

- `node --import tsx --test test/operation_schema.test.ts` — **21 passed, 0 failed** (Node 24.11.1). Covers JSON spec acceptance, new-operation persistence, and durable-state rejection of malformed criteria.
- `node --import tsx --test test/operation_schema.test.ts test/quality_change_schema.test.ts test/quality_change_store.test.ts test/quality_gate.test.ts test/quality_reviewer_runtime.test.ts` — **58 passed, 0 failed** (Node 24.11.1). Covers rejection of mismatched new records and confirms old mismatched evidence is readable but ineligible.
- `npm run typecheck` — **exit 0**.
- `git diff --check` — **exit 0**.

No full test suite, process-restart test, provider run, CI run, or release artifact test was performed for this change.
