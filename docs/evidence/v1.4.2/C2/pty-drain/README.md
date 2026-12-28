# C2 · Unix PTY deadline and inherited descriptors

Base `415c39d72a90e98cf37661569cb0a1fe90b41008`, source `e386f7ad0c08a81c1ce058f1242b19dae6380d4b`. Linux with a disposable workspace, HOME and XDG directories and separate Cargo target.

## Reproduction

Build each revision with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core`. Set WORKER to the resulting absolute path. In an empty directory run the following.

```sh
cat >child.py <<'PY'
import signal,time,pathlib
signal.signal(signal.SIGHUP,signal.SIG_IGN)
pathlib.Path('ready').touch()
time.sleep(3)
pathlib.Path('finished').touch()
PY
cat >leader.py <<'PY'
import subprocess,time,pathlib,sys
p=subprocess.Popen([sys.executable,'child.py'])
while not pathlib.Path('ready').exists():time.sleep(.01)
print("launched",p.pid,flush=True)
PY
"$WORKER" -w . call -t run_command -a '{"command":"exec python3 leader.py","pty":true,"timeout_secs":1}'
```

The worker itself exited 0 on both calls. Base reported command exit 0, timed_out false, duration 3235 ms and a finished marker. Patched reported null exit, timed_out true, duration 1522 ms including group cleanup, no finished marker at return. Both preserved the launch line.

## Additional direct worker observations

- The finite descendant in `core/tests/pty_deadline.rs` ignored HUP and wrote a TERM marker. The two-second deadline returned a null exit in 2529 ms with both readiness and TERM lines. The child did not write its natural completion marker during the remaining controls.
- Closing descriptors 0–2 while the leader slept still timed out, in 2515 ms. A short success and 3000 crab emoji both returned exit 0 with complete output.
- A separate session retaining the slave for four seconds did not block the reader beyond cleanup. The one-second request returned timed_out in 1517 ms. The worker did not signal the separate session. An unrelated sentinel stayed alive through every control and was then reaped by its owner.
- An RPC cancel after a readiness marker returned cancelled true on both request and acknowledgement. The command returned timed_out false and the worker exited 0. The independent DR63 change preserves the null signal exit in the combined branch.

`NEXUS_FMT_BASE=415c39d72 make fmt-check` and, in core, `cargo test --workspace --locked --no-run`, `cargo clippy --workspace --all-targets --locked -- -D warnings` and `cargo build --locked --bins` exited 0. Automated execution awaits suite coordination. No forced PID reuse, macOS, Windows, remote recovery or installed qualification.

## Cancellation and timeout arbitration

At `ce845df7c`, a PTY leader printed a readiness line, then its TERM handler waited 250 ms and printed a cleanup line before returning to a six-second sleep. Cancel sent 150 ms after readiness on a one-second request returned both cancelled and timed_out after 1563 ms. The cleanup line was lost.

At `823188fae`, the same worker request preserved both lines, reported cancelled true and timed_out false in 2260 ms. Keeping the leader waitable can use the full two-second cancellation grace even on a quick exit. No registry lock is held by the cancelling thread during this wait.

Direct RPC controls using the Python fixture in `core/tests/pty_deadline.rs` with a two-second tool deadline gave the following results.

| Request after readiness | Result |
|---|---|
| Cancel immediately | Acknowledged, cancelled true, timed_out false, one cleanup line |
| Two cancels after 100 ms | Both acknowledged, one cleanup line, cancelled true, timed_out false |
| Cancel after 2080 ms during timeout cleanup | Refused, cancelled false, timed_out true, one cleanup line |
| Close worker input after 100 ms | Worker exited 0 after 2170 ms, no reply observed |

Every worker exited 0. All five prior direct controls passed again. The elapsed delays describe the observed run. The automated regression uses the readiness marker and checks output and outcome. The changed-file format check, locked workspace test compilation, strict Clippy and binary build exited 0. Suite execution remains pending. The lifecycle guard covers active Unix PTY requests only. Lingering groups, background services and pipes still need separate identity guarantees.

## Foreground pipe parity

On combined tree `d66ba0b8611ec4314b4ff0c6e789b9f2911a39ea` the same fixture with pty false reported both cancellation and timeout in all three timing cases. A cancel after 2080 ms was accepted and two cleanup lines were observed. The worker exited 0 in each case.

At `1792287a0b4fd12152f190f1da160f6074330861` the four controls above passed for both pipes and PTYs, including a single cleanup line and refused late cancellation in each mode. All eight workers exited 0. The foreground guard now spans both modes. Long-lived services, lingering groups, detached sessions and remote hosts remain outside this guarantee. The locked workspace test compilation, strict Clippy, binary build and changed-file format check exited 0. Full local execution remains pending.

## Disconnect during escalation

At 2a10b1d9b, direct RPC calls used a finite Python child holding an exclusive
file lock. It ignored HUP and appended a byte on TERM. After observing TERM,
close input or send SIGTERM to the worker during cancel or timeout. Both
pipes and PTYs failed all four permutations. Each worker exited while the
lock was still held (0/8, replay exit 1). The fixture waited for natural
child exit. An earlier input-close control had covered an active command
before cancellation started.

At 8744b9cdca4dbbb931fbc24cb8ef4263afe9a283 all eight permutations passed
(exit 0). The lock was available after worker exit and exactly one TERM
byte was present. Worker status was 0 on EOF and 143 on SIGTERM. Shutdown
waits outside the registry lock for existing escalation. It signals other
active commands before waiting. The Rust regression checks EOF on each
transport for both cleanup owners.

With a pipe leader that exits on TERM and a descendant that writes a line
after 150 ms, the first disconnect fix lost that line at 1025 ms. The intermediate
worker at 8744b9cdc preserved the line and timed out at 1516 ms for the same one-second
deadline. Reserving the pipe leader can consume the full existing 500 ms
grace even on prompt leader exit. The changed-file formatting gate, locked
workspace test compilation, binary build and strict Clippy exited 0.
This verifies existing registered foreground requests on Linux. Launch
races, already reaped leaders, service ownership and remote disconnects
need separate evidence.

The integration check found the same pipe timeout fix already implemented in #1416. Removed the duplicate helper change and redundant test from this branch. Apply #1416 first. The pipe leader cleanup guarantee requires that dependency.

## Terminal admission

At d5575b804 the eight disconnect checks passed again. A second probe
started a finite command that recorded TERM, sent SIGTERM to the worker,
then submitted a new command only after observing the marker. Both the
pipe and PTY child started and retained a file lock beyond worker exit.
The probe waited for each child to finish naturally.

At 4cba95514e30894891a4e306f1277a8fb17276fa both late calls returned the
shutdown error and neither created its marker. On a separate worker,
ordinary cancellation was followed by successful pipe and PTY requests.
All eight disconnect probes still passed. The four automated integration
scenarios for disconnect plus one late-launch scenario compile with the
workspace. Full suite execution remains pending.

The admission lock spans launch through group registration. Terminal
shutdown takes exclusive access to close admission before sweeping groups.
Multiple terminal notifications wait for one sweep. Unit fixtures that
only exercise registry cleanup call the reusable sweep directly to avoid
closing admission in the shared test process. No CLI or wire additions.
This does not address missing or duplicate request IDs or previously
detached sessions. XERJ found runner.rs:360 on main and Goose
crates/goose/src/agents/extension_manager/stdio.rs:37. That excerpt
covered stdio setup and offered no shutdown barrier to reuse.

## Command ID ownership

At 35477a3a9, a second RPC command with the same active ID ran and displaced
the first group. The first child held its lock beyond EOF in both transports.
Separate calls with no ID also survived EOF. All four controls failed (exit 1).
Each fixture waited for its finite child to exit.

At 3fa6df7b5753c7bc809a2acf5d4c718973fb81e0 both duplicate-ID EOF controls
passed (2/2). For each transport, a failed spawn allowed retry, both pipe
and PTY duplicates returned an error before their marker was created,
cancellation still reached the first group, and subsequent reuse exited
successfully. The eight disconnect cases, two terminal refusals and two
post-cancel launches passed. Changed-file formatting, workspace test
compilation, strict Clippy and binary build exited 0.

Missing or null IDs still need an internal registration identity at RPC
dispatch. Do not infer coverage of these requests from the duplicate fix.

## Anonymous command ownership

At 492efa8b21cb93ad31e5f3e560745a814e275a38 the tracked entry point
(core/src/runner.rs:792) allocates private keys for absent and null IDs
on Unix. Neither the client ID nor its cancellation target can serialize
to the private key syntax (core/src/main.rs:145–153,277–280). The same
bookkeeping applies during a one-shot call without changing CLI output or
installing an RPC shutdown handler. The untracked helper retains its
original behavior. No change to main.rs was needed.

The same four missing-ID and duplicate-ID controls that failed at
35477a3a9 passed (4/4, exit 0). Simultaneous anonymous pipe and PTY
children released their file locks on EOF and SIGTERM. Each run also
refused three cancellation targets and preserved the three response
identities for missing, null and a lookalike string ID. The inline RPC
fixture in core/tests/pty_deadline.rs:340 covers EOF. The direct checks
also passed the failure/retry and reuse sequence in each transport, two
late refusals, two launches after ordinary cancellation, and eight
disconnect cases. Formatting, workspace test compilation, strict Clippy
and binary build exited 0. Full automated execution remains pending.

## Pipe drain and shutdown handoff

At af7a46f61 disconnecting 180 ms after a Python leader exited, while its
descendant held the pipe, left the descendant holding a file lock. The same
probe waited for natural cleanup. Disconnect after the RPC response did
release the lock (1/2, exit 1).

At d43db2a994043703ce498a7055bb8075298015a3 both disconnect points passed
for exits 0 and 23 (4/4, exit 0). The completed commands returned their
original statuses in 552 and 551 ms. A late cancel during drain was refused.
Shutdown during drain used the existing two-second cancellation grace.
The child lock was released in all four cases. See the regression in
core/tests/pty_deadline.rs:402. All four ID checks, both concurrent anonymous
shutdown scenarios, both retry/reuse sequences, two late-launch refusals,
two launches after ordinary cancellation and eight escalation checks passed.
Formatting, workspace test compilation, strict Clippy and binary build
exited 0.

As in core/src/bin/nexus_tui/sidecar.rs:165–180, the Unix runner observes
exit with waitid and WNOWAIT (core/src/runner.rs:1159). Terminal shutdown
can still signal the group during drain. The ordinary reap and transfer
to the lingering set share the shutdown registry lock (runner.rs:402).
When a signal owner already exists, the reap waits outside that lock.
Already lingering groups retain the existing numeric identity limitation.
