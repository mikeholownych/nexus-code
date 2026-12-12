# v1.4.0-rc.2 readiness and artifact qualification

**Status: ledger closed, qualification pending; stable promotion is blocked.** The annotated `v1.4.0-rc.2` tag points to main commit `1d453eb3032780b283a538012629e8c849e377f1` (tag object `f93dfd5c2345b2b86edf8ad97d30d450767ad278`). Release workflow [49013817596](https://github.com/mikeholownych/nexus-code/actions/runs/49013817596) completed successfully on that exact commit on 2026-12-12. Its GitHub Release assets were inspected below. No npm publication was attempted; `cli/package.json` remains `"private": true`.

## Artifact identity and measured checks

Host: Ubuntu 24.04.5 LTS, `x86_64`. The Linux x86_64 archive is `nexus-linux-x86_64-v1.4.0-rc.2.tar.gz`, 7,757,245 bytes, SHA-256 `e3c2b964003bdf6697f0f29f6bc4c4de128db93ce58beb0a57f175f120c478b7`. The GitHub Release API reported the same digest. `compatibility.json` is 764 bytes, SHA-256 `e543aab8b1e416cc50ca3a28ddf183b6d86dc164b7ea00eb2fd9f239a9394318`; it identifies version `1.4.0-rc.2`, revision `1d453eb3032780b283a538012629e8c849e377f1`, and Linux x86_64 glibc 2.35. The tag-triggered workflow also attached Linux ARM64 (`f0c558c650755cc07e7f815b5600586940ba512cf5a8ba838a8288f68a44a8fa`) and macOS ARM64 (`4d95360908c03b9fcc72d031dd2a58bac2a13babcfc3a4d3b89682c447aff301`) archives.

Measured commands and results:

- `gh run view 49013817596 --json headSha,conclusion,jobs`: `success`, exact head `1d453eb3032780b283a538012629e8c849e377f1`; Linux x86_64, Linux ARM64, macOS ARM64, and GitHub Release attachment jobs all passed. The Linux job passed dependency install, TypeScript build, `cargo test`, release builds, the full CLI suite, `scripts/security_gates.sh`, two reproducible package builds and comparisons, SBOM validation, package smoke, installer smoke, provenance attestation, and asset upload.
- `sha256sum -c SHA256SUMS`: both listed files passed. The archive digest matches GitHub's asset digest.
- Extracted archive `MANIFEST.sha256`: 860 entries, 0 failures. `sbom.json.sha256` passed; `sbom.json` and `sbom.cdx.json` are byte-identical.
- Packaged `bin/nexus --version`: `1.4.0-rc.2 (1d453eb30327)`. `bin/nexus --help` returned usage successfully.
- Packaged `lib/cli/package.json`: version `1.4.0-rc.2`, `private: true`. On the exact tagged source, `cd cli && npm publish --dry-run --tag rc` exited 1 in `prepublishOnly` with `npm publishing is disabled while cli/package.json is private`. `node scripts/check_npm_publish_guard.mjs` on the exact tagged source exited 0. The dry-run did not publish.

The tag-triggered job named `publish` attaches a GitHub Release; it is not an npm publication job.

## Evidence-record checks and invalid setup attempts

- In the fresh evidence worktree, the first `cd cli && HOME=$(mktemp -d) node --import tsx --test test/release_workflow_parity.test.ts` attempt could not load `tsx` because dependencies were absent. This was `INVALID SETUP`, not a test failure. After `npm ci --prefix cli` installed 86 lockfile-pinned packages (0 vulnerabilities), the same test passed 12/12.
- A first publish-guard probe from the unpacked `lib/cli` package was an invalid target: the release bundle intentionally does not contain `scripts/check-publish-guard.mjs`, so npm reported `MODULE_NOT_FOUND`. A separate `npm --prefix cli publish --dry-run` invocation selected the repository-root package (`nexus-code-harness`) and is also disregarded as an invalid invocation. Neither command published anything. The valid exact-tag-source check ran from `cli/` with `npm publish --dry-run --tag rc` and failed closed in `prepublishOnly` as described above.
- `node scripts/check_doc_versions.mjs`: passed (`doc versions consistent with latest stable v1.3.2`). `git diff --check`: passed.
- Initial evidence-PR checks in run `49018639554` failed in Node 22 shard 1 and Node 24 shard 1 because `cli/test/sdk_example.test.ts` still required the superseded sentence saying the runtime did not enforce a registry allowlist. The Node 24 shard also recorded a generated `test/value.test.js` assertion (`1 == 2`) during the SDK example scenario; that result is retained as an unresolved CI failure pending rerun. The assertion was updated to check the implemented Linux proxy boundary and residual limits. On the local Node 24.11.1 worktree, after the locked CLI dependencies, TypeScript build, and release `harness-core` build were present, `HOME=$(mktemp -d) node --import tsx --test test/sdk_example.test.ts` passed 8/8, including the documentation assertion. The updated CI run `49021118388` then failed Node 24 shard 1 because `cli/test/sdk_compatibility_policy.test.ts` still required the superseded unrestricted-network wording; the assertion now checks the current proxy boundary, unsupported-platform behavior, unrestricted escape hatches, and allowed-registry upload risk. After `npm ci --prefix cli`, the local Node 24.11.1 focused run of `sdk_compatibility_policy.test.ts` and `sdk_example.test.ts` passed 10/10. A new CI run on the corrected head is required to clear the shard failure.

## E-1 through E-11

The gates below use the definitions in `docs/v1.4.0/SDK.md` §11.1.3. A source test or package smoke is identified as such and is not promoted into artifact-bound acceptance when the full criterion was not measured.

| Gate | RC2 evidence and remaining gap | Status |
|---|---|---|
| E-1 | Exact artifact revision, compatibility metadata, complete 860-file manifest, TypeScript build, Rust tests, and CLI suite are tied to the successful release workflow. This record does not yet reconcile every schema, shared fixture, type, version ledger, ACP metadata fixture, and exported symbol against the packaged TUI/client surfaces. | NOT READY |
| E-2 | Release CI's scripted example tests passed as part of the CLI suite. The runnable SDK example was not replayed against the RC2 installed artifact with a trusted verifier and a real provider; no gateway qualification was run. | NOT READY |
| E-3 | Release CI's CLI tests and security gates passed. The full hostile approval matrix was not replayed against the installed RC2 artifact with every handler failure, rejection, timeout, and embedder-abort case recorded. | NOT READY |
| E-4 | Exact RC2 archive package smoke and installer smoke passed in run `49013817596`. The full child-exit, protocol negotiation, resume, busy-session, experimental-flag, sandbox-engine, and profile acceptance matrix was not replayed against the installed artifact. | NOT READY |
| E-5 | The release workflow security gates passed, but no independent held-out G-3 hostile suite was run against the RC2 artifact. | NOT READY |
| E-6 | Release CI passed CLI/Rust tests, coverage and security gates, and built the macOS ARM64 test/package job. This evidence does not reconcile all SDK-first and bypass inventory cases, scenario parity (including cancel/resume), bounded fuzz campaigns, and every §11.1.6 control against the artifact. | NOT READY |
| E-7 | RC2 package metadata has `private: true`; the exact-tag source dry-run failed closed in `prepublishOnly`; `check_npm_publish_guard.mjs` passed; release security gates and package privacy tests passed. No npm publication was attempted. | PASS |
| E-8 | `docs/SDK.md` maps SDK API v2 to Nexus 1.4.x and protocol v1 and matches the API/protocol ledgers; it records no silent downgrade and the deprecation floor. `SECURITY.md` lists v1.3.2 as the current stable and v1.4.0 as unreleased, with the advisory process. GitHub's private vulnerability reporting endpoint returned `{"enabled":true}`. | PASS for the RC2 policy and repository setting |
| E-9 | The SDK/spec, protocol documentation, residual-risk documentation, and CI runnable example are present; the exact RC2 release workflow's CLI suite passed. The sandbox residual-limit paragraph was reconciled to the implemented Linux Bubblewrap proxy and its remaining platform limits in this evidence PR. | PASS for documented/source-CI criteria |
| E-10 | S-2 proxy-only enforcement and S-3 seccomp implementation gaps are remediated in source. The accepted S-2 ecosystem, private-registry, real-project, evaluator, fault-injection, per-install overhead, and cross-distro/platform matrix remains incomplete; S-4 native evidence and GOV-1 independent review remain unresolved. | NOT READY |
| E-11 | The workflow built and checksummed the complete package, but no complete artifact-bound inventory demonstrates that every deferred v1.4.x command, event, and client method is absent and undocumented as available. | NOT READY |

## Other release gates and scope

| Gate | Evidence | Status |
|---|---|---|
| G-2 | ACP remains experimental. AC-2 has not been run against both Zed and JetBrains AI Assistant. | NOT READY |
| G-3 | Source security gates passed; no independent held-out hostile qualification report is recorded. | NOT READY |
| G-6 | Documentation and runnable-example CI checks passed on the RC2 commit. | PASS for recorded CI checks |
| G-7 | The ledger is closed; artifact-bound and external qualification remains pending. | PENDING |
| S-2 | PRs #1306 and #1309 implement proxy/SNI checks and the Bubblewrap `--unshare-net` Unix-socket bridge. Focused bypass checks, one live allowlisted HTTP(S) check, and 15 startup samples (201.98 ms added median) are recorded in [S-2 qualification](S2_PROXY_QUALIFICATION.md). The ecosystem/platform matrix is still partial. | Implementation PASS; qualification PARTIAL |
| S-3 | PR #1307 implements the Bubblewrap seccomp deny-list; focused tests passed 5/5, including live `ptrace` denial with `EPERM`. No Docker or Seatbelt seccomp claim is made. | Implementation PASS; focused tests PASS |
| Rust TUI | PR #1300 source tests recorded 441/441 passing. RC2 release CI built the TUI binary; this is not a separate installed-TUI interaction qualification. | Source suite PASS |
| GOV-1 | PR #1309 was merged under the explicit owner-authorized admin exception after review automation was unavailable. This is not independent second-review evidence. | UNRESOLVED |

Items still pending include the full S-2 lockfile ecosystem (npm, pnpm, yarn, pip, uv, poetry, cargo, go), private registries and corporate upstreams, real-project and evaluator suites, T4 fault injection, per-install overhead, Ubuntu 22.04, Debian 12, Fedora 40, and selected macOS checks; complete S-4 native-platform evidence; G-3 held-out qualification; and the GOV-1 review disposition. Keep ACP experimental until AC-2 passes with both named clients. Keep v1.4.x deferrals explicit in the changelog. No stable promotion or frontier-grade claim is supported by this record.
