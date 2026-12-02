# WP-131-10 npm publish workflow audit

Initial defect reproduction measured 2026-11-30 against `release/v1.3.1` source `d09a3771fbd092def1d1ed6fbd81a80cd2a684f1`. The correction merged in PR #1027 at `64b611b35660b9de1f63283f98dde469f937ee70`.

## Confirmed defect

The publish workflow ran `npm publish --prefix cli ...` from the repository root. A no-credential, `--dry-run --ignore-scripts` reproduction of that command selected the root manifest, `nexus-code-harness@1.3.1`, instead of the intended scoped CLI package `@nexus-code-ai/nexus-code@1.3.1`. npm reported 3,959 files and a 30.0 MB tarball. Inspection of the temporary dry-run package found `eval/heldout-manifest.json`, `eval/heldout-t3-manifest.json`, hidden tests, and oracle-related files. This could have published internal evaluation fixtures if the workflow had run with publication enabled.

No package was published. The reproduction used `--dry-run`; the temporary root tarball remained outside the repository and was not distributed.

## Corrected-path validation

Running the publish dry-run from `cli/` selected `@nexus-code-ai/nexus-code@1.3.1`, produced the expected 543-entry, 1.9 MB CLI package, and exited 0. The workflow now sets `working-directory: cli` for both dry-run and publication, and the `release_workflow_parity.test.ts` regression test rejects publish steps without that directory or that select the package with `--prefix`.

The installed npm package resolves no `harness-core` binary by default, and its fallback `core/Cargo.toml` path is absent from the package. The package therefore does not provide a complete runtime by itself. The CLI README now states that the npm package contains the Node client only, documents `NEXUS_HOME`/`NEXUS_CORE_BIN` for separately provisioned compatible engine binaries, and directs users to the full GitHub release installation for the supported CLI/worker/TUI bundle. The npm manifest now exposes the documented `nexus` command and retains `harness` as an alias.

After the fix was committed as `f83d28f78da07e1ef717fc45a1cef94a5d4e0d79`, the CLI was rebuilt cleanly, packed, and installed into a fresh temporary directory. The tarball was 1,914,695 bytes (8,289,022 unpacked), 543 entries, SHA-256 `bb27e80c9ef13bf5c3bf83ef3d436fa7ea8fd00c4b950e2b9e4cf3cc8a236a5d`. Both `nexus` and `harness` reported `1.3.1 (f83d28f78da0, codex/v131-npm-publish-cwd)`; `nexus --help` succeeded. The installed package still had no worker until `NEXUS_HOME` or `NEXUS_CORE_BIN` is configured, matching the new README.

The focused regression suite passed 8/8 on Node `v24.11.1`. The package tarball and installed CLI smoke passed, including both `nexus` and `harness` aliases. PR #1027's exact-head required checks passed on its tested merge commit `b8ee22e6da0eb6b339ac01559b6bfe09d8383e59`: `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64`, and CodeQL. Its merge commit on `release/v1.3.1` is `64b611b35660b9de1f63283f98dde469f937ee70`; post-merge CI run `46531792929` and CodeQL run `46531793011` both completed successfully at that exact head. The failed optional Entire App check is not a required merge check. No npm publication was attempted; Trusted Publishing setup and the manual first publication remain owner-operated release steps.

## Stable-only manual publication guard (2026-12-02)

- The v1.3.1 plan requires npm publication to be stable-only and owner-gated while preserving tag-triggered GitHub RC/stable releases. The prior `npm-publish.yml` also published on every `v*.*.*` push, which included RC tags and bypassed an explicit manual npm publish decision.
- The workflow now runs only through `workflow_dispatch`, accepts stable `vX.Y.Z` tags only, and verifies that the selected tag is already an ancestor of `main`, matches every package version, and has matching release notes. The GitHub `release.yml` remains tag-triggered, so RC tags still build GitHub prereleases without triggering an npm publish.
- The focused `release_workflow_parity.test.ts` suite passed 9/9 on Node 24, including stable-tag acceptance and RC/malformed-tag rejection. `npm --prefix cli run build` passed. No npm publication, tag, or Trusted Publishing configuration change was made.
- For npm OIDC setup, configure the exact workflow filename `npm-publish.yml`. npm currently requires npm CLI 11.5.1+ and Node 22.14.0+; this workflow installs npm `^11.5.1` and uses Node 22.22.1. A newly added trusted publisher must complete its first successful publish within two days, so configure it when the owner is ready to dispatch the stable publish rather than far in advance. See [npm Trusted Publishing documentation](https://docs.npmjs.com/trusted-publishers/).
