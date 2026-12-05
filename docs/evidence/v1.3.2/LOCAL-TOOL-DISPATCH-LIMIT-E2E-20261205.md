# Local-provider goal stopped at the work-unit tool limit

**Result: NOT_ESTABLISHED.** This is a live local-provider coding-task attempt, not a pass. No implementation diff, verifier result, review receipt, or accepted terminal state was produced.

## Baseline and isolation

- Repository workspace: detached at accepted `main` commit `d3f034f4c013dd0edb5d2e48efb77614a10ba928` in a disposable worktree under `/tmp`.
- Nexus runner source: `codex/v132-durable-execution` at `372e6c14278f9fb202caaa0d3a8065ea87ff8d52` when this attempt began.
- Provider: configured local inference gateway, model label `engineering/auto`; no cloud fallback was selected.
- The CLI process used a disposable `HOME`; `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_RUNTIME_DIR`, and `TMPDIR` were redirected inside the run directory. Gateway credentials and CA material were referenced from the operator configuration and were not copied into this report or printed.
- Workspace status after the terminal result: clean; no source changes were made by the task.
- Operation: `goal-97c1d835-5ae5-442c-a2fb-d5128cd3dd43`; researcher task: `task-c4d4da8e`; terminal status: `BLOCKED`.

The objective was a bounded request-ID telemetry change: bind every inference span to the exact Nexus request ID dispatched to the local gateway, including a forced retry, add a loopback regression, update telemetry documentation, and run the named test files and TypeScript build. The objective digest was `1351851b51970c8ade578722762defaf6d777f7c29e7019dbf5c64c97ea1a49a`. The agent produced research notes only; those notes were not accepted as implementation evidence.

## Execution and observed limits

The operation was created with `maxTotalActiveMs=900000`, `maxInferenceCalls=20`, `maxTotalTokens=200000`, and a task-level `maxToolInvocations=40`. The effective persisted operation policy and counters were read with `nexus operation status`.

1. The first operation interval used 8 provider requests and 172,785 estimated tokens. The durable token reservation was 199,852. The next request estimate was 19,649, so admission paused before dispatch rather than exceeding the 200,000-token cap. No implementation or workspace write had occurred.
2. The cap was raised through the existing audited `nexus operation budget` command to 550,000 tokens, then the operation was explicitly resumed. It reached 20/20 operation-wide provider requests and 525,494 reserved tokens. The run then reached the work-unit's 40/40 tool-dispatch limit. No denied tool was dispatched. Two provider outcomes were recorded as unknown; the available gateway evidence does not attribute them to a specific transport boundary.
3. The operation's audited policy was raised to 1,500,000 estimated tokens, 60 provider requests, and 45 minutes active time. An operator revision asked the researcher to conclude using its existing evidence without broadening the search. The next run still reached the same persisted 40/40 objective tool limit. The operation ended `BLOCKED` with 23 provider requests, 626,036 estimated token reservations, 2 unknown provider outcomes, and 700,381 ms active time. The researcher unit had run four times; its blocked reason was reported as a 500-step limit even though the final turn also recorded `TOOL_INVOCATION_BUDGET_EXHAUSTED` and 40/40 dispatcher admissions.

The repeated call limit came from the saved task objective. `nexus operation budget` supports tokens, active time, and inference submissions, but has no tool-dispatch cap. The ordinary “continue with more steps” decision did not change that saved tool limit. The final task's workspace remained clean; no verifier or review ran.

## Reproduction outline

1. Use a disposable worktree at the source revision above and a completely isolated `HOME`/XDG runtime directory.
2. Start the CLI REPL with `--yes --mode auto --workspace <disposable-worktree> --model engineering/auto --max-steps 6 --max-total-steps 24 --max-tool-invocations 40 --max-turn-minutes 8 --max-task-minutes 15 --stagnation-steps 5 --sandbox auto --context-limit 65536` and finite operator settings `NEXUS_OPERATION_MAX_INFERENCE_CALLS=20`, `NEXUS_OPERATION_MAX_TOTAL_TOKENS=200000`, and `NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS=900000`.
3. Submit the bounded request-ID telemetry objective recorded above.
4. Read the saved operation policy and usage with `nexus operation status <operation-id> --workspace <disposable-worktree>` before choosing any budget change. Preserve every intermediate terminal state.
5. Change only the operation budgets through `nexus operation budget`, explicitly resume, and record the durable state after each interval. The run reproduced a safe pause at 20/20 requests and a work-unit block at 40/40 tool dispatches.

Exact local paths and credential values are deliberately omitted. The command shape, operation/task IDs, source revisions, objective digest, finite limits, counters, and terminal states above are sufficient to interpret the recorded outcome without exposing operator configuration.

## Interpretation and follow-up

The operation correctly refused further provider and tool dispatch after its configured limits. This attempt does **not** demonstrate reliable completion or durable cross-process resume to accepted work. It exposed a decision/reporting gap: a task tool-cap failure was surfaced as a step-limit decision, and the existing operation budget command could not raise the saved task tool cap for a safe restart.

The current worktree has a focused mapping that reports this tool-cap condition separately and offers only the supported stop decision. It explains that a new operation is required to use a higher cap and that workspace changes remain unverified. A same-operation restart was removed after source inspection showed that the saved objective cap is not extended by changing the environment or restarting the conversation (`cli/test/objective_continuation.test.ts`, “a later flag cannot renew an exhausted objective”). The focused mapping test and build pass, but do not exercise higher-cap admission or a completed live task.

## Separate local-provider attempt: invalid endpoint setup

On 2026-12-05, a fresh implementer → verifier → reviewer operation (`op-v132-rid-e2e-20261205-01`) was created in the same disposable workspace with persisted policy read back before dispatch: 2,700,000 ms active time, 60 provider calls, 1,500,000 estimated tokens. The operation resource was incorrectly normalized to `http://localhost:1234/v1` instead of the configured local gateway at `https://10.0.8.5:8443`. The operation recorded one failed provider attempt, zero unknown outcomes, no pending inference call, and entered `WAITING` with a network error. The operation process was stopped during backoff; no task change, verifier, or review occurred. This is a test setup failure and does not establish that the gateway was unavailable. No request was retried against the gateway. The saved operation remains a failed qualification artifact and must not be resumed with the incorrect endpoint.

This follow-up demonstrates why the local-provider gate remains `NOT_ESTABLISHED`. A valid run must construct the resource from the operator-configured endpoint and credential binding, read back the effective endpoint without exposing credentials, then complete implementation, independent verification, review, and persisted terminal-state checks. No production workspace or provider configuration was changed.
