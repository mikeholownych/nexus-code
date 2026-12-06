# V132-02 native malformed-response settlement evidence — 2026-12-06

## Result

PASS for malformed non-streaming HTTP 200 JSON responses whose unknown-outcome settlement write fails across the four native protocols currently covered by Nexus tests: OpenAI Responses, Anthropic Messages, Gemini GenerateContent, and Bedrock Converse.

For each adapter, a disposable loopback endpoint returns invalid JSON. The test injects a one-shot failure when `OperationRunner` tries to persist the unknown outcome. It asserts that the primary received exactly one request, the fallback received none, the operation remains paused with one charged request pending and no saved unknown yet, and recovery records one unknown before preparation or execution. Recovery sends no second provider request. The same test verifies each protocol's native request path and durable admission boundary.

This is deterministic fault-injection evidence, not live-provider qualification. It covers only non-streaming malformed HTTP 200 responses and the four adapters listed above. It does not cover malformed stream settlement-save failures, host or power loss, other provider implementations, or live-provider behavior. No production implementation changed in this slice.

## Reproduction

Base commit: `65f12c954730b1002f5abdd5dc9897c272f0f984` (`release/v1.3.2` after PR #1179).

From `cli/`, after `npm ci`:

```sh
TEST_HOME=$(mktemp -d)
HOME="$TEST_HOME" XDG_CONFIG_HOME="$TEST_HOME/.config" \
  node --import tsx --test \
  --test-name-pattern='native malformed-response settlement stays pending' \
  test/inference_transport.test.ts

BUILD_HOME=$(mktemp -d)
HOME="$BUILD_HOME" XDG_CONFIG_HOME="$BUILD_HOME/.config" npm run build

FULL_TEST_HOME=$(mktemp -d)
HOME="$FULL_TEST_HOME" XDG_CONFIG_HOME="$FULL_TEST_HOME/.config" \
  node --import tsx --test test/inference_transport.test.ts
```

Observed on Node `v24.11.1`: the focused aggregate adapter test passed (1 test, 1 pass, 0 failures); `npm run build` exited 0; after building `cli/dist` for the existing launcher tests, the complete affected file passed (43 tests, 43 passes, 0 failures); `git diff --check` exited 0. The first full-file attempt before the required build failed because this fresh worktree did not yet have `cli/dist`; it was rerun after the build and passed. No live provider or gateway was used.

## Reference coding

XERJ found the native request seam at `cli/src/client.ts:2157` and existing native settlement-recovery fixtures in `cli/test/inference_transport.test.ts`. No relevant peer-project pattern or peer code was identified. The regression extends Nexus's existing native malformed-body and recovery fixtures. A sanitized XERJ field report was submitted.
