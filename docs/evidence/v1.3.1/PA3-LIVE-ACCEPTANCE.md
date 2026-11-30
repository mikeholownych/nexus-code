# PA-3 live-provider acceptance attempt

Measured 2026-11-30 on Node 24.22.3 with the locally configured Nexus inference gateway. Gateway credentials were passed only to the isolated child process and are not recorded here.

## Fixture and oracle

- The disposable workspace contained only the pre-existing deterministic test `test/result.test.mjs`, which requires `result.json` to parse as exactly `{"status":"pass"}`.
- The authoritative command was `node --test test/result.test.mjs`.
- The baseline was red (exit code 1) because `result.json` did not exist. The test file was left unchanged.
- A models-list probe exited successfully and listed seven configured models, confirming gateway reachability.

## Operation result

- The operation used the `engineering/lead-reasoning` researcher model and was resumed through the audited CLI budget interface. The initial 40,000-token reservation was raised once to 80,000 after an admission pause; that reservation was then removed and replaced with a 30-minute active-time limit and a 20-submission limit. These reservations are admission controls, not a measurement of actual token consumption.
- The final persisted operation record reports 9 inference submissions, approximately 14,818 estimated tokens across the operation, and 381,566 ms active time. The researcher unit ran three times. Its final child task used 11 cumulative steps across one segment and 14 tool invocations, repeatedly inspecting the same fixture and workspace without changing the workspace.
- The child task stopped through its `task_completed` tool with `COMPLETED / UNVERIFIED (VERIFICATION_NOT_RUN)`. The operation marked the researcher unit and overall operation `BLOCKED` because no result was established.
- No `result.json` artifact was produced. The authoritative verifier did not run after the agent attempt, no verifier receipt exists, and the independent reviewer was not reached.

## Disposition

This is a failed qualification attempt, not a PA-3 pass. It demonstrates local gateway reachability and exposes a lack of progress in this researcher assignment; it does not establish that the provider can complete the acceptance task. Do not infer verifier or reviewer acceptance from the gateway probe, task completion tool, or estimated usage. Continue with a corrected, controlled acceptance run only after the orchestration/role assignment has been investigated; keep the artifact and verifier result as independent acceptance evidence.

No paid infrastructure was used. No credentials, response bodies, or private configuration values are included in this record.
