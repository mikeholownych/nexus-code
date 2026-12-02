# v1.3.1-rc.1 install and reproducibility evidence

Measured 2026-12-02. This packet binds the measured install cells and cross-runner comparison to the workflow-built RC1. It is partial E2 evidence; it does not establish the full ACC-PLAT lifecycle matrix or overall G6. The tracked result logs, runner scripts, image IDs, and downloaded workflow evidence are checksummed in `SHA256SUMS`.

**Candidate boundary:** these results apply only to RC1 source commit `5602c2a2e8cbc0d02fa1d484c716ae404428f20f` and archive SHA-256 below. The current release head is `013de6908420e3edaaf7d44501bcc2555b1baf39` after docs-only PR #1093. Its CLI handles candidate-receipt failures through `acceptancePersistenceFailure`, while RC1 uses a dedicated `candidateReceiptPersistenceFailure`; both branches have the same receipt-persistence regression test and release CI passed it. The release branch also has evaluator runtime/preflight changes absent from RC1. These RC1 results do not qualify the current release head. A fresh RC built from finalized release source needs its own artifact-bound install and reproducibility checks.

## Candidate

- Tag and source: `v1.3.1-rc.1`, commit `5602c2a2e8cbc0d02fa1d484c716ae404428f20f`.
- Published archive SHA-256: `b06f5f59e2a6fc28da685031ef7709520d65099e0fcfbe13d4c19cf6046de15a`.
- Published installer SHA-256: `e415321553630d4b102bb19ca3e93813bc8ac6f148d2eae1e63a1876f5cf33b2`.
- Published compatibility file SHA-256: `144453d3b8135a8c33a99ca5042ea6d419c4bbeb6538c36e9bd67cb7c967f429`.
- Prior artifact validation verified the release attestation for the published archive and `SHA256SUMS`; these checks are recorded in [RC1 artifact validation](../RC1-ARTIFACT-VALIDATION-2026-12-02.md).

## E2 fresh-install and prerequisite matrix

Measured on `mike-dev` (`10.0.8.95`) with Docker 29.10.1. The prepared images are pinned by immutable image IDs in `environment-images.txt`; the Node 24.23.0 binary was mounted read-only into each Node 22 image (SHA-256 `20cde0b1c49e2e26eb1807a4db216f18b015dd4c94e7a04fcab6b1bbaed35ec7`). Positive and negative cells ran serially in disposable containers. The negative cases had networking disabled.

| Cells | Result | Checks |
|---|---:|---|
| No Node, Node 12.22.12, Node 20.20.2 × Ubuntu 22.04, Ubuntu 24.04, Debian 12, Fedora 40 | 12/12 pass | Installer gave the Node 22 prerequisite message, exited nonzero, and left the complete container HOME tree and file hashes unchanged. |
| Node 22.23.3 × the four platforms | 4/4 pass | Installed exact RC1 identity; doctor JSON identified RC1 and passed `install.build` and `engine.binary`; no version warning and empty stderr. |
| Node 24.23.0 × the four platforms | 4/4 pass | Same predicates as Node 22. |

`nexus doctor` exited 2 in the eight positive cells because the clean containers intentionally had no configured inference endpoint. This is not reported as a healthy-gateway result; it does not affect the recorded version, build, engine, warning, or stderr predicates. All 20 cell exit files are zero. Per-cell stdout, stderr, and doctor JSON are retained under `results/`.

The adapted runner scripts are copied under `scripts/` and hashed by `SHA256SUMS`. The fresh installer script and compatibility metadata used by the run are under `assets/`, with their published digests above. The release archive is not duplicated in this packet.

## Published installer smoke

The exact RC1 `installer-smoke.sh` and its local HTTP fixture helper were run with an isolated HOME against the published installer and archive. The successful run ended with `INSTALLER_SMOKE_PASS`; its unmodified output is `installer-smoke-attempt-2.log`. This exercises installer provenance-policy branches, version and compatibility refusal, repair, a synthetic upgrade, checksum-tamper refusal, pending-journal protection, signal handling, and token redaction. The test intentionally sets `NEXUS_VERIFY_ATTESTATION=0`; real archive attestation is covered by the separate artifact validation above.

Attempt 1 is retained as `installer-smoke-attempt-1-setup-failure.log`: it did not reach the installer assertions because the copied script lacked its adjacent fixture server. Attempt 2 included the fixture server from the same RC1 source and passed. The first attempt is not counted as a product result.

## Cross-runner reproducibility

The official [Cross-runner RC reproducibility workflow](https://github.com/mikeholownych/nexus-code/actions/runs/46900381826) completed successfully for the exact RC1 tag and source commit. Its Ubuntu 22.04 and Ubuntu 24.04 builds used Node 22.22.1, npm 10.9.4, and Rust 1.95.0. The compare job passed: both runner outputs matched each other and the published RC for the archive, `SHA256SUMS`, `THIRD_PARTY_NOTICES.txt`, `compatibility.json`, `install.sh`, and `sbom.cdx.json`.

The unmodified workflow evidence is `repro-evidence.json` (SHA-256 `c4a75be48ceb6ee5d374c464a6a84ddb783d274254edc68a937643534e4b708b`). Its uploaded artifact archive digest was verified against GitHub metadata: `sha256:f99a6a77ba6e5cafe11fb1211a71d558990de2f353e16c8f1010d092dae7b1e3`. The criterion record `acc-sup-08.json` binds the PASS to the RC source, tag, and package digest.

## Limits and current status

- `ACC-SUP-08` / `REQ-REL-114` passes for RC1.
- The fresh-install and prerequisite portions of `ACC-PLAT` pass. The full E2 lifecycle matrix remains **partial**: upgrade/rollback/uninstall and the full set of lifecycle scenarios across the required environment matrix are not all evidenced here.
- These checks do not close standalone/provider qualification, T2/T3/T4 task-quality thresholds, independent acceptance, exact-RC G6, or stable publication.
- No paid provider or live inference was used for this packet.
