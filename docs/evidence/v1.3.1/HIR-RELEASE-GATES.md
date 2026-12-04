# v1.3.1 HIR and Release Gate Evidence (measured)

## Current release reconciliation (measured 2026-12-04 14:03 UTC)

- Release head `3c345e806cbb78f2f5b8ba722f4bf27150be2ae0` passed post-merge CI [47342115692](https://github.com/mikeholownych/nexus-code/actions/runs/47342115692) and CodeQL [47342115799](https://github.com/mikeholownych/nexus-code/actions/runs/47342115799). Main is still at `01bae93b5ef9f8e8e4e8222b7b87396f5b49aa28`.
- PRs #1125, #1126, and #1127 fix deterministic full-disk injection, validate SIGTERM/resume evidence against the actual bounded outcome, and remove a cancellation-test worker-exit race. Their post-merge release CI and CodeQL runs passed. PR #1128 records the exact private RC5 candidate's 8/8 supported fresh-install cells and 12/12 unsupported-runtime refusal cells.
- T4 attempt 12 passed the corrected scorer at `c564632db2ba473162f4ae4278a7bdda375d459c`: 45/45 rows, 9/9 fault classes, five valid injected events and truthful bounded outcomes per class, zero false VERIFIED, errors, crashes, timeouts, contamination, replacements, or invalid events. Recovery was 4/5 for refusal and stream-cut; all other classes recovered 5/5. Results, manifest, score, config and frozen task-manifest hashes are recorded in the current entry of [`v1.3.1 readiness`](../../releases/v1.3.1-READINESS.md). The run used private CI-built RC5 package SHA-256 `c43f50cec6f7ebbc60049b8837f9672c0ccd7e97151aa779ec9435614c9d5b2f`, bound to source `0c7dc112b4585e4a203778a4aeceb517f65a634d`; it is not yet the published, tag-triggered artifact.
- DEC-21 defers held-out T2/T3 for v1.3.1. No T3 inference was run in attempt 12, and no further T3 inference will be run for this release. T2/T3 remain unqualified, and this disposition does not waive the remaining standalone, independent-acceptance, exact-RC, or release-publication work.

Snapshot date: 2026-12-02 (UTC). Release branch: `release/v1.3.1`.

## Current candidate boundary (measured 2026-12-02 16:15 UTC)

Release head `013de6908420e3edaaf7d44501bcc2555b1baf39` passed post-merge CI [46920265922](https://github.com/mikeholownych/nexus-code/actions/runs/46920265922) and CodeQL [46920265688](https://github.com/mikeholownych/nexus-code/actions/runs/46920265688). Main remains at RC1 source `5602c2a2e8cbc0d02fa1d484c716ae404428f20f`; the earlier forward-merge PR #1061 contains an earlier release snapshot. RC2 version metadata and notes are being prepared; no RC2 tag or artifact exists. The published RC1 artifact remains bound to `5602c2a2e8cbc0d02fa1d484c716ae404428f20f`. The CLI source differs in receipt-failure state plumbing: RC1 stores a dedicated `candidateReceiptPersistenceFailure`; release sets `acceptancePersistenceFailure` directly and `run_turn` stops on it. Both refs have identical `p10_receipt_persistence.test.ts`, and release CI passed it. Evaluator runtime/preflight code also changed on release after RC1. At 16:15 UTC the serial RC1 T3 runner remained alive, with 3/40 rows recorded and one gateway request in flight. RC1's artifact-bound checks and T3 run do not qualify RC2.

## Superseded release reconciliation (measured 2026-12-02 14:31 UTC)

The release branch is `ceeaed7a0739dd14175fee6a0aec9b0f08ce9a70` (PR #1090). Its post-merge release CI [46900757071](https://github.com/mikeholownych/nexus-code/actions/runs/46900757071) and CodeQL [46900756801](https://github.com/mikeholownych/nexus-code/actions/runs/46900756801) succeeded. Current API checks show zero open CodeQL, Dependabot, and secret-scanning alerts and no open pull requests or issues.

The earlier CodeQL counts and statements that the sealed corpora were unavailable below are historical snapshots, superseded by this reconciliation. `.95` reports successful 11/11 isolation checks for both corpora, evaluator inability to read either store, and exact hashes for 40 T2 plus 8 T3 tasks. T2's legacy hidden-command format is ineligible in its current form; T3's black-box tasks are the viable path. The installed-RC T3 matrix is active with 2/40 failed rows recorded. T3 is not qualified.

RC1 now has passing `ACC-SUP-08` cross-runner reproducibility evidence, 20/20 fresh-install/preflight cells, and a passing published-installer smoke. Full `ACC-PLAT` lifecycle remains partial. Remaining release work includes completing and disposing of T3, deciding whether to convert/requalify T2 under a custodian-approved black-box manifest, T4, standalone/profile/context-source and terminal criteria, independent exact-RC review, full G6 disposition, release-forward merge to `main`, stable promotion/tag/release, and npm Trusted Publishing/first publication. E5 provider checks remain unrun; they are distinct from local E4 T2/T3 inference and may incur cost.


Snapshot date: 2026-12-01 (UTC). Release branch: `release/v1.3.1`.

## Current HIR readiness and release gates (measured 2026-12-01 22:28 UTC)

- Release head is `e3aaa9d0fcc472c93f252f1f482dae344b4dfecd`, merge of readiness PR #1068. Its exact-head required checks passed both Node 22/24 matrices, all eight shards, Linux packaging, TypeScript, and CodeQL. Post-merge CI [46758937273](https://github.com/mikeholownych/nexus-code/actions/runs/46758937273) and CodeQL [46758937265](https://github.com/mikeholownych/nexus-code/actions/runs/46758937265) are running; wait for both before another release merge. PR #1065/#1067 exact-head and post-merge checks also passed as recorded in the readiness snapshot.
- PA-3 controlled acceptance is complete, superseding the earlier blocked status below. PR #1064 records durable goal `goal-23902e60-c997-4e7f-aa0f-2aed6b946391` as `COMPLETE`, exact artifact hash `613d51f866da11c7f6a4166577dd2dd266188c406ff1c5ebb6fe6e66cc484d28`, formal implementer and tester receipts, verified R1/R2, and independent reviewer `ACCEPT`. The state-store mismatch was resolved; no requirement was descoped. See [PA-3 live acceptance evidence](PA3-LIVE-ACCEPTANCE.md). This is controlled local-gateway fixture evidence, not held-out T2/T3 qualification.
- Focused PA-4 suites passed with isolated HOME and the release Rust core: goal lifecycle 11/11, PA-3 completion 8/8, loop lifecycle 9/9, delegation contract 8/8, delegated authority 4/4, batch lifecycle 7/7, provider-neutral batch 1/1, operation resource admission 24/24, operation runner restart 1/1, Sidecar socket 13/13, and Sidecar surface 4/4. Additional batch plan/spec, goal identity/ledger, loop pattern, and operation release acceptance/review suites also completed successfully. This is internal deterministic evidence; no independent human review or external qualification is claimed.
- G-4 unattended-run recovery passed focused coverage on both Node 22 and Node 24 with isolated HOME: `schedule_unattended.test.ts` 2/2, `trigger_runner.test.ts` 4/4, and `stale_driver_prepare_override.test.ts` 5/5. These cover fresh worktrees, no remembered allow-always approval, unattended receipt/status fields, kill and bounded recovery, runner restart without duplicate jobs or inference, stale-driver pauses for jobs and loops, and explicit operator resume. A local setup initially exposed that `runnerWorld()` removes external `NEXUS_*` variables; copying the isolated core build into the expected in-worktree `core/target/release/harness-core` path resolved the RPC setup issue. No product change was needed.
- Release dependency overrides merged in PR #1066; clean install and `npm audit` reported zero vulnerabilities. Dependabot #27/#28 and CodeQL #69/#79 still require reconciliation on `main` after the forward merge and a fresh scan. Do not characterize them as cleared on the default branch yet.
- HIR implementation criteria remain complete: advisory rubric judgments are bounded, cited, and non-authoritative; parallel probe accounting is durable; budget and adapter hardening are implemented; and HIR remains review-only without auto-promotion. `test:cli` confidence/noise is green in the exact-head release CI evidence. G-4 evidence is merged in PR #1068. Remaining work is post-merge release CI/CodeQL, final release-to-main PR #1061 validation and merge, fresh main security/dependency scans, then owner-authorized RC/stable tagging and npm Trusted Publishing/first publish. Held-out T2/T3 remains deferred under the no-paid-infrastructure decision.
- `Entire Gates` is not a required check; repository-side gate configuration is removed. The installed GitHub App may continue to emit a status until the owner uninstalls it from GitHub installation settings.

## Superseded HIR readiness snapshot (measured 2026-11-30 18:54 UTC)

- Current release head is `b339beb7082298a701d719cb5156718d6035d454`, merging docs PR #1011. The prior head `30469a1` passed post-merge CI [46483668719](https://github.com/mikeholownych/nexus-code/actions/runs/46483668719) and CodeQL [46483668698](https://github.com/mikeholownych/nexus-code/actions/runs/46483668698). Current-head CI [46487497171](https://github.com/mikeholownych/nexus-code/actions/runs/46487497171) and CodeQL [46487497145](https://github.com/mikeholownych/nexus-code/actions/runs/46487497145) are in progress; G-1 remains pending.
- HIR readiness follow-ups remain merged: PR #969 calibrated evidence-support scores, PR #970 made parallel probe accounting durable when a sibling fails, PR #971 added bounded rubric rationales with citations to both probe IDs, and PR #972 adjusted the LSP test fixture shutdown grace. PR #978 completed seven HK-1 lifecycle events. PR #991/#993 hardened HIR probe executable selection and kept the explicit unsandboxed verifier script out of argv. HIR is review-only; it does not mutate the live harness or auto-promote.
- `test:cli` confidence/noise disposition remains green. PR #995's SB-1 follow-up adds named profile parsing and makes verify receipts/refusal events report the selected profile; verify-result and ACP v4 schema ledgers were updated additively. Its seven focused validation files passed 103/103 on Node 24 and `npm run build` passed. This closes the SB-1 receipt gap without changing HIR qualification.
- PR #1014 resolves the release-branch CodeQL alert #95 by pinning Windows `taskkill` and removing caller-controlled PATH and shell parsing from that invocation. The completed scan at `30469a1` has no open alert on `release/v1.3.1`; the seven open alerts #69/#70/#78/#79/#81/#82/#83 remain on `main`. The latest release scan at `b339beb` is in progress. No alerts have been dismissed.
- WP-131-02 live-provider/interrupted-effect qualification, WP-131-05 PA-4 `/goal`/`/loop` and delegation acceptance, WP-131-09 post-forward-merge alert reconciliation, WP-131-10 npm first-publish/Trusted Publishing, and WP-131-11 held-out T2/T3 qualification/backlog reconciliation remain incomplete. Focused PA-4 suites passed on Node 24.22.3: goal lifecycle 10/10, loop lifecycle 9/9, delegation contract 8/8, and delegated authority 4/4, against CLI/core files matching `b339beb`; they do not replace full PA-4 acceptance. WP-131-03 workspace JavaScript hook/plugin subprocess isolation, WP-131-04 HK-1/HK-2, and WP-131-07 BG-3/PF-3 hardening are complete with measured implementation and validation evidence in the readiness record.
- An earlier configured-gateway probe returned HTTP 200, but one `/goal` attempt lacked a discoverable verifier and did not reach implementation, testing, or review. A corrected fixture now has a `make test` verifier with a red baseline; its configured gateway model-list request timed out before another goal could start. This remains unqualified PA-3 evidence. The 44-case evaluator result remains at the historical 35/44 with unavailable raw logs and no repeat; it does not qualify held-out T2/T3 performance.
- `Entire Gates` comes from the installed GitHub App, not repository configuration; repository tooling integration is removed. The check is not required. It still appears on current PRs, and the available GitHub credentials/tools cannot uninstall it; the owner must remove the app in GitHub installation settings to stop it appearing.
- No stable tag or npm publication has been made.

## Release CI after HIR confidence and parallel-accounting follow-ups (measured 2026-11-30 00:04 UTC)

- PR #969 (`fix(harness): calibrate score support to paired evidence`) merged at `2d0fe50846e0bb1acee34e74c008311b882d415c`. Its post-merge release CI [46322707817](https://github.com/mikeholownych/nexus-code/actions/runs/46322707817) and CodeQL [46322707858](https://github.com/mikeholownych/nexus-code/actions/runs/46322707858) completed successfully on that exact commit. CI passed all eight Node 22/24 shards, both test gates, and Linux packaging.
- PR #970 (`fix(harness): account for completed parallel probes`) merged at `6bcc06d2d96fb6dfca47ed0aab8cac7bdd8905ba`. Its post-merge release CI [46324857997](https://github.com/mikeholownych/nexus-code/actions/runs/46324857997) and CodeQL [46324857953](https://github.com/mikeholownych/nexus-code/actions/runs/46324857953) completed successfully on that exact commit. CI passed all eight Node 22/24 shards, both test gates, and Linux packaging.
- The release-branch CodeQL API still reports #86 (`cli/src/core/hook_runner.ts:139`) and #93 (`cli/src/core/harness/probe_process.ts:78`) open. No alert was dismissed. The default-branch scan still reports #69/#70/#78/#79/#81/#82/#83 open; the release branch has not been merged to `main`.

## Bounded rubric explanation validation (measured 2026-11-30 00:04 UTC)

- Run `hir_be09b0b8-3239-498b-8efc-9dd32e66e153` completed with two deterministic mock probes and one judgment from the configured local Nexus inference gateway, using an isolated HOME/state directory and private CA loaded before Node startup. No credentials or model rationale text were retained.
- The resulting `behavioral_quality` judgment was advisory, verdict `same`, evidence support `0.35`, and rationale length 162 characters. Its two cited probe IDs both matched IDs in the completed run; the rationale met the 400-character bound. This validates the live response contract and citations, not empirical score calibration or promotion authority.

## Release CI after PR #968 (measured 2026-11-29 23:02 UTC)

- PR #968 (`test(lsp): drain initial progress before editing fixture`) merged at `499d5d513d19df022dd459e7bf2c93c67972e8ff`. Its exact-head required checks passed, and post-merge release CI [46319734357](https://github.com/mikeholownych/nexus-code/actions/runs/46319734357) and CodeQL [46319734355](https://github.com/mikeholownych/nexus-code/actions/runs/46319734355) both completed successfully on that commit.
- The release CI run passed all eight Node 22/24 shards, both matrix summaries and test gates, and Linux packaging. This clears the earlier post-merge Node 24 timing failure; the test now drains the initial `didOpen` publish/progress sequence before issuing the edit and retains its `<100 ms` settle assertion.
- Entire Gates failed on the PR but is not a required merge check.

## Fresh configured-gateway HIR rubric validation (measured 2026-11-29 21:51 UTC)

- Source: release merge commit `c0be800afebbf9aa638fe855a7c2306003a7a78c` (PR #966); isolated HOME/state, private CA loaded before Node startup, and the configured local Nexus gateway. No credentials were written to the receipt or report.
- Run `hir_a068955f-c708-43d9-b5e9-81d755500764` completed in 26,898 ms with two probes, a 180,000-token run budget, 17,548 reported actual tokens, and 49,524 reserved tokens. Both probes succeeded against the deterministic `READY.md` artifact oracle.
- The `--nexus-judge` result is present in the final scorecard: advisory `behavioral_quality`, baseline 4, candidate 4, verdict `same`, confidence 0.35, citing baseline probe `hprobe_a0a5129b-b94f-4028-b0b6-1554db2edba4` and candidate probe `hprobe_d79bcb38-0b15-4eaf-8ff7-06833e37270b`. The judgment is advisory and did not change correctness or promotion policy.
- The earlier run `hir_3782ce5b-0357-4048-a162-6d6069f534ce` on this commit used an 80,000-token cap, completed two probes, reported 27,582 actual and 74,556 reserved tokens, and returned `null` rubric scores (`unknown`). Its scorecard is retained at `/tmp/nexus-hir-current-head.BAuTzh/state/runs/hir_3782ce5b-0357-4048-a162-6d6069f534ce/report.json`. The 180,000-token retry demonstrates a successful configured-gateway judge path with greater run budget; it does not establish that the smaller budget or all gateway responses will yield a score.
- Sanitized retry receipt: `/tmp/nexus-hir-judge-retry.f6HvXp/run.json`; CLI stderr: `/tmp/nexus-hir-judge-retry.f6HvXp/run.stderr`.

## Current HIR readiness reconciliation (measured 2026-11-29 21:03 UTC)

- The HIR implementation criteria in `docs/v1.3.1/HIR_IMPLEMENTATION_PLAN.md` are complete. Advisory judgments remain non-authoritative; HIR stays review-only and does not mutate the live harness or auto-promote changes.
- Current release head is `09e8ab842682ed8f9136146ffe9c035b915d83b4`, the merge of PR #965. Its post-merge CI run [46308627082](https://github.com/mikeholownych/nexus-code/actions/runs/46308627082) and CodeQL run [46308627066](https://github.com/mikeholownych/nexus-code/actions/runs/46308627066) completed successfully on that exact head. CI passed all eight Node 22/24 shards, both matrix summaries and test gates, and Linux packaging.
- PR #958 (`fix(harness): constrain verifier process launchers`) merged at `d7d1436fe25c1a46927cd4b96cc8ede78c77b195`. Its merge-commit release CI [46292152925](https://github.com/mikeholownych/nexus-code/actions/runs/46292152925) and CodeQL [46292152891](https://github.com/mikeholownych/nexus-code/actions/runs/46292152891) both completed successfully.
- PR #960 (`test(harness): pass cancellation fixture paths correctly`) merged at `c4b24ddfe4758761fe88c9a6582f5ea671b66115`. Its exact-head CI [46293528733](https://github.com/mikeholownych/nexus-code/actions/runs/46293528733) passed all eight shards, both matrices and test gates, Linux packaging, and typecheck; CodeQL [46293528731](https://github.com/mikeholownych/nexus-code/actions/runs/46293528731) passed with no open alert on the PR merge ref. Focused Node 24 suites passed 17/17 and `npm run build` passed after merging the latest release head.
- PR #961 (`docs(release): reconcile merged HIR readiness evidence`) merged at `956ea8f931b40833ffdb1e203c3baa50dd18dcdf`; its post-merge checks above passed.
- PR #963 (`test(lsp): avoid admission fixture startup timeout`) merged at `f728c7989244bf3da33622d6e246140e03a34d9c`. Its exact synthetic merge commit passed `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64`, TypeScript, and CodeQL. The original post-PR-#962 CI run [46300197644](https://github.com/mikeholownych/nexus-code/actions/runs/46300197644) failed its first attempt when the LSP admission fixture's 500 ms startup deadline expired under Node 22; its unmodified-source rerun (attempt 2) succeeded. PR #963 raises only the test worker's startup allowance to 5 seconds; the focused Node 24 regression passed 1/1 and the post-merge release CI above is green.
- PR #964 (`docs(release): record final HIR CI evidence`) merged at `cce4266679210f25fba1280e6428ca12c5a1ab1e`; its post-merge checks passed.
- PR #965 (`docs(release): close HIR post-merge evidence`) merged at `09e8ab842682ed8f9136146ffe9c035b915d83b4`; its post-merge checks above passed.
- The latest release-branch CodeQL rescan [46308627066](https://github.com/mikeholownych/nexus-code/actions/runs/46308627066) reports only alerts #86 (`hook_runner.ts:139`) and #93 (`probe_process.ts:78`) open. Alerts #90, #91, and #92 are no longer open on `release/v1.3.1`; #87 remains fixed. No alert dismissal is claimed.
- The latest `main` branch CodeQL API check (2026-11-29 21:03 UTC) still reports #69/#70/#78/#79/#81/#82/#83 open. These are separate from release-branch HIR fixes; the release branch has not been forward-merged to `main`.
- The full local Node 24 CLI run recorded earlier passed **7,292, failed 0, skipped 21** on the pre-follow-up PR #958 source. Fresh full-suite Node 22/24 CI passed on both merged PR heads and release merge commits.
- The historical evaluator fixture result of 35/44 remains unresolved; the raw logs were unavailable for a fresh rerun. Focused evaluator tests and CLI CI do not qualify that fixture corpus, T2/T3 held-out evaluation, or external/frontier-grade performance.

### CodeQL and issue disposition

- The latest release-branch CodeQL workflow [46308627066](https://github.com/mikeholownych/nexus-code/actions/runs/46308627066) completed successfully at `09e8ab842682ed8f9136146ffe9c035b915d83b4`; its branch-scoped API reports only #86 (`hook_runner.ts:139`) and #93 (`probe_process.ts:78`) open. Alerts #90, #91, and #92 were cleared by the merged fixes and rescan. Alert #87 is fixed.
- PR #958's verifier-launch restriction did not clear alert #93 at the PR launch sink. No CodeQL alert has been dismissed. Owner disposition is still needed for #93 and for the verified-copy root involved in release alert #86.
- Main-branch alerts #69/#70/#78/#79/#81/#82/#83 remain open on `main` as of 2026-11-29 21:03 UTC; release-branch fixes do not disposition them. Recheck after any authorized release-to-main merge and scan.
- Issues #1, #800, #807, and #833 are closed. Dependabot PRs #827, #828, and release-line follow-up #859 are merged. Issue #833's historical closure does not by itself prove zero current release alerts.
- The HIR implementation has no open code-completion acceptance item. Release-to-main/tag, npm first publish, held-out T2/T3 qualification, and the broader WP/issue ledger remain separate release-owner gates.

## Release-branch CI (measured)

- Latest release head `09e8ab842682ed8f9136146ffe9c035b915d83b4` (PR #965): CI [46308627082](https://github.com/mikeholownych/nexus-code/actions/runs/46308627082) and CodeQL [46308627066](https://github.com/mikeholownych/nexus-code/actions/runs/46308627066) **completed/success**. The branch scan still has alerts #86 and #93 open.

- Previous release head `cce4266679210f25fba1280e6428ca12c5a1ab1e`: CI [46306062283](https://github.com/mikeholownych/nexus-code/actions/runs/46306062283) **completed/success**; CodeQL [46306062261](https://github.com/mikeholownych/nexus-code/actions/runs/46306062261) **completed/success**. Alerts #86 and #93 remained open at that scan.
- Previous release head `f728c7989244bf3da33622d6e246140e03a34d9c` (PR #963): CI [46303322653](https://github.com/mikeholownych/nexus-code/actions/runs/46303322653) and CodeQL [46303322644](https://github.com/mikeholownych/nexus-code/actions/runs/46303322644) completed successfully.
- Previous release head `956ea8f931b40833ffdb1e203c3baa50dd18dcdf` (PR #961 evidence merge): CI [46297485649](https://github.com/mikeholownych/nexus-code/actions/runs/46297485649) and CodeQL [46297485684](https://github.com/mikeholownych/nexus-code/actions/runs/46297485684) completed successfully.
- Previous release head `c4b24ddfe4758761fe88c9a6582f5ea671b66115` (PR #960 merge): CI [46294851220](https://github.com/mikeholownych/nexus-code/actions/runs/46294851220) and CodeQL [46294851210](https://github.com/mikeholownych/nexus-code/actions/runs/46294851210) completed successfully.
- Previous release head `d7d1436fe25c1a46927cd4b96cc8ede78c77b195` (PR #958 merge): CI [46292152925](https://github.com/mikeholownych/nexus-code/actions/runs/46292152925) and CodeQL [46292152891](https://github.com/mikeholownych/nexus-code/actions/runs/46292152891) completed successfully.
- Previous release head `4b6eb681254b32229b1ca1ad06c7c62c2013232c` (PR #954 merge): CI [46257757199](https://github.com/mikeholownych/nexus-code/actions/runs/46257757199) and CodeQL [46257757221](https://github.com/mikeholownych/nexus-code/actions/runs/46257757221) completed successfully.

## Merged HIR/release PRs (measured)

- PR #929 `feat(harness): harden apply-preview rollback guidance` merged into `release/v1.3.1`.
  - PR: https://github.com/mikeholownych/nexus-code/pull/929
  - head `ab4262fb34e36f1300b27ec1dde68e54e78fe4f9`, merge `2077f00e21cd0208e511771905882a3d3a212e38` @ 2026-11-28T02:39:40Z.
  - Required checks at exact head: `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64` SUCCESS.
  - Post-merge release CI 46099167041 for `2077f00e` **failed** (`test-shard (22,2)` ENOENT in `acquirePtyLock`); fixed by PR #931.
- PR #931 `test(cli): harden PTY lock takeover against concurrent removal` merged into `release/v1.3.1`.
  - PR: https://github.com/mikeholownych/nexus-code/pull/931
  - head `f411c6a8414ee0e70198dc9abaffa0d90142d0a4`, merge `688e29a402b71dcfe2243fec466afe36fc963b56` @ 2026-11-28T06:50:00Z.
  - Required checks at exact head: `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64` SUCCESS.
  - Post-merge release CI: https://github.com/mikeholownych/nexus-code/actions/runs/46118426918 — **completed/success**.
- PR #928 `docs(assurance): specify plugin execution containment` merged into `release/v1.3.1` (head `6ed05cf49c6927a0857780796c1e35a009aef64e`, required CI checks green). Disposition: docs-only assurance artifact; no runtime behavior change.

## HIR implementation status (measured, code on release branch)


Code present on `release/v1.3.1` includes:
- Rollback guidance in apply preview (`cli/src/core/harness/apply_preview.ts`, tests/docs).
- Advisory rubric evidence labeled non-authoritative (`cli/src/core/harness/compare.ts`).
- Evidence-support/cost-latency scorecard dimensions and report summaries (`compare.ts`, `report.ts`, `compose.ts`). The numeric support values are not empirically calibrated probabilities.
- Bounded parallel probes/budget enforcement (`orchestrator.ts`, run schema/budgets).
- Library retrieval ranking/dedupe (`library.ts`).

The 2026-11-28 assessment below was superseded by PR #952, merged on 2026-11-29. It remains as a record of the pre-follow-up gap assessment; the completion evidence is recorded below.

## CodeQL status (measured)

- `refs/heads/main` open alerts requested for disposition: #69 `js/regex-injection`, #70 `js/bad-code-sanitization`, #78 `js/bad-code-sanitization`, #79 `js/shell-command-injection-from-environment`, #81 `js/shell-command-injection-from-environment`, #82 `js/incomplete-url-substring-sanitization`, #83 `js/incomplete-url-substring-sanitization` — all **open** (no dismissal) as of 2026-11-28.
- `refs/heads/release/v1.3.1` open alerts (API, 2026-11-28): #86 `js/shell-command-injection-from-environment`, #87 `js/bad-code-sanitization`, #90 `js/shell-command-injection-from-environment`, #91 `js/bad-code-sanitization`, #92 `js/bad-code-sanitization`. Disposition/fix propagation to main remains required before release claim.

## Release gates requiring owner/external action

- **npm publish**: `@nexus-code-ai/nexus-code@1.3.1` manual first publish and OIDC Trusted Publishing setup. Owner-authorized only after all release work is completed and validated. No publish performed.
- **Release tagging/main ancestry**: `release/v1.3.1 -> main` merge-commit PR, version-only stable commit as required, immutable tag ancestor-of-main per `docs/RELEASE_PROCESS.md`. Owner-authorized push/tag required.
- **WP/issue reconciliation**: requires owner/repo maintainer agreement for closures/dispositions; evidence must be recorded.

## HIR follow-up completion (measured 2026-11-29)

- PR #952 merged into `release/v1.3.1` at `e49e8ef75be403c8197382321a984a4ab333fc03`: https://github.com/mikeholownych/nexus-code/pull/952.
- The follow-up closes the identified implementation gaps with advisory model rubric judgments, richer rubric-threshold evidence, per-case evidence-support scoring, configurable CLI/slash budgets, run-wide inference-token and wall-clock admission, adapter deadline enforcement, failed parallel batch draining, snapshot and apply-preview artifact protections, and library retrieval/injection hardening.
- TypeScript build and focused HIR suites passed on Node 22 and 24: 79 passed and one environment-gated live test skipped per run. The HIR/security integration suite passed 100 tests with one environment-gated skip on each Node version.
- Post-merge release CI run [46229073561](https://github.com/mikeholownych/nexus-code/actions/runs/46229073561) and CodeQL run [46229073671](https://github.com/mikeholownych/nexus-code/actions/runs/46229073671) completed successfully.
- Advisory judgments remain non-authoritative; promotion remains review-only and no live harness mutation or automatic promotion is performed. Full local CLI/evaluator qualification is tracked separately and is not implied by these focused HIR checks.

## Not claimed

- No external/frontier-grade qualification.
- No npm publication.
- No release tag.
- No external/frontier-grade qualification or claim that local full CLI/evaluator qualification is green.

## HIR follow-up validation

The local HIR follow-up at `11b32f0d` passed the TypeScript build and the focused HIR suite on Node 22 and 24. Each run passed 77 tests and skipped the environment-gated live test.

A separate live CLI run at that head used the installed Nexus gateway model and connection configuration, with the configured private CA exported before Node startup. The first attempt, with the CA supplied only through Node's `--env-file`, failed certificate verification and produced a blocked baseline without a promotion report. The authenticated retry completed in 21,097 ms. Both probes succeeded with `verifierPass=true`. The advisory rubric threshold cited both probes, and the original fixture file was byte-for-byte unchanged. The run reserved 24,238 of 40,000 inference tokens under Nexus's estimate-based admission. The persisted usage field was zero, so this run does not establish provider-reported usage.

Local receipt: `/tmp/nexus-hir-configured-live.fdpZEd/authenticated-run.json`. Promotion report: `hprom_c841c618-b0f4-4f86-9f87-8066337e79db`. Release-branch integration and current-head CI for the follow-up are pending.

The documented fixture workflow ran against the built CLI at `183c02ca`. Its run completed with two mock probes and returned a `READY_FOR_REVIEW` report. The npm package dry run (`npm pack --dry-run --ignore-scripts --json`) listed 540 entries for `@nexus-code-ai/nexus-code@1.3.1`, including `dist/index.js`. This covers package contents from the local build. Registry publish and audit gates are separate.

## Local release checks at `c163adb0`

- Rust release build passed. Rust tests passed 471 cases, and the terminal-scope fixtures passed.
- A targeted Node 24 run passed 220 tests covering protocol and ACP conformance, audit export and bundle verification, goal and loop lifecycle, operation release acceptance, and hostile schedule inputs.
- The evaluator fixture run passed 35 of 44 tests. The same nine tests failed with the same names on the unchanged release baseline. The local evaluator gate is red. The raw results are retained in `/tmp/nexus-v131-local-regression.mGek8W/evaluator-fixtures.log` and `release-base-evaluator.log`.
- The security lifecycle script passed after adding the installed Rust scanner to PATH. Cargo audit reported one allowed warning, RUSTSEC-2026-0486. The production npm audit reported zero vulnerabilities.
- npm publish dry-run exited successfully. npm warned about manifest normalization and registry login. A locally packed tarball retained the `harness` entry point, installed into a temporary directory, and completed the documented HIR fixture with two probes and a review report. This does not verify registry credentials or a published package.
- At the time of this historical follow-up, issues #1, #800, and #807 were closed and release-branch alerts #86, #90, #91, and #92 remained open.

At that historical release head, branch-scoped CodeQL inspection showed #69, #70, #78, #79, #81, #82, and #83 fixed on `release/v1.3.1` and open on `main`; the current status is summarized at the top of this file. Main-branch dispositions still need rechecking after the authorized release-to-main merge and scan. Release alert #87 was fixed. The release branch then had four open alerts: #86, #90, #91, and #92.

The full local Node 24 CLI run at `c163adb0` exited 1. Its first shard recorded 3,039 passes, 83 failures, and 11 skips across 3,133 tests. The other shard reported nine failures in 3,080 completed test cases and timed out after 300 seconds on `step_loop.test.ts`. The baseline rerun of that file completed with 17 passes and one failure. Its REPL fixture observed six model requests where it expected one. The baseline comparison establishes a failure in that file on this host, with a different symptom from the original timeout. It does not disposition the other CLI failures. Raw logs are under `/tmp/nexus-v131-local-regression.mGek8W/`.

At `bb87ee76`, the local build and focused HIR suite passed on Node 22 and 24 (78 passed and one environment-gated test skipped on each). A separate live `--mock --nexus-judge` run through the configured gateway completed two deterministic fixture probes and one advisory model judgment in 5,328 ms. The judge scored the paired evidence 4/4 on both sides, cited both probe IDs, and reserved 756 inference tokens against a 12,000-token cap. This verifies the configured gateway judge path. `actualUsage.tokens` in this run tracks the two mock probes, which consumed zero model tokens. Local receipt: `/tmp/nexus-hir-live-judge.AVJ0x2/run.json`.

## Combined follow-up validation

A temporary merge tree (`e0ed7fa5a48095917cd076237d0fc7536ae9ffe0`) combined HIR `9f3a5b79` and the CodeQL and sandbox fixes at `726f2057` on release base `682d6501`. Git found no conflicts. The TypeScript build and combined HIR, plugin-timeout, hook-example, and sandbox-quoting suite passed with 100 tests and one environment-gated skip on each of Node 22 and 24. This is local integration evidence. The release branch still requires GitHub PR checks and post-merge CI.

A live test of that tree ran `--nexus-agent --nexus-judge` using the configured gateway. It completed in 14,092 ms. Both probes passed their deterministic artifact check, and the advisory judge recorded 4/4 for both, citing each probe. The run recorded 8,700 estimated probe tokens and 25,090 reserved inference tokens against a 40,000-token cap. The input fixture remained byte-for-byte unchanged. Receipt: `/tmp/nexus-v131-combined-live.vG2M8L/run.json`.

## Local CLI and evaluator compatibility follow-up (measured 2026-11-29)

- This follow-up was measured at release head `b28bd312fd5a6b81a876ebdf323ae2b9e2b75558` (PR #953 merge). Post-merge CI run [46237796904](https://github.com/mikeholownych/nexus-code/actions/runs/46237796904) and CodeQL run [46237796936](https://github.com/mikeholownych/nexus-code/actions/runs/46237796936) both completed successfully for that exact head. The CodeQL workflow was green; four release-branch alerts (#86, #90, #91, #92) were then open.
- The full Node 24 CLI suite ran in the `codex/v131-eval-host-compat` worktree at base `682d6501`, with the HIR PR #952 merge `e49e8ef` and uncommitted evaluator/host-compatibility changes. Result: **4,023 passed, 1 failed, 14 skipped** (4,038 total). This is local evidence for that dirty tree, not a release-branch or GitHub CI result.
- The sole failure was `read-only bwrap retains the installed npm inspection runtime` in `cli/test/readonly_command_paths.test.ts`. On this Debian host, `/usr/bin/npm` resolves dependencies from `/usr/share/nodejs`, outside the sandbox's current npm mount. The failure was `Cannot find module 'semver/functions/satisfies'` from `/usr/share/nodejs/npm/lib/cli.js`. A fresh isolated-HOME check confirmed `/usr/bin/npm list --depth=0` passes on the host and fails through the actual Bubblewrap wrapper. A read-only mount of all `/usr/share/nodejs` plus sandbox-only `NODE_PATH` makes it pass, but that exposes unrelated host modules and is not the intended fix. A fresh 138-package closure generated from npm package metadata still failed on nested `treeverse`; the prior manual closure pass was not yet reproducible from that metadata walk. This was the baseline observation before the Node 24 compatibility implementation recorded below.
- `npm --prefix cli run build`, `npm --prefix cli run typecheck`, and `git diff --check` passed on the worktree. These do not disposition the single runtime test failure.
- The evaluator's Node test files ran under Node 22 and 24: **47 passed, 0 failed, 3 skipped** on each version. A separate isolated evaluator probe successfully ran `npm list --depth=0` using the npm bundled with the active Node installation. These checks cover evaluator unit/runtime plumbing, not the earlier 44-case evaluator fixture run.
- A fresh production-path real-project smoke run on the same dirty worktree completed all four synthetic projects (`js-node_modules`, `makefile-large-graph`, `deeply-nested`, and `python-pytest`) as `REGRESSION_FREE`, with three scripted gateway requests each. This run used the private isolated test HOME and made no live inference requests. It exercises the npm-dependent JavaScript evaluator path, but does not reproduce or replace the unavailable 44-case evaluator fixture run.
- The earlier evaluator fixture result of 35/44 remains an unresolved historical red gate. Its raw log paths recorded above were unavailable during this follow-up, and no rerun of that fixture set was made here.
- GitHub state rechecked 2026-11-29: issues #1 (closed 2026-11-26), #800 (closed 2026-11-25), and #807 (closed 2026-11-26) are closed. No open pull requests target `release/v1.3.1` or `main`.
- The release-branch CodeQL API recheck for that earlier snapshot reported #86 (`cli/src/core/hook_runner.ts:139`), #90 (`cli/src/core/harness/probe_process.ts:66`), #91 and #92 (`cli/test/plugin_execution_timeout.test.ts:280,304`) open. The latest scan's status is at the top of this file.
- Source review notes for maintainer disposition: #86's sink is `spawn(file, args, { shell: false })`; string hooks intentionally use fixed `/bin/sh -c` for configured command text, while project hooks are required to use argv form. #90's sink spawns the sandbox wrapper's argv with a scrubbed environment; HIR verifier commands run under the OS sandbox unless the explicit real-probe unsandboxed override is enabled. #91/#92 are in tests that embed a temporary marker path in child JavaScript using `JSON.stringify`. These observations describe the call sites and controls; they do not dismiss the alerts or substitute for the maintainer's security disposition.
- A local, unpushed branch `codex/v131-plugin-fixture-codeql` was present at `726f2057` during this audit. Its three commits include changes to the two plugin timeout tests and a Docker mount-path check. It has no release-targeting PR or branch CodeQL result, so it is not counted as a fix or disposition for the open alerts.

## Node 24 evaluator and CLI follow-up (2026-11-29)

- The owner confirmed this is the only active agent on the repository and invalidated other claims. The historical hot-file claim mentioned above does not constrain this follow-up.
- On the full Node 24 `make test-ci` run, CLI shard A reported 4,024 passed and 0 failed; shard B reported 3,265 passed and 1 failed. The sole failure was the SBOM test because the local host lacked `cargo-cyclonedx`. The local CI-pinned tools were installed under `/tmp`; the focused SBOM test then passed and `scripts/security_gates.sh` passed all gates.
- The earlier code failures were fixed with regression coverage: private Node/npm runtime staging for dropped-privilege Bubblewrap runs, environment classification for GNU Make recipe-level missing executables, and npm dependency alias collision handling. Targeted evaluator, DV-1/DV-2, and read-only sandbox regressions passed. The read-only sandbox file passed 36 tests with one environment skip; TypeScript build and typecheck passed.
- PR [#954](https://github.com/mikeholownych/nexus-code/pull/954), head `0b9054179837317a1972a886c8993009acd963b8`, targets `release/v1.3.1`. GitHub run [46255509788](https://github.com/mikeholownych/nexus-code/actions/runs/46255509788) passed all eight Node 22/24 CLI shards, both test-matrix summaries, Linux packaging, and diff coverage. Typecheck run [46255509816](https://github.com/mikeholownych/nexus-code/actions/runs/46255509816) and CodeQL run [46255509816](https://github.com/mikeholownych/nexus-code/actions/runs/46255509816) passed. The release PR is awaiting merge; the separate Entire check is not a merge gate.

## Final local Node 24 CLI validation for PR #958 (2026-11-29)

- Built the release candidate with `make build` in the isolated `HIR_READINESS_FINAL` worktree. Node 24 is v24.22.3. The full `npm --prefix cli test` suite ran through `scripts/with-ci-fixtures.sh` with a throwaway `HOME` and the repository-pinned Bubblewrap and SBOM tools.
- Both shards passed: 4,073 passed and 12 skipped (4,085 tests); 3,219 passed and 9 skipped (3,228 tests). Combined: **7,292 passed, 0 failed, 21 skipped**. The run exited 0. Log: `/tmp/nexus-hir-node24-clean.Kd0lpz.log`.
- Before rerunning the complete suite, the evaluator-focused set passed **80/80** across integrity, hardening, T3, harness, and dataset tests. The prior complete run's evaluator reds were caused by the shared checkout's group-writable compiler scanner (`0664`); correcting the local mode to `0644` restored the scanner's intended fail-closed check. The SBOM failure was also host setup: supplying the CI-pinned CycloneDX binaries made its focused test pass. Neither issue required a source change.
- This is local Node 24 evidence on PR #958's exact head `5ebd34f73fee47c8d35094ab5144d19d263d4d14`; GitHub CI on that same head also passed all required checks. The older failed local runs remain recorded above and are not erased by this clean rerun.
- PR #958's remaining CodeQL alert #93 is open at `cli/src/core/harness/probe_process.ts:78` on `refs/pull/958/merge`. The finding is `js/shell-command-injection-from-environment`; it traces to the process-launch call despite the executable being selected from a fixed union and passed to `spawn` with argument arrays (no shell). It remains undispositioned pending the owner's decision. Required CI checks are green; the independent Entire Gates check is non-required and failed.
- Disk cleanup removed the clean merged worktree `/home/mike/nexus-wt/HIR_GAPS5`. Dirty worktrees and active PR work were preserved. The host reports 25 GB available after cleanup.
