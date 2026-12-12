# v1.4.0-rc.1 artifact qualification

**Qualification result:** incomplete; stable promotion is blocked.

## Candidate and artifact identity

- RC tag: annotated `v1.4.0-rc.1`, tag object `5b49f0b0ab595b086da9832f6e5f18b6d11100fe`, peeled commit `7171f9c7795abb1685427c3f8a6f40d6399386a0`.
- Release-branch CI: run `48915391739` succeeded at commit `7171f9c7795abb1685427c3f8a6f40d6399386a0`.
- CI artifact: `nexus-linux-x86_64`, artifact ID `16591425964`; compatibility metadata reports the same source revision and version.
- RC archive SHA-256: `970df6c13e13920e91f9702cfbd14ab3dda561298a0af8292e6d82d221b7aa94`.
- Workflow artifact ZIP SHA-256: `9bd6593a294f16f1c3c2b531543513546c2f9a65ef905be43343b07b731a98d8`.

This is the Linux package produced by the successful release-branch CI job, not an asset attached by `release.yml`. Run `48917038515` for the annotated tag completed with failure: its `package` job stopped at `git merge-base --is-ancestor "$GITHUB_SHA" origin/main`, because the tagged commit is not yet an ancestor of `main`. The `publish` job was skipped and no RC release assets were attached. This failure is retained as measured.

The downloaded CI artifact's `SHA256SUMS` and archive `MANIFEST.sha256` verified. The package pipeline also passed reproducibility comparisons, `smoke-package.sh`, and `installer-smoke.sh` in run `48915391739`. Running the packaged binary with isolated `HOME` printed `1.4.0-rc.1 (7171f9c7795a-dirty, release/v1.4.0)`; the manifest's source revision is `7171f9c7795abb1685427c3f8a6f40d6399386a0`. The dirty marker is recorded and not explained by this qualification.

## E-1 through E-11

| Gate | Result | Evidence |
|---|---|---|
| E-1 | PASS (source gate; artifact-bound runtime parity not independently replayed) | Run `48915391739` passed both test-gates; each included the SDK-first protocol schema and ledger parity step. The exact-version Linux artifact was built from the tested commit and its compatibility metadata binds that revision. |
| E-2 | NOT RUN | Package smoke passed, but the acceptance task using the TypeScript client, trusted verifier, turn receipt ID and provider-reported usage was not run from the packaged artifact. |
| E-3 | NOT RUN | The full hostile approval matrix was not replayed against the packaged client. Green source CI is recorded separately and does not establish this artifact-bound result. |
| E-4 | NOT RUN | Package smoke and CLI startup passed; all lifecycle edge cases and enforcing sandbox default/refusal cases were not exercised against the installed package. |
| E-5 | NOT RUN | No artifact-bound G-3 hostile-suite result was recorded. |
| E-6 | NOT READY | Source CI passed its test gates, four CLI shards on each Node version, fuzz-target compilation, changed-line coverage, macOS Rust/unit jobs, and static checks. The complete NF-11 and security-controls matrix was not run against this artifact. |
| E-7 | PASS (guard inspection and source CI) | The packaged CLI metadata reports `private: true` and a `prepublishOnly` guard; the exact-source CI gates passed. No npm publish was attempted. |
| E-8 | NOT READY | Policy files are present, but the supported-version/advisory reconciliation and live private-vulnerability-reporting setting were not verified in this artifact qualification. |
| E-9 | NOT READY | Source CI and documentation checks passed; every required example and residual-limit statement was not independently reconciled and run for the installed package. |
| E-10 | FAIL | The accepted security scope still records S-3 (the Bubblewrap seccomp deny-list) as NOT IMPLEMENTED. S-2 end-to-end and ecosystem/platform qualification also remain incomplete. Therefore the complete accepted v1.4.0 cut line is not met. |
| E-11 | NOT READY | No complete artifact-bound protocol/client surface inventory was produced. |

## Additional gates

| Gate | Result | Evidence |
|---|---|---|
| G-2 | NOT READY; ACP remains experimental | Source CI replayed captured Zed and CodeCompanion exchanges. AC-2 against both required real clients, Zed and JetBrains AI Assistant, was not run. |
| G-3 | NOT RUN against the artifact | Source CI security and CLI test jobs passed; they are not an artifact-bound hostile-suite run. |
| G-6 | NOT READY | Source checks passed, but every changed-surface example was not independently validated here. |
| G-7 | PENDING | No frontier-grade claim is made; external qualification remains pending. |

## Disposition

Do not promote this candidate to stable. The release workflow failure means there is no official RC release asset yet, E-10 is measured FAIL, and the remaining NOT RUN/NOT READY rows lack requirement-specific owner-approved dispositions. The private npm package guard remains intact; no npm publication was attempted.
