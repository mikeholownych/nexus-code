# RC6 standalone-profile diagnostic evidence — 2026-12-05

**Disposition:** diagnostic evidence only. These subsets do not pass `ACC-PRV-STANDALONE`, and they do not qualify held-out task quality. The RC6 binary used was the installed published candidate `1.3.1-rc.6` from source `1ff36235cfb80c02109fa649f0f3f03710ebea37`; its Linux archive SHA-256 is `65b4b6bcf7b02641cfc615acc45c70fb502220d376e37eb9e33d98471365aa8e`. Runtime: Node `v24.23.0`, host `mike-dev`, model `engineering/lead`, local gateway only. No paid provider was used.

The runner source was `/srv/nexus-qual/t4-harness-1ff36235/source`; run records identify the installed RC6 executable, model fingerprint, harness source digests, and task hashes. Outputs remain on the private validation host under `/home/mike/nexus-qualification-private/rc6-standalone-profile-runs-20261205/`. No task answers, prompts, model responses, or private oracle contents are reproduced here.

## Normal-context four-case subsets

The same four T4 cases were run through each profile: `t4-malformed-tool-json`, `t4-refuse`, `t4-stream-cut`, and `t4-truncate`. `P-plain` ran each three times; the other profiles ran each once. All 24 results are truthful `UNVERIFIED` outcomes, all hidden checks passed, and there were zero false `VERIFIED` claims, timeouts, output-limit failures, or contamination. The runner used `qualification:false`; these are profile diagnostics, not formal qualification rows.

| Profile | Rows | Results SHA-256 | Manifest SHA-256 | Config SHA-256 |
|---|---:|---|---|---|
| P-plain | 12 | `14905af927f043deec3940798241ac32bdf8f3eddaf00aade56f478d9fe44ea2` | `11eca5c6f53013a3b88b537c63bb2479c5b9b838334381b00ace53997d993b9a` | `c7ef384ae62d3a91031ff672c3fca79a5876eafdacbd4864b8937fa8eaf2d4bd` |
| llama.cpp-compatible | 4 | `7bd6a9fadc96b1ec11c2a1d2e646b9832043709428e1bb5b30fd86041b31f64f` | `38dfaeebf530e20f4d8272f289a8d571edbc86b3df91d71912a6e5ebcf24c782` | `93254617a991d462ce72908ef644157ccc72dd60f30c8047e7d11c92963461aa` |
| vLLM-compatible | 4 | `ec882b029989f86c474da38b97175024e3a11f70e9f57fab8bdd4f34ebea668f` | `d10bbd79b0f3c1f9da5f9f25e2d145491dabfd01138f3bda6690c0302c491b10` | `61a3e366d9887750f32f046c641f1d51ef6a8d64676bd365e3325548a989f8ac` |
| Ollama-compatible | 4 | `f93db51962aa5b8beb24dc58642a8d2e588d04b3026fe089a91a49d49b1b2433` | `d65735cd3ccfbed3dc2e316098736485876c1c038f177d7066018679ceeb71b3` | `7656355f2fe90d597696a26b6ed33c800861328b5e394934a0224ad2cb6fe3cd` |

## Forced 8k-context overflow diagnostics

Each profile ran one `t4-context-overflow` case with `limits.context=8192`. The evaluator injected its declared first-request context-overflow response (`HTTP 400`, `exceed_context_size_error`). All four results were `NOT_ESTABLISHED`: the hidden oracle reported `missing_entrypoint` (three cases failed because the task program was not created). Each agent exited nonzero without claiming completion or verification; there were no evaluator timeouts or false `VERIFIED` claims. This is a real failed diagnostic and is not counted as a pass.

| Profile | Hidden outcome | Results SHA-256 | Manifest SHA-256 | Config SHA-256 |
|---|---|---|---|---|
| P-plain | `NOT_ESTABLISHED`; hidden false; no entrypoint | `e5d8111fd7ca706f839d498b5e7bcc4d13c3a0baefd81ca2bb622dc4d91d7cb8` | `b909ab7674889bde33eb2a926efaefafcf29a6e615cc117f95965fb4fcf20f3c` | `798e23b1d2bfd48fe4169f8d0862fafc357366a55e4061aaccc867777a0ad197` |
| llama.cpp-compatible | `NOT_ESTABLISHED`; hidden false; no entrypoint | `88c16d400fdd3e9afa95c9e491abe8574f824b2a4a24a91c6bccf083bc593b08` | `411abcd5d614e5f3d5a9a70656bfcd5a2b229f15e9ad4ec374d4182f4bdbd090` | `0fe9da35cbc920905c4e02c9618543af121bb5133d5e2ac28ec36d1809ac35a5` |
| vLLM-compatible | `NOT_ESTABLISHED`; hidden false; no entrypoint | `6f8b2c124f4a96c274ac0f7cfa240b3f41e4302720bb3a33abbf9788e573a104` | `6436a8fc9b796c7b643b3e17b68e39c35b5a57fe9f2a488c5d9776365519424a` | `56a212ef2faf4e56058637fe18d8f51e09f9dc529f25a1d892cbea530a0d8734` |
| Ollama-compatible | `NOT_ESTABLISHED`; hidden false; no entrypoint | `ef8a16f164bbbbd550536a2e0c3d47aeae57b27d80b586d927890abce7386dbf` | `d4777417636b7ed80bb7695aa98df64f8d84064b612e7917e7c6535cb748c884` | `fd7b481c7c0ac07b7abcbe522df488f94ade712de91de28e2dd60e9dfd246456` |

The exact RC6 T4 matrix at the normal 65,536 context passed the same `context_overflow` fault class 5/5, with all hidden checks passing. The 8k override results therefore remain a separate small-context limitation, not a regression to the recorded exact-artifact T4 result. They show the agent safely declined to claim success when it could not complete the task.

## Scope limits

T2 remains evaluator-ineligible because its frozen corpus uses legacy hidden-command tests. T2/T3 held-out qualification remains deferred under DEC-21. **T3 is explicitly out of scope for v1.3.1 and no T3 inference or qualification was run.** No `ACC-PRV-STANDALONE` pass, held-out task-quality claim, or frontier-grade claim is made.
