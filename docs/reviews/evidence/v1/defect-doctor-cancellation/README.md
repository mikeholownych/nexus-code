# Doctor cancellation and repair safety

## Scope and identity

- Source base after rebase: `676abb3`.
- Final reviewed source head: `cf4f2e0`, including `c4af654` (`fix(doctor): honor cancellation before repairs`).
- Branch: `v1/defect-doctor-cancellation`.
- Scope: `cli/src/doctor.ts` and `cli/test/doctor.test.ts`; no change to the protected `cli/src/index.ts` hot file was needed.

## Confirmed defects

A cancelled, incomplete doctor report could produce exit code 0 when its completed findings had no warning or failure. A SIGINT during diagnostics could also be followed by `runRepairs`, allowing pending `--fix` mutations after the operator cancelled. Independent review additionally confirmed that cancellation could be lost when confirmation resolved false or when no repairs were needed.

The new exit-code regression failed with 0 instead of `DOCTOR_EXIT.error` (3). Repair regressions cover a cancelled report, an already-aborted signal, abortion with either confirmation result, and an aborted no-repair report. All mutation scenarios require refused repairs, unchanged permissions, and no residual doctor lock. The follow-up cases failed before the final control-flow correction.

## Validation

All commands used isolated `HOME` and `XDG_CONFIG_HOME` directories. No live inference or credentials were used.

- Red unit reproductions: cancelled exit returned 0; cancelled repair reports proceeded; confirmation-false abortion became an ordinary decline; a no-repair aborted report lost cancellation.
- `node scripts/run_tests.mjs test/doctor.test.ts` passed 48/48 on the final source.
- The packaged `nexus doctor --json --fix --yes` SIGINT scenario passed against a hanging local mock: exit 3, `cancelled: true`, every proposed repair refused, and the fixture directory remained mode 0777.
- `make build`, `npm run build`, and `tsc --noEmit` passed.
- `node scripts/check_requirements.mjs --enforce` passed on the clean worktree: 123 rows; 108 tested, 6 partial, 2 implemented, 7 open; 12 exact-RC qualification deferrals. This is a source gate, not installed-RC qualification.
- Full-suite snapshot validation is not claimed by this record until its exact result is available.

## Review and integration

An initial independent review attempt stopped with an external HTTP 429 quota error. A later reviewer inspected the initial source and returned **CHANGES_REQUIRED** for the confirmation-false and no-repair cancellation holes. After regressions and the follow-up fix, the same independent reviewer returned **ACCEPT** for exact final source head `cf4f2e0`. Review was read-only and did not rerun tests.

No push, pull-request integration, release qualification, or installed-candidate acceptance is claimed. Full-suite evidence and owner-controlled integration remain separate pending steps.
