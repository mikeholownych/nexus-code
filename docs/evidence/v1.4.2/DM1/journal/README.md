# DM1 conversation journal durability

Release base `da4ac8588`. Regression controls `fc491e465`. Implementation and additional controls `d6ea859950417c8e291306aaa572efa6caa7f7e5`.

## Failure and recovery

An interrupted first append can leave a file visible without a durable directory entry. The base ignored EINVAL and ENOTSUP from the directory sync. After an EIO the next append skipped that sync because the file already existed. Returning a cursor could also reference a different file after a concurrent rename.

Authenticate the parent inside the existing state store guard. Compare its journal identity, size and change time before writing the child. The writer syncs the log and directory on each new delta, locates the digest and checks the path still names the open file. Failures leave the prior progress record authoritative. Unchanged conversations retain the old cursor without an append. No cursor format or schema change.

## Evidence

Manual probes used disposable Linux stores and throwaway operator homes. Results below are per Node version, 22.24.0 and 24.11.1.

| Probe | Base | Implementation |
|---|---|---|
| State save, retry and reload | 7/12, exit 1 | 12/12, exit 0 |
| Competing lock at first parent read | 0/2 on Node 24, exit 1 | 2/2, exit 0 |
| Move, replace or truncate before child append | Replacement reproduced an unreadable cursor during development | 3/3, exit 0 |
| Terminate the writer at five boundaries, restart and retry | Unmeasured | 5/5, exit 0 |

The twelve cases cover EINVAL, ENOTSUP and EIO on first creation, a second failed sync after EIO, a failed directory sync on an existing revision, unchanged content, replaced file at sync, short append, file sync failure, normal recovery, truncating the conversation and an ordinary first save. The parent compared persisted bytes before retry. For a displaced file it restored the original journal before loading its previous cursor.

Process interruption used SIGKILL on a disposable child after file sync, before directory sync, after directory sync, before progress rename and after progress rename. Only the last boundary exposed the new conversation. Each retry recovered one copy of the new turn. This measures process death, without simulating power loss.

The CLI build, focused strict TypeScript check, Rust workspace test compilation, strict Clippy and debug binary build exited 0. The focused type-check initially found TS7022 in the existing long ancestry fixture on both base and branch. A Buffer annotation resolves it. Full automated execution awaits suite coordination.

The store guard serializes cooperating writers. It cannot stop external modification after verification. Separate work remains for strict durability of the progress envelope, archive publication and linked operation references.
