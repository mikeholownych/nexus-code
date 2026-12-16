# D146 · Replacement session

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `5b50452f8eaa58dd28f06ba5ca0c9a8eceaad502`. Built both with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0).

Manual Linux PTY, 115 × 35, isolated home and disposable workspace, Node 24.11.1. The recording fixture (SHA-256 `87692e022ec3d95a0e130c44622adf62ec7e2137233602da95da15b1ccd95722`) logs forwarded arguments, emitted event names and incoming commands in order. Send Ctrl+C twice for cleanup. All launcher exits were 0. No provider calls or requested workspace writes.

Start with hello and an idle session named w. Type x and Enter. Exit the fixture with code 4 on the first prompt.submit. Press r to restart and type queued followed by Enter after 250 ms. Emit hello at 800 ms and idle session.state at 1500 ms after spawn. Base sent queued between hello and state. The fix sent queued once after state. Both first launches submitted x once. The patched replacement received cancel and shutdown at cleanup. Additional Rust controls cover busy steering and recovery from a failed spawn.

Formatting, Clippy with warnings denied and Rust test compilation passed. Local suite execution awaits coordination. CI, independent review and installed acceptance remain pending.

From the repository root, set CARGO_TARGET_DIR to the absolute build directory for the revision under test. Use the fixture from the PR checkout for both binaries. Inspect `$FIX/trace` after exit.

```sh
export HOME="$(mktemp -d)"
export FIX="$(mktemp -d)" SCENARIO=restart
"$CARGO_TARGET_DIR/debug/nexus-tui" --live --sidecar "$PWD/docs/evidence/v1.4.2/defects/DR74/fixture.mjs" --node "$(command -v node)" -- -w "$FIX"
```
