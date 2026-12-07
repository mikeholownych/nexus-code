# V132-01 Detached-Job Admission and Crash-Recovery Evidence

**Status:** Root cause reproduced and fixed; deterministic same-host process-death regression passed on Node 22.23.5 and Node 24.11.1.

**Base:** `e3d8a02e4d2498544330bc7ae9fcc5688e990e10` (`release/v1.3.2`, after PR #1191).

## Finding

Before this change, `runJobWorker()` built a new operation and called `ensureIntegrationWorktree()` before entering `driveOperation()`. The operation store was first written later, inside `OperationRunner.run()`. The job record and frozen job spec survived a crash, but the effective `operationPolicy` did not. The retry reconstructed it from current operator configuration.

This was reproduced with the actual detached runner and worker processes. The first attempt used `NEXUS_OPERATION_MAX_INFERENCE_CALLS=1`. A test-only Git wrapper allowed the integration worktree creation to finish, then killed both the worker and runner before operation admission. A fresh runner restarted the job with the setting changed to `5`. Before the fix, the first resumed provider dispatch observed a durable operation cap of `5`, confirming that the original effective cap had been lost. No provider request occurred before the injected crash.

The defect was not a flaky provider or Git failure. It was an ordering gap: a workspace mutation ran before the effective operation policy had a durable record.

## Root-cause fix

`driveOperation(entry: "new")` now writes the initial operation, including its objective, effective policy and Git plan, while holding the operation lock and before invoking `prepare`. The initial record has no driver identity, so death during setup is not misclassified as interrupted agent or tool work. The detached worker now performs integration-worktree setup from that persisted plan in `prepare`, for both initial execution and restart. `ensureIntegrationWorktree()` reuses the deterministic branch/worktree pair after restart.

This fixes the missing durable admission record at its source. Recovery no longer reconstructs an admitted operation from a later version of operator configuration.

## Adversarial setup and expected behavior

- Workspace: disposable temporary Git repository created by the runner test fixture.
- State: temporary HOME, XDG directories, and Nexus state directory.
- Provider: loopback fixture; no external inference endpoint or credentials.
- Fault: wrapper runs the real `git worktree add` to completion, records the worker and runner PIDs, then sends SIGKILL to both before the worker can continue into agent execution.
- Before restart: no provider chat request; operation store already contains the effective inference cap `1`; the planned integration worktree exists.
- Restart: new runner uses current cap `5`; it must load the operation with cap `1`, reuse the existing worktree, and dispatch only after admission.
- Expected terminal result: one crash resume, one provider request, COMPLETE operation and job, unchanged effective cap.

## Results

The pre-fix regression failed as expected: the first resumed provider dispatch observed cap `5`, while the expected admitted cap was `1`.

After the root-cause fix:

- `p10_job_admission_crash_recovery.test.ts`: 1/1 passed on Node 24.11.1 and 1/1 passed on Node 22.23.5.
- The test confirmed the persisted cap was `1` before worktree creation and remained `1` at the first provider request after restart, although the restarted runner had cap `5`.
- It confirmed no provider request occurred before the injected process death, the original worktree path was reused, and the job completed after exactly one crash resume and one provider request.
- `operation_entry_integrity.test.ts`: 4/4 passed on Node 24.11.1.
- `batch_lifecycle.test.ts`: 10/10 passed on Node 24.11.1, including the existing admission/resume policy case.
- `npm run build` passed in `cli/`.
- `git diff --check` passed after all source, test, and documentation changes.

Reproduction command for the fault-injection test, run from `cli/` with a throwaway HOME:

```sh
task_home=$(mktemp -d /tmp/nexus-detached-job-testhome.XXXXXX)
HOME="$task_home" XDG_CONFIG_HOME="$task_home/.config" \
  node --import tsx --test test/p10_job_admission_crash_recovery.test.ts
```

Use `/tmp/nexus-node22.E2Ul7Z/package/bin/node` in place of `node` to repeat with Node 22.23.5. The test skips on non-Linux systems because it uses process identities, detached processes, and Linux process control.

## Limits

This test proves the specific same-host process-death boundary around detached-job admission and Git worktree setup. The Git worktree operation is allowed to finish before the injected death; this does not prove recovery from a machine losing power during an incomplete Git metadata update. It does not qualify host or storage failure, provider reliability, all job lifecycle transitions, `/team`, or aggregate usage across multiple attempts. No live user workspace or shared provider infrastructure was used.
