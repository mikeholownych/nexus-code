# RC5 standalone metadata checks — 2026-12-03

Measured on `mike-dev` (`10.0.8.95`), Ubuntu 24.04.5 x86-64, Node 24.23.0, using the installed `1.3.1-rc.5` package. Package SHA-256: `c43f50cec6f7ebbc60049b8837f9672c0ccd7e97151aa779ec9435614c9d5b2f`; package metadata binds it to source `0c7dc112b4585e4a203778a4aeceb517f65a634d`.

## Procedure

For each profile (`plain`, `llamacpp`, `vllm`, `ollama`), ran the installed CLI's `nexus doctor --json --read-only --timeout 10000` through `eval/standalone/plain_proxy.mjs` with the real local gateway upstream and the verified gateway CA. The gateway token was read by the proxy from a mode-0600 token file. Each throwaway Nexus HOME contained only the loopback proxy endpoint, `engineering/lead`, and `LOCAL_LLM_API_KEY=local`; no gateway credential was placed in that HOME. The proxy strips gateway extensions before requests reach Nexus.

The doctor command was not run with `--deep`, so it did not request a chat completion. Gateway metrics immediately before and after showed zero worker requests in flight, zero engine requests waiting, and zero scheduler work.

## Measurements

| Profile | Doctor exit | Summary | `endpoint.configured` | `model.available` evidence |
|---|---:|---|---|---|
| `plain` | 1 (warnings only) | 20 pass, 2 warn, 0 fail, 15 skip | PASS; loopback endpoint | PASS; 7 models listed; `context default via catalog` |
| `llamacpp` | 1 (warnings only) | 20 pass, 2 warn, 0 fail, 15 skip | PASS; loopback endpoint | PASS; 7 models listed; `context 65536 via llamacpp` |
| `vllm` | 1 (warnings only) | 20 pass, 2 warn, 0 fail, 15 skip | PASS; loopback endpoint | PASS; 7 models listed; `context 65536 via vllm` |
| `ollama` | 1 (warnings only) | 20 pass, 2 warn, 0 fail, 15 skip | PASS; loopback endpoint | PASS; 7 models listed; `context 65536 via ollama` |

The `model.available` finding passed in every profile. The CLI used a loopback endpoint, while the separate proxy owned the gateway credential. This confirms metadata discovery and the credential boundary for these four profiles on the exact RC5 package.

## Limits

This is partial standalone evidence. It does not cover T2 tasks, context-overflow retry tasks, or T4 runs through each profile. The P-plain output says `context default via catalog`; because it does not explicitly report `client_default` or an operator override, this record does not mark that context-source criterion complete. The profile outputs identify the server kind and the reported limit, but this doctor run does not prove each profile's task execution or overflow behavior. No paid provider was used and no T3 inference was run.

