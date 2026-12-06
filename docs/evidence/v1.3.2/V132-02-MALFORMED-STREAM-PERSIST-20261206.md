# V132-02 malformed-stream settlement persistence evidence — 2026-12-06

## Scope

This slice adds a regression for the remaining malformed-stream settlement-save boundary. Across OpenAI Chat, OpenAI Responses, Anthropic Messages, Gemini GenerateContent, and Bedrock Converse, the loopback provider sends partial output followed by a malformed event. The operation's first attempt to persist the resulting unknown outcome is forced to fail.

The test requires the operation to pause with the admitted request still charged and pending, without recording an unknown outcome whose save failed. Fresh operation recovery must durably record one unknown outcome before unit preparation or execution, preserve the charge, and make no second provider request. The test does not claim host or power-loss durability, live-provider behavior, or coverage of unrelated side-effect adapters.

## Baseline and implementation state

- Base: `2e5e69f3edd08af71cb0acea7e89375ab908d894` (`release/v1.3.2`, after PR #1182).
- Changed production files: none.
- Added test: `provider stream cancellation conformance` → `<protocol>: malformed stream settlement-save failure stays pending until recovery` in `cli/test/provider_wire_matrix.test.ts`.
- Local dependency install: `npm ci --prefix cli` exited 0; 32 packages installed and audit reported 0 vulnerabilities.
- Local type/build check: with a fresh temporary HOME, `npm --prefix cli run build` exited 0.
- Local focused test: not run. Another process was still executing a 20-file CLI test command from `/home/mike/nexus-wt/v132-durable-execution/cli` (PID 868024, parent shell PID 867381) after approximately 15 hours. To avoid competing with that active shared-host test process, this slice defers test execution to the isolated GitHub PR runners.
- `git diff --check`: passed before this evidence file was added; rerun before commit.
- PR CI and exact-head test results: pending.

## Reference coding

XERJ search of the existing Nexus test index returned passages unrelated to malformed-stream persistence recovery. No peer-project code or design was adopted; the regression extends Nexus's existing `OperationRunner`, `OperationStore`, and provider-wire fixtures. The required sanitized XERJ field report was submitted.
