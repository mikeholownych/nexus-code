# D121 · One clamp notice

Linux, isolated home and temporary workspace. Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `f21a8e3091901c0b33d172fc1091e1b469313cc8`. Set `export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"`, then `export HOME="$(mktemp -d)" CARGO_TARGET_DIR="$(mktemp -d)"` after configuring Cargo and Rustup. Build with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core` (exit 0). Send run_command requests to `NEXUS_MAX_TOOL_TIMEOUT_SECS=3 "$CARGO_TARGET_DIR/debug/harness-core" -w "$(mktemp -d)" rpc` with pty false then true. Workers exited 0 after stdin closed. Probe SHA-256 `e9f4bc4ea45b4af8460e0390a24e0ce52af677117ee1a77e939830e27786ed20`.

Use a three-second tool cap. At three seconds requested, neither transport showed a notice. Request five seconds for echo and sleep 5. Base PTY omitted both notices. The patched transports showed one notice for each request. Echo succeeded. Sleep returned timed_out true with no exit code after roughly 3.04 seconds on pipes and 3.52 on PTY including group cleanup.

Repeated in a disposable snapshot combining #1398 at ca87f7d7d, #1399 through #1404 and this source commit. No release branch changes. CI, review and installed acceptance pending.
