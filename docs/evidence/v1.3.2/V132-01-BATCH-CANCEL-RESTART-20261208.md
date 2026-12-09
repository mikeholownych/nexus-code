# V132-01 Batch Cancellation Restart Evidence

**Result:** PASS for the tested same-host process-death boundary.

**Base revision:** `release/v1.3.2` at `b24742c2b47a914678a785b76607b9be5fda0256` (PR #1229 merge).

**Scope:** This test covers one durable `/batch` cancellation boundary. It does not establish host or power-loss durability, nor does it cover cancellation while a work unit has an unresolved side effect.

## Hypothesis

If the batch process stops immediately after the cancellation record is durably saved, a new process must still report the batch as `CANCELLED` without dispatching work. Work may run only after an explicit resume command.

## Test setup

`cli/test/batch_lifecycle.test.ts` creates an isolated workspace, state directory, and `HOME`, then saves a pending operation named `batch-cancel-restart`. A child process calls the production `BatchOrchestrator.cancel()` path. A preload wraps `OperationStore.save()` and sends `SIGKILL` only after the saved operation has status `CANCELLED`.

The parent process reopens the same durable store and checks the cancelled status. A fresh child process lists the batch and must not call the executor. A separate explicit-resume process then completes the batch; an executor marker confirms exactly one dispatch.

## Observed result

- Cancellation child died with `SIGKILL` after the durable `CANCELLED` save.
- Reopened operation state remained `CANCELLED`.
- A fresh process listed the batch as `CANCELLED`; no executor marker existed.
- Explicit resume completed the batch and produced exactly one executor marker.
- No model or provider request was made by this deterministic regression.

## Verification

From `cli/`, with a fresh temporary `HOME` and `XDG_CONFIG_HOME` for each run:

| Command | Result |
|---|---|
| `/home/mike/.local/node-v24.11.1-linux-x64/bin/node --import tsx --test test/batch_lifecycle.test.ts` | PASS, 12/12, Node 24.11.1 |
| `npx --yes node@22 --import tsx --test test/batch_lifecycle.test.ts` | PASS, 12/12, Node 22.23.5 |
| `npm --prefix cli run build` | PASS |
| `git diff --check` | PASS |

The test is at [`cli/test/batch_lifecycle.test.ts`](../../../cli/test/batch_lifecycle.test.ts), beside the in-process batch pause and cancellation tests. The implementation boundary is `BatchOrchestrator.cancel()` and `BatchOrchestrator.resume()` in [`cli/src/batch.ts`](../../../cli/src/batch.ts).

## Limits

This is a child-process kill on the same host and filesystem. It is not evidence for host failure, storage-device failure, or power loss. It confirms that batch cancellation is not silently resumed after this tested restart; it does not prove every batch, goal, loop, or detached-job transition has equivalent coverage.
