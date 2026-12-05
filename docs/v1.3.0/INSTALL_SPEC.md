# Nexus Code Installation Experience — Specification

**Status:** Proposed specification (planning only; no code changed by this document).
**Baseline:** `mikeholownych/nexus-code` at `origin/main` commit `47e03765e00aca95b1004053f10b9fd1ce3f99b0` (worktree `~/nexus-wt/INSTALL_SPEC`, branch `v1/install-spec-plan`). The installation review that produced this spec was performed at commit `0a82cac41faa24dd9814f4ebc2a188e6f404dc39`; the delta between the two revisions is called out in §1.3 where it changes a requirement.
**Target:** the installer and its documentation for the first stable release after `v1.3.1`. This spec does not name that release; the owner assigns it.
**Companion:** [`INSTALL_PLAN.md`](INSTALL_PLAN.md) (slices, sequencing, acceptance runs).

---

## 1. Purpose and context

### 1.1 Why this spec exists

An evidence-based review of the Nexus Code installation experience (installer, self-upgrade, uninstall, packaging, docs) compared it with OpenCode's official `install` script. The review found the Nexus installer to be **security-strong and crash-safe**, with a narrow, deliberate platform target (Linux x86-64 / glibc). The gaps were **usability and discoverability**, not integrity. This spec turns the review's actionable recommendations into testable requirements, and records what must **not** change.

### 1.2 Review conclusions carried into this spec

Confirmed strengths (must be preserved — see §3):

- SHA-256 verification is always performed; Sigstore build-provenance attestation is verified by default when a *trusted* `gh` exists at `/usr/bin/gh` or `/usr/local/bin/gh` (`install.sh:65-78,147-164`; `cli/src/upgrade.ts:1003-1188`).
- Atomic, fsync'd, journaled install/upgrade with idempotent crash recovery and rollback (`install.sh:237-271`; `cli/src/upgrade.ts:995-1384`; `cli/src/upgrade_journal.ts`).
- Bounded, untrusted-tar parsing (path/symlink/hardlink/device rejection; 250 MB download / 1 GB extract / 50 000 entry caps) (`cli/src/tar_safety.ts:20-26`).
- No privilege escalation (sudo refused from a regular user, `install.sh:23-28`), no telemetry, no shell-profile edits by default, writes only under `$HOME` by default.
- Reproducible byte-identical release builds, SBOM, third-party notices, attestation, and a full installer smoke suite (`.github/workflows/release.yml:109-118`; `scripts/installer-smoke.sh`).

Confirmed gaps (requirements in §5):

- **F1** PATH is never configured; first run fails unless the user edits a profile by hand (`install.sh:272-273`; `README.md:96-100`; `quickstart.md:13-17`).
- **F2** Installer env knobs (`NEXUS_FORCE`, `NEXUS_PREFIX`, `NEXUS_INSTALL_ALLOW_SUDO`, `NEXUS_RELEASE_BASE_URL`, `NEXUS_RELEASES_API`) are undocumented in user docs (`install.sh:7,23,178`).
- **F4** The shell installer sets no curl connect/max-time and documents no proxy behavior (`install.sh:147-148`).
- **F5** The shell installer has no `--help` and no argument parsing; configuration is env-only.
- **F6** The shell installer does not detect a source checkout or a package-manager install; the Node upgrader does (`cli/src/upgrade.ts:277,353,583-591`).

### 1.3 Delta from the reviewed revision (accuracy note)

Between `0a82cac` and the worktree base `47e03765`:

- **F3 (doc pin drift) is already resolved.** `quickstart.md` and `README.md` now use `v1.3.1` consistently in prose and commands. This spec therefore does **not** re-specify F3 as new work; it adds only a **regression guard** (INS-7) so drift cannot silently return. `node scripts/check_doc_versions.mjs` already exists and runs in CI.
- `cli/src/upgrade.ts` now flushes stdout/stderr before `process.exit` (`exitAfterFlush`), and `cli/src/uninstall.ts` + `scripts/package-linux.sh` now keep the install tree regular-file-only and re-verify the terminal journal. These are orthogonal hardening; this spec treats them as existing baseline and does not modify them.

---

## 2. Goals and non-goals

### 2.1 Goals

1. Reduce first-run failure and friction **without** weakening the trust model or the "writes only under `$HOME` by default" invariant.
2. Make the installer self-documenting and its options discoverable.
3. Make the shell installer behave predictably on restricted, proxied, or offline networks.
4. Prevent the installer from creating a parallel install over a source checkout or a package-manager-managed install.
5. Keep every change POSIX-`sh`, dependency-free, reversible, and covered by `scripts/installer-smoke.sh` plus doc checks.

### 2.2 Non-goals (explicit)

- No new platform support (macOS, Windows, ARM, musl) — deferred by decision (RD-1/RD-2), see §6.
- No new distribution channel (npm, Homebrew, Nix) — see §6.
- No change to the attestation/checksum trust model, no telemetry, no privilege escalation.
- No shell-profile edits **by default**; PATH modification is strictly opt-in (INS-1).
- No new runtime dependency and no new build-time dependency for the installer.
- No changes to `cli/src/upgrade.ts`, `uninstall.ts`, `tar_safety.ts`, or packaging internals except where a slice's boundary explicitly says so (none currently do).

---

## 3. Constraints and invariants (must hold after every change)

These are hard constraints. A change that violates any of them is rejected in review.

- **C1 — POSIX `sh`.** `install.sh` starts with `#!/bin/sh` and `set -eu`; it must stay POSIX. No bash arrays, `[[ ]]`, `local` outside functions where unsupported, or `mapfile`. (OpenCode's script is bash; its logic must be *reimplemented* in POSIX, not copied.)
- **C2 — Default writes only under `$HOME`.** With no flags, the installer must not modify any file outside `$PREFIX` (default `~/.local`). PATH/profile edits require an explicit opt-in flag (INS-1).
- **C3 — No privilege escalation.** The sudo refusal (`install.sh:23-28`) stays. No feature may require root.
- **C4 — Integrity gates unchanged.** SHA-256 verification is unconditional; attestation default (`auto`) and fail-closed `1` semantics are unchanged; the trusted-`gh` path allowlist (`/usr/bin/gh`, `/usr/local/bin/gh`) is unchanged.
- **C5 — Atomicity and rollback unchanged.** The temp-dir → `sync` → `mv` → atomic symlink swap sequence and the journal states are unchanged.
- **C6 — No token leakage.** `GITHUB_TOKEN` must never be printed or sent to a non-GitHub host (existing guards `install.sh:93-99`; smoke assertions `installer-smoke.sh:347-364`).
- **C7 — Idempotency.** Re-running the installer (including with the new flags) must be safe and converge; PATH edits must not duplicate entries.
- **C8 — Signal exit codes.** INT→130, TERM→143 behavior (`install.sh:11-17`) is preserved; new code must not swallow signals.
- **C9 — No new dependency.** Only `curl`, `tar`, `sha256sum`, `node`, and POSIX tools already required. `flock` remains a runtime requirement of self-upgrade state transactions, not of the shell installer.
- **C10 — Docs are part of the change.** Every new flag/env var is documented in `README.md` and `quickstart.md`, and `scripts/check_doc_versions.mjs` stays green.

---

## 4. Threat model and security requirements

The installer's threat model (`docs/UPGRADE_SECURITY.md`) is unchanged by this spec. New features must not widen it:

- **S1 — No new network origin.** PATH/offline/help/timeout features must not add any download host beyond the existing GitHub release base (`install.sh:5,142`) and the GitHub releases API (`install.sh:89`). `--binary` performs **no** network fetch.
- **S2 — No new privilege.** No feature writes outside `$HOME` without opt-in, and none escalates.
- **S3 — Fail closed on integrity.** If a new flag combination would skip checksum/attestation, it must be rejected; `--binary` still verifies the archive checksum and manifest when a `SHA256SUMS` is supplied, and clearly reports when provenance cannot be checked.
- **S4 — Untrusted input stays bounded.** Any new argument (version, binary path, prefix) is validated before use; paths are not trusted for `..`/absolute escapes into the install tree.

---

## 5. Requirements

Priority: **P0** = must ship together (low-risk, high-value), **P1** = core design change, **P2** = optional/offline. Each requirement lists acceptance criteria that are objectively observable. Requirement IDs are stable and referenced by the plan.

### INS-1 — Opt-in PATH setup (F1) — P1

**Statement.** `install.sh` MUST accept a flag that adds `$PREFIX/bin` to the user's shell configuration, and MUST NOT modify any shell configuration unless that flag is given.

**Behavior.**
- Flag: `--modify-path` (long form). Default: off.
- Shell detection order MUST match the invoked shell, using `$SHELL` basename and, where present, `ZDOTDIR`/`XDG_CONFIG_HOME`:
  - `fish` → `$XDG_CONFIG_HOME/fish/config.fish` (or `~/.config/fish/config.fish`), command `fish_add_path $PREFIX/bin`.
  - `zsh` → first existing of `${ZDOTDIR:-$HOME}/.zshrc`, `${ZDOTDIR:-$HOME}/.zshenv`, `$XDG_CONFIG_HOME/zsh/.zshrc`, `$XDG_CONFIG_HOME/zsh/.zshenv`; command `export PATH=$PREFIX/bin:$PATH`.
  - `bash` → first existing of `~/.bashrc`, `~/.bash_profile`, `~/.profile`, `$XDG_CONFIG_HOME/bash/.bashrc`, `$XDG_CONFIG_HOME/bash/.bash_profile`.
  - `ash`/`sh` → first existing of `~/.ashrc`, `~/.profile`, `/etc/profile` (never create `/etc/profile`).
  - unknown → print the manual `export PATH=...` line and do not write.
- **Idempotent:** if the exact command line already exists in the chosen file (`grep -Fxq`), print "already exists … skipping" and do not append.
- **Create-if-missing (user-owned only):** if no config file exists and the shell is `zsh`/`fish`, create the shell's main config (`~/.zshrc` or `~/.config/fish/config.fish`) with mode respecting umask; otherwise print the manual line.
- **PATH already contains bin dir:** if `:$PATH:` already contains `:$PREFIX/bin:`, do not write and say so.
- **Non-interactive/CI:** if `GITHUB_ACTIONS=true`, append `$PREFIX/bin` to `$GITHUB_PATH` (mirrors OpenCode; safe, CI-only).
- The written block MUST be clearly delimited (a single `# nexus` comment line + the command), matching existing file style, and MUST NOT rewrite or reorder existing lines.

**Rationale.** F1 is the highest-impact first-run failure. OpenCode's `add_to_path`/`current_shell` logic is the reference, reimplemented in POSIX and made opt-in to preserve C2.

**Acceptance criteria.**
1. Fresh `HOME`, `SHELL=/bin/zsh`, no `.zshrc`, `--modify-path` → exactly one `.zshrc` created containing one `export PATH=<prefix>/bin:$PATH` line.
2. Re-run with `--modify-path` → no duplicate line; output says it already exists.
3. `--modify-path` when `:$PATH:` already contains the bin dir → no file written.
4. No flag → no shell config file created or modified (byte-identical snapshot).
5. `SHELL=/bin/fish` → `fish_add_path <prefix>/bin` written to the fish config.
6. Unknown `$SHELL` → manual instruction printed, nothing written.
7. All of the above run under `dash`/`busybox sh` (POSIX), not only bash.

### INS-2 — Installer self-documentation: `--help` and flag parsing (F5) — P0

**Statement.** `install.sh` MUST support `-h`/`--help` and MUST parse arguments, while continuing to honor all existing environment variables.

**Behavior.**
- `-h`/`--help` prints a `usage()` block listing every flag and every environment variable (INS-2 + INS-3), then exits 0.
- Flags are parsed in a `while [ $# -gt 0 ]; do case "$1" in … esac; done` loop. Unknown flags print a warning to stderr and are ignored (non-fatal), matching OpenCode's tolerance, OR fail with exit 64 — **the plan picks one and the smoke test asserts it**.
- Flag→env mapping (flags override env; env remains supported):
  - `--version <tag>` ↔ `NEXUS_VERSION`
  - `--prefix <dir>` ↔ `NEXUS_PREFIX`
  - `--force` ↔ `NEXUS_FORCE=1`
  - `--modify-path` ↔ (no env; new)
  - `--binary <path>` ↔ (no env; new, INS-5)
  - `--no-modify-path` ↔ (explicit off; wins over `--modify-path`)
  - `--allow-sudo` ↔ `NEXUS_INSTALL_ALLOW_SUDO=1`
  - `--verify-attestation <auto|0|1>` ↔ `NEXUS_VERIFY_ATTESTATION`
  - `--help`
- Because the common invocation is `curl … | sh`, args are passed as `curl … | sh -s -- --help`; this MUST work. Running `sh install.sh --help` MUST also work.

**Rationale.** F5. Discoverability without reading source.

**Acceptance criteria.**
1. `sh install.sh --help` exits 0 and lists each flag and env var from INS-3.
2. `curl … | sh -s -- --help` (simulated by piping a local file) prints usage and does not install.
3. `--version v9.9.9` behaves identically to `NEXUS_VERSION=v9.9.9` (validated tag; same error on bad tag).
4. Unknown flag behavior matches the single documented choice and is asserted in the smoke suite.
5. Existing env-only invocations still pass the full `installer-smoke.sh`.

### INS-3 — Document every environment variable and flag (F2) — P0

**Statement.** `README.md` and `quickstart.md` MUST document every installer flag and environment variable, with defaults and one example each.

**Set to document (exhaustive).**
`NEXUS_VERSION`, `NEXUS_PREFIX`, `NEXUS_FORCE`, `NEXUS_VERIFY_ATTESTATION`, `NEXUS_INSTALL_ALLOW_SUDO`, `NEXUS_RELEASE_BASE_URL`, `NEXUS_RELEASES_API`, `GITHUB_TOKEN` (rate-limit only; never printed), plus flags from INS-2 and INS-5.

**Acceptance criteria.**
1. A new "Installer options" section exists in `quickstart.md` and is linked from `README.md` §1.
2. Every identifier above appears in the docs with its default.
3. `scripts/check_doc_versions.mjs` passes.
4. A doc-only reviewer can reinstall a damaged package and change prefix using only documented flags (INS-4/INS-5 depend on this).

### INS-4 — Network robustness: timeouts and proxy guidance (F4) — P0

**Statement.** The shell installer's `curl` calls MUST set explicit connect and total timeouts, and the docs MUST state proxy behavior.

**Behavior.**
- Add `--connect-timeout <n>` and `--max-time <n>` to every `curl` in `install.sh` (API lookup and asset/SHA downloads), with values overridable via env (e.g. `NEXUS_CONNECT_TIMEOUT`, `NEXUS_MAX_TIME`) and sane defaults.
- Do not add proxy flags; rely on standard `http_proxy/https_proxy/no_proxy` env (curl native). Document that proxies are honored via those variables and that `NODE_EXTRA_CA_CERTS` covers the Node upgrader's custom CAs.
- Preserve `--retry 2` on asset downloads; ensure total time accommodates retries.

**Rationale.** F4. Restricted networks currently hang or fail with terse errors.

**Acceptance criteria.**
1. `grep` shows every `curl` in `install.sh` has `--connect-timeout` and `--max-time`.
2. With an unreachable host, the installer fails within the bounded time with a clear message (smoke test with a short timeout override).
3. `HTTPS_PROXY` set to a local mock is honored (smoke test optional).
4. Docs state proxy + CA behavior.

### INS-5 — Offline install from a local archive/binary (F6-adjacent, review rec 6) — P2

**Statement.** `install.sh` MUST accept `--binary <path-to-archive-or-binary>` to install without network access, preserving integrity verification.

**Behavior.**
- `--binary` accepts either a release `.tar.gz` archive (preferred: verified against a supplied/adjacent `SHA256SUMS` and manifest exactly like the download path) or, for parity with OpenCode, a single `nexus` launcher/binary (installed under `$PREFIX/bin` with a clear "unverified single binary" warning and no provenance record).
- No network calls in `--binary` mode.
- All existing version-dir/provenance/symlink logic applies to the archive form.
- Document the inspect-then-run flow: download `install.sh` first, then `sh install.sh --binary ./nexus-linux-x86_64-vX.Y.Z.tar.gz`.

**Rationale.** Local-inference users are frequently air-gapped; review recommendation 6. Adapted from OpenCode `--binary`, but with checksum/manifest verification OpenCode lacks.

**Acceptance criteria.**
1. `--binary <archive>` with correct `SHA256SUMS` installs and passes `nexus --version`.
2. `--binary <archive>` with a bad checksum fails and changes nothing.
3. `--binary <single-binary>` installs with the unverified warning and no `.provenance.json`.
4. No network is touched (assert via a poisoned `NEXUS_RELEASE_BASE_URL`/no curl call).

### INS-6 — Detect source checkout and package-manager installs (F6) — P1

**Statement.** Before installing, `install.sh` MUST detect an existing Nexus source checkout or package-manager-managed install reachable at the target prefix and warn (and, for a source checkout, refuse by default with an override).

**Behavior.**
- Source checkout: if `$PREFIX/lib/nexus/<version>` is absent but the installer is invoked from inside a checkout (a `core/Cargo.toml` + root `package.json` exist at/above `$PWD`), OR an existing `.provenance.json` at the target reports `managed:false`, print a warning that `git pull && make build` is the update path for source checkouts.
- Package-manager install: if an existing `.provenance.json` reports `managed:false` with a `packageManager`, refuse and direct the operator to that package manager (mirrors `upgrade.ts:277-291,588-591`).
- Override: `NEXUS_FORCE=1`/`--force` proceeds with a loud warning.
- Detection is read-only and MUST NOT create or modify files.

**Rationale.** F6. Prevents a parallel packaged install shadowing a dev checkout.

**Acceptance criteria.**
1. Run inside a fake checkout (fixture with `core/Cargo.toml`+`package.json`) → warning; with `--force` → proceeds.
2. Existing `managed:false, packageManager:"apt"` provenance → refuse; `--force` → proceed with warning.
3. Clean prefix → no change in behavior.
4. Detection writes nothing (snapshot compare).

### INS-7 — Documentation drift regression guard (F3, already fixed) — P0

**Statement.** The version pin in `README.md`, `quickstart.md`, and `docs/releases/LATEST` MUST stay consistent; CI MUST fail on drift.

**Behavior.** Rely on the existing `node scripts/check_doc_versions.mjs` (already in CI). This requirement adds no new mechanism; it records the invariant and adds a test that the quickstart prose tag equals its command tag.

**Acceptance criteria.**
1. `node scripts/check_doc_versions.mjs` passes at the slice head.
2. A deliberate mismatch in a scratch copy makes the check fail (negative test).
3. Quickstart prose tag == command tag (string compare in a test).

### INS-8 — Non-functional guarantees (cross-cutting) — P0

- **N1 Idempotent re-run** for all new flags (covered per-requirement).
- **N2 POSIX + `set -eu` clean** under `dash` and `busybox sh` (smoke runs the installer under a POSIX shell).
- **N3 No new dependency** (C9) and **no new origin** (S1).
- **N4 Signal codes** preserved (C8); the smoke suite's INT/TERM cases still pass.
- **N5 Full `scripts/installer-smoke.sh` green**, plus new cases for each requirement.

### INS-9 — TTY-aware visual experience (parity-or-better with the reference) — P1

**Statement.** When stderr is a terminal, `install.sh` MUST present a polished, staged, colorized experience at least as clear as the reference installer; when it is not a terminal (pipes, CI, logs) it MUST emit plain, escape-free text. Color MUST be disableable.

**Behavior.**
- **Color policy:** `NEXUS_COLOR=auto|always|never` (default `auto`), the `--no-color`/`--color` flags, and the `NO_COLOR` convention. `auto` enables color only when `2` is a TTY and `NO_COLOR` is unset. `never`/`--no-color` force color off; `always`/`--color` force it on (an explicit override that also beats `NO_COLOR`).
- **Staged status:** a compact wordmark banner, then labeled stages — resolve → download → checksum → provenance → install → PATH — each with a status glyph (`✓` success, `!` warning, `·` note) and a clear message. All existing message substrings (e.g. `Installed Nexus Code`, `build provenance was not verified`, `Add this to your shell profile`) MUST remain present verbatim so scripts and the smoke suite keep matching.
- **Download progress:** in a TTY, asset downloads use curl's native progress bar; in a non-TTY they stay silent (`-fsSL`). No cursor tricks or background-curl polling (which would fight `set -e` and the signal traps).
- **Next steps:** a short closing block that states the install location, the exact version, and the PATH status (added, already present, or the command to run).
- **No semantic change:** the visual layer MUST NOT alter what is downloaded, verified, written, or executed, nor any exit code.

**Rationale.** Review recommendation: match or exceed the reference's look and feel. "Better" = `NO_COLOR`/non-TTY correctness, robust native progress, and clearer verification/PATH reporting, without importing the reference's bash-isms.

**Acceptance criteria.**
1. Non-TTY run (captured output) contains zero `\033` escape bytes and still contains the key substrings.
2. `NO_COLOR=1` (or `--no-color`) forces plain output even when a TTY is simulated.
3. `NEXUS_COLOR=always` forces color even when not a TTY (assert `\033` present).
4. TTY run shows the staged glyphs and a progress bar (manual/`script`-based check).
5. Exit codes and install behavior are unchanged; full smoke green.

---

## 6. Out of scope / explicitly unchanged

Recorded so a future reader does not mistake silence for an oversight:

| Item | Why unchanged |
|---|---|
| macOS / Windows / ARM / musl support | Deferred by decision RD-1/RD-2; would multiply build+CI cost (GA-05). Revisit only on an owner decision. |
| npm / Homebrew / Nix distribution | Nexus deliberately ships one attested archive; `cli/package.json` is `private` with `prepublishOnly` failing. A second channel adds supply-chain surface. |
| Checksum/attestation trust model | Stronger than the reference; changing it is out of scope. |
| Telemetry, privilege escalation, default profile edits | Forbidden by C2/C3 and project principles. |
| `cli/src/upgrade.ts`, `uninstall.ts`, `tar_safety.ts`, packaging internals | Orthogonally hardened at the baseline; this spec does not modify them. |
| OpenCode multi-platform/arch detection, npm registry fetch, legacy shim, progress bar | Rejected in review (platform conflict, new channel, migration artifact, cosmetic). |

---

## 7. Compatibility and versioning

- **Backward compatibility:** every existing env-only invocation MUST keep working; flags are additive.
- **Release note:** the release that ships this MUST update `docs/releases/<tag>.md` and the README status line per `docs/RELEASE_PROCESS.md`.
- **No schema change:** `.provenance.json` `formatVersion` stays 1; no new fields are required by these requirements (INS-5 single-binary mode writes no provenance).
- **Docs versioning:** `scripts/check_doc_versions.mjs` remains the arbiter (INS-7).

---

## 8. Open questions (owner decisions)

1. **PATH default:** confirm opt-in (default off) is acceptable, i.e. the "default writes only under `$HOME`" invariant (C2) is preserved. (Spec assumes yes.)
2. **Unknown-flag policy (INS-2):** warn-and-ignore (OpenCode-style) vs. fail with exit 64. Spec leaves the choice to the plan; owner may prefer strict.
3. **`--binary` scope (INS-5):** archive-only, or also single-binary? Spec prefers archive-only for integrity; single-binary is optional.
4. **Target release/version bucket:** which release dir/version this lands under (this spec is filed in `docs/v1.3.0/` next to the active plan; owner may move it).
5. **Offline priority (P2):** is air-gapped install a real need now, or defer INS-5?