# RC5 installed lifecycle on current release head

Measured 2026-12-03 on `10.0.8.95`, Linux x86-64, Node.js v24.23.0.

## Candidate identity

- Release source commit: `25f41b27d81193e8c467cd10082bdfb50ed5d07f` (PR #1113 merge).
- CI run: [47144137449](https://github.com/mikeholownych/nexus-code/actions/runs/47144137449), successful on that exact source commit.
- RC5 workflow artifact: `nexus-linux-x86_64-v1.3.1-rc.5.tar.gz`.
- RC5 archive SHA-256: `58a95f61d20d61628d1a78faaf7392340dc3a192ac2c41f42aa450ee178b9d98`; it matched the artifact's `SHA256SUMS`.
- The artifact's `compatibility.json` names revision `25f41b27d81193e8c467cd10082bdfb50ed5d07f` and the same archive digest.
- RC3 archive SHA-256: `8541d0dc6b479fb8b13ebc8e1608ff63faca43760c105df3e974be2c3abe5d26`; it matched the official RC3 `SHA256SUMS`.

## Procedure and result

Using the exact RC3 installer and a local HTTP/1.1 fixture serving only the checksum-verified RC3 and current-head RC5 assets, the installed CLI completed:

1. Install RC3 into an isolated prefix and HOME.
2. Upgrade RC3 to RC5 (`status: success`).
3. Roll the launcher back to RC3 (`status: reverted`).
4. From the RC3 launcher, run `nexus upgrade --version v1.3.1-rc.5 --yes --force` (`status: success`, `previousVersion: v1.3.1-rc.3`, `newVersion: v1.3.1-rc.5`). This produced a valid terminal `complete` journal.
5. Uninstall from RC5.

Uninstall removed both version trees, the terminal journal, and the launcher. The isolated task and config sentinels remained. The run passed. The fixture recorded request paths only. No inference request was sent.

Private run record on `.95`: `/home/mike/nexus-qualification-private/rc5-exact-current-20261203/full-lifecycle/latest-summary.json` and `latest-commands.log`.

## Scope

This closes the install/upgrade/rollback/forced-reinstall/uninstall sequence for this exact workflow artifact on one Linux x86-64 / Node 24.23.0 cell. The fixture used `NEXUS_VERIFY_ATTESTATION=0` because downloads were loopback-only; checksums were verified against the CI manifests, but this does not qualify published-release attestation or a published RC. It does not qualify held-out T2/T3/T4, standalone profiles, independent acceptance, or G6.
