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

This is a failed qualification attempt, not a PA-3 pass. It demonstrates local gateway reachability and exposes a lack of progress in this researcher assignment; it does not establish that the provider can complete the acceptance task. Do not infer verifier or reviewer acceptance from the gateway probe, task completion tool, or estimated usage. The later corrected-verifier attempt is recorded below; retain independent artifact, verifier, and reviewer evidence before claiming PA-3.

No paid infrastructure was used. No credentials, response bodies, or private configuration values are included in this record.

## Controlled retry (2026-11-30, Node 24.22.3)

- The locally configured gateway model-list request succeeded and reported seven models. The retry used the same disposable fixture and a fresh isolated state directory under `/tmp`; the temporary HOME had mode 0700 and referenced the operator's Nexus `config.env` by symlink. No credential values were copied into the fixture or recorded.
- The fixture artifact `result.json` was created with exact bytes `{"status":"pass"}\n` (18 bytes). The independent local command `node --test /tmp/nexus-pa3-live.Cc0xYL/workspace/test/result.test.mjs` passed 1/1, with 0 failures; the test file was unchanged.
- The durable goal `goal-bfd76f5a-0636-4fb4-83e3-adab4a3d85f7` ended `BLOCKED`. Its research unit completed, but the design unit was `BLOCKED` as `COMPLETED/UNVERIFIED (NO_APPLICABLE_VERIFIER)`. The implementer, tester, and independent reviewer remained `WAITING_ON_DEPENDENCY`; there is no independent reviewer receipt or accepted goal record.
- Therefore this retry verifies gateway access, exact artifact creation, and the deterministic test only. It does not satisfy the PA-3 multi-role goal, verifier-receipt, and independent-review criteria, and is not a PA-3 pass. The fixture contained only `test/result.test.mjs` and no baseline-discoverable verifier configuration. Although a direct `node --test` command passed, the goal had no verifier it could bind to the baseline, so its design unit correctly remained unverified and downstream units did not run. A retry must configure a baseline-owned verifier in the fixture before starting the goal, then retain the durable verifier and independent-review receipts.
- The fixture and sanitized goal summary are retained at `/tmp/nexus-pa3-live.Cc0xYL/` for this measured run. No paid infrastructure was used.


## Controlled verifier-discovery retry (2026-11-30, Node 24.22.3)

- A fresh disposable workspace was created at `/tmp/nexus-pa3-qualified-m5hil5kd/workspace`. It contains a `Makefile` with a `test` target and the unchanged `test/result.test.mjs`; the task also forbids changes to either verification file. `discoverVerifier` therefore selects `make test` from the baseline.
- Baseline `make test`, run with a throwaway HOME, failed as expected: 0 passed, 1 failed because `result.json` was absent. The fixture is correctly red before the goal starts.
- The Nexus `config.env` remained referenced by symlink from an isolated HOME; no credential values were copied or printed. The first process failed TLS verification because Node read CA configuration after process startup. A bootstrap then loaded Nexus configuration before starting the inference process, and an OpenSSL handshake verified the configured CA. The subsequent `LocalLlmClient.listModels()` request timed out twice before returning an HTTP response. No `/goal` operation started, no artifact was written in this fresh fixture, and no verifier or reviewer receipt exists for this retry.
- This retry is not a PA-3 pass. The baseline discovery gap is corrected, but the configured gateway did not return a model list, so the role workflow could not be measured. Reattempt after the local gateway responds; no paid infrastructure was used.

## Controlled goal attempt (2026-11-30 19:15–19:22 UTC)

- Source: release head `b339beb7082298a701d719cb5156718d6035d454`; Node `v24.22.3`. The existing disposable fixture was unchanged. A fresh isolated HOME and state directory were used; the configured operator settings were loaded through Nexus's normal configuration loader and no credential or configuration values were recorded.
- The baseline `make test` again failed 0/1 because `result.json` was absent (`ENOENT` at `test/result.test.mjs:6`). The required contents remain `{"status":"pass"}\n`.
- One `/goal` was started as `goal-de0a392f-75cf-4219-baa8-b93e9f21fb4b`. Its policy was set to 12 inference submissions, 15 active minutes, and 100,000 estimated tokens. The first request ended `stream_incomplete` / execution unknown. After one automatic recovery and one explicit operator-authorized replay, workspace reads completed, but the next model stream also ended `stream_incomplete` / execution unknown. The configured gateway reported a timeout/unreachable endpoint; no model response completed the research step.
- The operation presented `research#2` with choices to replay or stop. The operator chose stop within this single attempt. Durable state is `CANCELLED`, updated `2026-11-30T19:22:10.950Z`; research is `BLOCKED`, and design, implement, verify, and review remain `WAITING_ON_DEPENDENCY`. The durable operation counters are 9/12 inference submissions and 98,026 reserved tokens against the 100,000 cap. The CLI summary separately reported 9,273 estimated tokens across 3 requests; these are distinct counters and are preserved as reported.
- `result.json` is absent. No write was made, the verifier was not run after the goal, no verifier receipt exists, and no reviewer ran. This attempt did not produce PA-3 completion evidence.

This controlled attempt is a failed qualification result due to repeated incomplete provider streams. The one goal was stopped at the persisted operator decision; no second goal or further replay was started. No paid infrastructure was used. No credentials, response bodies, or private configuration values are included in this record.
