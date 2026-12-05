# Local-provider finish-error task attempt — 2026-12-05

**Result: NOT_ESTABLISHED.** This was a real local-provider Nexus coding-task attempt. It produced no diff and did not reach verification, review, or acceptance. It is counted as a failed attempt, not a pass.

## Baseline and isolation

- Workspace baseline: `origin/main` at `d3f034f4c013dd0edb5d2e48efb77614a10ba928`.
- Nexus CLI/worker used to drive the task: v1.3.2 worktree commit `aef410be4b240471949cc524c685f24e954065d0`.
- Runtime: Node `v24.11.0`; Rust build used toolchain `1.95.0`.
- Provider/model: configured local gateway at `https://10.0.8.5:8443/v1`, model label `engineering/auto`. No cloud provider was selected.
- Before the task, read-only systemd inspection reported the gateway and worker active on `.5`; on `.6`, the gateway was active and the worker inactive. This is service state only, not proof that inference requests succeed.
- Workspace and Nexus state were in `/var/tmp/nexus-v132-qual.i4ikIF`; the HOME and config directory were isolated. Only the existing operator `config.env` and gateway CA certificate were symlinked into that HOME. TLS verification remained enabled. The checkout was disposable and no live user workspace was touched.

## Task and limits

The exact task supplied to Nexus was:

> Fix the local OpenAI-compatible provider false-success bug: a chat completion with finish_reason=error must surface as a typed provider_error_frame failure, and the durable operation must not become COMPLETE. Apply the same behavior to ordinary non-streaming chat and streamed SSE chat. Add focused durable regression coverage for both paths. Keep changes limited to cli/src/client.ts and cli/test/inference_transport.test.ts. Do not change acceptance criteria, verifier configuration, or unrelated files. The authoritative verifier is supplied separately; do not claim completion unless it passes.

The operator selected the verifier before dispatch:

```sh
cd cli && node --import tsx --test --test-name-pattern="local chat endpoint finish_reason=error" test/inference_transport.test.ts && npm run build
```

The invocation used `nexus run --json --mode auto --yes --sandbox auto` with `--max-steps 8`, `--max-total-steps 14`, `--max-tool-invocations 30`, `--max-turn-minutes 10`, `--max-task-minutes 20`, and `--stagnation-steps 4`. The run used the candidate worktree's supported `cli/bin/nexus.js` launcher against the disposable `origin/main` workspace.

## Observed result

- Durable task: `task-9bc15578`, created `2026-12-05T08:33:49.145Z`, terminal `failed` at `2026-12-05T08:39:38.932Z`; exit code 1; elapsed `352356 ms`.
- Nexus recorded 8 inference requests, all estimated; provider-reported request/usage data was absent. The recorded token count (`197192`) is an estimate, not provider-reported consumption.
- Two requests failed with `UND_ERR_SOCKET: other side closed`, classified `UNKNOWN`; each recovery record shows one bounded unknown replay. Their opaque request IDs were `e0fd95a0-9ef7-499f-96ce-45cabb8053fd` and `5685c455-833f-4067-9f94-84664bd2fe4c`.
- A later request returned HTTP 400 with `invalid_request_error`: `System message must be at the beginning.` Nexus classified it as `REQUEST_REJECTED` / `NOT_EXECUTED` and did not retry it. Request ID: `e5f7e1b6-9180-4437-93ee-a3f78fbbe987`.
- The failure occurred at provider request validation. The available evidence does not prove whether the message ordering originated in Nexus request construction or the gateway's provider adapter.
- A read-only journal search on `.5` for those three request IDs returned zero matching gateway events. The two socket closures therefore remain unassigned to gateway generation, gateway transport, or client consumption.
- The durable conversation journal showed one prior compaction and stored message roles `system, system, user, assistant, tool, assistant, tool`. The pinned objective ledger is also inserted as a transient system instruction when requests are built. The exact HTTP request body was not captured, so the role journal alone does not prove which system message triggered the gateway rejection.
- No candidate identity, workspace diff, verifier receipt, review receipt, or acceptance was produced. The workspace remained clean. The verifier was not run because the task failed before implementation.
- This `nexus run` attempt had finite step, tool, and time limits and persisted request estimates, but did not have an explicit operator-selected provider-submission ceiling. It does not satisfy V132-05's persisted-budget acceptance requirement.

## Reproduction

On the same host, prepare a disposable checkout at the source baseline above, build its Rust worker and CLI, then run the candidate launcher's `nexus run` from an isolated HOME with the existing config and CA symlinked. The task JSON is a schema-version-1 document containing the exact task text above. Use the exact verifier and limits listed in this report. Do not print or copy the contents of `config.env`, the raw model transcript, or credentials into evidence.

The original task document, CLI JSON result, and durable task-state file were retained outside the repository under `/var/tmp/nexus-v132-qual.i4ikIF` for local reproduction. Their SHA-256 digests are:

| Artifact | SHA-256 |
|---|---|
| Task JSON | `02af0ed1188e5c32907d1c104db6b38d02f91b6c609b18bcc691f1b18dae0a66` |
| CLI result JSON | `075b019929f13c56673be017148567b714b974e30a5909fc602fd0610f5afe7a` |
| Durable task state | `240ad963b3c05011637ee2deea98e810fbc39de9c8a61f3096e8ca3a623e3f57` |

## Follow-up diagnosis and deterministic regression

The OpenAI-compatible protocol adapter previously serialized all system messages in their original positions. A red/green role-only HTTP fixture reproduced the incompatible `system, system, user` wire sequence and now verifies that the adapter emits one leading system message followed by the original non-system messages, for both ordinary chat and SSE. This change combines the system contents at the protocol boundary and does not alter Nexus's stored conversation journal.

The project XERJ reference query found OpenCode's OpenAI Chat adapter lowering messages at its protocol boundary (`lowerMessages`); this informed the boundary choice only. No reference code was copied. XERJ feedback was submitted as required by the repository guidance.

Verification after the fix: the focused regression passed; the complete `openai_chat_characterization.test.ts` passed 12/12; and `npm run build` passed. A full `inference_transport.test.ts` run finished 32/34: two assertions failed (the incomplete-body replay-count assertion and the child response-settlement barrier). Each failing test passed when rerun by itself. This suggests an interaction with the full run or host load, but does not prove the cause; the full run remains unclean and is not a pass. Local and OpenRouter finish-error regressions passed. The broad provider wire matrix was also unclean; its Gemini timeout case reproduced on the clean pre-change `aef410be4` baseline, while the OpenAI and Anthropic timeout cases passed when run individually. These results do not qualify the live provider task or establish the cause of its socket closures.

The two unknown transport outcomes remain in the evaluation record and are not relabeled as provider errors. The live task remains `NOT_ESTABLISHED`; run a fresh bounded local-provider task only after the provider request compatibility fix is reviewed and the runtime/gateway path is ready.
