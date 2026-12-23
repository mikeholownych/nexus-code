# REL01 corrected candidate artifact

Decision: **NOT READY**. This is a locally built Linux candidate, not a signed or published v1.4.2 RC. No stable artifact or promotion decision exists. See [GOAL4](../../GOAL4/ecfbe11/REPORT.md) and the [earlier artifact record](../a9d27bf/REPORT.md).

| Field | Measured value |
|---|---|
| Source commit | `ecfbe11e9d5226f829f6d38de7ab83b76517a4c3` |
| Source tree | `770466c00be75641d19e471c85b1cef26d60407c` |
| Platform | Linux x86_64 |
| Embedded version | 1.4.1-rc.2 |
| State schema | 2 |
| Build | `scripts/package-linux.sh v1.4.1-rc.2 <output>` with the approved digest pinned Rust builder |
| Rust builder | `rust:1.95.0-bookworm@sha256:4c2fd73ef19c5ef9d54bee03b06b2839a392604fbfcd578ed948b71b37c1d7fb` |

| File | SHA-256 |
|---|---|
| `nexus-linux-x86_64-v1.4.1-rc.2.tar.gz` | `b314ce2b0d48a8cd9b50ac0fa5621ef78f47ec7861474fdbb9da49932d017ff5` |
| `compatibility.json` | `ce024ae49f18e31eb35b1831f96803b0dc3c36df8fa5e34235c35e8dbf69734a` |
| `sbom.cdx.json` | `349f46f8630b718e85e764c1ea94daec3ae20cb2828ae9e4f2e7c5dd07cfcb64` |
| Archive member `MANIFEST.sha256` | `629d22bb0f21ca02cbd886c9aa40b468822225de432d7662586703f3d89d310a` |

`sha256sum -c SHA256SUMS`, `sha256sum -c sbom.cdx.json.sha256`, and `sha256sum --quiet -c MANIFEST.sha256` after extraction passed. The archive and companion files are retained in local qualification storage. Checksums establish integrity against this record; no release signature or independent provenance attestation was verified.

Promotion requires a real v1.4.2 RC, clean integration and independent review, exact RC installation and platform qualification, reconciliation of inherited and Desktop evidence, and explicit owner authority. A later build requires fresh artifact checks and installed tests. No release was tagged or published.
