# V132-04-B Packed npm Private-CA Smoke (2026-12-08)

## Source identity

- Release candidate: `release/v1.3.2` at `a650a1b5f783a6c054750135340ccac3722a6403`.
- Source tree: `c5ffc14ea9743e05e7107056014dbea000cac46d`.
- Worktree: isolated `codex/v132-04b-packed-ca`, clean before the build and test run.
- The package manifest in this source tree reports version `1.3.1`. This is source-level acceptance evidence for the v1.3.2 release candidate; it is not a published v1.3.2 artifact test.

## Procedure and results

The existing `cli/test/v132_04_packed_tarball_ca.test.ts` test was run against the exact source tree above. Dependencies were installed from the CLI lockfile in the isolated worktree and the CLI distribution was built first.

| Command | Runtime | Result |
|---|---|---|
| `npm ci --prefix cli --cache "$NEXUS_AUDIT_HOME/npm-cache"` | Node 24.11.1 / npm | PASS; 31 packages added, 0 vulnerabilities reported |
| `npm --prefix cli run build` | Node 24.11.1 | PASS |
| `node --import tsx --test test/v132_04_packed_tarball_ca.test.ts` | Node 24.11.1 | PASS, 1/1, 16.81 s |
| `npx --yes node@22 --import tsx --test test/v132_04_packed_tarball_ca.test.ts` | Node 22.23.5 | PASS, 1/1, 6.69 s |

Each test run used a fresh temporary `HOME` and `XDG_CONFIG_HOME`. The test created a local npm tarball, installed its contents under a disposable prefix, and exercised the installed `nexus` command against a local HTTPS server using a private certificate authority. Without CA configuration, TLS failed before the server received an HTTP request. With `NODE_EXTRA_CA_CERTS` in the documented Nexus config file, the command succeeded and retrieved the fixture model list.

## Scope and limits

This closes the deterministic packed-npm/private-CA smoke for the inspected source tree on Node 22 and 24. It verifies the local tarball produced by `npm pack`; it does not verify a registry-published tarball, a release artifact, a live provider, or the separate Linux archive. It does not close V132-05 or establish overall release readiness.
