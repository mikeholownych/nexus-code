# V132-01 `/batch` Admission Process-Death Evidence

**Status:** deterministic same-host process-death evidence passed; V132-01 remains open.

**Release base:** `b8f4da4616392f87f91debe24abd66f20b19dbd3` (`release/v1.3.2`, after PR #1190). The test and evidence changes are on `codex/v132-01-batch-admission-crash`.

## Question and hypothesis

Does the actual shared `/batch run` command persist the new operation and effective policy before its first inference request, and does an explicit fresh-process resume use that saved policy if current limits have changed?

The regression invokes `executeBatchCommand("run batch.json", config)` in a child Node process. A test-only preload wraps `OperationStore.save()` and sends SIGKILL immediately after the initial batch record is durably saved with its active-driver marker. A loopback fixture counts inference POSTs and confirms none occurred before the kill. The test reads the admitted operation from a separate store instance, then starts a fresh process and invokes `executeBatchCommand("resume <id>", config)` with changed policy values. At the first inference POST, the fixture independently reads the operation from durable storage. It returns an authentication error after that observation so completion cannot be reported.

## Root-cause assessment

No runtime defect was reproduced. The batch operation and configured policy survived child-process death, and explicit resume used the stored policy at the actual provider dispatch boundary. The fixture is a deterministic fault-injection test: it uses a loopback HTTP endpoint to observe admission and stop after one request. It does not qualify a live provider or establish host/power-loss behavior. No production implementation change was justified.

## Observations

- The child was killed with SIGKILL after the initial `OperationStore.save()` returned with a `RUNNING` batch and active-driver marker.
- Before the crash, the loopback fixture observed zero inference POSTs.
- After the crash, a new parent process read the original operation ID and objective, zero inference calls, and the configured limits (`maxInferenceCalls=1`, `maxTotalTokens=100000`, `maxTotalActiveMs=600000`).
- Explicit fresh-process resume supplied changed current limits (`3`, `300000`, `900000`). Exactly one inference POST followed; at that dispatch boundary, the store still contained the original objective and effective policy.
- The fixture's 401 response left the batch incomplete; the persisted inference count was one and the submission cap remained one.

## Commands and results

Dependencies were installed with `npm ci --prefix cli` under a temporary `HOME`; npm reported zero vulnerabilities. Focused regression, from `cli/`:

```sh
task_home=$(mktemp -d /tmp/nexus-v13201-batch-testhome.XXXXXX)
HOME="$task_home" XDG_CONFIG_HOME="$task_home/.config" \
  node --import tsx --test --test-name-pattern='batch admission survives process death' \
  test/batch_lifecycle.test.ts
```

Result: 1/1 passed on Node 24.11.1.

Full lifecycle file, each run with a separate temporary `HOME` and `XDG_CONFIG_HOME`:

```sh
node --import tsx --test test/batch_lifecycle.test.ts
```

Result: 10/10 passed on Node 24.11.1 and 10/10 on Node 22.23.5 (using `/tmp/nexus-node22.E2Ul7Z/package/bin/node`). `npm run build` passed in `cli/`; `git diff --check` passed.

The test uses a disposable workspace, state directory, and home. No live provider, gateway, production data, or shared user workspace was used.

## Limits and remaining work

This demonstrates recovery across child-process termination on the same host/filesystem for the `/batch` admission boundary. It does not prove host or power-loss durability, storage-device guarantees, detached-job recovery, recovery at later batch transitions, verifier/binding recovery, provider replay safety, or local-provider task completion. Resume remains an explicit command. V132-01 remains open for these routes and boundaries.
