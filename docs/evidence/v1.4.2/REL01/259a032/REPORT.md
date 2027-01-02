# REL01 candidate v1.4.2-rc.3

Decision: **NOT READY**. The published files are intact and the installed checks below pass. They do not cover every row in [READINESS.csv](../../../../v1.4.2/READINESS.csv), and no independent reviewer has signed off. Every row stays NOT READY.

| Field | Measured value |
|---|---|
| Source commit | `259a0328191d23ce80d7ebd0f9abacd53e2069c4`, an ancestor of `main` |
| Tag | `v1.4.2-rc.3`, signed, reported as verified by GitHub |
| Release run | [53252506856](https://github.com/mikeholownych/nexus-code/actions/runs/53252506856) |
| CI on the source commit | [53249527877](https://github.com/mikeholownych/nexus-code/actions/runs/53249527877), passed |
| State schema | 2 |

| File | SHA-256 |
|---|---|
| `nexus-linux-x86_64-v1.4.2-rc.3.tar.gz` | `9195f9fa7630b4f6d29e561a608fd82a2283260ad4836dfb41f817124c16f708` |
| `nexus-code-v1.4.2-rc.3-linux-arm64.tar.gz` | `399184ec702b2dbcdcfa864ae8529f7139541693a486edae604cc0f655f4ab34` |
| `nexus-code-v1.4.2-rc.3-macos-arm64.tar.gz` | `6da5aea4c3aac4437c1657fbcb09f17f49b2de419e4f350e5a4c5b407c283749` |
| `sbom.cdx.json` | `4aa3d1fcadec23e4f27c18c8d895e882de72c75716740c5511f1277b98e6bef8` |
| `install.sh` | `e4bfd270cb7e84a144c5f26531612ac2d90a83e76e1664549ed28d676b0126bb` |

## Published files

- Every published checksum file passes, and every download matches the digest GitHub reports.
- `MANIFEST.sha256` passes in all three unpacked archives.
- `gh attestation verify` passes for the Linux x86-64 archive with the source commit, tag and `release.yml` as the signer. The ARM64 archive, the macOS archive, the SBOM and `install.sh` have no attestation.
- `install.sh` is identical to the file at the tagged commit.

## Native installs

[Run 53258171159](https://github.com/mikeholownych/nexus-code/actions/runs/53258171159), from commit `05855ec5d6fa1110fb39fd683100f9b3ef2581f1` in [#1720](https://github.com/mikeholownych/nexus-code/pull/1720), downloaded the published archives by digest. All eight jobs passed on their first attempt.

| Check | Linux x86-64 | Linux ARM64 | macOS ARM64 |
|---|---|---|---|
| Install, version, uninstall | Node 22, 24 | Node 22, 24 | Node 22, 24 |
| rc.3, v1.4.1, rc.3, rc.2, rc.3 in one prefix, settings kept | Node 22, 24 | Node 22, 24 | Node 22, 24 |
| Goal inspector at 85, 119, 120 and 140 columns, clean exit | Node 22, 24 | Node 22, 24 | Node 22, 24 |
| `eval/package_runtime.test.mjs`, 6 of 6 tasks reach the provider | Node 22, 24 | not run | not run |

The provider is a scripted local server. These runs show that tasks start and finish. They say nothing about task quality.

## Linux x86-64 container checks

Run on the same archive, unpacked outside a checkout.

- `scripts/tui_installed_matrix.py`: 30 of 30 combinations of size and colour profile exit with status 0.
- A T3 launch runs a command and returns its output. A `researcher` helper reads a file and its result reaches the agent. The same helper is refused `run_command`.
- `eval/package_runtime.test.mjs`: the first three attempts failed because the evaluator refuses to run when it cannot read every directory it scans for compilers, and the container has two private platform directories under `/usr/lib` and `/opt`. With those two directories hidden in a private mount namespace, 5 of 5 tests pass. Nothing in the package was changed.

## Not covered

- An evaluation under a separate account (`runAs`). Qualification requires it and Nexus cannot start its command sandbox there.
- Live models, Windows, WSL2 and system keyrings.
- The full G01–G10, R01–R10 and 13 priority scenarios on this installed candidate.
- Per-ID installed evidence for the 513 entries in DEFECTS.csv.
