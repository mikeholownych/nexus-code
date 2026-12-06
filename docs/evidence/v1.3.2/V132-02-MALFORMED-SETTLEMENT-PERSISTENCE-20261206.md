# V132-02 malformed-response settlement persistence evidence — 2026-12-06

## Result

PASS for one failure combination explicitly listed as outstanding in the V132-02 plan: a non-streaming OpenAI-compatible endpoint returns HTTP 200 with invalid JSON, then Nexus cannot persist the resulting unknown-outcome settlement.

The test runs the real `LocalLlmClient` and `OperationRunner` against a disposable loopback provider, with a one-shot injected failure in the operation persistence callback. It exercises the `InferenceAdmissionPersistenceError` handling after the response body is received. The primary provider receives exactly one request; the fallback receives none. The task does not become complete. The durable operation remains paused with the inference reservation charged and pending, with zero unknowns until recovery. A first recovery records one unknown outcome, clears the pending reservation, and does not prepare or rerun the unit. This confirms the uncertain request is neither silently accepted nor replayed after the failed save.

This is characterization coverage: the current behavior already passed; no production code changed in this slice. It covers only OpenAI-compatible non-streaming invalid JSON with a settlement write failure. It does not close malformed-response persistence failures for streaming or native adapters, host/power loss, or live-provider behavior.

## Reproduction

Base commit: `09e8f40159e047758ea3299864f2fea6f216bb08` (`release/v1.3.2` after V132-07 PR #1178). The test change is limited to extending the existing durable response-settlement failure test in `cli/test/inference_transport.test.ts` with a malformed HTTP 200 response variant and an explicit assertion that the persistence failure was injected.

From `cli/`, after `npm ci`:

```sh
TEST_HOME=$(mktemp -d)
HOME="$TEST_HOME" XDG_CONFIG_HOME="$TEST_HOME/.config" \
  node --import tsx --test \
  --test-name-pattern='failed durable response settlement' \
  test/inference_transport.test.ts

FULL_TEST_HOME=$(mktemp -d)
HOME="$FULL_TEST_HOME" XDG_CONFIG_HOME="$FULL_TEST_HOME/.config" \
  node --import tsx --test test/inference_transport.test.ts

BUILD_HOME=$(mktemp -d)
HOME="$BUILD_HOME" XDG_CONFIG_HOME="$BUILD_HOME/.config" npm run build
```

Observed on Node `v24.11.1`: the focused test passed (1 test, 1 pass, 0 failures), then the complete affected `test/inference_transport.test.ts` file passed (42 tests, 42 passes, 0 failures); `npm run build` exited 0; `git diff --check` exited 0. No live gateway or external provider was used.

## Reference coding

XERJ found the `LocalLlmClient` definition at `cli/src/client.ts:624` and existing fault-injection test patterns in `cli/test/inference_transport.test.ts`. It did not return a relevant peer-project pattern. The test extends Nexus's existing persistence-failure fixture; no external code was adopted. A sanitized XERJ field report was submitted.
