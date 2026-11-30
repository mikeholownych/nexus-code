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

## Stream comparison and one follow-up goal (2026-11-30, Node 24.22.3)

- The config-loader bootstrap loaded the operator's CA configuration before starting Node. A prior comparison launched without that startup CA and failed TLS verification; those two calls are excluded. The valid comparison used `engineering/auto` at `https://10.0.8.5:8443/v1/chat/completions` and the same 182-byte JSON body for both requests (SHA-256 `6871a175942848170aec01650d03aae7690505e2167f2acad93488a074fb568f`).
- `LocalLlmClient.chatCompletionStream` returned a 2-character answer in 9.7 seconds (request ID `880d6cac-2a48-4da0-b18e-de2a9edaf5a0`). The direct fetch replay used the identical body and same configured auth/routing headers with a fresh request ID; it returned HTTP 200, `text/event-stream`, 5 chunks / 951 bytes, a finish reason and `[DONE]` in 0.30 seconds (request ID `8100606c-dc4b-4dad-b77d-bc8cb12effb7`). Response content is not retained.
- On `10.0.8.5`, the orchestrator gateway's systemd journal had no request-level entries in either window: its `Handler.log_message` is disabled. Worker journals had activity but no request IDs. A pre-goal gateway-metrics scrape showed 123 successful and 3 client-error `v1_chat_completions` requests. The gateway's `streaming_slow_consumer_disconnects_total` was 6 for `ms-s1-hip-qwen38-27b`, 0 for `b0-live-llama-worker1`, and 2 for `b0-live-llama-deep-worker2` before the goal.
- One goal was then started on the same fixture as `goal-0f651099-6e56-4988-88c2-42a6e182cfd8` (19:42:04–19:43:01 UTC). The red `make test` baseline was rechecked first. The researcher stream failed twice with `stream_incomplete`; gateway `v1_chat_completions` successes increased from 123 to 125 while client errors remained 3. The slow-consumer disconnect count for the HIP worker increased from 6 to 8; counts for the other two workers did not change. Gateway source sets a 5-second socket write timeout; a timeout increments this counter and cancels the request; a cancelled stream returns without a finish frame or `[DONE]`, matching the observed HTTP 200 followed by incomplete SSE. This strongly localizes the failure to the gateway-to-client stream write path for requests routed to the HIP worker. The counters have no request IDs and gateway access logs are disabled, so the two-request match is aggregate rather than per-request proof.
- The goal stopped `BLOCKED` after two submissions and 56,561 ms active time. No artifact, verifier receipt, or reviewer acceptance exists. Its task record has zero token-usage requests. The attempt is not PA-3 completion evidence.
- **Budget caveat:** the diagnostic script passed an `operationPolicy` field to `buildConfig`, but that API reads operation policy from operator settings and ignored the supplied field. Persisted policy was the default 1,000 inference submissions / 259,200,000 ms active time, with no total-token cap; `tokenReservations` remained 0. The attempt therefore was not bounded by the intended operation caps. It stopped after two provider failures, and no further replay or goal was started. Do not treat this run as a correctly budgeted acceptance attempt.
- The previous attempt's `98,026` reserved tokens and `9,273` estimated tokens are different measures. The reservation counter is a conservative pre-dispatch admission amount: for each submission, `ceil(serialized prompt characters / 4)` input tokens plus the allowed output tokens. It is cumulative and is not refunded after cancellation or an unknown outcome. The 9,273 task statistic is recorded input/output estimation for three requests with responses; none reported provider usage. It omits requests without a persisted usage receipt and cannot show how many tokens the gateway actually generated. Neither number is exact provider consumption.

The minimal transport comparison passed through both paths, while the longer goal requests hit the gateway's slow-consumer disconnect counter and ended without terminal SSE events. Request-level gateway logging is absent, so the metric match is aggregate rather than per-request proof. PA-3 remains unqualified; no more inference was run after this single follow-up goal.
