# RC5 E2 fresh-install and unsupported-runtime matrix

Measured 2026-12-04 on the exact `v1.3.1-rc.5` candidate identified below. This closes only the fresh-install and unsupported-runtime preflight rows described here; it is not a complete release qualification.

## Candidate and source binding

- RC tag: `v1.3.1-rc.5`
- Package source commit: `0c7dc112b4585e4a203778a4aeceb517f65a634d`
- Workflow CI: [47150855034](https://github.com/mikeholownych/nexus-code/actions/runs/47150855034) (success); CodeQL: [47150854945](https://github.com/mikeholownych/nexus-code/actions/runs/47150854945) (success)
- Archive: `nexus-linux-x86_64-v1.3.1-rc.5.tar.gz`
- Archive SHA-256: `c43f50cec6f7ebbc60049b8837f9672c0ccd7e97151aa779ec9435614c9d5b2f`; matched `SHA256SUMS` and the digest in `compatibility.json`.
- Installer SHA-256: `e415321553630d4b102bb19ca3e93813bc8ac6f148d2eae1e63a1876f5cf33b2`; matches `install.sh` at the package source commit.
- The source commit is an ancestor of release head `3e5f9536e52f207e1569fcbbe3c7508373274e10`; comparison found no intervening changes to `cli/src`, `core/src`, or package manifests.

## Final matrix result

All cells used the documented pipeline form against a temporary local HTTP fixture serving the exact candidate files. Docker images were preloaded, each container ran non-root, and CPU, memory, and process limits were set. No inference or paid service was used.

```sh
bash -o pipefail -c 'curl -fsSL "$NEXUS_INSTALL_URL" | NEXUS_VERSION=v1.3.1-rc.5 NEXUS_RELEASE_BASE_URL="$NEXUS_RELEASE_BASE_URL" NEXUS_VERIFY_ATTESTATION=0 sh'
```

### Supported fresh installs

Each cell exited 0 and made exactly three fixture requests: `install.sh`, the package archive, and `SHA256SUMS`. All installed `1.3.1-rc.5 (0c7dc112b458, release/v1.3.1)`; installer, curl, and doctor stderr were empty; no version warning was reported.

| Operating system | Node.js 22.23.3 | Node.js 24.23.0 |
|---|---:|---:|
| Ubuntu 22.04 | PASS | PASS |
| Ubuntu 24.04 | PASS | PASS |
| Debian 12 | PASS | PASS |
| Fedora 40 | PASS | PASS |

For all eight cells, `nexus doctor --json` exited 2: `install.build` and `engine.binary` passed, but the clean containers had no provider configured, so `endpoint.reachable` failed and `state.sessions` / `state.tasks` warned. This is recorded as-is; the doctor command did not fully pass. The E2 fresh-install assertion is the installed version, no version warning, and empty installer/doctor stderr, not provider reachability.

### Unsupported runtime preflight

All 12 cells exited 0 from the harness after the installer correctly refused to proceed with `Node.js 22 or newer is required`. Each made exactly one fixture request (`install.sh` only); none fetched the archive or checksum. A pre-seeded HOME tree hash was unchanged in every cell.

| Operating system | No Node.js | Node.js 12.22.12 | Node.js 20.20.2 |
|---|---:|---:|---:|
| Ubuntu 22.04 | PASS | PASS | PASS |
| Ubuntu 24.04 | PASS | PASS | PASS |
| Debian 12 | PASS | PASS | PASS |
| Fedora 40 | PASS | PASS | PASS |

The fixture request log contains 36 successful GET requests: 20 installer requests, 8 archive requests, and 8 checksum requests. The startup `PORT=...` line is fixture metadata, not an HTTP request. Final run outputs are under `raw/final-curl-pipeline/`; `raw/SHA256SUMS` verifies all retained raw files.

## Verification limits

`NEXUS_VERIFY_ATTESTATION=0` was necessary because this unpublished RC candidate has no published-release attestation. Checksums and compatibility metadata were checked; this does not establish provenance or published-attestation behavior. The local fixture avoids dependence on public release availability and does not verify the public CDN path.

This evidence covers only fresh installs for the eight listed OS/Node combinations and early refusal for the twelve unsupported-runtime combinations. It does not cover upgrade, rollback, repair, uninstall, tamper handling, published attestation, E3, T2/T3/T4 held-out validation, independent acceptance, or G6. It does not establish overall release readiness.

## Reproduction and retained evidence

The exact CI artifact was retained privately on the qualification host at `/home/mike/nexus-qualification-private/rc5-postmerge-0c7dc-20261203/artifacts/`; the matrix capture is at `/home/mike/nexus-qualification-private/e2-rc5-20261204-curl-pipeline-matrix-attempt1/`. The committed `raw/candidate/` files and digest identify the candidate inputs; the archive is intentionally not committed. Recompute the raw manifest with `(cd raw && sha256sum -c SHA256SUMS)`.
