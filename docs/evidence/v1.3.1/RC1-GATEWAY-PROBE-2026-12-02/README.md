# v1.3.1-rc.1 installed gateway probe

Measured 2026-12-02 on Node 24.22.3. This is a bounded connectivity and inference smoke, not completion of the standalone, held-out, or overall release qualification matrices.

## Candidate and environment

- Installed candidate: `v1.3.1-rc.1`, source commit `5602c2a2e8cbc0d02fa1d484c716ae404428f20f`.
- Workflow-built archive SHA-256: `b06f5f59e2a6fc28da685031ef7709520d65099e0fcfbe13d4c19cf6046de15a`.
- Nexus ran on the local HIP worker; the gateway and the two other inference workers are on `10.0.8.5`.
- The gateway's local metrics endpoint reported `v1_chat_completions` in-flight as zero immediately before each inference probe. No paid provider or held-out task was used.

## Paired minimal stream

The installed RC's `LocalLlmClient.chatCompletionStream` sent one request to the configured gateway. A direct HTTP replay then used the exact captured request body and the same routing/auth headers, with a new request ID. Neither response body was retained.

| Path | Result | Time | Request ID |
|---|---|---:|---|
| Installed RC `LocalLlmClient` | Completed; 2-character answer | 8.223 s | `70adcbe3-0bc2-42eb-bf48-8ee2c166be31` |
| Direct replay | HTTP 200 SSE; 5 chunks / 951 bytes; finish reason and `[DONE]` observed | 0.298 s | `913ff9d2-7569-41a6-bccc-7e841552781d` |

Both requests used a 182-byte payload with SHA-256 `6871a175942848170aec01650d03aae7690505e2167f2acad93488a074fb568f` and model `engineering/auto`. The client path was slower, but it completed. This paired sample does not explain the earlier intermittent timeout or qualify sustained streaming/backpressure.

The direct installed-RC timeout at `2026-12-02T08:25:37.180Z` is preserved in [doctor-direct-timeout.json](doctor-direct-timeout.json) (SHA-256 `5c623893c5fc8653f0441358f94addb9a42293bcab53b146db781ff8f579d1b7`). The direct retry at `08:28:09.783Z` is preserved in [doctor-direct-retry.json](doctor-direct-retry.json) (SHA-256 `fdc30077ec3a389b2f321531ea75318dc5f957eb2126e7466efab2f98ec73e58`). Both files are the unmodified JSON emitted by the installed RC; neither contains credential values.

## Installed RC through the stripped proxy

At `2026-12-02T08:35:58.340Z`, the installed RC ran `nexus doctor --deep --json` in a clean temporary HOME with the release's `eval/standalone/plain_proxy.mjs` implementation. The proxy loaded the gateway credential in its own process. The CLI saw only a loopback OpenAI-compatible endpoint, model `engineering/auto`, and dummy local key `local`; the gateway credential was not copied into the CLI HOME or output.

Result: exit code 0; 23 pass, 0 warnings, 0 failures, 15 skips. Endpoint configuration, reachability, authentication, model availability, and the one-request inference probe all passed. Per-run proxy counters recorded four answered requests, one chat completion, zero upstream failures, and zero cancellations. The sanitized machine-readable report is [doctor-deep.json](doctor-deep.json) (SHA-256 `bfc4d48c5b6d58d330a0922441f75d1970528023c8071a10619028071a2e83c8`).

The report says `context default via catalog`. This smoke does not establish the P-plain context-source criterion or the full P-plain T2/T4, llama.cpp, vLLM, or Ollama profile matrices in [ACCEPTANCE §4.2](../../../v1.0.0/ACCEPTANCE.md#42-standalone-matrix). Those remain open.

## Failure and correlation limits

- The first direct installed-RC doctor probe at `2026-12-02T08:25:37.180Z` timed out after 4.008 seconds at `endpoint.reachable`. A direct retry at `08:28:09.783Z` passed endpoint reachability, authentication, and model availability in 274 ms; inference was not requested in that retry.
- Two early proxy setup attempts were invalid: the child process inherited the gateway endpoint/credential instead of the local proxy settings, so the gateway returned HTTP 401 before any inference call. They are setup failures, not product results. The corrected run used a filtered child environment and verified the child HOME contained only the proxy URL and dummy key.
- After the paired stream, deep proxy check, and a final deep-proxy recheck, gateway metrics showed 493 successful and 4 client-error chat requests, zero chat requests in flight, and slow-consumer disconnect counters of 8 for `ms-s1-hip-qwen38-27b`, 7 for `b0-live-llama-deep-worker2`, and 5 for `b0-live-llama-worker1`. These are lifetime aggregate counters. The gateway has no request-level access log, so the metrics cannot be tied to individual request IDs. The plain proxy's per-run counters are the request-level evidence for its single smoke.

## Disposition

This closes the previously failing installed-RC reachability/inference smoke for the configured local gateway at the measured time. It does **not** close `ACC-PRV-STANDALONE`, T2/T3, exact-RC G6, independent acceptance, or release readiness. The held-out corpus/custody and the remaining qualification rows must be reconciled separately; no overall release pass is claimed.
