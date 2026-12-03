# Exact RC5 T3 stream observations and transport comparison

Measured 2026-12-03 on exact release head `0c7dc112b4585e4a203778a4aeceb517f65a634d` (PRs #1113 and #1114 merged).

## Candidate identity and environment

- Release workflow run: [47150855034](https://github.com/mikeholownych/nexus-code/actions/runs/47150855034); CodeQL [47150854945](https://github.com/mikeholownych/nexus-code/actions/runs/47150854945), both passed on the exact head.
- RC5 artifact SHA-256: `c43f50cec6f7ebbc60049b8837f9672c0ccd7e97151aa779ec9435614c9d5b2f`. Compatibility metadata binds it to the source commit above, and the extracted package passed its `MANIFEST.sha256` check when staged on the qualification host.
- Frozen T3 manifest SHA-256: `85fb9cafbe18e846bd64fb13eb4fba0f92df0792bc93d12adaa685e04c9f1383`. Custody report SHA-256: `1c25a1954a5b8bd6a5f9ab5080361e72eff64f104c2082f0cdc3de39ce7bf5fc`.
- Qualification host: `10.0.8.95`, Ubuntu 24.04.5 x86-64, Node 24.23.0. This host runs the HIP worker. The gateway and `b0-live-llama-worker1` / `b0-live-llama-deep-worker2` run on `10.0.8.5`.
- The private frozen T3 config SHA-256 was `fc799b8edd0142a8d5a48111cb7e97d7a86d66f5b158b7fff47555139b2a1c40`. It used `engineering/lead`, frozen limits/custody references, and the exact RC5 package digest above. No credential value is included here.

## Exact-RC5 T3 attempts

Two setup attempts stopped before task execution or inference. Attempt 1 was rejected because its output directory already existed. Attempt 2 was rejected because `/tmp` is forbidden as a qualification runtime root. Both setup records remain private and are not evaluator results.

Two exact-RC5 evaluator attempts then started from an idle gateway and used fresh output directories.

- Attempt 3 reached the gateway but produced zero result rows. Its TLS socket stopped receiving bytes for more than five minutes while aggregate telemetry showed one active chat request on worker1. The evaluator process group and parent were stopped by their recorded PIDs. No task row or response body was read.
- After the bounded transport comparison below, attempt 4 started from a separately measured idle gateway. It also produced zero result rows. Its `.95`→`.5:8443` socket received no bytes for more than five minutes while worker1 remained active. During this run, worker1's aggregate `streaming_slow_consumer_disconnects_total` changed from 22 to 23. The counter has no request ID, so that increment cannot be tied to a specific task. After the evaluator process group and parent were stopped, gateway work remained active briefly and returned to zero in-flight chat, scheduler, and worker work about 30 seconds later.
- Both attempts are incomplete. Neither produced a task result, pass/fail score, or qualification evidence. Their outputs remain private under `/home/mike/nexus-qualification-private/t3-run-20261203-rc5-0c7dc/`.

## Paired direct and `LocalLlmClient` stream comparison

With the gateway measured idle, a bounded diagnostic used endpoint `https://10.0.8.5:8443/v1`, model `engineering/lead`, and a short prompt. It captured the `LocalLlmClient` request body in memory and replayed that same body directly with the same authorization/routing headers; only `X-Request-ID` differed. The 173-byte body SHA-256 was `36eddad3fcac8952b60cfce52b02c76c305a46031b449b829b14627e9e6264ee`. Prompt and response contents were not retained.

### Pair 1

- `LocalLlmClient` request ID `18caa8f7-4575-4ca8-a4f0-d6d24198faf1` returned `network_error` after 10.4 seconds. Immediate before/after gateway samples showed no accepted chat-request or worker-token counter change.
- Direct replay request ID `79a46a1a-a7b2-451e-8690-4f58d3290767` returned HTTP 200 `text/event-stream`, 29 chunks / 6,012 bytes, finish reason `stop`, and `[DONE]` in 3.97 seconds. Worker1 generation tokens increased by 30; its slow-consumer counter remained 22.

### Pair 2

- `LocalLlmClient` request ID `93cba574-4c43-4ce7-b0b7-661a80f63c34` completed in 1.97 seconds; its callback ran once and the returned answer length was two characters.
- Direct replay request ID `3bd43f13-4ba6-46ef-adb2-1781fc53c9dd` returned HTTP 200 `text/event-stream`, 29 chunks / 6,013 bytes, finish reason `stop`, and `[DONE]` in 1.93 seconds.
- An immediate metrics scrape lagged and showed pre-pair counters. A later scrape showed the pair-level change: accepted chat requests 1,146→1,148 and worker1 generation tokens 1,030,580→1,030,640. The slow-consumer counter stayed 22.

Gateway and worker1 journals contained none of these four request IDs and had no request-level access entries for the diagnostic window. Aggregate counter changes are consistent with the successful replays but cannot provide per-request correlation. The comparison shows one intermittent pre-gateway `LocalLlmClient` transport error and successful direct/client streams on retry; it does not identify the cause of the long T3 stream stall.

## Synthetic long-context comparison

After the short-prompt comparison, a separate bounded probe used only synthetic repeated text, never held-out task content. Two initial setup attempts did not reach the gateway because the isolated Node process lacked the correct CA path; gateway counters were unchanged. Those are invalid setup observations.

An oversized synthetic request (453,156-byte captured body, SHA-256 `a996935280c6a9dbf08c45ffe2a0926c43afa7c30fa2a5cccda5a2e88767f5a0`) returned HTTP 400 through both `LocalLlmClient` and direct replay before worker activity. It was not an inference result.

With the gateway idle and the configured local CA, the paired request used a 75,656-byte captured body (SHA-256 `4a42c6a18c5053df72f261732ac781195fb5affca4900c8fb08110e42dc1065a`). Prompt and response contents were not retained.

- `LocalLlmClient` request ID `44ab1eee-a78e-43d5-87f2-22a64b87e44b` received response headers after 421 ms and returned `output_truncated` after 23.981 seconds.
- Direct replay request ID `a4c679f2-2449-42dc-92c6-2b8df9bd7dff` returned HTTP 200 SSE in 2.669 seconds: 36 chunks, 7,550 bytes, `[DONE]`, finish reason `length`, and zero text-content characters.
- The immediate metric snapshot lagged. A later read showed chat 2xx counters rising 1,156→1,158, no active chat/scheduler/worker work, and no slow-consumer counter increase. Aggregate metrics cannot associate the pair to individual requests; gateway logs did not provide request-level correlation.

This synthetic stream did not reproduce the long T3 stall. `output_truncated` is a client result for this synthetic response, not evidence of a held-out task outcome or a diagnosis of the zero-byte T3 runs. No response text or task content was retained.


## Disposition

- Exact-RC5 T3 remains unqualified. The two zero-row attempts are incomplete observations, not task failures.
- Neither the short-prompt nor synthetic long-context pairs qualify T3 or explain the long-run stall. No task content, result rows, model response text, or credential value is recorded here.
- No production code changed during this investigation. The local gateway is currently idle. Private run config and outputs remain outside the repository.
