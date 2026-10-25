# Durable session recovery fields

## Scope and identity

- Source base: `29eab4c`.
- Final reviewed source head: `c1bd29c`, including `89a570f` and `2ce6f51`.
- Branch: `v1/defect-session-durable-fields`.
- Status: **ApplicationCore, REPL, and sidecar paths independently accepted.**

## Defect and fix

`SessionManager.saveSession()` rebuilt its envelope without `providerRecovery`, `operation`, or `changeBaseline`, dropping them on the first full save. `SessionManager` now preserves supplied values, including explicit `null`, and all three production save paths forward those fields from the existing durable envelope: `ApplicationCore.runTask`, `InteractiveRepl.saveCurrentSession`, and `SidecarServer.saveSession`.

The ApplicationCore regression uses the real `runTask` path with no inference. Interactive regressions invoke the actual REPL and sidecar save methods directly with a real `SessionManager`, verifying operation, provider recovery, and change baseline after reload. Explicit-null coverage confirms that `null` is retained while `undefined` remains omitted.

## Validation

All commands used isolated `HOME` and `XDG_CONFIG_HOME` directories; no live inference or credentials were used.

- Manual full-save round-trip failed before the SessionManager fix with `operation` absent.
- ApplicationCore production-path regression failed before the caller fix with `application-operation` absent.
- The REPL/sidecar regression failed before the interactive fix with `interactive-operation` absent; all now pass.
- `node scripts/run_tests.mjs test/session_durable_fields.test.ts test/session_state_v2.test.ts test/state_migration.test.ts test/persistence_protection.test.ts test/sidecar.test.ts test/repl_checkpoint_choices.test.ts` passed 95/95 after building the required Rust engine and CLI. An initial run with the engine missing produced nine setup failures and was not counted as a product result.
- `npm run build` and `tsc --noEmit` passed.
- `node scripts/check_requirements.mjs --enforce` passed at the application-path checkpoint: 123 rows; 108 tested, 6 partial, 2 implemented, 7 open; 12 exact-RC qualification deferrals. This is a source gate, not installed-RC qualification.
- Full-suite snapshot validation is not claimed until its exact result is available.

## Review and integration

Independent review returned **CHANGES_REQUIRED** for the API-only fix because real callers omitted the fields. The application path then received **ACCEPT_FOR_PARTIAL_APPLICATION_PATH**. After REPL and sidecar claims were released and their production paths were completed, the reviewer returned **ACCEPT** for exact final head `c1bd29c`, explicitly confirming overall defect coverage.

No protected `agent.ts` code was changed, and no other owner's files were edited while claims were active. No push, pull-request integration, release qualification, or installed-candidate acceptance is claimed.
