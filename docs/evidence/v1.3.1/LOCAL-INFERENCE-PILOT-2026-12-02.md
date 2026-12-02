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

## Qualification boundary and cost

The [acceptance procedure's environment matrix](../../v1.0.0/ACCEPTANCE.md#2-environments) assigns T2 and T3 to E4, the local homelab gateway. Those runs do not require a paid API, subscription, or hosted inference service. This pilot used only the local gateway and public development fixture.

There is a separate cloud-provider requirement in E5. The [provider matrix](../../v1.0.0/ACCEPTANCE.md#43-provider-matrix-e5) labels E5 "Cloud, small spend" and requires OpenRouter verification plus one live task for the supported pinned model; it also calls for ChatGPT sign-in verification on the RC. These checks map into exact-RC provider qualification; they are not T2/T3. They may incur cost. No paid cloud call was authorized or made in this work. If no existing no-cost access is available, that separate G6 scope needs an owner-approved, requirement-specific disposition before G6 can be claimed. The exact-RC exception table is currently empty.

The held-out T2/T3 qualification remains unstarted because the compatible, custodian-approved sealed task population and its private black-box validators are not present or accessible in this checkout/host. A public manifest or development fixture cannot substitute for that corpus or its custody acceptance. [Issue #1's latest owner status](https://github.com/mikeholownych/nexus-code/issues/1#issuecomment-7193860964) (2026-11-26) defers the corpus work pending external data access and owner confirmation. This is a data and custody readiness gap, not a paid-infrastructure requirement. No held-out performance claim is made.
