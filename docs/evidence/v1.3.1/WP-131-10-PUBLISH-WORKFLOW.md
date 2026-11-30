# WP-131-10 npm publish workflow audit

Measured 2026-11-30 against `release/v1.3.1` source `d09a3771fbd092def1d1ed6fbd81a80cd2a684f1`.

## Confirmed defect

The publish workflow ran `npm publish --prefix cli ...` from the repository root. A no-credential, `--dry-run --ignore-scripts` reproduction of that command selected the root manifest, `nexus-code-harness@1.3.1`, instead of the intended scoped CLI package `@nexus-code-ai/nexus-code@1.3.1`. npm reported 3,959 files and a 30.0 MB tarball. Inspection of the temporary dry-run package found `eval/heldout-manifest.json`, `eval/heldout-t3-manifest.json`, hidden tests, and oracle-related files. This could have published internal evaluation fixtures if the workflow had run with publication enabled.

No package was published. The reproduction used `--dry-run`; the temporary root tarball remained outside the repository and was not distributed.

## Corrected-path validation

Running the publish dry-run from `cli/` selected `@nexus-code-ai/nexus-code@1.3.1`, produced the expected 543-entry, 1.9 MB CLI package, and exited 0. The workflow now sets `working-directory: cli` for both dry-run and publication, and the `release_workflow_parity.test.ts` regression test rejects publish steps without that directory or that select the package with `--prefix`.

The installed npm package resolves no `harness-core` binary by default, and its fallback `core/Cargo.toml` path is absent from the package. The package therefore does not provide a complete runtime by itself. The CLI README now states that the npm package contains the Node client only, documents `NEXUS_HOME`/`NEXUS_CORE_BIN` for separately provisioned compatible engine binaries, and directs users to the full GitHub release installation for the supported CLI/worker/TUI bundle. The npm manifest now exposes the documented `nexus` command and retains `harness` as an alias.

The focused regression suite passed 8/8 on Node `v24.11.1`. The package tarball and installed CLI smoke passed, including both `nexus` and `harness` aliases. The workflow PR's required Node 22/24, Linux packaging, and CodeQL checks must pass before this correction is merged. Actual npm publication remains owner-gated and was not attempted.
