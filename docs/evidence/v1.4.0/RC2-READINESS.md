# v1.4.0-rc.2 source readiness evidence

**Candidate source at evidence capture:** `release/v1.4.0` at `d4022f97ca2840d4fcb08417806342d81c332bec` (2026-12-12 UTC).
**Status:** ledger closed, qualification pending. This is source-branch evidence; it is not artifact-bound RC qualification and makes no stable-release or frontier-grade claim.

## Evidence boundary

The requested `docs/v1.4.0/PLAN.md` is absent from this release tree. The accepted SDK specification at `docs/v1.4.0/SDK.md` defines E-1 through E-11; `docs/v1.4.0/SECURITY_SCOPE.md` adds the security and quality acceptance. This record uses those sources and does not treat the missing plan as satisfied.

| Gate | Measured evidence at candidate source | Status |
|---|---|---|
| E-1 | Release CI run `49002186238` passed at exact source head `d4022f97ca2840d4fcb08417806342d81c332bec`. A separate reconciliation of every schema, fixture, type, version ledger, and exported-symbol condition is not recorded here. | NOT READY |
| E-2 | Release CI passed. Exact end-to-end acceptance and runnable-example results have not been independently recorded in this evidence set. | NOT READY |
| E-3 | Release CI passed; gate-specific hostile approval evidence has not been independently reconciled here. | NOT READY |
| E-4 | Release CI passed, including Linux and macOS jobs; the complete acceptance record for lifecycle and sandbox cases is not assembled here. | NOT READY |
| E-5 | Release CI passed, but this record does not contain the required gate-specific G-3 qualification result. | NOT READY |
| E-6 | Release CI passed test-gate, coverage, fuzz-target compilation, macOS arm64, and Rust TUI jobs. The complete SDK §11.1.3/§11.1.6 acceptance matrix has not been reconciled into one result. | NOT READY |
| E-7 | Release CI passed. Exact publish-guard acceptance results have not been separately captured here. `cli/package.json` remains `"private": true`; no npm publication was attempted. | NOT READY |
| E-8 | Supported-version table, advisory process, and live private-vulnerability-reporting setting still require final reconciliation. | NOT READY |
| E-9 | Source CI passed, but every required example and documentation condition has not been independently run and reconciled here. | NOT READY |
| E-10 | The previous S-3 implementation gap is closed: PR #1307 merged as `34eef3263896580d3121631a9a788767186a10f6`. S-2 proxy-only enforcement is implemented for Linux Bubblewrap through PRs #1306 and #1309. However, the S-2 ecosystem/platform matrix and other accepted security/quality criteria remain unqualified; the full v1.4.0 release-line exit criteria are not established. | NOT READY (prior failure reason remediated) |
| E-11 | Release CI passed; a complete artifact-bound inventory proving absence of every deferred/partial method, event, and command is not recorded. | NOT READY |

## Additional gates and release evidence

| Gate | Measured evidence | Status |
|---|---|---|
| G-2 | Source CI run `48999042430` passed. Captured CodeCompanion.nvim and Zed exchanges are covered by source tests; AC-2 has not been evidenced against both required real clients, Zed and JetBrains AI Assistant. | NOT READY; ACP remains experimental |
| G-3 | Source CI run `48999042430` and its test-gate jobs passed. This is not an independent held-out hostile qualification report. | NOT READY |
| G-6 | Source CI run `48999042430` passed. Every changed-surface example has not been independently checked in this record. | NOT READY |
| G-7 | The ledger is closed for this source candidate; artifact-bound and external qualification remain pending. No frontier-grade claim is made. | PENDING |
| S-2 | PR #1306 merged as `e76934dc13f9c0188c566c7113b52c028544e8d5`; PR #1309 merged as `7b48d5de326a491416222e7b8c47b3e36d2436d1`. Focused bypass suite: 92 tests, 85 passed, 0 failed, 7 skipped; separate live allowlisted HTTPS/HTTP check: 1 passed. Fifteen startup samples measured 201.98 ms added median. Docker and Seatbelt network opt-ins fail closed. | PASS for Linux Bubblewrap implementation and stated focused checks; full matrix pending |
| S-3 | PR #1307 merged as `34eef3263896580d3121631a9a788767186a10f6`; its source CI and release CI passed. Focused seccomp test record: 5/5 passed, including live `ptrace` denial with `EPERM`. Filter is scoped to Bubblewrap; no Docker or Seatbelt seccomp claim is made. | PASS for stated implementation and focused tests |
| Rust TUI | PR #1300 merged as `9725baf4acf4d21e39c0bea8d77da0fc0798e2db`; `nexus-tui` source tests recorded 441/441 passing. | PASS for stated source test only |
| Release branch CI | Run [49002186238](https://github.com/mikeholownych/nexus-code/actions/runs/49002186238) completed successfully at exact head `d4022f97ca2840d4fcb08417806342d81c332bec`; required test matrices, Linux, macOS, test gates, and diff coverage passed. | PASS for this CI run |
| GOV-1 review evidence | On PR #1309, CodeRabbit reported reviews disabled for the release base, and security-review workflow runs ended in `startup_failure`. GitHub prohibited owner self-approval because the owner authored the PR. The merge used an explicit owner-authorized admin override; this is not an independent second review. | Owner-authorized exception recorded; independent review not evidenced |

## Qualification still required

Build and identify the workflow-produced RC2 assets, bind each applicable check to the asset digest, and record exact commands, inputs, host, outcome, failures, and retries. Complete the S-2 lockfile ecosystem matrix (npm, pnpm, yarn, pip, uv, poetry, cargo, and go), corporate upstream and private registry cases, real-project smoke, evaluator suites, T4 fault injection, per-install overhead, and the Ubuntu 22.04/24.04, Debian 12, Fedora 40, and selected macOS matrix. Reconcile S-4 native-platform evidence, GOV-1 review disposition, G-3/G-6, E-1 through E-11, and run AC-2 with both required real clients before describing ACP as anything other than experimental. Keep unrun cross-distro and ecosystem work explicitly deferred or pending under G-7; do not turn absence of evidence into a pass.
