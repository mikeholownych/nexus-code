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
