# v1.4.0-rc.1 readiness evidence

**Candidate source:** `release/v1.4.0` at `9725baf4acf4d21e39c0bea8d77da0fc0798e2db` (2026-12-12 UTC).
**Candidate status:** ledger closed, qualification pending. No stable-release, tag, publication, or frontier-grade claim is made.

## Evidence boundary

The requested `docs/v1.4.0/PLAN.md` is absent from this release tree. The accepted SDK specification at `docs/v1.4.0/SDK.md` defines E-1 through E-11 and the ACP condition; `docs/v1.4.0/SECURITY_SCOPE.md` records additional security and quality acceptance and current known gaps. This report uses those documents as the source of criteria. Absence of PLAN is recorded rather than silently treating criteria as satisfied.

| Gate | Measured evidence at candidate source | Status |
|---|---|---|
| E-1 | Release CI run `48904530110` passed at this exact source head. No separate reconciliation artifact demonstrating every schema, fixture, type, version ledger and exported-symbol condition was located for this report. | NOT READY |
| E-2 | Release CI passed. The exact end-to-end acceptance and runnable-example result were not independently recorded in this evidence set. | NOT READY |
| E-3 | Release CI passed; gate-specific hostile approval evidence was not independently reconciled here. | NOT READY |
| E-4 | Release CI passed, including Linux and macOS jobs; no exact acceptance report for all lifecycle and sandbox cases was located. | NOT READY |
| E-5 | Release CI passed, but this report does not identify a gate-specific G-3 run record and result. | NOT READY |
| E-6 | Release CI passed, including test-gate, coverage, fuzz-target compilation, macOS arm64, and Rust TUI test jobs. The complete acceptance matrix in SDK §11.1.3/§11.1.6 was not reconciled into a single result here. | NOT READY |
| E-7 | Release CI passed; publish-guard results for the exact acceptance conditions were not separately captured in this evidence set. No publish was attempted. | NOT READY |
| E-8 | Release CI passed; supported-version table, advisory process and private reporting setting need final live reconciliation. | NOT READY |
| E-9 | Release CI passed. This report did not independently execute every documented example or reconcile all docs conditions. | NOT READY |
| E-10 | The accepted security addendum marks S-2 end-to-end qualification incomplete, S-2 qualification NOT RUN, S-3 NOT IMPLEMENTED, S-4 native-platform evidence needing reconciliation, and GOV-1 open/blocked. Full v1.4.0 exit criteria therefore are not established. The changelog records v1.4.x deferrals. | NOT READY |
| E-11 | Release CI passed; no separate complete surface inventory proving absence of every deferred/partial method, event and command was recorded here. | NOT READY |

## Additional gates and release evidence

| Gate | Measured evidence | Status |
|---|---|---|
| G-2 | CI run `48904530110` passed. CLI tests replayed captured CodeCompanion.nvim 20.3.0 and Zed 1.29.3 exchanges. AC-2 has not been evidenced against both required real clients, Zed and JetBrains AI Assistant. ACP is therefore explicitly experimental. | NOT READY; experimental boundary retained |
| G-3 | CI run `48904530110` and its test-gate jobs passed. This is source-CI evidence, not an independent held-out hostile qualification report. | NOT READY |
| G-6 | CI run `48904530110` passed. This report does not claim every changed-surface example has been run or independently checked. | NOT READY |
| G-7 | Candidate notes use measured wording and make no frontier-grade claim. External/artifact-bound qualification remains pending. | PENDING |
| Rust TUI | PR #1300 landed as merge commit `9725baf4acf4d21e39c0bea8d77da0fc0798e2db`; local `cargo test --locked --manifest-path core/Cargo.toml --bin nexus-tui` recorded 441/441 passing for the merged TUI work. | PASS for stated source test only |
| Release branch CI | Run `48904530110`, URL https://github.com/mikeholownych/nexus-code/actions/runs/48904530110; conclusion success, head SHA matches candidate. Required test-matrix (22), test-matrix (24), linux-x86_64, macos-arm64, and test-gates (22)/(24) concluded success. | PASS for CI run |

## Qualification still required

Build a workflow-produced RC artifact, bind artifact checks to its digest, execute each applicable acceptance row on the required host and inputs, preserve failures and retries, and record requirement-specific owner-approved dispositions for any inapplicable or deferred gate. In particular, complete the S-2 bypass/ecosystem/platform matrix, implement and validate S-3, reconcile native S-4 evidence and GOV-1, and run AC-2 with both required real clients before describing ACP as anything other than experimental.
