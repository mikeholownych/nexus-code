# V132-01 `/goal cancel` Process-Restart Evidence

**Base revision:** `ccf0debeefbb11ef4cd86d197cf1892e530282ca` (`origin/release/v1.3.2` at test start)  
**Scope:** Same-host process death after the public `GoalOrchestrator.cancel()` path saves `CANCELLED`.

## Reproduction

From `cli/`, run the focused regression with an isolated home:

```sh
RUN_HOME=$(mktemp -d)
HOME="$RUN_HOME" XDG_CONFIG_HOME="$RUN_HOME/.config" node --import tsx --test --test-name-pattern='a goal cancelled through GoalOrchestrator stays cancelled after process death' test/goal_lifecycle.test.ts
```

The test starts a child process that invokes `GoalOrchestrator.cancel()` on a persisted goal. A preload intercepts `OperationStore.save()`, allows the save of the `CANCELLED` state to return, then sends `SIGKILL` to that child only. The parent checks the saved status, starts a fresh process to list goals, and starts another fresh process to attempt resume. The test executor throws if invoked.

## Results

| Check | Runtime | Result |
|---|---|---|
| `node --import tsx --test test/goal_lifecycle.test.ts` | Node 24.11.1 | PASS, 16/16 |
| `npx --yes node@22 --import tsx --test --test-name-pattern='a goal cancelled through GoalOrchestrator stays cancelled after process death' test/goal_lifecycle.test.ts` | Node 22 | PASS, 1/1 |
| `npm run typecheck` | Node 24.11.1 | PASS |
| `git diff --check` | — | PASS |

Observed behavior: cancellation was saved before the injected process death; a fresh process listed the same goal as `CANCELLED`; explicit resume failed with `goal goal-cancel-restart was cancelled and cannot be resumed`; the executor was not invoked.

## Limits

This is deterministic same-host process-death evidence for the public goal cancellation route. It does not establish host or power-loss durability, storage-device failure behavior, cancellation during an active non-idempotent effect, or the behavior of other orchestration routes. No live model/provider request was made.
