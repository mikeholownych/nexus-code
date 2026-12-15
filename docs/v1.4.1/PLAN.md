# Nexus Code v1.4.1: plan

**Status** — WP0 through WP12 have merged on `release/v1.4.1`. [X-1](../evidence/v1.4.1/X1.md) passed on source commit `7fa0b60e5`. [S-2](../evidence/v1.4.1/S2_NETWORK.md) is partial. See §2.3 for the additional work. The TUI changes (#1359) have landed. WP13 stays open: `v1.4.1-rc.2` was accepted and `v1.4.1` was released as a version-only commit on it (rc.1 recorded two installed TUI failures, one fixed in rc.2 and one a desktop-keyring host refusal). Installed Linux TUI qualification passed on rc.2. The installed WSL2 checks that WP13 requires have not run and have no owner-approved disposition, so WP13 closes only when they run or the owner records one. Evaluator, T4, macOS Seatbelt, other-distribution and operator-registry rows were not run.<br>
**Base:** `release/v1.4.1` at `5986c1e2` (2026-12-13). It contains the `v1.4.0` tag (`83c62d7a`); the code under `cli/src` and `core/src` is identical between the two.<br>
**Specs:** [`WORKTREE_HARDENING_SPEC.md`](WORKTREE_HARDENING_SPEC.md) (P1–P4), [`GUARD_INTEGRATION_SPEC.md`](GUARD_INTEGRATION_SPEC.md) (SDK-8: F-16 to F-18, N1–N12)<br>
**Additional scope:** [TUI Visual Overhaul & Design System](../TUI_REDESIGN_V1_4_1.md) (UI1–UI7 complete locally, installed checks pending)<br>
**Previous release spec:** [`../v1.4.0/SDK.md`](../v1.4.0/SDK.md)

## 1. Objective

v1.4.1 completes the integrator surface that v1.4.0 deliberately left out (E-11). It also closes two weaknesses in Nexus's own worktree merge control. A security layer such as HOL Guard can then protect every Nexus session through the SDK rather than through hooks, while Nexus remains the only authority on verification, approvals and merge. v1.4.1 also carries the S-2 network qualification that v1.4.0 deferred (§2.1).

[DEC 2026-12-13] Every required item below ships in v1.4.1. Development lands on `release/v1.4.1`, branch by branch, under the release-branch rules in `AGENTS.md`.

## 2. Scope

| ID | Item | Spec | Priority |
| --- | --- | --- | --- |
| P1 | The CLI merge waiver needs an interactive terminal and a typed `waive` | WORKTREE_HARDENING §2 | Must |
| P2 | Exact lowercase CLI subcommands for `nexus worktree` | WORKTREE_HARDENING §2 | Must |
| P3 | A test pinning where `-w/--workspace` is accepted | WORKTREE_HARDENING §2 | Should |
| P4 | An authority-split note in `docs/WORKTREES.md` | WORKTREE_HARDENING §2 | Could |
| D1 | Correct `docs/HOOKS.md`: serve-mcp **does** run operator `pre-tool` hooks (finding G2), plus a regression test | GUARD_INTEGRATION §2 | Must |
| N1 | Operator integrator registration, consulted by every session type | GUARD_INTEGRATION §4.1 | Must |
| N2 | Required mode fails closed | §4.2 | Must |
| N3, N3a | Stage 2 position from one shared factory; re-run on middleware rewrites (finding G3) | §4.3 | Must |
| N4 | Scope: every tool call, including `mcp__*` | §4.4 | Must |
| N5 | NDJSON wire contract with session id and per-attempt call id | §4.5 | Must |
| N6 | Per-decision deadline with an upper bound | §4.6 | Must |
| N7 | Gate status: CLI and SDK, read-only (F-16) | §4.7 | Should |
| F-18 | Integrator provenance in receipts; identity grants nothing | §4.8 | Must |
| N8 | Conformance suite, published schemas and ledgers | §4.8 | Must |
| N9 | Integrator receipts as untrusted annotations | SDK.md §8 (GV-2), GUARD_INTEGRATION §4.5 | Must [DEC 2026-12-13: owner moved it from Could] |
| N10 | `nexus integrators list`, plus doctor checks including the double-registration warning | §4.8 | Should |
| N11 | serve-mcp consults the integrator; SDK migration row 10 | §4.9 | Must |
| N12 | Observe-only event streaming with a bounded queue and a drop count | §4.9 | Must |
| SDK-6 | Integration guide for security layers (docs, no code): driving and protecting Nexus through the SDK, the integrator registration, gate status, and the hook fallback for 1.3.1 to 1.4.0 | SDK.md §11 row 8 | Must: X-1 needs SDK-6 and SDK-8 together |
| X-1 | First end-to-end Guard conformance (SDK.md Q17): the N8 vectors and one live Linux run of an integrator that denies a model-chosen call before it runs | SDK.md §10 item 6 | Must as a gate for claiming integrator readiness; it does not depend on a Guard release |
| UI1–UI7 | [TUI Visual Overhaul & Design System](../TUI_REDESIGN_V1_4_1.md) including delegation schemas, atomic validation and cancellation reporting | TUI redesign §§2–6 | UI1–UI7 complete locally, installed checks pending |

### 2.1 Already committed to v1.4.1 by the v1.4.0 records

The v1.4.0 owner dispositions moved the unrun external S-2 network qualification to v1.4.1 ([`../v1.4.0/SECURITY_SCOPE.md`](../v1.4.0/SECURITY_SCOPE.md), "RC3 owner disposition"; [`../releases/v1.4.0.md`](../releases/v1.4.0.md)). G-7 stays **ledger closed, qualification pending** until it runs. The deferred rows are:

- the eight lockfile ecosystems (npm, pnpm, yarn, pip, uv, poetry, Cargo, Go), each with default, corporate upstream and private-registry configurations;
- the remaining real-project and evaluator suites;
- T4 fault injection;
- per-install overhead;
- multi-distro and platform qualification.

This plan does not re-specify them. Their test plan is the S-2 row in `SECURITY_SCOPE.md`, and they run as work package WP-S2 (§3). Multi-distro qualification raises no platform support level unless its evidence meets `CONTRIBUTING.md`.

### 2.2 v1.4.x items this plan does not assign

`docs/v1.4.0/SDK.md` §11.1 lists other v1.4.x items. This plan does not assign them to v1.4.1, and the owner decides each one:

- SDK-1a (`outputSchema`, images; F-10, F-11);
- SDK-4 (ACP conformance with two real clients);
- the rest of SDK-5 (package and publishing);
- SDK-10 (quality-bar gap closure);
- SDK-12 (session listing and forking);
- migration rows 2–9 and 13.

Only row 10 (serve-mcp) is in this plan, as N11.

### 2.3 Added after the plan (owner, 2026-12-14)

- **TUI work** is part of v1.4.1. [The redesign specification](../TUI_REDESIGN_V1_4_1.md) defines WP-UI1 through WP-UI7. Section 3 lists their acceptance criteria. WP13 requires the [source qualification record](../evidence/v1.4.1/TUI.md) and separate checks against the installed Linux and WSL2 candidate.
- **Duplicate-tool-call loop guard** merged in [#1357](https://github.com/mikeholownych/nexus-code/pull/1357) to address redundant reads.

**Not in v1.4.1:** macOS stays `best-effort` (officially planned), and Windows stays `planned`. A later v1.4.x release formalizes both. WSL is supported through the Linux client. No support level is raised by this release.

## 3. Work packages and order

Each package is one branch and one PR against `release/v1.4.1`. Packages that touch the same subsystem merge one at a time, each followed by the CI run on the release branch (`AGENTS.md`, "Merging and releasing"). Per #1335, reserve manual CodeRabbit review for the release-landing PR into `main`. Record the deferral on each slice.

| WP | Content | Lane | Depends on | Done when |
| --- | --- | --- | --- | --- |
| WP0 | This plan and the two specs | docs (maintainer-owned `docs/v1.*`) | — | Owner accepts or amends; the open questions are answered or deferred by name |
| WP1 | P1 and P2, with tests, `docs/WORKTREES.md` and `CHANGELOG.md` | security boundary | WP0 | Tests in WORKTREE_HARDENING §2 pass under the three required checks |
| WP2 | P3 test and P4 docs | tests, docs | WP1 | Placements recorded and quoted in `docs/WORKTREES.md` |
| WP3 | D1: serve-mcp hook regression test, and the `docs/HOOKS.md` correction (L253, L328) | tests, docs | WP0 | A test with a deny-all operator `pre-tool` hook proves a serve-mcp `tools/call` is denied and the hook ran |
| WP4 | Q9 decision record: `docs/v1.4.0/SDK.md` §12 marks Q9 decided and points to GUARD_INTEGRATION; §11.1 rows move to v1.4.1 | docs | WP0 | Text matches the accepted spec |
| WP5 | N1 loader for `integrators.json` (reuses `loadHooksFile` and `trustedProgram`); `nexus integrators list --json` | security boundary | WP0 | Loader tests: valid, missing, invalid (denies all), wrong owner, group-writable, oversize, unresolvable command |
| WP6 | `createContextAdmission` factory used by `agent.ts` and `mcp.ts`; N2, N3, N3a, N5, N6 decision client; F-18 receipt fields | security boundary | WP5 | The hostile-integrator half of N8 passes in required and optional mode; the hook test suite is unchanged and green |
| WP7 | N7: `gate.status` sidecar command, `NexusClient.gateStatus()`, `nexus worktree gate-status` | security boundary (wire protocol, worktree) | WP0 | Gate-status fixtures pass; an equivalence test with `hasVerification` passes; nothing is written under `HOME` |
| WP8 | N11: serve-mcp through the factory; `nexus_verify` through the contract; bypass inventory row 10 becomes `contract` | security boundary | WP6, WP7 | A required integrator denies a serve-mcp call in a test; the SDK-11 bypass check passes |
| WP9 | N12: event streaming, bounded queue, `integrator_events_dropped` | security boundary | WP6 | Slow-integrator and dead-integrator fixtures: no call delayed past its own decision; drops counted |
| WP10 | N8: schemas, ledgers, wire fixtures, generators with `--check` in CI; full conformance suite incl. one case per `session_kind`; N10 doctor checks | protocol, tests | WP6–WP9 | Schemas committed; the ledger check is green; doctor tests pass |
| WP11 | N9 annotations (required for v1.4.1) | security boundary | WP6 | Annotations are stored as untrusted, by id and hash, and no gate reads them; malformed ones are dropped without ending the session |
| WP-UI1 | Semantic palette and terminal fallback **complete locally** | Rust TUI | WP0 | R passes for every depth and override |
| WP-UI2 | Header, strip, composer and dock **complete locally** | Rust TUI | WP-UI1 | R and C preserve keyboard and posture at minimum size |
| WP-UI3 | Tool titles, narrative and evidence cards **complete locally** | TUI and protocol | WP-UI2 | R, W and C prove safe summaries and detail parity |
| WP-UI4 | Inspector, plan and receipt status **complete locally** | TUI and protocol | WP-UI3, WP7 | R, W and G prove current match only and explicit waiver separation |
| WP-UI5 | Typed delegate schemas and bounded preparation **complete locally** | security boundary | WP6 | H covers profile requirements, authority and safe hydration |
| WP-UI6 | Atomic dispatch validation and delegate lifecycle cards **complete locally** | security boundary and TUI | WP-UI3, WP-UI4, WP-UI5 | H, W, R and C prove zero starts on invalid groups and accurate cancellation |
| WP-UI7 | Terminal regression matrix and evidence **complete locally** | tests | WP-UI6 | All source groups pass and matrix results are recorded for WP12 |
| WP12 | User docs including UI1–UI7: `docs/SDK.md`, `docs/HOOKS.md` (integrator section), `docs/WORKTREES.md`, `CHANGELOG.md`, `docs/releases/v1.4.1.md`; SDK-6 integration guide | docs | WP1–WP11, WP-UI7 | Every user-visible change is documented in the PR that makes it, this package reconciles them, and the SDK-6 guide's examples run in a throwaway `HOME` |
| WP-X1 | X-1 conformance: the N8 vectors, plus one live Linux run in which a fixture integrator denies a model-chosen call before any effect, with the physical outcome checked independently | maintainer | WP10, WP12 | Evidence under `docs/evidence/v1.4.1/` with exact versions, platform and date; no private prompts or keys |
| WP-S2 | Deferred S-2 qualification (§2.1), per the S-2 row in `SECURITY_SCOPE.md` | maintainer | WP0 | Each row recorded PASS, FAIL or NOT RUN with evidence; G-7 status stated as measured |
| WP13 | Release: RC, version-only stable commit, merge to `main`, tag; installed checks on Linux and WSL2 | maintainer | all Must items, WP-X1, WP-S2 (as recorded) | `docs/RELEASE_PROCESS.md` followed; installed-check results recorded with exact versions and dates |

**Phase 1 (WP-UI1) complete locally.** The uncommitted changes on `2bc5ec24e` passed `cargo clippy --locked --manifest-path core/Cargo.toml --all-targets -- -D warnings` and `cargo test --locked --manifest-path core/Cargo.toml --bin nexus-tui` (445 passed, 0 failed, 0 ignored). TestBackend covered 80×24, 120×40 and 160×50 in RGB, indexed, ANSI16 and mono, including focused and unfocused delegate successes and failures. Review, merge, CI and installed qualification remain pending.

**Phase 2 (WP-UI2) complete locally.** Uncommitted changes on `2bc5ec24e` passed `cargo clippy --locked --manifest-path core/Cargo.toml --all-targets -- -D warnings`, `cargo test --locked --manifest-path core/Cargo.toml --bin nexus-tui` (447 passed, 0 failed, 0 ignored) and `npm --prefix cli run build`. TestBackend covered header, strip, composer and dock geometry at 80×24, 120×40 and 160×50, plus compact posture warnings at 40×10. The meter uses amber at 85% usage and omits its eight blocks below 96 columns.

Group C passed all seven PTY cases on each of Node 22.22.2 and 24.11.1 across initial runs and focused reruns with isolated homes and fixture providers. Both initial runs passed four of seven. The surface and diff reruns checked the heading in scrollback and excluded the viewport indicator from card labels. The model picker reruns used a headless session after the desktop keyring refused access. Review, CI and installed qualification remain pending.

**Phase 3 (WP-UI3) complete locally.** Uncommitted changes on `2bc5ec24e` passed `cargo clippy --locked --manifest-path core/Cargo.toml --all-targets -- -D warnings`, `cargo test --locked --manifest-path core/Cargo.toml --bin nexus-tui` (450 passed, 0 failed, 0 ignored), `npm --prefix cli run build`, the formatting check and `git diff --check`. TestBackend exercised narrow titles, duration alignment, collapsed and expanded evidence, plan rendering and correlated gate transitions. The schema, ledger, generated samples and Rust command fixture passed parity checks. The SDK-first base comparison only sees committed files. Applying its source scan and artifact requirements to the working diff checked four TypeScript sources with no new unlisted candidates or missing artifacts.

On Node 22.22.2 and 24.11.1, groups W and G plus protocol documentation, title and driver tests passed (158 per runtime, then 15 focused checks per runtime including the additional split-read regression). Group C passed all seven cases on each runtime across runs and focused retries, including `test/tui_surface_e2e.test.ts` and `test/tui_diff_e2e.test.ts`. Tests used isolated homes, fixture providers and the local release build of `nexus-tui` (SHA-256 `5ffd1ea3708cf9d2c7a6b3e1a155b082094a3cac6d1c09a8a3d3fc0d18a1578e`). Initial failures exposed stale layout and protocol expectations, an extra agent lookup, split terminal sequences, a mode-change race and read-only gate queries counted as submitted input. The drivers now check the transcript independently of the inspector, wait for the mode reply and validate gate traffic separately.

**WP-UI4 complete locally.** The inspector uses the session review ledger for net changed files, marks uncertain counts as partial and labels the transcript fallback. WP7 remains authoritative. Only a matching authenticated worktree receipt earns green. An amber prior waiver gives branch, commit and reason independently of the current tree. Worktrees remain opt-in and merge policy is unchanged. See [local tests and integration evidence](../evidence/v1.4.1/TUI.md).

**WP-UI5 and WP-UI6 local implementation.** On `2bc5ec24e` plus the uncommitted worktree, `cli/src/core/delegation_preflight.ts:21` rejects partial, oversized, binary and empty automatic diffs. The model schema derives from specialist contracts. Explicit inputs win, and a more restrictive scope requires a matching explicit patch. Interactive preparation uses authorized tracked changes against HEAD, including staged and unstaged edits. Durable security reviews use the operation base and the unit workspace. An unavailable isolated candidate requires explicit evidence. No new worktree, permission, verifier, waiver or receipt authority is granted.

`cli/src/core/run_turn.ts:1164` checks the reply before sequential dispatch. `cli/src/core/operation_runner.ts:432` checks the due set before leasing or starting work. A refused group starts no children. Durable corrections use `set_inputs` and revalidate on resume. Existing evidence-backed acceptance reviews keep their own gate. After launch each child settles independently. Parent cancellation, deadline, unknown effects, invalid input and blocked siblings have distinct presentations. The sidecar projects both in-turn and `/team` activity. Detail withholds input values, showing names and sources. Older events without identity show “profile unavailable”.

Local Rust evidence includes `cargo clippy --locked --manifest-path core/Cargo.toml --all-targets -- -D warnings` and `cargo test --locked --manifest-path core/Cargo.toml --bin nexus-tui` (451 passed, 0 failed or ignored). TestBackend exercises all nine states, duplicate terminal delivery, elapsed time, Enter detail and the existing selection matrix. The local release TUI SHA-256 is `cfd7ff5d29af7665448a46da51f9e3dd7e85e6bc9c1a423d267c5686ff2b5dda`.

**WP-UI5 and WP-UI6 verification.** `npm --prefix cli run build`, schema regeneration/check, the SDK-first working-tree scan, formatting and whitespace checks passed. The commit-based SDK check skipped the uncommitted diff, so the source scan also used working-tree contents including the new preparation module. On Node 22.22.2 and 24.11.1 the combined H, W, G and supplemental suites (`node --import tsx --test --test-concurrency=4` from `cli/`, isolated HOME, fixture providers) passed 518 of 519 each. All requested groups passed. The additional `operation_runner_refactor.test.ts` expected one catalog refresh and saw repeats under concurrency. Running that file serially with `operation_resource_admission.test.ts` passed 27/27 on each runtime. Focused delegation, contract, authority and needs-input checks passed 35/35 per runtime after tightening scoped read admission.

Initial broad runs exposed an ignored legacy `max_steps` rejected by closed-schema validation, contention in the new two-runner fixture and a sidecar cancellation timing failure. Input normalization now discards the retired argument. The fixture now owns an isolated resource admission directory. All three checks passed in the follow-up runs. Legacy Rust event fixtures were updated after the initial compile flagged missing optional fields. No CI, installed or release qualification is claimed.

Group C (surface, maturity, diff, approval input, multiline and model picker) passed all seven PTY cases on Node 22 and Node 24 with the release TUI. A subsequent Node 24 run under load passed six and measured 136 unexpected bytes during the surface idle interval. The unchanged surface case passed alone on retry. This result predates the release-branch integration and WP-UI7 reruns.

**WP-UI7 local source checks complete with retries.** On `7fa0b60e5` plus local changes, Clippy and 453 Rust TUI tests passed. Node 22.22.2 and 24.11.1 passed the builds, schemas, W/G plus related tests (161 each), H plus operation and preflight tests (324 each), the duplicate-read and convergence checks (137 each) and all seven PTY cases each. Repeated runs measured zero idle and post-cancel bytes. The 698-file TypeScript selection was exercised across runs. The initial partitions failed and required focused reruns. See [evidence and limitations](../evidence/v1.4.1/TUI.md), including a linked-worktree isolation failure outside the standard temporary root reproduced on the unchanged release branch. Separate sandbox review, CI and WP13 installed qualification remain open.

UI packages use the test groups in [TUI Visual Overhaul & Design System](../TUI_REDESIGN_V1_4_1.md) §6. WP-UI7 covers source qualification. WP13 repeats installed checks against the candidate.

The integrator dependency chain is WP0 → WP5 → WP6 → WP8 / WP9 → WP10 → WP12 → WP-X1 → WP13. WP1 to WP4, WP7 and WP-S2 can run beside it.

## 4. Release gates (v1.4.1)

- [ ] The three required checks are green at the exact head of each merged PR, and on `release/v1.4.1` after each merge.
- [x] The N8 conformance suite and P1/P2 tests passed in [release CI](https://github.com/mikeholownych/nexus-code/actions/runs/49201957449) at `6f00ed390`. Recheck the final candidate.
- [ ] No partial surface: every command, method and event named in GUARD_INTEGRATION is implemented, documented and covered by a test, or removed from the spec before the tag. This is v1.4.0's E-11 rule, applied to this release.
- [ ] Without `integrators.json`, behaviour matches v1.4.0, apart from P1, P2, N3a and the scoped UI and delegation changes, which must be recorded in `CHANGELOG.md`.
- [ ] UI1–UI7 have source and installed evidence under the [redesign qualification plan](../TUI_REDESIGN_V1_4_1.md).
- [ ] The installed checks in the worktree and Guard specs pass on Linux and on WSL2, recorded with exact versions, platform and date.
- [x] [X-1 evidence](../evidence/v1.4.1/X1.md) records the N8 vectors and the independently observed denial before any claim of integrator readiness (SDK.md §10 item 6).
- [x] [S-2 results](../evidence/v1.4.1/S2_NETWORK.md) record PASS, FAIL or NOT RUN for the §2.1 rows. G-7 remains **ledger closed, qualification pending**. PL-Q2 stays open for the owner at WP13.
- [ ] No support claim is raised; the platform levels in `CONTRIBUTING.md` are unchanged.

## 5. Housekeeping on the release branch (maintainer)

[DONE 2026-12-14] `AGENTS.md` (#1349) and the `CONTRIBUTING.md` compare URL (#1339) now name `release/v1.4.1`. The original instruction was: update both to `release/v1.4.1` in a maintainer PR, so that external contributors and agents branch from the right base. This plan does not change them.

## 6. Owner decisions (2026-12-13)

- WH-Q1 excludes unattended waivers. See WORKTREE_HARDENING §2.
- GI-Q1 through GI-Q6 are decided in GUARD_INTEGRATION §9.
- PL-Q1 adds no items from §2.2.
- PL-Q2 is deferred to WP13. The owner must decide whether outstanding S-2 rows block tagging before any tag. G-7 remains ledger closed, qualification pending until measured.

**WP1 sandbox result (2026-12-14).** The [linked checkout tests](../../cli/test/worktree_merge_waiver_tty.test.ts) exercise the Linux Bubblewrap write profile. Under `/tmp` the main checkout’s Git HEAD was hidden. Under `/var/tmp` the original absence assertion failed because host paths outside masked roots can be visible read-only. In both layouts the sandbox could write the linked checkout and could not create the main branch lock. These checks cover the tested source build and layouts only.

## 7. Agent task list (TOON)

Start a task only after every dependency has merged on `release/v1.4.1` with green required checks. Independent packages may proceed in parallel as described in §3. WP11 is required (owner decision 2026-12-13).

```text
release: nexus-code v1.4.1
base: release/v1.4.1@5986c1e2 (contains v1.4.0@83c62d7a)
read_first[7]:
  AGENTS.md
  CONTRIBUTING.md
  docs/v1.4.1/PLAN.md
  docs/TUI_REDESIGN_V1_4_1.md
  docs/v1.4.1/WORKTREE_HARDENING_SPEC.md
  docs/v1.4.1/GUARD_INTEGRATION_SPEC.md
  docs/v1.4.0/SDK.md sections 1.1, 8, 9, 12, 16 and docs/HOOKS.md
constraints[12]:
  Nexus remains sole authority; integrator answers are none|deny|escalate; never treat any answer as an approval
  Required integrator fails closed on unavailable, timeout, crash, malformed; an invalid registration file denies every tool call
  No CLI flag, env var, sidecar command, SDK option or project file can add, remove, disable or weaken a registered integrator
  One Stage 2 factory for both spines (agent.ts, mcp.ts); never wire hooks or integrator per spine
  Gate status is side-effect free: readReceiptKey only, never ensureReceiptKey; valid iff hasVerification
  One branch and PR per WP against release/v1.4.1; never rebase or force-push a pushed branch; sign off every commit
  Throwaway HOME for every test and probe; never touch the real ~/.config/nexus
  Never weaken a test to pass; record known gaps in the PR
  Security-boundary PRs require a threat statement and fail-closed tests. Defer CodeRabbit to release landing per #1335.
  Fixtures and PR text use invented names; scan outgoing text for paths, hosts, users, tokens
  No support level is raised; Linux supported, WSL via Linux, macOS best-effort, Windows planned
  Stop and report if code contradicts a finding (W1-W3, G1-G6) in the specs
tasks[24]{id,wp,deps,action,done_when}:
  T0,WP0,-,"owner review of plan and specs; answer or defer WH-Q1, GI-Q1..Q6, PL-Q1..Q2","PR merged; answers recorded in the specs"
  T1,WP1,T0,"P1 interactiveWaiver callback from CLI only; TTY + typed waive; slash path unchanged","worktree_merge_waiver_tty tests pass; WORKTREES.md + CHANGELOG updated"
  T2,WP1,T0,"P2 canonical(sub,{exactCase}) on CLI path; slash keeps lowercasing; update L53 comment","worktree_subcommand_case tests pass"
  T3,WP2,T1|T2,"P3 -w placement test; P4 authority-split section in WORKTREES.md","placements quoted in docs"
  T4,WP3,T0,"serve-mcp operator pre-tool hook regression test; fix HOOKS.md L253 and L328","test denies serve-mcp tools/call via hook"
  T5,WP4,T0,"SDK.md 12: Q9 decided with pointer; 11.1 rows 10,29,30,31,52 to v1.4.1","doc consistent with accepted spec"
  T6,WP5,T0,"integrators.json loader reusing loadHooksFile + trustedProgram; nexus integrators list --json","loader tests incl. invalid file denies all"
  T7,WP6,T6,"createContextAdmission factory in both spines; decision client (handshake, decide, deadline, restart limit); N3a re-run on middleware rewrite; F-18 receipt fields","hostile-integrator suite green in required and optional mode; hook suite unchanged"
  T8,WP7,T0,"gate.status sidecar command + NexusClient.gateStatus + nexus worktree gate-status --json","fixtures + hasVerification equivalence pass; HOME unchanged"
  T9,WP8,T7|T8,"serve-mcp via factory (escalate = deny); nexus_verify via contract; bypass inventory row 10 -> contract","required integrator denies serve-mcp call; SDK-11 check green"
  T10,WP9,T7,"N12 event stream: bounded queue, decisions first, integrator_events_dropped in turn receipt","slow and dead integrator fixtures pass; no call delayed"
  T11,WP10,T7|T8|T9|T10,"schemas + ledgers (integrators-v1, integrator-v1, VERSIONS, LIB_API_VERSIONS) with --check generators; per-session_kind conformance; doctor checks incl. double registration","ledger check and conformance green"
  T16,WP11,T7,"N9 annotation message: id and sha256 only, stored untrusted on the receipt, never read by a gate; malformed dropped","annotation fixtures pass; a gate never reads the field"
  U1,WP-UI1,T0,"Semantic palette and terminal fallback (complete locally)","R passes for every depth and override"
  U2,WP-UI2,U1,"Header, strip, composer and dock (complete locally)","R and C preserve keyboard and posture at minimum size"
  U3,WP-UI3,U2,"Tool titles, narrative and evidence cards (complete locally)","R, W and C prove safe summaries and detail parity"
  U4,WP-UI4,U3|T8,"Inspector, plan and receipt status (complete locally)","R, W and G prove current match only and explicit waiver separation"
  U5,WP-UI5,T7,"Typed delegate schemas and bounded preparation (complete locally)","H covers profile requirements, authority and safe hydration"
  U6,WP-UI6,U3|U4|U5,"Atomic dispatch validation and delegate lifecycle cards (complete locally)","H, W, R and C prove zero starts on invalid groups and accurate cancellation"
  U7,WP-UI7,U6,"Terminal regression matrix and evidence (complete locally)","All source groups pass and matrix results are recorded for WP12"
  T12,WP12,U7|T1|T2|T3|T4|T5|T9|T10|T11|T16,"document UI and delegation changes; reconcile SDK.md guide, HOOKS.md integrator section, WORKTREES.md, CHANGELOG, docs/releases/v1.4.1.md; write SDK-6 integration guide","every user-visible change documented; guide examples run in throwaway HOME"
  T14,WP-X1,T11|T12,"X-1: N8 vectors + one live Linux run where a fixture integrator denies a model-chosen call before any effect; outcome checked independently","evidence in docs/evidence/v1.4.1 with versions, platform, date; no prompts or keys"
  T15,WP-S2,T0,"run deferred S-2 rows per SECURITY_SCOPE.md S-2 test plan","each row PASS/FAIL/NOT RUN with evidence; G-7 stated as measured"
  T13,WP13,T12|T14|T15,"RC, version-only stable commit, merge to main, tag v1.4.1; installed checks Linux + WSL2","tag exists; installed results recorded with versions and dates"
```
