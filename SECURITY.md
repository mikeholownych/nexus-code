# Security Policy

## Release and support status

Consult [published releases](https://github.com/mikeholownych/nexus-code/releases) for available versions. The table below describes support as of **2026-12-13**; a planned release line is not supported before it is published.

| Version | Status | Security fixes |
|---|---|---|
| v1.4.0 | Current stable release, supported | Upgrade to the latest patch release when available. |
| v1.3.2 | Previous stable release, not backported | Fixes land in v1.4.0 and later. A backport to v1.3.2 is not promised; upgrade to v1.4.0 using the GitHub release installer. |
| Earlier versions and prereleases | Not listed as supported | Upgrade to the current stable release. Backports are not promised. |

No fixed support period is promised in advance. When a later stable release replaces the current one, this table will be updated to show whether the older line remains supported.

## Reporting a Vulnerability

We take the security of Nexus Code seriously. If you discover a vulnerability, please report it privately:

- **Reporting Channel:** [GitHub Private Vulnerability Reporting](https://github.com/mikeholownych/nexus-code/security/advisories/new) is enabled for this repository (checked 2026-12-13). If the private reporting form is unavailable, do not post details publicly; open a content-free issue asking the maintainer to restore a private channel, then wait for that channel before sharing a reproduction.
- **Public Disclosure:** Please do **not** disclose vulnerability details through public GitHub issues, discussions, or pull requests. Coordinate disclosure with the maintainer and allow a fix and advisory to be prepared before publishing details.

### What to Include in a Report

To help us triage and reproduce the issue quickly, please include:
1. Description of the vulnerability and its potential security impact.
2. Step-by-step instructions or proof-of-concept scripts to reproduce the issue.
3. Affected versions, runtime environment (OS, libc, Node.js version), and configuration flags.
4. Any potential mitigations or suggested fixes.

## Response Targets

- **Initial Acknowledgement:** Target **7 days**, subject to maintainer availability; this is not a guaranteed response time.
- **Triage & Assessment:** Target **14 days**, subject to maintainer availability.
- **Fix & Advisory:** A coordinated security release and public advisory will be published once the fix is developed and verified across supported platforms.

## Security controls and evidence

The development branch contains the controls below. Their presence does not establish that every published prerelease includes them; verify the release notes and exact-revision acceptance evidence.
- **Sandbox Isolation:** Non-trivial process execution in untrusted workspaces is constrained using Linux `bwrap` (bubblewrap) isolation with restricted filesystem and network views.
- **Credential Protection:** Read tools protect sensitive credential files (`.env*`, private keys, API tokens).
- **Dependency Security Gates:** The continuous integration pipeline fails closed on high or critical vulnerabilities via `cargo-audit`, `cargo-deny`, and `npm audit`.
- **Reproducible Artifacts & Provenance:** Official binary releases include lockfile-derived CycloneDX SBOMs, third-party notices, and cryptographic build provenance attestations.
