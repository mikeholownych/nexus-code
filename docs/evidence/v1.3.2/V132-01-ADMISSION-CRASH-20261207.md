# V132-01 direct operation admission crash evidence

**Result:** PASS for the direct `nexus operation run` admission boundary on the tested Linux host. This closes only that route and boundary; it does not close V132-01 or establish live-provider qualification.

## Source and environment

- Release base: `e899f7486673a97b36d388659fbcb759fd236b56` (`release/v1.3.2`, after PR #1188).
- Test source: commit `58fddc68` (`test: cover operation admission crash recovery`).
- Node runtimes: Node `v24.11.1` and `v22.23.5`.
- Rust core: built in this worktree with `CARGO_TARGET_DIR="$PWD/core/target" make build`; the test used that worktree's `core/target/release/harness-core`.
- Test state, XDG configuration, and workspaces used temporary directories. No live workspace or inference provider was touched.

## Hypothesis

The effective operation limits are saved before the first provider request and remain authoritative after a process crash and explicit resume, even if current operator environment settings have changed.

## Procedure

`operation_cli_policy.test.ts` starts the real CLI in a child process. A test-only preload wraps `OperationStore.save()`, waits until the operation's active-time and driver markers are present, lets the durable save finish, then sends `SIGKILL` to that CLI process. The mock provider counts requests and reads the operation from its independent store at the request boundary. After inspecting the crashed state, the test explicitly runs `nexus operation resume` with changed environment limits.

The crash hook records diagnostics only under the test's temporary directory. The test injects no production configuration or code path.

## Observations

- The initial child exited by `SIGKILL` after a durable operation save.
- Before explicit resume, the stored record was `RUNNING`, had zero inference calls, and retained the original limits (`maxInferenceCalls=1`, `maxTotalTokens=100000`, `maxTotalActiveMs=600000`). The mock provider observed zero requests.
- The explicit resume changed the environment limits to `3`, `300000`, and `900000`. At the first resumed request, the provider-side store read still showed the saved values `1`, `100000`, and `600000`.
- Exactly one request was observed, matching the persisted submission cap. The fixture returned an authentication error; the resulting operation did not report `COMPLETE`.

## Commands and results

From `cli/`, with a fresh temporary `HOME` and `XDG_CONFIG_HOME` for each invocation:

```sh
node --import tsx --test test/operation_cli_policy.test.ts
```

The command passed **9/9** on Node `v24.11.1` and **9/9** on Node `v22.23.5`. The test shard used `NEXUS_CORE_BIN="$PWD/../core/target/release/harness-core"`.

Additional checks:

- `CARGO_TARGET_DIR="$PWD/core/target" make build` — passed.
- `npm run build` in `cli/` — passed.
- `git diff --check` — passed.

## Limits

This is process-death evidence for direct operation admission on one host. It does not cover `/goal`, `/batch`, detached jobs, host or power loss, or a real local provider. The mock provider is used only to observe the persisted record at dispatch and return a controlled authentication error; it is not provider qualification. Other admission routes and crash boundaries remain open in the V132-01 matrix.
