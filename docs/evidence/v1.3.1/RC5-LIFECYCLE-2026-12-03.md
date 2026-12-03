# RC5 installed lifecycle after uninstall journal fix

Measured 2026-12-03 on Linux x86-64 with Node.js v24.22.3.

## Candidate identity

- Release source merge: `2e6b791c50d03971017db0d3747d88e64f2db524` (PR #1112).
- Post-merge CI: [run 47134604490](https://github.com/mikeholownych/nexus-code/actions/runs/47134604490) passed its Node 22/24 matrices, all eight CLI shards, and Linux packaging. Post-merge CodeQL [run 47134604560](https://github.com/mikeholownych/nexus-code/actions/runs/47134604560) passed.
- RC5 package: `nexus-linux-x86_64-v1.3.1-rc.5.tar.gz`, SHA-256 `efcdf4fc1b3f68205cd82cad49da666c6de7965fd4bac69dfb1e9fc82a3a92f9`. The archive and compatibility metadata matched the `SHA256SUMS` file from run 47134604490. Compatibility metadata binds the package to source merge `2e6b791c`.
- RC3 package: official `v1.3.1-rc.3` release archive, SHA-256 `8541d0dc6b479fb8b13ebc8e1608ff63faca43760c105df3e974be2c3abe5d26`. It matched the release's `SHA256SUMS`. The exact RC3 installer asset SHA-256 is `e415321553630d4b102bb19ca3e93813bc8ac6f148d2eae1e63a1876f5cf33b2`.

## Procedure and result

The exact RC3 installer installed into an isolated temporary prefix. A local HTTP/1.1 release fixture served only the checksum-verified RC3/RC5 assets and release metadata. The installed Nexus CLI then completed:

1. Upgrade from RC3 to the RC5 package built from merge `2e6b791c` (`status: success`).
2. Binary rollback to RC3 (`status: reverted`).
3. After rollback, invoke `nexus upgrade --version v1.3.1-rc.5 --yes --force` again. It returned `status: success`, `previousVersion: v1.3.1-rc.3`, and `newVersion: v1.3.1-rc.5`, producing a valid `complete` upgrade journal.
4. Uninstall from the RC5 launcher.

The final uninstall removed the terminal journal, both version package trees, and the launcher. An isolated task sentinel and config sentinel remained intact. The full sequence passed. The local fixture recorded only loopback request paths; no model inference or external provider request was made.

The installer ran with `NEXUS_VERIFY_ATTESTATION=0` because the downloads came from the local fixture. Artifact checksums were verified against the CI/release-provided manifests before the run. This validates installed behavior and archive integrity; it does not establish published-release attestation.

## Attempt disposition and scope

The first harness attempt is retained as **INVALID SETUP**. Its HTTP server shared the Node process blocked by synchronous installer execution, so the RC3 download did not complete and no product lifecycle step ran. The corrected harness runs the HTTP server in a separate process; the full sequence then passed. The invalid setup is not counted as a product failure.

This is one Linux x86-64 / Node 24.22.3 exact-package lifecycle cell. It does not replace the earlier cross-OS uninstall-only matrix, extend that matrix to the new archive, qualify T2/T3/T4, or establish a tagged or published RC5. Exact-RC qualification and release readiness remain open.
