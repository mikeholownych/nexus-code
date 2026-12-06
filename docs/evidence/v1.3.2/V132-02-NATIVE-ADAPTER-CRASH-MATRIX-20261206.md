# V132-02 native adapter process-crash matrix — 2026-12-06

## Result

PASS for same-host process death after a complete native non-streaming response has arrived but before its settlement is durably saved, across OpenAI Responses, Anthropic Messages, Gemini GenerateContent, and Bedrock Converse.

Each case uses Nexus's real `LocalLlmClient`, `OperationRunner`, `OperationStore`, and native adapter request construction against a disposable loopback HTTP server. A child process dispatches one request and reaches an injected barrier after consuming the complete response but before saving settlement. The test kills that child with `SIGKILL`, reloads the persisted operation, and resumes it. For all four protocols, recovery preserves the dispatched request as pending until reconciliation, records exactly one unknown outcome, blocks the operation with an operator-visible reason, and does not rerun the unit or send a duplicate provider request.

This is deterministic loopback and same-host process-death evidence. It does not establish host or power-loss durability, streaming protocol crash behavior, real provider behavior, local inference gateway qualification, or request-correlated live gateway evidence. No production implementation code changed in this slice.

## Baseline and source

- Release branch base: `release/v1.3.2` at `857cbbb88a68856f5119030d64523a44e8f42dad`.
- Test implementation: `cli/test/inference_transport.test.ts:1892-2050`.
- Plan entry: `docs/v1.3.2/PLAN.md`, V132-02 durable request settlement and bounded retry.

## Reproduction

From `cli/` with dependencies installed:

```sh
TEST_HOME=$(mktemp -d)
HOME="$TEST_HOME" XDG_CONFIG_HOME="$TEST_HOME/.config" \
  nvm exec 22.22.2 node --import tsx --test test/inference_transport.test.ts

TEST_HOME=$(mktemp -d)
HOME="$TEST_HOME" XDG_CONFIG_HOME="$TEST_HOME/.config" \
  nvm exec 24.21.0 node --import tsx --test test/inference_transport.test.ts

BUILD_HOME=$(mktemp -d)
HOME="$BUILD_HOME" XDG_CONFIG_HOME="$BUILD_HOME/.config" \
  nvm exec 22.22.2 npm run build
```

Observed results:

- Node `v22.22.2`: 43 tests, 43 passed, 0 failed.
- Node `v24.21.0`: 43 tests, 43 passed, 0 failed.
- CLI TypeScript build on Node `v22.22.2`: exit 0.
- `git diff --check`: exit 0.

The test does not contact public endpoints or use live inference credentials. Bedrock signing uses test-only credentials against loopback.

## Reference coding

The required XERJ query was performed before editing. It returned generic test context but did not identify a directly applicable peer implementation for this exact crash boundary; the test was extended from Nexus's existing Anthropic native crash fixture in `cli/test/inference_transport.test.ts`. No peer-project code or design was copied. A sanitized XERJ field report was submitted.
