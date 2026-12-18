# C2 shutdown during background cleanup

The branch combines release `da4ac8588` with #1423 at `33f69ee77` in the isolated base `dfcec070f`. Review the incremental changes after that base. Fixture `017bbca95`, implementation `a401713912d63c89d92872b9e70dc291dc781c72`.

After a foreground leader exits, its descendant can remain in the lingering set. An end_background request drains that set before sending TERM and waiting for escalation. EOF or a termination signal during the wait used to see an empty set and exit immediately, leaving the descendant alive.

Each sweep now holds shared access to a separate lock through the final signal. Shutdown closes admission and signals the other groups first. It then waits for the current sweeps without holding the registry mutex or sending another TERM to a drained group.

## Linux source evidence

The manual RPC fixture used a bounded descendant that closed its inherited streams, held an exclusive file lock and recorded each TERM. It requested shutdown only after the first TERM was observed. It checked worker status, lock release and signal count.

| Probe | Before | After |
|---|---|---|
| EOF, TERM, INT and HUP during escalation | 0/4 on #1423 and 0/4 on the branch base, exit 1 each | 4/4, exit 0 |
| Active foreground cancellation while a sweep still owns its group | Unmeasured | 3/3, exit 0 |
| Two independent overlapping sweeps at EOF, with or without a competing termination signal | Unmeasured | 3/3, exit 0 |

The four fixed workers exited after about two seconds, status 0 for EOF and 143 for each signal. In the foreground probe a second end_background request returned zero and the foreground TERM handler observed the first lock still held. In the two-sweep probe both descendants released their locks with exactly one TERM apiece.

Formatting, workspace test compilation including `core/tests/lingering_shutdown.rs`, strict all-target Clippy and debug binary build exited 0. Local automated execution awaits suite coordination. The two new integration tests exercise EOF and TERM.

This closes a shutdown lifetime gap only. Numeric process group reuse after leader reap, detached sessions, registered service identity, forced worker death and remote platform qualification remain separate.
