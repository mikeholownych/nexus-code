# DM1 nested policy initialization

This slice builds on #1428 at `c5ebc924e`. That parent can preview and verify policy but lacks the initializer. The initial import probe exited 1 with ERR_MODULE_NOT_FOUND. The implementation and regression fixtures are at `ce635930327cee2844438a2a540be4d96c52f28e`.

## Behavior

Call `initializeMemoryIgnore(workspace, mode)` only at an authorized initialization boundary. The caller supplies `writable`, `read-only` or `frozen`. The function checks workspace trust separately. On refusal use private state only. A root preview carries the original text (null for absence) and proposed text for an operator-approved edit with the original precondition. It never writes the root policy, stages files, removes index entries or creates runtime projections.

On Linux the worktree directory itself carries a nonblocking exclusive lock. All cooperating project writers must use the same lock. The initializer binds changes to open directories, reads bounded snapshots, preserves existing permission bits, verifies staged content, syncs before rename, syncs the directory and checks Git again. A retry syncs the directory even when the policy is unchanged. The worktree lock cannot exclude an unrelated external writer between the final comparison and rename. A ready result applies only at the time of verification.

## Local checks

Disposable Linux repositories with isolated operator homes on Node 22.24.0 and 24.11.1 each produced the following results.

| Manual checks | Passed on each version | Exit |
|---|---:|---:|
| Initialization and failure injection | 26/26 | 0 |
| Previously exercised Git policy scenarios | 12/12 | 0 |
| Preview assertions and refusal cases | 19/19 | 0 |
| Process interruption and recovery | 2/2 | 0 |

The initialization matrix covered creation, replacement, legacy metadata, recursive root, both exclusions, absent root policy, untrusted, frozen, read-only, non-Git, lock contention, invalid markers, hard link, symlink, redirected directory, tracked and deleted runtime, read-only file, invalid UTF-8, full and over-limit input, rename failure, file sync failure, concurrent content change, directory sync failure, replaced temporary name and linked checkout. See `cli/test/git_exclude.test.ts` and `cli/test/flight_exclude.test.ts` for regression controls.

Each interruption probe started a disposable child and terminated it with SIGKILL immediately before or after rename. The parent saw exactly the original or complete new policy respectively, reacquired the lock on retry and checked the Git-visible files. Before rename, one temporary file survived under the existing wildcard. After rename none remained. Recovery leaves unverified orphan names alone. These probes establish process interruption behavior only.

The CLI build, Rust workspace test compilation, strict all-target Clippy and debug binary build exited 0. The additional standalone type-check of both test files exited 1 with TS2353 for the existing flight fixture's `prompt` property on both the parent (line 47) and implementation (line 49). Local automated execution still awaits the suite claim.

## Remaining integration

Wire this into trusted session initialization and approved memory writes. Preserve operator control of root edits. Unsupported directory handles and non-Linux hosts return MEMORY_IGNORE_UNSAFE. Platform-specific publication, the private checkpoint journal, session activation, runtime writes and installed acceptance remain outstanding.
