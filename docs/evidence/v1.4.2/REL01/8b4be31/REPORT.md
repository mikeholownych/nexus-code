# REL01 integration candidate

Decision: **NOT READY**. This Linux archive carries version 1.4.1-rc.2; it is not a v1.4.2 RC or a published release. See [GOAL4](../../GOAL4/8b4be31/REPORT.md).

| Field | Measured value |
|---|---|
| Source commit | `8b4be31369d8b157aa568cc1320ba758753192d3` |
| Source tree | `ff2cf529f596a89bb6c4cc709ab96c617dad794c` |
| Platform | Linux x86_64 |
| Embedded version | 1.4.1-rc.2 |
| State schema | 2 |
| Build | `scripts/package-linux.sh v1.4.1-rc.2 <output>` with the approved digest pinned Rust builder |

| File | SHA-256 |
|---|---|
| `nexus-linux-x86_64-v1.4.1-rc.2.tar.gz` | `a2eb56f58884196e5f8be38d80482068e29bba758dbb54335dfdc4ca95b35375` |
| `compatibility.json` | `dd842eb2ded4b824df10b0bbdc5085fca9967bb236f11a3d2262646c9eb4c355` |
| `sbom.cdx.json` | `cde1dccf2bf863f960c8941275c7fac54d09bae9e179a5f6bddffa02e9c1aa2f` |
| Archive member `MANIFEST.sha256` | `19163fa24656a51189a741d102acc8a435911c453564a3734f7241902a6f263f` |

The outer checksums and SBOM checksum passed. `sha256sum --quiet -c MANIFEST.sha256` passed after extraction. Installed checks are recorded in GOAL4. Checksums establish integrity against this record; no release signature or independent provenance attestation was verified.

Promotion requires a real v1.4.2 RC, clean integration and independent review, exact RC installation and platform qualification, reconciliation of inherited and Desktop evidence, and explicit owner authority. A later runtime build requires fresh artifact checks and installed tests.
