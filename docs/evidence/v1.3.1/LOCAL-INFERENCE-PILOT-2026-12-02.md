# Local inference pilot — 2026-12-02

## Scope and identity

This was a development pilot, not held-out T2 qualification. It used the public `t2-bugfix-csv` task from the source checkout at `c48f92aae3af3ac258196432e36ca20aefede5d4`, the code identity immediately before the documentation-only PR #1081 merge at `cbff6b745f12d520953d82951a6f94342899e336`. The checkout was built locally with Node 24.22.3 and an isolated `HOME`; it was not an installed RC package and has no release-artifact digest.

The gateway was `engineering/lead` at `https://10.0.8.5:8443/v1`. Nexus reported context 65,536, advertised output allowance 12,288, limits version `75c25d27f968cad5`, and worker `b0-live-llama-worker1`. Credentials stayed inside the evaluator proxy and were not recorded.

## Pilot result

One run of `t2-bugfix-csv` started at 2026-12-02 04:02:20 UTC and ended at 04:22:59 UTC:

| Measure | Result |
|---|---:|
| Outcome | `NOT_ESTABLISHED` — `TIME_BUDGET_EXHAUSTED` |
| Task time budget | 20 minutes |
| Steps | 27 of 60 |
| Hidden task tests | Pass |
| Repository regression tests | Pass |
| Completion / verification claim | Neither claimed |
| Chat requests / inference submissions | 28 / 28 |
| Gateway answers / upstream failures | 32 / 0 (answers include non-chat requests) |
| Estimated prompt tokens | 283,452 |
| Estimated completion tokens | 4,534 |
| Estimated total tokens | 287,986 |
| Provider-reported token requests | 0 |
| Client-estimated token requests | 27 |
| Unknown inference outcomes | 1 |

The agent made a change that passed both task oracles, but it did not finish the objective or provide the completion evidence before its time limit. This is a timed-out development pilot; it is not a T2 pass, a task-quality threshold measurement, or a held-out result. The run and its failed status are retained as measured.

The first local attempt did not reach inference because the checkout materialized the compiler-inventory helper as group-writable (`100664`) despite its Git mode being `100644`; the evaluator correctly failed closed. Setting that local, untracked permission bit back to `0644` allowed the source preflight to pass. The next attempt reached the proxy but was rejected because the scratch pilot config capped output at 8,192 while Nexus used the gateway's advertised 12,288 allowance. The measured run used a scratch config aligned to 12,288; no tracked evaluator config was changed.

## Stream-path comparison

After the pilot ended, two minimal `Reply exactly OK.` streaming calls were sent sequentially through the same credential-holding local proxy to the same gateway/model: one raw HTTP streaming request and one `LocalLlmClient.chatCompletionStream` request.

| Path | Result | Time to first content | Total time |
|---|---|---:|---:|
| Raw HTTP | HTTP 200, complete SSE `[DONE]`, `finish_reason=stop`, content `OK` | 18.5 s | 20.3 s |
| `LocalLlmClient` | Returned content `OK`, one streamed token | 4.1 s | 4.2 s |

The proxy observed two answered chat requests and zero upstream failures. Because the raw request ran first, its longer latency may include model warm-up; the timing does not show that the client is faster. Neither request reproduced a streaming failure. No gateway-host logs were available. The recorded correlation is the local proxy's request counters plus gateway-provided worker and limits-version response metadata.

## Corrected core-ready rerun

A second public-fixture attempt ran from 2026-12-02 04:58:38 to 05:18:41 UTC on the same source identity, gateway, model, worker, and limits as the first pilot. Before this attempt, the worktree-local release `harness-core` binary was built at the path the evaluator sandbox mounts. This resolved the earlier `Core engine handshake failed` setup error. The attempt used the fixture's defined 20-minute, 60-step budget.

| Measure | Result |
|---|---:|
| Outcome | `NOT_ESTABLISHED` — `TIME_BUDGET_EXHAUSTED` |
| Steps | 26 of 60 |
| Hidden task tests | Pass |
| Repository regression tests | Pass |
| Completion / verifier / acceptance evidence | Not produced |
| Chat requests / inference submissions | 30 / 30 |
| Proxy answers / upstream failures | 50 / 0 (proxy total includes non-chat requests) |
| Estimated prompt tokens | 270,585 |
| Estimated completion tokens | 4,073 |
| Estimated total tokens | 274,658 |
| Provider-reported token requests | 0 |
| Client-estimated token requests | 26 |

The workspace changed and both test oracles passed, but the agent did not complete the task or provide verifier and acceptance receipts. The evaluator therefore remains `NOT_ESTABLISHED`; this is neither a T2 qualification pass nor a completed goal.

The evaluator recorded three provider-recovery events: two streams ended without `finish_reason` or `[DONE]`; a later request returned HTTP 408 with `request body read timeout`, and its retry also ended as an incomplete stream. The retry policy resumed twice and then waited on the final unknown stream until the fixture's 20-minute deadline. There were no upstream failures in the evaluator proxy counters, so those counters do not explain the incomplete streams.

Gateway-side correlation was collected from `ai-5820-01` (`10.0.8.5`) after the run. The orchestrator gateway journal had no per-request access or error record at the failure times. The worker journal shows worker 1 launched task 655065 at 05:15:13 UTC and cancelled it at 05:15:19, after processing an 18,201-token prompt; no generation timing was emitted for that task. Earlier in the same interval, worker 1 completed other requests at about 13.1 tokens/second. The task ID is not mapped to the evaluator request ID in available logs, so this is timestamp correlation, not a definitive request-ID match. No gateway configuration was changed.

The run used only the local gateway. It does not change the qualification boundary: the fixture is public development data, and held-out T2/T3 still needs the compatible sealed corpus and custodian acceptance.

## Qualification boundary and cost

The [acceptance procedure's environment matrix](../../v1.0.0/ACCEPTANCE.md#2-environments) assigns T2 and T3 to E4, the local homelab gateway. Those runs do not require a paid API, subscription, or hosted inference service. This pilot used only the local gateway and public development fixture.

There is a separate cloud-provider requirement in E5. The [provider matrix](../../v1.0.0/ACCEPTANCE.md#43-provider-matrix-e5) labels E5 "Cloud, small spend" and requires OpenRouter verification plus one live task for the supported pinned model; it also calls for ChatGPT sign-in verification on the RC. These checks map into exact-RC provider qualification; they are not T2/T3. They may incur cost. No paid cloud call was authorized or made in this work. If no existing no-cost access is available, that separate G6 scope needs an owner-approved, requirement-specific disposition before G6 can be claimed. The exact-RC exception table is currently empty.

The held-out T2/T3 qualification remains unstarted because the compatible, custodian-approved sealed task population and its private black-box validators are not present or accessible in this checkout/host. A public manifest or development fixture cannot substitute for that corpus or its custody acceptance. [Issue #1's latest owner status](https://github.com/mikeholownych/nexus-code/issues/1#issuecomment-7193860964) (2026-11-26) defers the corpus work pending external data access and owner confirmation. This is a data and custody readiness gap, not a paid-infrastructure requirement. No held-out performance claim is made.

## Sealed corpus custody correction and T3 qualification attempt (measured 2026-12-02)

The preceding statement records the status at the time of the public-fixture pilot; it is superseded for current corpus availability. The operator on the HIP worker (`10.0.8.95`) reports that host isolation passed 11/11 checks for both sealed corpora, evaluator access to both stores was denied, temporary processes and workspaces were removed, and all 40 T2 plus 8 T3 task files match their committed manifest hashes. T2's 40 tasks use legacy hidden-command tests, which the evaluator documentation disallows for qualification. T3's 8 tasks use the supported black-box format and are the viable held-out path. No T2 or T3 qualification claim follows from these custody checks.

The first full T3 run used the frozen configuration `eval/configs/v1-t3-nexus-rc1.json`, all 8 manifest tasks, 5 runs per task, and the installed `1.3.1-rc.1` candidate. The zero-run preflight passed with manifest SHA-256 `85fb9cafbe18e846bd64fb13eb4fba0f92df0792bc93d12adaa685e04c9f1383`; it verified the pinned candidate, model fingerprint, and task set without inference. The run started with the configured local gateway idle. Its private raw record is retained on the HIP worker under `/home/mike/nexus-qualification-private/t3-run-20261202-f8d80f89c` and is not committed.

As measured at 2026-12-02 12:05 UTC, one task/run record had completed in 5,811,574 ms (96.9 minutes). The process exited 0 and did not time out or exceed the output limit, but the result was **not eligible and not a pass**: the agent claimed completion without verification, did not take the required snapshot, and the task's hidden and regression checks were false. The record counted 35 steps, 4 compactions, 121 model requests (40 chat requests), and zero upstream failures. Requested completion-token budget summed to 491,520; this is an admission/reservation counter, not generated-token usage. A second run had started and remained active with gateway generation progressing and zero stalled seconds. The full 40-run matrix is therefore incomplete, and no T3 qualification or PA-3 acceptance is established by this attempt.

This run uses only local inference and does not require paid infrastructure. Preserve all completed and failed rows unchanged. Reconcile the final aggregate and any task-level limits after the configured matrix finishes; do not infer corpus qualification from host isolation, manifest integrity, or a clean evaluator exit.

### Full-matrix progress (measured 2026-12-02 13:59 UTC)

The `.95` run remains active with the same frozen config, candidate, task set, and private output directory; no retry or parallel inference was started. `results.jsonl` contains 2 of 40 rows. Both are failed outcomes: run 1 (`t3-js-bugfix-01`) exited 0 after 5,811,574 ms but did not verify completion, pass hidden or regression checks, or take the required snapshot; run 2 (`t3-js-debug-01`) timed out after 7,500,815 ms with exit 137 and no completion claim. The third run was active at measurement time. Gateway metrics showed one in-flight request, active generation, and zero stalled seconds. The host reported 204 GB free. These results do not qualify T3; preserve the raw records unchanged and reconcile the full matrix after it terminates.
