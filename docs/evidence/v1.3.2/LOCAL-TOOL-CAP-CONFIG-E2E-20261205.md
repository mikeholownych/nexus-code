# V132-08 operator tool-cap configuration and local attempt

Date: 2026-12-05 UTC  
Development branch: `codex/v132-durable-execution`  
Inspected baseline: `0a0853beeb7dea58c93cfac5147ad72ee4f4d360`

## Deterministic implementation evidence

The existing operation runner already persisted and enforced `maxToolInvocationsPerUnit`, but the CLI did not load the value from operator configuration. The project-controlled operation spec allowlist also accepted the field. This change:

- Loads `NEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT` and operator `config.json` `operationPolicy.maxToolInvocationsPerUnit` through the existing shell > structured config > legacy `config.env` precedence.
- Rejects values outside the whole-number range 1–`MAX_TOOL_INVOCATIONS` (10,000).
- Rejects the field when supplied as an operation-spec override.
- Uses the existing CLI dispatch regression to prove the saved cap is present before the first fixture request, the first streamed file write occurs, and the second over-cap write is not dispatched.
- Documents the operator-only setting in `docs/USER_MANUAL.md`.

Executed from `cli/` with a fresh temporary `HOME` and Node 24.11.1:

```sh
task_home="$(mktemp -d)"
HOME="$task_home" XDG_CONFIG_HOME="$task_home/.config" \
  node --import tsx --test test/config.test.ts test/operation_cli_policy.test.ts
```

Result: **22 passed, 0 failed**. The separate TypeScript check passed:

```sh
task_home="$(mktemp -d)"
HOME="$task_home" XDG_CONFIG_HOME="$task_home/.config" npm run typecheck
```

`git diff --check` passed. The CLI dispatch test uses a deterministic loopback HTTP fixture; it is not live-provider evidence.

## Bounded local-provider attempt

Operation `toolcap1` ran in an isolated temporary workspace at the inspected baseline on the configured local endpoint using model label `engineering/auto`. The gateway and inference worker services were active at a read-only service check. The operation initially had a 10-minute active-time cap, 18 provider-submission cap, 180,000 token-estimate cap, and a requested tool cap of 30. Its saved policy did not include the new per-unit operator cap because the baseline code did not yet load that setting.

After three submissions and 58,487 reserved tokens, the operation paused because child token usage was unavailable for enforcing its token cap. An audited operator budget change removed only that unusable token cap; the 10-minute active-time and 18-submission limits remained. After explicit recovery from an interrupted read-only `wc -l` command, the local run reached 15 submissions and 601,149 ms active time, then paused at the active-time limit. The recorded active time is 1,149 ms beyond the configured 600,000 ms cap; this is an observed cooperative-deadline overrun, not evidence of an exact real-time cutoff. The operation recorded one unknown provider outcome and no pending inference submissions. The implementation unit was blocked with an unknown run outcome; verifier and reviewer units never started.

Independent inspection found the disposable workspace clean. The audit log contains file inspection, search and read operations before the active-time cancellation. The only interrupted command was the inspected read-only `wc -l`; no source write or verifier command ran. No request-correlated gateway record was collected, so this run does not establish whether the prolonged response was model generation, stream delivery or client consumption. The operation was not accepted and is **NOT_ESTABLISHED**. This attempt predates and does not qualify the operator-config implementation above.

## Interpretation

V132-08 now has focused deterministic evidence for operator-only configuration and dispatch enforcement. V132-05 still requires a separate local-provider coding task that produces a real diff, independent verifier result, review evidence and durable terminal state. Do not count this failed attempt as a pass or a reliability sample success.
