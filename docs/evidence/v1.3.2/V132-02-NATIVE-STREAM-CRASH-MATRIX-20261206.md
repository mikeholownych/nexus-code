# V132-02 Native Streaming Process-Crash Matrix

## Scope and revision

- Source base: `c93215bf5274cda7150978b2d77013b85415f70e` (`release/v1.3.2`).
- Test: `cli/test/inference_transport.test.ts`, test `a process crash after a complete native stream before durable settlement recovers as unknown without replay across adapters` (around lines 2053–2241 on this change).
- This is deterministic loopback-fixture evidence. It does not use the local inference gateway or a live provider.

## Hypothesis

If a Nexus process consumes a complete native provider stream and dies before persisting response settlement, recovery must keep the provider attempt as an unknown outcome, block for reconciliation, and avoid both a repeated unit execution and a duplicate request.

## Setup and reproduction

Run from `cli/` in a checkout with dependencies installed. Each test uses disposable operation state and an isolated HOME. Build first because a fresh checkout does not contain the generated CLI runtime used by launcher tests in this file.

```sh
test_home=$(mktemp -d)
HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" nvm exec 22.22.2 npm run build

test_home=$(mktemp -d)
HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" nvm exec 22.22.2 node --import tsx --test test/inference_transport.test.ts

test_home=$(mktemp -d)
HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" nvm exec 24.21.0 node --import tsx --test test/inference_transport.test.ts
```

## Result

- Build: passed on Node 22.22.2.
- Full `inference_transport.test.ts`: 44/44 passed on Node 22.22.2.
- Full `inference_transport.test.ts`: 44/44 passed on Node 24.21.0.
- The test starts a real child Node process for each of OpenAI Responses, Anthropic Messages, Gemini GenerateContent, and Bedrock Converse. A local HTTP fixture returns a complete protocol-native stream (SSE for the first three and AWS EventStream frames for Bedrock). The test waits until the stream has been consumed and the child reaches an injected pre-settlement persistence barrier, then sends SIGKILL.
- After restart through a fresh driver, every case records one unknown provider outcome, clears the pending reservation as unknown, blocks for reconciliation, and performs no new provider request or unit execution.
- Bedrock signing uses test-only credentials; no cloud request is made.
- `git diff --check`: passed after the test and documentation changes.

## Interpretation and limitations

This demonstrates process-death recovery at this specific same-host boundary for these four native streaming adapters, against deterministic local protocol fixtures. It does not demonstrate host or power loss, durable media guarantees, local-gateway behavior, provider-side cancellation, live-provider compatibility, or crashes at other persistence boundaries. The full test file's launcher cases initially failed in a fresh checkout before `cli/dist` was built; after the required build, both final full-file runs passed.

## Reference coding

XERJ search was used to locate the existing provider-wire tests; the top results were generic and did not provide a directly reusable crash harness. The implementation follows Nexus's existing `OperationStore`, `driveOperation`, local provider fixture, and native adapter test seams. Existing `provider_wire_matrix.test.ts` and protocol implementations were checked for native stream request shapes, including Gemini's `:streamGenerateContent?alt=sse` URL and Bedrock's `/converse-stream` EventStream. No peer-project implementation was copied. The required XERJ field report was submitted; the service accepted it with HTTP 200.
