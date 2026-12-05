# Nexus Code Installation Experience — Implementation Plan

**Status:** Proposed plan (no code changed by this document).
**Baseline:** `origin/main` `47e03765` (worktree `~/nexus-wt/INSTALL_SPEC`, branch `v1/install-spec-plan`).
**Spec:** [`INSTALL_SPEC.md`](INSTALL_SPEC.md) — requirement IDs (INS-1…INS-8) are referenced here.
**Rule of the plan:** every slice is one PR, POSIX-`sh` only, no new dependency, no new network origin, and `scripts/installer-smoke.sh` plus `node scripts/check_doc_versions.mjs` stay green. Slices touch `install.sh` (a hot file per `docs/v1.0.0/CONCURRENCY.md` §4) and therefore each takes the `FILE_install.sh` claim for the shortest window.

---

## 1. Sequencing overview

| Slice | Title | Requirements | Size | Depends on | Risk |
|---|---|---|---|---|---|
| INSTALL-1 | Self-documentation + env/flag docs | INS-2, INS-3, INS-7 | S | — | Low |
| INSTALL-2 | Network timeouts + proxy guidance | INS-4 | S | INSTALL-1 | Low |
| INSTALL-3 | Opt-in PATH setup | INS-1 | M | INSTALL-1 | Medium |
| INSTALL-4 | Source/package-manager detection | INS-6 | S | INSTALL-1 | Low–Med |
| INSTALL-5 | Offline `--binary` install | INS-5 | M | INSTALL-1, INSTALL-2 | Medium |
| INSTALL-6 | Docs consolidation + release note | INS-3, INS-7 | S | INSTALL-1..5 | Low |

Merge order: **1 → 2 → 3 → 4 → 5 → 6.** INSTALL-1 lands first because every later slice adds a flag/env var that INSTALL-1's `usage()` and docs must already know how to list. INSTALL-5 is last because it reuses the timeout/flag plumbing from 1–2. INSTALL-6 is a final docs pass so the "Installer options" section is written once, complete.

| INSTALL-7 | TTY-aware visual experience | INS-9 | M | INSTALL-1, INSTALL-2 | Medium |

INSTALL-7 layers a TTY-aware, `NO_COLOR`-respecting visual treatment (banner, staged glyphs, native curl progress, next-steps) on top of the installer without changing behavior or exit codes; it is the "parity-or-better" polish slice.

Each slice: branch `v1/install-<n>-<slug>` from `origin/main`, PR against `main` (no `release/v1.3.x` branch exists on origin at baseline; if the owner creates one, retarget per `AGENTS.md`).

---

## 2. Slices

### INSTALL-1 — Self-documentation + env/flag docs (INS-2, INS-3, INS-7)

**Goal.** `install.sh` grows a `usage()` and an argument parser; all env vars/flags are documented; the doc-drift guard is confirmed.

**Boundary (files this slice may edit).**
- `install.sh` (add `usage()`, arg-parse loop, flag→env mapping; no behavior change for env-only callers).
- `quickstart.md` (new "Installer options" section).
- `README.md` (§1 link to the options section; no version edits).
- `scripts/installer-smoke.sh` (new cases: `--help` exit 0; unknown-flag policy; flag==env equivalence).
- `cli/test/install_policy.test.ts` or a new `cli/test/installer_flags.test.ts` (only if a Node-side assertion is needed; otherwise keep assertions in the smoke script).

**Tasks.**
1. Add `usage()` listing every flag (INS-2) and every env var (INS-3), exit 0.
2. Add `while [ $# -gt 0 ]; do case …` parser mapping flags to the existing env vars; decide unknown-flag policy (open question 2) and implement one; add a comment stating the choice.
3. Ensure `curl … | sh -s -- <args>` and `sh install.sh <args>` both work (the parser reads `"$@"` the same way).
4. Write the "Installer options" doc section; link from README §1.
5. Add smoke cases; confirm `check_doc_versions.mjs` passes.

**Tests / acceptance.** INS-2.1–2.5, INS-3.1–3.4, INS-7.1–7.3, INS-8.N2/N5.

**Risks.** Arg parsing must not break the piped `curl | sh` form (no TTY, `$0` is `sh`). Mitigation: test both invocation forms in the smoke suite.

---

### INSTALL-2 — Network timeouts + proxy guidance (INS-4)

**Goal.** Bound every `curl`; document proxy/CA behavior.

**Boundary.** `install.sh` (add `--connect-timeout`/`--max-time` to all `curl`; new `NEXUS_CONNECT_TIMEOUT`/`NEXUS_MAX_TIME` defaults), `quickstart.md` (proxy/CA note), `scripts/installer-smoke.sh` (timeout failure case).

**Tasks.**
1. Define defaults (e.g. connect 15s, max 120s) and env overrides; apply to the API lookup and both asset downloads.
2. Keep `--retry 2`; ensure max-time > retry budget.
3. Add a smoke case: unreachable host + short override → bounded failure with a clear message.
4. Document `http_proxy/https_proxy/no_proxy` and `NODE_EXTRA_CA_CERTS`.

**Tests / acceptance.** INS-4.1–4.4.

**Risks.** Too-aggressive max-time on slow links. Mitigation: conservative defaults + env override; the smoke case uses a short override only in the fixture.

---

### INSTALL-3 — Opt-in PATH setup (INS-1)

**Goal.** `--modify-path` adds `$PREFIX/bin` to the shell config, idempotently; default off.

**Boundary.** `install.sh` (POSIX reimplementation of OpenCode's `current_shell`/`add_to_path`; `--modify-path`/`--no-modify-path`; `GITHUB_PATH` handling), `quickstart.md`, `scripts/installer-smoke.sh` (PATH cases under a fake `HOME`/`SHELL`).

**Tasks.**
1. Implement `current_shell` detection via `$SHELL` basename + `ZDOTDIR`/`XDG_CONFIG_HOME`.
2. Implement `add_to_path` (grep -Fxq idempotency; append a single `# nexus` + command; create user-owned config for zsh/fish only; never create `/etc/profile`).
3. Skip when `:$PATH:` already contains the bin dir; print manual line for unknown shells.
4. `GITHUB_ACTIONS=true` → append to `$GITHUB_PATH`.
5. Smoke cases INS-1.1–1.7, executed under `dash`/`busybox sh` with a throwaway `HOME`.

**Tests / acceptance.** INS-1.1–1.7, INS-8.C2/N1/N2.

**Risks.** Editing a real user's profile. Mitigation: default off (C2); tests use a throwaway `HOME` (never the real one, per `AGENTS.md`); only user-owned files are created.

---

### INSTALL-4 — Source/package-manager detection (INS-6)

**Goal.** Warn/refuse before creating a parallel install over a dev checkout or package-manager install.

**Boundary.** `install.sh` (read-only detection using `$PWD` and any existing `.provenance.json`; `--force` override), `scripts/installer-smoke.sh` (fixtures for checkout and `managed:false` provenance).

**Tasks.**
1. Detect a checkout at/above `$PWD` (`core/Cargo.toml` + root `package.json`) → warn; `--force` proceeds.
2. Detect `managed:false, packageManager:*` at the target → refuse; `--force` proceeds with warning.
3. Ensure detection writes nothing (snapshot compare in the smoke test).

**Tests / acceptance.** INS-6.1–6.4.

**Risks.** False positives from a stray parent `package.json`. Mitigation: require both `core/Cargo.toml` and root `package.json`; warn (not fail) for the checkout case.

---

### INSTALL-5 — Offline `--binary` install (INS-5)

**Goal.** Install from a local archive (verified) or single binary (warned), with zero network.

**Boundary.** `install.sh` (`--binary` branch; reuse archive verify/manifest/symlink logic; single-binary path with warning and no provenance), `quickstart.md`, `scripts/installer-smoke.sh`.

**Tasks.**
1. `--binary <archive>`: verify against adjacent/supplied `SHA256SUMS` + manifest; reuse the existing version-dir/provenance path.
2. `--binary <single-binary>`: install under `$PREFIX/bin`, print "unverified single binary", write no provenance.
3. Assert no network (poison `NEXUS_RELEASE_BASE_URL`; assert no curl invocation).
4. Document inspect-then-run.

**Tests / acceptance.** INS-5.1–5.4.

**Risks.** Single-binary mode weakens provenance. Mitigation: keep it clearly labeled and optional; archive mode is the documented default for offline.

---

### INSTALL-6 — Docs consolidation + release note (INS-3, INS-7)

**Goal.** One complete "Installer options" section; release note; final doc-version check.

**Boundary.** `quickstart.md`, `README.md`, `docs/releases/<next>.md` (new), `docs/RELEASE_PROCESS.md` only if a step is missing.

**Tasks.**
1. Consolidate all flags/env vars (including `--binary`, `--modify-path`) into one table.
2. Add the release note entry per `docs/RELEASE_PROCESS.md`.
3. Run `node scripts/check_doc_versions.mjs`; update `docs/releases/LATEST` per process (owner-gated).

**Tests / acceptance.** INS-3.1–3.4, INS-7.1–7.3.

---

## 3. Test and verification matrix

| Layer | Command | Covers |
|---|---|---|
| Installer smoke | `bash scripts/installer-smoke.sh install.sh <archive>` | INS-1..7 behavior; existing checksum/attestation/sudo/journal/signal/token cases (regression) |
| POSIX shell | run the smoke installer under `dash` and `busybox sh` | INS-8.N2 (C1) |
| Doc versions | `node scripts/check_doc_versions.mjs` | INS-7 |
| TypeScript | `npm --prefix cli run typecheck` (if a `.test.ts` is added) | type safety |
| Package reproducibility | `make verify-reproducibility` | unchanged packaging (no regression) |

`HOME` is always a throwaway `mktemp -d` for every run (never the real `~/.config/nexus`), per `AGENTS.md`.

---

## 4. Claims, hot files, and coordination

- `install.sh` is a hot file (`CONCURRENCY.md` §4): take `FILE_install.sh` for each slice, edit, test, then release; do not hold across slices.
- `quickstart.md`/`README.md` are hot doc files: short `FILE_` claims, edit only the sections the slice changes.
- One slice per worktree/branch; do not run full `make test` concurrently with other suites (take `SUITE`); no gateway/credentials involved.
- Before each commit, check `git log <yours>..HEAD` for foreign commits; never commit over a moved branch; preserve untracked user work.

---

## 5. Risks and mitigations (plan-level)

| Risk | Mitigation |
|---|---|
| PATH edit touches a real profile | Default off; throwaway `HOME` in tests; user-owned files only. |
| Piped `curl | sh` arg parsing breaks | Test both invocation forms; keep parser POSIX. |
| New flags drift from docs | INS-7 guard + INSTALL-6 consolidation. |
| `--binary` single-binary weakens trust | Label loudly; archive mode default; no provenance in single-binary mode. |
| max-time too tight on slow networks | Conservative defaults + env override. |
| Scope creep toward platforms/npm | §6 of the spec is binding; out-of-scope items require a new decision. |

---

## 6. Definition of done

1. All P0 slices (INSTALL-1, 2, 6) and the agreed P1/P2 slices merged; `installer-smoke.sh` green including new cases.
2. `node scripts/check_doc_versions.mjs` green; quickstart prose tag == command tag.
3. `make verify-reproducibility` still byte-identical.
4. Release note and `docs/releases/LATEST` updated per `docs/RELEASE_PROCESS.md` (owner-gated).
5. No change to the trust model, no new dependency, no new network origin, default still writes only under `$HOME`.

---

## 7. Open questions (mirror of spec §8)

1. PATH default opt-in confirmed? (assumed yes)
2. Unknown-flag policy: warn-and-ignore vs. exit 64 (INSTALL-1 decides; owner may override).
3. `--binary` archive-only vs. also single-binary (spec prefers archive-only).
4. Target release/version bucket for these docs.
5. Is offline install (INS-5) needed now or deferred?