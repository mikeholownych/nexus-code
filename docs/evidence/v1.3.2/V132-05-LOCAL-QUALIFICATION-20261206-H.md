# V132-05 Bounded Local-Provider Qualification Record (2026-12-06, Attempt 8)

**Outcome classification:** `NOT_ESTABLISHED` (operation settled durably at `BLOCKED` before integration and independent review; recorded unaltered alongside Attempt 7's single observed passing cell in `LOCAL-PROVIDER-QUALIFICATION-E2E-20261206.md` — 1 pass across 8 documented attempts in today's series; no reliability percentage claimed).

## Execution Identity & Isolation

- **Timestamp (UTC):** 2026-12-06T12:29:41Z (doctor) – 2026-12-06T12:54:10Z (operation settle)
- **Source commit:** `963fcf3f20aac9f27c75c0398420618ba67644c0` (`origin/release/v1.3.2`, disposable clone on branch `qual-base`)
- **CLI / Core runtime:** `/home/mike/nexus-wt/v132-release-goal/cli/bin/nexus.js` (Node v24.11.1) + freshly built `core/target/release/harness-core`
- **Isolation:** Temporary `HOME`, `XDG_CONFIG_HOME`, and `NEXUS_STATE_DIR` (`mode 0700`) with only `~/.config/nexus/config.env` and custom CA symlinked (no secrets read or printed); `GATEWAY` concurrency claim acquired before pre-flight and released immediately after cleanup.
- **Pre-flight (`nexus doctor --deep --read-only --json`):** exit `1` (warnings only: `21 pass, 3 warn, 0 fail, 14 skip`); `endpoint.reachable`, `endpoint.authenticated`, `model.available` (`engineering/auto`, effective context `65536` via advertised), `inference.verified` (`186 ms`, reply `"OK"`), `config.custom_ca`, and `sandbox.confinement` (`bwrap · network: off · read-only: yes`) all passed. `nexus models` listed 7 models including `engineering/auto` and `engineering/deep`.
- **Operation ID:** `v132-05-qual-20261206` (`schemaVersion: 23`, `git.isolate: true`)
- **Task:** Harden `api()` JSON parsing in `scripts/configure-github-community.py` against malformed `gh api` responses without leaking raw stdout, plus a unit test in `scripts/test-configure-github-community.py`; pinned baseline verifier `python3 -m unittest scripts/test-configure-github-community.py` (5/5 OK at baseline in 0.017s).
- **Topology:** `implement` (`engineering/auto`, `--mode auto --sandbox auto`) → `review` (`engineering/deep`, `role: "reviewer"`, `dependsOn: ["implement"]`, `independentOf: ["implement"]`).

## Observed Phases & Durable Boundaries

1. **Phase 1 (controlled mid-unit 2-submission pause):** Started with `NEXUS_OPERATION_MAX_INFERENCE_CALLS=2`, `NEXUS_OPERATION_MAX_TOKENS=200000`, `NEXUS_OPERATION_MAX_ACTIVE_MINUTES=10`. Paused cleanly at `2/2` submissions (`22,978` estimated tokens, `0` unknown outcomes, `0` pending calls, `historyKnown: true`).
2. **Phase 2 (audited budget raise + fresh-process resume):** Raised caps via `nexus operation budget v132-05-qual-20261206 --max-total-inference-submissions 24 --max-total-tokens 500000 --max-total-active-minutes 12` (exit 0) and resumed in a fresh process. The implementer edited `scripts/configure-github-community.py` and `scripts/test-configure-github-community.py` and ran `python3 -m unittest scripts/test-configure-github-community.py` (passing), then paused cleanly at the `500,000`-token reservation ceiling (`18` requests, `438,839` estimated tokens used, `0` unknown outcomes, `0` pending calls).
3. **Phase 3 (second audited budget raise + fresh-process resume):** Raised caps to `36` submissions / `1,200,000` tokens / `20` minutes and resumed in a fresh process.
   - `task_completed` failed closed with: `The workspace-resolved verifier has no matching pre-change baseline. Its current output cannot establish verification; start a fresh task from an operator-reviewed trusted workspace baseline.` (Consistent with `cli/src/agent.ts:1168-1174`, which intentionally clears `this.changeBaseline = undefined` when resuming mid-unit inside a mutating unit.)
   - A subsequent `git_diff` call inside the resumed unit worktree failed with: `No git repository at workspace root (parent-directory discovery disabled): failed to resolve path '.../repo/.git/worktrees/implement-f9bb818d': No such file or directory`.
   - The implementer terminated honestly without false completion (`COMPLETED/UNVERIFIED (VERIFICATION_NOT_RUN)`).

## Final Durable State & Findings

- **Status:** `BLOCKED` (decision `implement#1` awaiting operator retry/revise/stop; `review` remained `WAITING_ON_DEPENDENCY` and did not run; zero integrations).
- **Accounting:** `35` inference submissions (`0` unknown outcomes, `0` pending calls, `974,180` token reservations, `1,184,759 ms` active elapsed, `historyKnown: true`, `activeElapsedHistoryComplete: true`).
- **Sample opaque request IDs:** `5ca439fe-5938-4155-bb22-4873b7364c98`, `69cd9496-ded5-401d-ba00-1053a11b28af`, `993e27c0-37d0-45ed-afb3-4cd64f10d462`, `681bae82-904f-4285-b7f9-31db810bb997`, `55653259-d331-4fd2-a4da-c7b979175f58`, `5acc0bc8-d833-46e5-9100-f6c2e5a63fba`, `82125700-f4bf-4939-9653-d975871f6981`, `469c323f-28fa-47d7-9437-2ceaa86bff30`.
- **Independent post-run diff hash:** Not captured (the nested `units/` worktree path under `.nexus/worktrees/op-v132-05-qual-20261206-28881815/units/` was removed during cleanup before hashing); no workspace change was integrated into the base branch.
- **Observed product findings on `963fcf3f20`:**
  1. **Intentional mid-unit baseline reset (`cli/src/agent.ts:1168-1174`):** Pausing *mid-unit* inside a mutating unit (`implement` paused at `2/2` calls and `500,000` tokens) clears `this.changeBaseline` on resume by design; durable-boundary pauses for V132-05 qualification must occur *between* units (as in Attempt 7, which paused during read-only `review`).
  2. **Unit worktree gitdir missing after cross-process budget-pause resume:** During Phase 3 resume of an isolated Git operation, the unit worktree's `.git` gitdir reference (`worktrees/implement-f9bb818d`) was no longer present, causing `git_diff` inside the resumed unit to fail.
  3. **CLI spec entry point vs V132-09 typed checks:** `nexus operation run` rejects `verificationChecks` (`typed verification checks require the accepted batch plan entry point`), while `batchPlanExecution()` (`cli/src/batch_plan_execution.ts`) does not forward `unit.acceptanceCriteria` onto `WorkUnitSpec.acceptanceCriteria`, so the V132-09 3-role quality gate (`quality_ai_slop`, `quality_security`, `quality_code`) is not yet wired end-to-end through a single user-facing CLI command.
