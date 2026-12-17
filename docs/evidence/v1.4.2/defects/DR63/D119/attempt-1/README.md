# D119 · UTF-8 boundary dependency

Linux, isolated home and temporary workspace. Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `f21a8e3091901c0b33d172fc1091e1b469313cc8`. Set `export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"`, then `export HOME="$(mktemp -d)" CARGO_TARGET_DIR="$(mktemp -d)"` after configuring Cargo and Rustup. Build with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core` (exit 0). Send run_command requests to `NEXUS_MAX_TOOL_TIMEOUT_SECS=3 "$CARGO_TARGET_DIR/debug/harness-core" -w "$(mktemp -d)" rpc` with pty false then true. Workers exited 0 after stdin closed. Probe SHA-256 `e9f4bc4ea45b4af8460e0390a24e0ce52af677117ee1a77e939830e27786ed20`.

Emit 15999 ASCII digits followed by 雪Z. Both transports lost the final Unicode sequence on base and on the DR63-only branch. Both preserved it on the combined build. The join-before-decode fix is in #1398. Integrate that PR first. Exact-cap and truncation qualification remain separate.

Repeated in a disposable snapshot combining #1398 at ca87f7d7d, #1399 through #1404 and this source commit. No release branch changes. CI, review and installed acceptance pending.
