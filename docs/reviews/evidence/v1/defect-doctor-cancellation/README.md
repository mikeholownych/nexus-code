# Doctor cancellation and repair safety

## Scope and identity

- Source base after rebase: `676abb3` (current integration revision at validation).
- Source commit: `c4af654` (`fix(doctor): honor cancellation before repairs`).
- Branch: `v1/defect-doctor-cancellation`.
- Scope: `cli/src/doctor.ts` and `cli/test/doctor.test.ts`; no change to the protected `cli/src/index.ts` hot file was needed.

## Confirmed defects

A cancelled, incomplete doctor report could produce exit code 0 when its completed findings had no warning or failure. A SIGINT during diagnostics could also be followed by `runRepairs`, allowing pending `--fix` mutations after the operator cancelled.

The new exit-code regression failed with 0 instead of `DOCTOR_EXIT.error` (3). The repair regression showed a cancelled report proceeding without preserving `cancelled: true` or refusing all plans. Scenarios cover a cancelled report, an already-aborted signal, and abortion during confirmation; all require no permission mutation and no residual doctor lock.

## Validation

All commands used isolated `HOME` and `XDG_CONFIG_HOME` directories. No live inference or credentials were used.

- Red unit reproductions: cancelled exit returned 0; cancelled repair reports proceeded instead of returning a cancelled report with refused plans.
- `node scripts/run_tests.mjs test/doctor.test.ts` passed 47/47 after the fix and again after rebasing onto `676abb3`.
- The packaged `nexus doctor --json --fix --yes` SIGINT scenario passed against a hanging local mock: exit 3, `cancelled: true`, every proposed repair refused, and the fixture directory remained mode 0777.
- `make build` and `tsc --noEmit` passed.
- `node scripts/check_requirements.mjs --enforce` passed on the clean rebased worktree: 123 rows; 108 tested, 6 partial, 2 implemented, 7 open; 12 exact-RC qualification deferrals. This is a source gate, not installed-RC qualification.
- Full-suite snapshot validation is not claimed by this record until its exact result is available.

## Review and integration

Independent review was requested for the exact source change but the reviewer stopped with an external HTTP 429 quota error before producing a review. **Independent review remains pending.** The source was subsequently rebased without conflict to `c4af654` and the 47-test doctor suite was rerun successfully; no product diff changed during that rebase.

No push, pull-request integration, release qualification, or installed-candidate acceptance is claimed. Review, full-suite evidence, and owner-controlled integration remain separate pending steps.
