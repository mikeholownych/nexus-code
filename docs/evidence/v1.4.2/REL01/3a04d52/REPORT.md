# REL01 corrected candidate artifact

Decision: **NOT READY**. This is a locally built Linux candidate, not a signed or published v1.4.2 RC. No stable artifact or promotion decision exists. See [GOAL4](../../GOAL4/3a04d52/REPORT.md) and the [earlier artifact record](../a9d27bf/REPORT.md).

| Field | Measured value |
|---|---|
| Source commit | `3a04d52fd35cd3de39934efb3279bc0c97cc123b` |
| Source tree | `b979b9d3acfbc5cff5389320729e26b7e4eca112` |
| Platform | Linux x86_64 |
| Embedded version | 1.4.1-rc.2 |
| State schema | 2 |
| Build | `scripts/package-linux.sh v1.4.1-rc.2 <output>` with the approved digest pinned Rust builder |
| Rust builder | `rust:1.95.0-bookworm@sha256:4c2fd73ef19c5ef9d54bee03b06b2839a392604fbfcd578ed948b71b37c1d7fb` |

| File | SHA-256 |
|---|---|
| `nexus-linux-x86_64-v1.4.1-rc.2.tar.gz` | `deadda1e58e94ae158d51efa940aca57e9fc845238c02c93caba71d68378412a` |
| `compatibility.json` | `1fcdbf2087c675689ad84ebc0058a3cc43be1818009a6454be80353d7bcc8b16` |
| `sbom.cdx.json` | `4d732744bef98b19808678c17070088355ac5a8e734b985393b4779ae5635270` |
| Archive member `MANIFEST.sha256` | `cb5164fc07bce1e9cc2ab57932fa9263fdd46678163728cc35fe889d078328c7` |

`sha256sum -c SHA256SUMS`, `sha256sum -c sbom.cdx.json.sha256`, and `sha256sum --quiet -c MANIFEST.sha256` after extraction passed. The archive and companion files are retained in local qualification storage. Checksums establish integrity against this record; no release signature or independent provenance attestation was verified.

Promotion requires a real v1.4.2 RC, clean integration and independent review, exact RC installation and platform qualification, reconciliation of inherited and Desktop evidence, and explicit owner authority. A later build requires fresh artifact checks and installed tests. No release was tagged or published.
