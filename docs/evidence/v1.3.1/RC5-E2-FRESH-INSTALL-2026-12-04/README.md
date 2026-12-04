# RC5 E2 fresh-install cell

Measured on 2026-12-04 against the exact installed RC5 candidate named in the current readiness record. This is one passing fresh-install cell, not the complete E2 matrix.

## Candidate and source binding

- RC tag: `v1.3.1-rc.5`
- Package source commit: `0c7dc112b4585e4a203778a4aeceb517f65a634d`
- Workflow CI: [47150855034](https://github.com/mikeholownych/nexus-code/actions/runs/47150855034) (success); CodeQL: [47150854945](https://github.com/mikeholownych/nexus-code/actions/runs/47150854945) (success)
- Archive: `nexus-linux-x86_64-v1.3.1-rc.5.tar.gz`
- Archive SHA-256: `c43f50cec6f7ebbc60049b8837f9672c0ccd7e97151aa779ec9435614c9d5b2f`; matched both `SHA256SUMS` and the archive digest in `compatibility.json`.
- Installer SHA-256: `e415321553630d4b102bb19ca3e93813bc8ac6f148d2eae1e63a1876f5cf33b2`; matches `install.sh` at the package source commit.
- The package source commit is an ancestor of the current release head `3e5f9536e52f207e1569fcbbe3c7508373274e10`. There are no intervening changes to `cli/src`, `core/src`, or package manifests.

## Environment and result

- Environment: Docker image `nexus-e2/ubuntu-24-04-node22:prep-182e8addeee0`, Node `v22.23.3`, UID 10001 (non-root).
- The container received 2 CPUs, 2 GiB memory, and a 128-process limit. The image was already present (`--pull=never`).
- The installer fetched the archive and `SHA256SUMS` from a temporary local HTTP fixture; both requests returned HTTP 200. No gateway or inference request was made.
- `nexus --version`: `1.3.1-rc.5 (0c7dc112b458, release/v1.3.1)`.
- `nexus doctor --json`: exit 2, empty stderr, `install.build=pass`, `engine.binary=pass`, and no version warning. Overall doctor exit 2 is retained: `endpoint.reachable` failed because this install-only container had no configured provider; `state.sessions` and `state.tasks` warned in the clean state. The E2 fresh-install row requires installed version, no version warning, and empty stderr; it does not treat provider reachability as an installation failure.
- `NEXUS_VERIFY_ATTESTATION=0` was set because the RC archive was served from the local fixture and has no published-release attestation. Checksums and compatibility metadata were verified. This does not qualify attestation or a published RC.

## Scope limits

This evidence covers only `ACC-PLAT` §7's fresh-install row for Ubuntu 24.04 / Node 22. It does not cover the other OS/runtime cells, unsupported-Node preflights, upgrade, rollback, repair, uninstall, checksum-tamper, or published attestation. Existing lifecycle evidence remains separate.

## Reproduction

The exact workflow artifact and installer are retained on the qualification host under `/home/mike/nexus-qualification-private/rc5-postmerge-0c7dc-20261203/artifacts/`. Recheck the archive digest above, serve the artifact directory through a local HTTP fixture, and run the artifact's `install.sh` inside the named prepared image with `NEXUS_VERSION=v1.3.1-rc.5`, `NEXUS_RELEASE_BASE_URL=http://host.docker.internal:<fixture-port>`, and `NEXUS_VERIFY_ATTESTATION=0`. Add `$HOME/.local/bin` to `PATH`, then check `nexus --version` and `nexus doctor --json` as recorded above. Raw output and SHA-256 digests for the retained evidence files are in `raw/`.

## Attempt disposition

Two initial harness attempts were setup failures, not product failures: one container could not write to the evidence mount; another completed installation but the harness omitted `$HOME/.local/bin` from `PATH`. A third diagnostic run passed against an earlier RC5 archive (`25f41b27d811`), but its artifact digest did not match the installed candidate and is not counted here. The fourth execution used the exact `0c7dc` archive digest above and is the measured result. All attempts were retained privately.
