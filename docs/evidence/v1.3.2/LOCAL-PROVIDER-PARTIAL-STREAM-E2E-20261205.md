# Local Provider Goal Attempt: Partial Stream Recovery Test

**Result: NOT_ESTABLISHED.** The goal was interrupted before implementation, independent verification, or review. This record preserves the incomplete attempt; it is not a qualification pass.

## Run identity

- Date: 2026-12-05 UTC.
- CLI source commit: `fd9af86619c7583e72e5917c23b749d801054daf`.
- Disposable workspace baseline: `f7fd57e1eb5c3a46bbb1caa37f9cc869d387860f`.
- CLI package version: `1.3.1`.
- Runtime: Node.js `v24.11.1`.
- Entry point: supported Nexus REPL and durable `/goal` flow.
- Provider/model identity recorded by Nexus: local gateway alias `engineering/auto`.
- Goal: `goal-2dcdb9c0-4d64-467e-a2c8-da4fb3b44fb9`.
- Disposable workspace: `/home/mike/nexus-wt/v132-local-goal.1frK2u/workspace`.
- Isolated state directory: `/tmp/nexus-v132-goal-state.cgkHiL`.
- No live user workspace was used. The disposable workspace remained clean with no diff.

## Bounds and execution

The launch supplied `--max-steps 5`, `--max-total-steps 16`, `--max-tool-invocations 30`, `--max-turn-minutes 10`, and `--max-task-minutes 15`, with operator environment settings for 20 inference calls, 200,000 estimated tokens, and 900,000 active milliseconds. The durable operation's effective `policy` readback contained `maxInferenceCalls: 20`, `maxTotalTokens: 200000`, and `maxTotalActiveMs: 900000`; the legacy top-level copies of those fields were null. Do not interpret those legacy fields as missing policy. The step and tool limits were supplied to the CLI invocation; this run did not establish that they are persisted across restart.

The first REPL goal-start attempt stopped at the private account-identity directory check because the temporary `.config` directories had group-write permissions. No goal was created and no model request was sent during that attempt. After restricting only those temporary directories to mode `0700`, the goal started.

The Codebase & Technology Researcher ran once. Nexus reported `Inference provider temporarily unavailable`, classified the request as `network_error` / `UNKNOWN`, and continued its bounded recovery flow. One surfaced request ID was `31b26f61-23ae-4ace-a35f-f1ef82228593`. No request-correlated entry for that ID was found in the gateway or worker journals for the run window. A read-only status check afterward showed the gateway and worker services active with zero restarts; that does not locate the earlier stream failure.

At termination the durable operation recorded:

- 7 inference submissions;
- 1 unknown provider outcome;
- 0 pending submissions;
- 121,623 estimated tokens reserved;
- 119,554 ms active time;
- research as the only started work unit, using `engineering/auto`;
- design, implementation, verification, and review not started.

The operator interrupted the run after initially misreading the null legacy cap fields as absent limits. The nested operation policy was checked afterward and showed the configured caps were present. The cancellation is therefore operator intervention following a mistaken interpretation, not evidence that Nexus exceeded or failed to enforce those three persisted caps. The run did not reach the verifier command selected before dispatch (`node --import tsx --test test/inference_transport.test.ts` from `cli/`). It produced no diff, verifier receipt, independent review, or accepted terminal state.

## Reproduction context

The run used `cli/bin/nexus.js --yes --mode auto --workspace <disposable-worktree> --max-steps 5 --max-total-steps 16 --max-tool-invocations 30 --max-turn-minutes 10 --max-task-minutes 15 --sandbox auto repl`, then started the `/goal` above. The temporary HOME contained links to the existing operator `config.env` and private CA file; credential contents were not read or copied. The CLI received the CA path through `NODE_EXTRA_CA_CERTS`.

The provider request failure remains unattributed: the local services were healthy when inspected, but no request-correlated gateway event was available. Preserve this attempt as one interrupted local-provider outcome, not a successful task and not proof of a gateway defect. V132-05 remains open.
