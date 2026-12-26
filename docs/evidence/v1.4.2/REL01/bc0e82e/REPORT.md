# REL01 integration candidate

Decision: **NOT READY**. This Linux archive carries version 1.4.1-rc.2; it is not a v1.4.2 RC or a published release. See [GOAL4](../../GOAL4/bc0e82e/REPORT.md).

| Field | Measured value |
|---|---|
| Source commit | `bc0e82ea1f2b6644efdc2d3e4ade7b646acbbbac` |
| Source tree | `57b88f2df98d9b3c2a299d5a6216e4805e11eadf` |
| Platform | Linux x86_64 |
| Embedded version | 1.4.1-rc.2 |
| State schema | 2 |
| Build | `scripts/package-linux.sh v1.4.1-rc.2 <output>` with the approved digest pinned Rust builder |

| File | SHA-256 |
|---|---|
| `nexus-linux-x86_64-v1.4.1-rc.2.tar.gz` | `0f760a02ce506e46321dafaec9790b4ec9c8d8d781a10f5991b5d66b6bb08d7a` |
| `compatibility.json` | `f37d87296838fe0bcb18cb8c8a437b12a9c8aad46595e1c5939cc7722de9b8a7` |
| `sbom.cdx.json` | `324073495af960009ae8917835ba02ab91e77476aeb65a541b06eccac40b8ef1` |
| Archive member `MANIFEST.sha256` | `b3f6aec616beeb223a78eef22262fc21d0e74e0ac806a9c6e2364a843a33689b` |

The outer checksums and SBOM checksum passed. `sha256sum --quiet -c MANIFEST.sha256` passed after extraction. Installed checks are recorded in GOAL4. Checksums establish integrity against this record; no release signature or independent provenance attestation was verified.

Promotion requires a real v1.4.2 RC, clean integration and independent review, exact RC installation and platform qualification, reconciliation of inherited and Desktop evidence, and explicit owner authority. A later runtime build requires fresh artifact checks and installed tests.

[Previous candidate](../8b4be31/REPORT.md) remains preserved. The new archive includes the account marker correction.
