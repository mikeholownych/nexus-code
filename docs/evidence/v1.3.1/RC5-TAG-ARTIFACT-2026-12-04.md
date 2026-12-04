# v1.3.1-rc.5 Tag Artifact Verification

**Measured:** 2026-12-04 UTC
**Tag:** `v1.3.1-rc.5`
**Tag commit:** `34242f94b2b482e1724c6df519882df7ffd4f368`
**Workflow:** [47373585006](https://github.com/mikeholownych/nexus-code/actions/runs/47373585006)
**Release:** [v1.3.1-rc.5](https://github.com/mikeholownych/nexus-code/releases/tag/v1.3.1-rc.5)

## Workflow result

The tag-triggered package job completed successfully. The CLI suite, security gates, release package build, independent reproducibility build and comparisons, SBOM validation, package smoke, installer smoke, build provenance attestation, and release upload all passed.

## Downloaded asset checks

Downloaded from the GitHub Release:

- `nexus-linux-x86_64-v1.3.1-rc.5.tar.gz`
- `SHA256SUMS`
- `compatibility.json`

`sha256sum -c SHA256SUMS` returned:

```text
nexus-linux-x86_64-v1.3.1-rc.5.tar.gz: OK
compatibility.json: OK
```

Digests:

| Artifact | SHA-256 |
|---|---|
| Linux x86-64 archive | `80009ab5085c0750556282ff1dc292a546070a32d411b0cabc533f5f0b17dcd3` |
| `SHA256SUMS` release asset | `10a30993c867a3ae937386404b9d7fc86ba781e33459914d9a7dac3bbcb4a15e` |
| `compatibility.json` | `773d015b5d894a0ad1b075fffc6ccaf33f8efdfca4881d3d07d60ca01bb9af7c` |

## Provenance verification

Command executed:

```sh
gh attestation verify nexus-linux-x86_64-v1.3.1-rc.5.tar.gz \
  --repo mikeholownych/nexus-code \
  --signer-workflow mikeholownych/nexus-code/.github/workflows/release.yml \
  --format=json
```

Exit status: `0`. The verified SLSA provenance identifies:

- Subject archive digest: `80009ab5085c0750556282ff1dc292a546070a32d411b0cabc533f5f0b17dcd3`.
- Subject `SHA256SUMS` digest: `10a30993c867a3ae937386404b9d7fc86ba781e33459914d9a7dac3bbcb4a15e`.
- Source repository ref: `refs/tags/v1.3.1-rc.5`.
- Source commit: `34242f94b2b482e1724c6df519882df7ffd4f368`.
- Signer workflow: `.github/workflows/release.yml`.
- Workflow run: `47373585006`, attempt 1.
- SLSA predicate: `https://slsa.dev/provenance/v1`.
- Verified transparency-log timestamp: `2026-12-04T16:57:09Z`.

## Local staged-package check

On host `.95`, the archive was extracted to the new, digest-specific directory:

```text
/opt/nexus-qual/lib/nexus/v1.3.1-rc.5-tag-80009ab5085c0750
```

The package's `MANIFEST.sha256` check completed successfully for all listed files. With an isolated temporary `HOME`, `bin/nexus --version` reported:

```text
1.3.1-rc.5 (34242f94b2b4)
```

The directory was created without overwriting older RC5 candidate installations. This is an artifact-integrity and identity check, not a pass for the still-open installed-RC qualification matrix (T4, standalone/profile, continuity, independent acceptance, or G6).

## Limitations

No model inference was run. The active owner claim records no further gateway calls, and DEC-21 keeps T2/T3 deferred for v1.3.1. No current security-alert count is claimed: the available GitHub security-alert API calls returned HTTP 404. This report verifies the tagged package artifact and its provenance only.
