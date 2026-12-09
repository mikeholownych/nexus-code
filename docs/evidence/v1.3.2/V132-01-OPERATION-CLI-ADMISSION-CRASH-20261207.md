# V132-01 Direct Operation Admission Crash Evidence

**Status:** The direct `nexus operation run` admission process-death case is already implemented and passes on both supported Node CI lanes at the inspected release head. A same-host rerun in this audit timed out; that outcome is inconclusive and is not counted as a pass.

**Inspected revision:** `e09b6a2ea21a24b0fa21ea6bc0cdaea534acee94` (`release/v1.3.2`, after PR #1192).

## Existing regression

`cli/test/operation_cli_policy.test.ts:200-335` contains the test `operation policy survives process death after admission and is loaded before an explicit resumed request`.

The test runs the actual CLI against loopback model discovery and chat endpoints. A test-only preload wraps `OperationStore.save()` and sends SIGKILL to the child process immediately after the initial operation save marks it active. It asserts that no inference request occurred and that submission, token, and active-time limits are durably present. It then invokes explicit resume from a fresh process with larger current environment limits. The loopback handler reads the stored operation at first request and verifies that the original limits remain effective. The fixture returns an authentication error, so the test also asserts that the operation does not become complete.

This tests same-host process death after admission, before the first provider request, and explicit user resume. It does not test verifier or deliverable binding, host or power loss, later state transitions, or provider stream recovery.

## CI evidence

The post-merge CI run for the inspected SHA is [run 47793424738](https://github.com/mikeholownych/nexus-code/actions/runs/47793424738), conclusion `success`.

- Node 22, shard 4: [job 146541113862](https://github.com/mikeholownych/nexus-code/actions/runs/47793424738/job/146541113862) reports the named test passed in 2349.876 ms.
- Node 24, shard 4: [job 146541113977](https://github.com/mikeholownych/nexus-code/actions/runs/47793424738/job/146541113977) reports the named test passed in 1403.274 ms.

The passing CI executions are on the exact inspected commit. They corroborate this one regression, not the remaining V132-01 matrix.

## Audit rerun and 5-why record

Reproduction command, run from `cli/` with Node `v24.11.1` and a throwaway home directory:

```sh
task_home=$(mktemp -d /tmp/nexus-op-admission-docverify.XXXXXX)
HOME="$task_home" XDG_CONFIG_HOME="$task_home/.config" \
  node --import tsx --test \
  --test-name-pattern='operation policy survives process death after admission' \
  test/operation_cli_policy.test.ts
```

Observed result: the test runner reported `test timed out after 45000ms`, with 1 test cancelled and no assertion diagnostic. The command exited nonzero after about 58 seconds including runner cleanup. This is recorded as **INCONCLUSIVE**, not as a product regression or a pass.

1. **Why did the audit rerun fail?** It did not settle before the test runner's 45-second timeout.
2. **Why did the test fail to settle?** The run provided no assertion or child-process diagnostic to identify the awaited operation that stalled.
3. **Why did that operation stall?** Not established. The host showed a long-running unrelated Node test process in uninterruptible `D` state waiting in `jbd2_log_wait_commit`; this is an environmental observation, not proven causal evidence.
4. **Why is this not evidence that admission recovery is broken?** The exact same regression passed in both Node 22 and Node 24 release CI jobs on the same commit, and the local attempt ended as a test-runner timeout rather than a failed assertion.
5. **What remains to establish the local timeout's cause?** A controlled rerun with child-process lifecycle diagnostics on a host without the observed blocked I/O condition, or a captured trace showing which child operation failed to settle. No product change is justified by the current local evidence.

## Known, unknown, and out of scope

**Known:** the test has a real process boundary; it kills the CLI after durable admission; it verifies zero pre-crash inference calls, persisted policy, explicit resume, policy readback at first resumed dispatch, and no false completion. Exact-head CI passed on Node 22 and Node 24.

**Unknown:** why this host's isolated rerun timed out; whether host power loss preserves filesystem metadata; and whether verifier-bound acceptance survives crashes at later transitions.

**Not shown by this result:** that all operation routes, persistence barriers, external effects, or recovery paths are crash safe. No production code or test was changed for this evidence update.
