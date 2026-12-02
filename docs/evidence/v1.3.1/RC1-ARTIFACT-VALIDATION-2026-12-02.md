# v1.3.1-rc.1 artifact validation

Measured 2026-12-02. This record binds the installed-artifact checks to the workflow-built release candidate. It does not claim exact-RC product qualification or stable-release acceptance.

## Candidate identity

- Tag: `v1.3.1-rc.1` (annotated tag object `c2180b660a9a35546d8f55acb7895676066e655b`)
- Source commit: `5602c2a2e8cbc0d02fa1d484c716ae404428f20f`
- Release-forward PR: [#1084](https://github.com/mikeholownych/nexus-code/pull/1084), merged to `main` at the source commit above.
- Post-merge CI: [46821970208](https://github.com/mikeholownych/nexus-code/actions/runs/46821970208), success on the exact `main` commit.
- Post-merge CodeQL: [46821970196](https://github.com/mikeholownych/nexus-code/actions/runs/46821970196), success on the exact `main` commit.
- Tag-triggered release workflow: [46823591675](https://github.com/mikeholownych/nexus-code/actions/runs/46823591675), success. It passed the full CLI suite, security gates, two reproducible package builds, SBOM validation, package smoke, and installer smoke before publishing the prerelease.
- Published RC: [v1.3.1-rc.1](https://github.com/mikeholownych/nexus-code/releases/tag/v1.3.1-rc.1), published 2026-12-02 07:05 UTC.

## Published artifacts

| Asset | SHA-256 | Result |
|---|---|---|
| `nexus-linux-x86_64-v1.3.1-rc.1.tar.gz` | `b06f5f59e2a6fc28da685031ef7709520d65099e0fcfbe13d4c19cf6046de15a` | GitHub provenance verified; release `SHA256SUMS` matched |
| `install.sh` | `e415321553630d4b102bb19ca3e93813bc8ac6f148d2eae1e63a1876f5cf33b2` | Downloaded from the RC release |
| `compatibility.json` | `144453d3b8135a8c33a99ca5042ea6d419c4bbeb6538c36e9bd67cb7c967f429` | Release asset digest verified |
| `sbom.cdx.json` / `sbom.json` | `cebd6fd61ff94ebd1a31bf561d8c3821403a53002c43d900d25399721f777b07` | Release workflow validation passed |
| `SHA256SUMS` | `d043d71b825b9ec5c341abf3854580fc2d78f938f893ed0d859b2e0bf2a821d2` | Release asset digest verified |

The release workflow also published `THIRD_PARTY_NOTICES.txt` with SHA-256 `0e7ba6d9678aad3379ef0f9cc357eece5d86a4031bb0eb4ea24605682db13f09`. GitHub's release API supplied the listed asset digests. `gh attestation verify` succeeded for the downloaded archive. The official installer, run with `NEXUS_VERIFY_ATTESTATION=1`, independently verified provenance for both the archive and checksum index.

## Installed-package check

The official installer was run with an isolated Nexus `HOME`, exact `NEXUS_VERSION=v1.3.1-rc.1`, and a private prefix under `/tmp`. It installed version `1.3.1-rc.1`, built from `5602c2a2e8cb`; `nexus --version` matched. The isolated Nexus HOME received only the local test configuration. A temporary GitHub CLI auth-config path was supplied separately so the installer could verify GitHub attestations; no gateway credential was placed in the Nexus HOME or printed.

The no-endpoint `nexus doctor --json` check returned the expected endpoint failure for its default `localhost:1234`, so that result is not counted as a healthy endpoint check. The documented stripped-proxy check was then run with a clean Nexus HOME and the installed RC. A direct `/models` request through the proxy returned HTTP 200 with seven models. The subsequent installed-client `/models` request reached the proxy but did not receive an upstream response before the 15-second diagnostic deadline; the proxy recorded one response and one cancelled request. A follow-up raw `/models` connection to the configured gateway timed out during its 5-second connection deadline. No chat-completion request, goal attempt, or held-out task was run in these checks.

One diagnostic harness attempt that used `spawnSync` while the proxy ran in the same Node process was invalid because it blocked the proxy event loop; it is excluded from the results. The valid asynchronous run reproduced the installed-client timeout. The gateway evidence is therefore a bounded failure of this probe at this time, not a claim that the gateway is always unavailable or that the Nexus client caused the timeout. The local gateway claim was released after the probe.

## Qualification status

- The tag build, package, SBOM, reproducibility, provenance, and installer smoke checks passed on the exact RC.
- The installed-RC endpoint and standalone provider check is **not passed**: the configured local gateway did not return the installed client's `/models` probe within the deadline. Do not infer standalone qualification from the release workflow's package smoke.
- Held-out T2/T3 remains **not run**. The compatible sealed corpus and custodian acceptance were absent from the checked host and connected storage; public development fixtures do not replace them. T2/T3 use local E4 inference and do not require paid infrastructure.
- The separate E5 cloud-provider checks were not run. No paid provider was used.
- Exact-RC G6, independent exact-RC acceptance, and stable promotion remain incomplete.
