# v1.4.0 acceptance disposition

**Accept for GitHub Release publication, 2026-12-13.** The owner authorized landing v1.4.0 after the stable checks. Codex prepared this record under that authorization. The signed Git commit `834831a3b` binds the decision to the identity, gates and reproduction sections below, as they stood in that commit. This decision covers the attached GitHub artifacts only. The npm package remains private.

## Identity and provenance

| Item | Verified identity |
| --- | --- |
| Accepted RC3 | Tag object `baeaef4fd8b3679169247f8bd736fe0a477149e2` at `225bb86baaccca75a6cdf6ac0eaaaf2effc04c37`, [release run 49073377677](https://github.com/mikeholownych/nexus-code/actions/runs/49073377677) |
| Stable v1.4.0 | Tag object `87c36e0d93f892149e4ef6ec8d6dc68a1b2c7131` at `83c62d7ab7d69c0b4bcd90f1f8f46299dade7352`, [release run 49086469178](https://github.com/mikeholownych/nexus-code/actions/runs/49086469178) |
| Main | [PR #1323](https://github.com/mikeholownych/nexus-code/pull/1323) merged at `6b89642f6db8c3ca463132a11cd6546313d698fb`, [CI 49085181589](https://github.com/mikeholownych/nexus-code/actions/runs/49085181589) passed |
| GitHub Release | ID 480250117, 13 assets, stable channel |

The stable commit is a direct child of RC3 and an ancestor of the main merge. Both stable and merge trees are `6f886613be27b1c10d1fab1a78fa48157ea0dd24`. The version-only check passed with the root and CLI package manifests, CLI lockfile and both Cargo version files. Release CI passed the Rust and CLI suites, security gates, Linux reproducibility comparisons, CycloneDX validation, package smoke and installer smoke.

For each tag, the downloaded assets matched all 13 GitHub digests, SHA256SUMS and the four individual checksum files. GitHub attestations verified the Linux x86-64 archive and SHA256SUMS against the tag ref, full source commit and release workflow. The ARM64 archives have individual checksums. No ARM64 attestation or native runtime acceptance is claimed.

| Stable asset | SHA-256 |
| --- | --- |
| `SHA256SUMS` | `e33a428db8f049d4a2e6084ad59e01b13c8a1a713e9a1ca528a6e67b40a56af6` |
| `THIRD_PARTY_NOTICES.txt` | `9780afeece765289223eff9d875a570fd936f4c00a54f089747699efda58971a` |
| `compatibility.json` | `5507648c6a23238638d7536ea8f0ad1642e1cebf86c36dcfc6f68c1cb8930e81` |
| `install.sh` | `73fc896a0cc2773b38f81fd1b5e327a6bd0f25d03658bab7abc03ea78b97d067` |
| `nexus-code-v1.4.0-linux-arm64.tar.gz` | `d8137f590edaf0f4dcc994825c551c88b5fa6bd324216eac9d81e9de0eecb17b` |
| `nexus-code-v1.4.0-linux-arm64.tar.gz.sha256` | `6cda2d84189a5800288389980bc2ceaffc370689b8ec680bfa5f65b3b4d5a00d` |
| `nexus-code-v1.4.0-macos-arm64.tar.gz` | `c4cde1dc3fd317b2fa086ea7a1e98286d366a3466fde1c77b9b496c3b9b0e4d9` |
| `nexus-code-v1.4.0-macos-arm64.tar.gz.sha256` | `7a483d3841255708053fff84625bc8db21073a9c5297b27aa66a9eadba3d3005` |
| `nexus-linux-x86_64-v1.4.0.tar.gz` | `d568976958ac8629ed80bedcbd8179ad1b16ea6467fa7b697e20ddc47a12b931` |
| `sbom.cdx.json` | `8e9a4f010dbb735f59f161b4defb645b2fc27f03e21203366904de09d47e71e3` |
| `sbom.cdx.json.sha256` | `08c70c85594fca6d09c15d72425d0104c7b018236aeb9c7129d8729490cdf22f` |
| `sbom.json` | `8e9a4f010dbb735f59f161b4defb645b2fc27f03e21203366904de09d47e71e3` |
| `sbom.json.sha256` | `a23c83b2b1ac32a694cb927e49485404e7f7f3d47337178d3e41294ad99fbf98` |

All inner manifests verified for both tags. Linux x86-64 had 860 entries, Linux ARM64 and macOS ARM64 each had 859. Paths and modes matched by platform. The only byte differences were manifests, release and build metadata, versioned notices and package records, and the two rebuilt native binaries per platform. The packaged JavaScript was unchanged. Each build recorded the matching revision and timestamp, a clean checkout and the expected platform. Native executables matched their target architecture.

## Acceptance gates

[RC2 replay](RC2-FINAL.md), [RC3 review and remediation](RC3-FINAL.md), [stable artifact replay](https://github.com/mikeholownych/nexus-code/pull/1323) and the [owner amendment](../../v1.4.0/SECURITY_SCOPE.md#rc3-owner-disposition) establish the following scope.

| Gate | Decision | Basis |
| --- | --- | --- |
| E-1 | PASS | Protocol fixtures and ledger parity. The separate installed graph check loaded five JavaScript modules and found eight runtime exports. |
| E-2 | PASS | The SDK example verified a fix, usage and receipt binding with a scripted gateway. |
| E-3 | PASS | Missing, throwing, rejecting and timed-out approval handlers denied the operation. |
| E-4 | PASS | Lifecycle, resume, isolation and unavailable-engine cases passed. |
| E-5 | PASS | Repository SDK and protocol hostile tests passed under G-3. |
| E-6 | PASS (owner-scoped) | Six parity scenarios, static checks and focused controls passed. The owner accepted the #1309 review and reviewed #1317 fix. The external rows below remain unrun. |
| E-7 | PASS | Private CLI package and publish guard retained. |
| E-8 | PASS | Compatibility ledger and reporting policy checked. GitHub private vulnerability reporting enabled. |
| E-9 | PASS | Documentation, example and network limits checked. |
| E-10 | CLOSED by owner | S-2 and S-3 retained. External S-2 qualification explicitly deferred. |
| E-11 | PASS | Surface inventory, exports and schema checks passed. |

RC3 and stable each passed 298 checks with six native macOS skips on Linux. The suite mixes source checks and packaged execution. The first stable run passed 295 with three SDK example timeouts at 240 seconds. The isolated retry passed 8/8, then the full replay passed with memory-backed temporary storage and unchanged deadlines. The installed network checks passed 2/2 on both versions. Earlier failures remain in the linked evidence, including the initial Python smoke failure and its successful unchanged retry.

**G-7 remains ledger closed, qualification pending.** External S-2 ecosystem, corporate and private-registry installs, remaining real-project and evaluator checks, T4, per-install overhead and multi-platform qualification remain NOT RUN for this decision and move to v1.4.1. ACP remains experimental pending Zed and JetBrains AI Assistant. No general provider, held-out evaluation or frontier-grade claim follows from this acceptance.

## Reproduction

Use an isolated home for probes. For each tag, download the release into an empty directory, compare the asset digests with GitHub metadata, and run the following for the archive and again for SHA256SUMS with the appropriate tag and commit.

```sh
gh attestation verify "$file" --repo mikeholownych/nexus-code \
  --signer-workflow mikeholownych/nexus-code/.github/workflows/release.yml \
  --source-ref "refs/tags/$tag" --source-digest "$commit"
sha256sum --strict -c SHA256SUMS
for sum in *.sha256; do sha256sum --strict -c "$sum"; done
```

From each extracted root run `sha256sum --quiet -c MANIFEST.sha256`. From the repository run `node scripts/check-version-only-diff.mjs v1.4.0-rc.3 v1.4.0`. The downloaded installer with `--binary` verified the stable checksum and installed the Linux x86-64 client. The launcher printed `1.4.0 (83c62d7ab7d6)`. Provenance was checked separately because the local archive mode skips attestation.

The local Linux recheck ran both scripts with isolated HOME and XDG configuration, using the stable assets downloaded from GitHub.

```sh
bash scripts/smoke-package.sh "$archive"
bash scripts/installer-smoke.sh "$installer" "$archive"
```

Both passed. The first verified 56 documented commands and checked notices for 119 Rust crates and 22 npm packages. The installer exercise included the upgrade path.

## Publication verification

This section was added after publication, in the later signed commit `e940cc86e`. Commit `834831a3b` does not cover it.

GitHub verified the [signed disposition](https://github.com/mikeholownych/nexus-code/commit/834831a3b97877c6c4809feb1d5fdbd5a4785d0f) before publication. GitHub marked [v1.4.0](https://github.com/mikeholownych/nexus-code/releases/tag/v1.4.0) latest at 2026-12-13 12:11:43 UTC. The release ID and all 13 asset IDs and digests remained unchanged. Fresh downloads from the public URLs matched the draft files byte for byte. The public installer ran with a fresh home, no version pin and `NEXUS_VERIFY_ATTESTATION=1`. It verified the archive and checksum index provenance and installed `1.4.0 (83c62d7ab7d6)`. No npm publish was run.
