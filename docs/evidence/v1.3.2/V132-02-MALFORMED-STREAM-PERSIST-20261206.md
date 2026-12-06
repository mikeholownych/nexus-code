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
- PR head: `3ae7845977ea200a286cfd90b0089263aedbbeb5`; PR merge preview: `d6f9fee8be0a515e1d94ac18ef65ca0cdfada67d`.
- CI run [47709306051](https://github.com/mikeholownych/nexus-code/actions/runs/47709306051) and CodeQL run [47709306033](https://github.com/mikeholownych/nexus-code/actions/runs/47709306033) completed successfully for the PR head. Required `test-gates (22)`, `test-gates (24)`, `test-matrix (22)`, `test-matrix (24)`, and `linux-x86_64` checks passed; all eight CLI shards passed.
- The five named malformed-stream recovery cases passed in CLI shard `(22,3)` and shard `(24,3)`; each shard reported `fail 0`. This is CI execution evidence for both supported Node versions, not a local run.
- CodeQL completed successfully for the PR head.
- Local focused test remains not run because the separate 20-file CLI test process was active on the shared host (PID 868024; parent shell PID 867381) during this slice. The process was not interrupted.
- `git diff --check` passed on the committed PR content before CI. No production implementation changed.

## Related failed-shard reconciliation

The user-reported earlier Node 22 shard failure is run [47677568166](https://github.com/mikeholownych/nexus-code/actions/runs/47677568166), on release head `239d7220dc9ab339e05a1833d26244d8a21d17b8`. Its only failing CLI test was `cli/test/operation_git.test.ts:539`, “a blocked unit keeps its worktree, and resolving the conflict runs it there and completes”. The assertion observed `BLOCKED` instead of `COMPLETE` because the candidate worktree did not become clean after snapshotting. That defect was fixed by PR #1177 (`649fc4b271b11a5a4b2a582d141f22160d42c3f9`), merged as `5ccdbc22eaefc2c882c875b2e28fdbb47b926adc`. The fix is included in the current `release/v1.3.2` head `2e5e69f3edd08af71cb0acea7e89375ab908d894`; its post-merge CI run [47706779692](https://github.com/mikeholownych/nexus-code/actions/runs/47706779692) and CodeQL run [47706779618](https://github.com/mikeholownych/nexus-code/actions/runs/47706779618) both passed. This reconciles the reported failure; it is separate from the malformed-stream persistence regression in this evidence record.

The malformed-stream CI results demonstrate deterministic loopback behavior only. They do not establish host/power-loss durability, live-provider behavior, or every persistence boundary.

## Reference coding

XERJ search of the existing Nexus test index returned passages unrelated to malformed-stream persistence recovery. No peer-project code or design was adopted; the regression extends Nexus's existing `OperationRunner`, `OperationStore`, and provider-wire fixtures. The required sanitized XERJ field report was submitted.
