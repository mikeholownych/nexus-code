# V132-05 Live Local-Provider Qualification Record (2026-12-08, Attempt 16)

**Overall V132-05 Classification on `a3210ff7f599edcef64d12a29987f0dc9e578cac`:** **`NOT_ESTABLISHED` (`BLOCKED` at `45/45` per-unit tool dispatches; `0` integrations; `0` quality changes; `0` unknown provider outcomes; `0` pending calls).**

## Candidate & Isolation
- **Exact Candidate:** `origin/release/v1.3.2` HEAD `a3210ff7f599edcef64d12a29987f0dc9e578cac` (tree `7a9541e645489c452d9226f1b50b6e282588740b`), fresh disposable Git clone in `/tmp/nexus-v132-attempt16.3OGYyn/repo`.
- **Isolation:** Isolated `HOME`, `XDG_CONFIG_HOME`, `NEXUS_STATE_DIR` (`mode 0700`) with only `~/.config/nexus/config.env` and custom CA symlinked (zero credentials read or printed); `GATEWAY` claim acquired atomically before each phase and released immediately on exit.
- **Baseline Verifier:** `python3 -m unittest scripts/test-configure-github-community.py` → `Ran 7 tests in 0.024s OK`.
- **Retained Pre-Flight `doctor`:** `nexus doctor --deep --read-only --json` saved to `/tmp/nexus-v132-attempt16.3OGYyn/doctor-preflight.json` (SHA-256 `ea57830b67b75861f0b5f79a96b5cd341f2bf4b804cef26d20b47453a17313ad`; `20 pass, 4 warn, 0 fail, 14 skip`; `buildIdentity: 1.3.1 (a3210ff7f599, v1/v132-ws-c-attempt16)`).

## Persisted Budget Readback & Controlled Restart / Resume Execution
- **Valid Env Vars Set:** `NEXUS_OPERATION_MAX_INFERENCE_CALLS=1` (Phase 1) → `60` (Phase 2/3), `NEXUS_OPERATION_MAX_TOTAL_TOKENS=1800000`, `NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS=1800000` (30m), `NEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT=25` (Phase 1–3) → `45` (Phase 4).
- **Phase 1 (`00:34:00Z–00:34:28Z`, `PHASE1_EXIT=2`):** Paused durably at `PAUSED` after `1/1` inference calls (`tokenReservations: 14971`, `pendingInferenceCalls: []`, `inferenceOutcomeUnknowns: 0`). Direct JSON readback verified all four finite caps persisted in `operation.policy`: `maxInferenceCalls: 1`, `maxTotalTokens: 1800000`, `maxTotalActiveMs: 1800000`, `maxToolInvocationsPerUnit: 25`.
- **Phase 2 (`operation budget`):** Explicitly raised persisted submission cap `1 -> 60` (`7697 tokens used`, `token cap 1800000`, `active-time cap 30 minutes`, `per-unit tool-dispatch cap 25`, `provider outcomes unknown 0`).
- **Phase 3 (`00:34:30Z–00:45:10Z`, `PHASE3_EXIT=2`):** Fresh-process `nexus operation resume` ran `20` additional submissions (`21/60` total, `tokenReservations: 611106`, `activeElapsedMs: 664099`) and failed closed at `BLOCKED` (`implement#1`: `tool invocation budget exhausted (25/25)`), proving V132-08 persisted per-unit tool-dispatch cap enforcement live.
- **Phase 4 (`00:46:39Z–01:03:43Z`, `PHASE4C_EXIT=2`):** Raised persisted per-unit cap `25 -> 45` via `operation budget`, applied explicit operator retry decision `implement#1 -> 1`, verified fail-closed `operation#git` verifier-command pinning when `--authoritative-verifier` was omitted, then applied `operation#git -> 1` with pinned `--authoritative-verifier` and resumed in a fresh process. The local model consumed `43/60` submissions (`tokenReservations: 1333818/1800000`, `activeElapsedMs: 1686999/1800000`) and again stopped fail-closed at `BLOCKED` (`implement#2`: `tool invocation budget exhausted (45/45)`).

## Unaltered Result & What Was Established vs Still Open
- **Established live on `a3210ff7f`:**
  - Retained pre-flight `doctor --deep --read-only --json` (`20 pass, 4 warn, 0 fail, 14 skip`).
  - All 4 finite caps (`maxInferenceCalls`, `maxTotalTokens`, `maxTotalActiveMs`, `maxToolInvocationsPerUnit`) durably persisted and verified on readback (`V132-05-ATTEMPT-16-POLICY-READBACK.json`).
  - Controlled durable pause (`1/1`) → explicit `operation budget` → fresh-process `operation resume` with `0` pending calls and `0` unknown outcomes.
  - Live fail-closed V132-08 per-unit tool-dispatch enforcement (`25/25` and `45/45`) and fail-closed `operation#git` verifier-pinning guard, with zero unverified integration.
- **Still open for V132-05 release-gate closure:**
  - Attempt 16 did **not** reach unit completion, frozen-candidate review, or integration (`integrations: 0`, `qualityChanges: 0`). V132-05 therefore remains **`NOT_ESTABLISHED`** on `a3210ff7f` until an exact-candidate run completes all steps through `COMPLETE` with persisted finite limits, controlled restart+resume, and all 3 live reviewers `SUBMITTED`.
