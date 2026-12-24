# REL01 candidate artifact record

Decision: **NOT READY**. This is a locally built candidate, not a signed or published v1.4.2 RC. The source and installed results are in [GOAL4](../../GOAL4/a9d27bf/REPORT.md). No stable artifact or promotion decision exists for this attempt.

## Provenance and integrity

| Field | Measured value |
|---|---|
| Source commit | `a9d27bf33c64ad109158b23e243f21ae7436ef8f` |
| Source tree | `6d417858e4f218f3b65288d8ef58e24df0847a99` |
| Platform | Linux x86_64 |
| Embedded version | 1.4.1-rc.2 |
| State schema | 2 |
| Build | `scripts/package-linux.sh v1.4.1-rc.2 <output>` with the approved digest pinned Rust builder |
| Rust builder | `rust:1.95.0-bookworm@sha256:4c2fd73ef19c5ef9d54bee03b06b2839a392604fbfcd578ed948b71b37c1d7fb` |

| File | SHA-256 |
|---|---|
| `nexus-linux-x86_64-v1.4.1-rc.2.tar.gz` | `b3bda377ffd103e24e91a7fac607de6f38f07c240508732111f5c06defa3e656` |
| `compatibility.json` | `8164332a73208ef9aed36546f7ac0267427205426191c5719f86ba0e04080279` |
| `sbom.cdx.json` | `22394064e2c3df4c0725b9a9155a2f6f531784400b41337c6f52833a7fed82eb` |
| Archive member `MANIFEST.sha256` | `47306d536e4a038303f5382327a99d4a7116e9b0c37f54995d68414edbbd6589` |

`sha256sum -c SHA256SUMS`, `sha256sum -c sbom.cdx.json.sha256`, and `sha256sum --quiet -c MANIFEST.sha256` after extraction passed. The archive and companion files are retained by the operator in local qualification storage. Checksums establish integrity against this record; no release signature or independent provenance attestation was verified.

## Promotion disposition

The local source run failed, the host lacks the required Git version and working user resource manager, and the packaged version is not v1.4.2. Independent review, exact RC installation and platform qualification, inherited and Desktop evidence reconciliation, and explicit owner promotion authority remain open. A later build requires fresh artifact checks and installed tests. No release was tagged or published.
