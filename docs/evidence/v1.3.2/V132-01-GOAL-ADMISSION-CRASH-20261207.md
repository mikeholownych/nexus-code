# V132-01 `/goal` Admission Process-Death Evidence

**Status:** deterministic same-host process-death evidence passed; V132-01 remains open.

**Source revision:** test is based on `34cc9bc14f851b178919aaa1814d213b2103c484` (`release/v1.3.2`, post-PR-1189 merge). The evidence and test change are in the subsequent `codex/v132-01-goal-admission-crash` worktree. This test does not modify production code.

## Question and hypothesis

Does `/goal` durably publish the initial operation, effective policy, and objective ledger before its first provider request, and does an explicit fresh-process resume use that saved policy instead of current changed limits?

The regression invokes the actual shared `executeGoalCommand()` route in child Node processes. A test-only preload wraps `OperationStore.save()` and sends SIGKILL to the first process immediately after the initial goal operation save returns, when the goal driver marker is active. The fixture asserts zero provider POSTs before the crash. It then reads the persisted operation and objective ledger, explicitly resumes the same goal in a second process with different policy values, and inspects the saved record at the first provider POST. The mock endpoint returns an authentication error after recording this boundary, so the goal cannot complete.

## Root cause of the first test failure

The first focused run failed only at an exact-object assertion in the new test. The expected value listed the three configured limits, while the observed durable policy also contained `maxWaitMs`, `unknownResumeBudget`, `maxRunsPerUnit`, `maxStallsPerFingerprint`, and `minWaitMs`. This is expected behavior: `TeamOrchestrator.plan()` calls `mergeOperationPolicy()`, which overlays configured values on `DEFAULT_OPERATION_POLICY` (`cli/src/team.ts:132-136`, `cli/src/config.ts:836-878`, `cli/src/core/operation.ts:306-312`). The regression's partial expected object incorrectly treated the saved effective policy as only the caller-supplied fields.

The assertion now compares the full policy observed at provider dispatch with the complete policy read back from the admitted durable operation. No production behavior change was justified by that failure. This distinction matters: the initial mismatch was a test expectation defect, not evidence that runtime policy values were lost or reset.

## Results

- Before the first process is killed: initial goal admission save returned; no provider POST was observed.
- After SIGKILL: the goal operation and objective ledger were readable from a new parent process; the operation had zero inference calls and retained the configured limits (`maxInferenceCalls=1`, `maxTotalTokens=100000`, `maxTotalActiveMs=600000`).
- On explicit resume with changed current limits (`3`, `300000`, `900000`): exactly one provider POST occurred. At that boundary the mock read the operation and ledger from durable storage; the full effective policy and objective matched the original admitted record.
- The fixture's 401 response left the operation incomplete; the durable request count was one and the saved inference cap remained one.
- The first, over-strict assertion failed as described above. After correcting it, the focused regression passed and both full goal lifecycle runs passed.

## Commands and execution evidence

Build, from the isolated worktree root, with a throwaway `HOME`, `XDG_CONFIG_HOME`, and worktree-local Cargo target directory:

```sh
task_home=$(mktemp -d /tmp/nexus-v13201-goal-buildhome.XXXXXX)
HOME="$task_home" XDG_CONFIG_HOME="$task_home/.config" \
  CARGO_TARGET_DIR="$PWD/core/target" make build
```

Result: exit 0. The Rust `release` build completed and `npm --prefix cli run build` completed TypeScript compilation and build metadata generation.

Focused regression from `cli/`, after the assertion correction:

```sh
cd cli
task_home=$(mktemp -d /tmp/nexus-v13201-goal-testhome.XXXXXX)
HOME="$task_home" XDG_CONFIG_HOME="$task_home/.config" \
NEXUS_CORE_BIN="$PWD/../core/target/release/harness-core" \
node --import tsx --test --test-name-pattern='goal survives process death' \
  test/goal_lifecycle.test.ts
```

Result: 1/1 passed. Runtime was Node 24.11.1.

Full lifecycle file, separately with isolated temporary homes and the built worktree core:

```sh
cd cli
task_home=$(mktemp -d /tmp/nexus-v13201-goal-node24.XXXXXX)
HOME="$task_home" XDG_CONFIG_HOME="$task_home/.config" \
NEXUS_CORE_BIN="$PWD/../core/target/release/harness-core" \
node --import tsx --test test/goal_lifecycle.test.ts
```

Result: Node 24.11.1 passed 14/14. For Node 22.23.5, the same command used the isolated Node binary `/tmp/nexus-node22.E2Ul7Z/package/bin/node` and a separate temporary `HOME` (`/tmp/nexus-v13201-goal-node22.XXXXXX`); it passed 14/14. The test suite includes another PA-3 lifecycle case; no live provider was used.

`git diff --check` passed. Test and evidence runs used a disposable temporary workspace, state directory, and home. No gateway, production data, or shared user workspace was used.

## Limits and remaining work

This proves recovery across child-process termination on the same host/filesystem for this `/goal` admission boundary. It does not prove host or power-loss durability, storage-device guarantees, `/batch` or detached-job process-death recovery, recovery at later goal transitions, provider replay safety, or live-provider task completion. The resume is explicit; this test does not authorize automatic restart/resume. No production implementation gap was reproduced here, so no production code was changed. V132-01 remains open for the other routes and durability boundaries.
