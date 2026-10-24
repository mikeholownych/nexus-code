# Durable session recovery fields — partial application-path slice

## Scope and identity

- Source base: `29eab4c`.
- Reviewed source head: `2ce6f51`, including `89a570f`.
- Branch: `v1/defect-session-durable-fields`.
- Status: **ApplicationCore path accepted; overall REPL/sidecar remediation pending a protected-file handoff.**

## Defect and partial fix

`SessionManager.saveSession()` rebuilt its envelope without `providerRecovery`, `operation`, or `changeBaseline`, dropping them on the first full save. `SessionManager` now preserves supplied values, including explicit `null`, and `ApplicationCore.runTask` forwards all three from its durable snapshot.

The ApplicationCore regression uses the real `runTask` path with no inference and verifies all three fields after reload. Explicit-null coverage confirms that `null` is retained while `undefined` remains omitted.

## Validation

All commands used isolated `HOME` and `XDG_CONFIG_HOME` directories; no live inference or credentials were used.

- Manual full-save round-trip failed before the SessionManager fix with `operation` absent.
- ApplicationCore production-path regression failed before the caller fix with `application-operation` absent; both now pass.
- `node scripts/run_tests.mjs test/session_durable_fields.test.ts test/session_state_v2.test.ts test/state_migration.test.ts test/persistence_protection.test.ts` passed 39/39.
- `npm run build` and `tsc --noEmit` passed.
- `node scripts/check_requirements.mjs --enforce` passed: 123 rows; 108 tested, 6 partial, 2 implemented, 7 open; 12 exact-RC qualification deferrals. This is a source gate, not installed-RC qualification.
- Full-suite snapshot validation is not claimed until its exact result is available.

## Review and remaining boundary

Independent review returned **CHANGES_REQUIRED** for the API-only fix because real callers omitted the fields. After the ApplicationCore correction, the reviewer returned **ACCEPT_FOR_PARTIAL_APPLICATION_PATH** for exact head `2ce6f51`, explicitly noting that this does not complete the overall defect.

`agent.ts`, `repl.ts`, and `sidecar.ts` are protected by active owners. A boundary request asks the REPL/sidecar owner to pass the same fields through the existing `ApplicationCore.getTaskState()` path and add production-path coverage. Those changes are **not implemented here**. No protected files were edited, no handoff has been received, and no push, integration, release qualification, or installed-candidate acceptance is claimed.
