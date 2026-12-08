# V132-01 `/goal` Pause-and-Restart Evidence (2026-12-08)

**Result: PASS for the tested same-host process-death boundary. V132-01 remains open.** This regression proves that a goal already durably paused by the operator remains paused after its driver process dies and a fresh process lists goals. It does not prove host or power-loss durability or cover every goal transition.

## Revision and setup

- Test baseline: `c2979e4c51f7dc91ece42aca1b0a50cdca28c031` (`release/v1.3.2`, after PR #1227).
- Test source: `cli/test/goal_lifecycle.test.ts`, test `a durably paused goal stays paused after process death and is not auto-resumed`.
- The test creates a disposable workspace, state directory, and HOME. It writes a goal record representing a prior live driver whose PID no longer exists, then invokes the actual `GoalOrchestrator.pause()` path in a child process.
- A test-only preload wraps `OperationStore.save()`, lets the PAUSED record be saved, then SIGKILLs that process. The parent reads the durable record, starts a fresh child process, and calls `GoalOrchestrator.list()`.
- The restarted process has an executor that would leave a marker if run. The test confirms the marker is absent and the listed goal remains `PAUSED` with its recorded stale-driver reason.
- No provider or external inference service is contacted. This test checks explicit recovery state, not provider availability.

## Commands and results

From `cli/`, with throwaway `HOME` and `XDG_CONFIG_HOME` for each run:

```sh
TEMP_HOME=$(mktemp -d)
HOME="$TEMP_HOME" XDG_CONFIG_HOME="$TEMP_HOME/.config" \
  node --import tsx --test --test-name-pattern='durably paused goal' test/goal_lifecycle.test.ts
```

Node `v24.11.1`: **PASS**, 1 test, 0 failures (3,204.6 ms test duration).

```sh
TEMP_HOME=$(mktemp -d)
HOME="$TEMP_HOME" XDG_CONFIG_HOME="$TEMP_HOME/.config" \
  npx --yes node@22 --import tsx --test --test-name-pattern='durably paused goal' test/goal_lifecycle.test.ts
```

Node 22: **PASS**, 1 test, 0 failures (4,677.6 ms test duration).

After the focused case passed on both runtimes, the complete affected `goal_lifecycle.test.ts` file also passed on each runtime: **15/15 on Node 24.11.1** (24,379 ms total) and **15/15 on Node 22** (22,641 ms total). `npm run typecheck` passed.

The worktree did not initially contain installed CLI dependencies; `npm ci --ignore-scripts` installed the locked dependencies before these runs. The initial attempt before dependency installation failed to load `tsx` and did not execute the test; it is an environment setup failure, not a test result.

## Interpretation and limits

- Confirmed: after `OperationStore.save()` returns for the operator pause, SIGKILL and a new process do not trigger automatic goal execution; the saved pause status and reason are visible to the new process.
- Not established: behavior under host/power loss, filesystem corruption, pause-save failure, active side-effect reconciliation, cancellation, fork, blocked goals, or automatic continuation controllers.
- This is deterministic local process fault-injection evidence. It is not live-provider qualification, release readiness, or evidence that all `/goal`, `/loop`, and `/batch` transitions are correct.
