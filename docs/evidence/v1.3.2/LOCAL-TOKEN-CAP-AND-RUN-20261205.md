# v1.3.2 token-cap regression and local run evidence

Date: 2026-12-05 UTC  
Development branch: `codex/v132-durable-execution`  
Regression commit: `26e228d2abb3e2c952610c99b1347e9a17f32d8d`

## Deterministic regression

Added `operation run persists an insufficient token cap and pauses before provider dispatch` to `cli/test/operation_cli_policy.test.ts`. It runs the real CLI against a loopback HTTP fixture, reads the persisted operation record after execution, and checks that the configured submission/token/active-time limits were saved, the operation paused for token estimate exhaustion, no `POST /chat/completions` was sent, and inference calls, token reservations, and pending provider calls remain zero. The existing normal-dispatch test remains in place.

Executed from `cli/` with an isolated temporary `HOME`:

```sh
tmp_home="$(mktemp -d)"
HOME="$tmp_home" XDG_CONFIG_HOME="$tmp_home/.config" node --import tsx --test test/operation_cli_policy.test.ts
```

Result: **2 passed, 0 failed** (2026-12-05; Node 24.11.1). `npm run build` also passed from `cli/` with an isolated temporary `HOME`. This is deterministic fixture evidence for pre-dispatch policy enforcement; it is not live-provider qualification.

## Bounded local-provider coding attempt

The attempt ran from a disposable repository copy at baseline commit `eab97638ecf73b4baffe3835bc9b3e6e8c4ad8a8`, with an isolated `HOME` and state directory. It used the supported `nexus run` command, the configured local gateway, model label `engineering/auto`, and the installed private CA through `NODE_EXTRA_CA_CERTS`. TLS verification was not disabled. The task requested the regression above, limited edits to tests, and selected `cd cli && node --import tsx --test test/operation_cli_policy.test.ts` as the authoritative verifier.

Finite CLI limits were `--max-steps 6`, `--max-total-steps 24`, `--max-tool-invocations 40`, `--max-turn-minutes 5`, and `--max-task-minutes 15`, with sandbox mode `auto`. The run ended with:

- Status `failed`; outcome `NOT_ESTABLISHED`; exit code 1.
- Durable task `task-d3440e15`; elapsed time 301,663 ms; 7 steps used across 2 segments; 10 tool invocations.
- 8 inference submissions and 1 unknown provider outcome. The final output was incomplete and the durable task recorded `TIME_BUDGET_EXHAUSTED` at the 5-minute turn limit.
- The recorded direct-run inference-submission ceiling was 1,000; the operation-only `NEXUS_OPERATION_MAX_INFERENCE_CALLS=40` setting was not the effective cap on this `nexus run` path. Time, step, and tool-invocation limits were configured and enforced. Future live qualification should use `/goal` or a CLI path whose effective inference cap is read back before dispatch.
- No candidate identity, workspace diff, verifier execution, or validation receipt. Acceptance was not requested by the run.
- The turn record contained no typed inference failure, so available evidence does not identify whether the unknown response came from gateway generation, network streaming, or client consumption.

The workspace had no tracked changes after the run. A local `cli/node_modules` symlink was present only to reuse installed dependencies in the disposable copy. The failed attempt is not a pass and does not support a reliability claim. Its sanitized run summary was retained outside the repository at `/var/tmp/nexus-v132-e2e.2kzfpN/local-run-output.json`; raw session data is not included here.

### Explicit resume

The same durable task `task-d3440e15` was explicitly resumed in a new process with an 8-minute turn limit and the original 15-minute cumulative task limit. It again ended `failed` / `NOT_ESTABLISHED` at `TIME_BUDGET_EXHAUSTED`. The resumed run lasted 481,642 ms; the final durable totals were 17 inference submissions, 2 unknown provider outcomes, 18 tool invocations, and 780,939 ms cumulative task time. The final response remained incomplete, with no candidate identity, diff, verifier run, or validation receipt. The task reported `inferenceFailure: null`; the process log ended with `Inference request aborted by operator`, but no request-correlated gateway record establishes the source of either unknown outcome. The disposable workspace still had no tracked changes. The resumed sanitized summary is `/var/tmp/nexus-v132-e2e.2kzfpN/local-run-resume-output.json` and is not included in the repository.

## Interpretation

The direct test regression now provides concrete, reviewable coverage of an existing pre-dispatch token-budget control. The two local inference attempts did not reach implementation or verification and left two provider outcomes unknown. v1.3.1 release status is unaffected; v1.3.2 local-provider end-to-end acceptance remains open.
