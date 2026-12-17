# D145 · Root workspace

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `5b50452f8eaa58dd28f06ba5ca0c9a8eceaad502`. Built both with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0).

Manual Linux PTY, 115 × 35, isolated home and disposable workspace, Node 24.11.1. The recording fixture (SHA-256 `87692e022ec3d95a0e130c44622adf62ec7e2137233602da95da15b1ccd95722`) logs forwarded arguments, emitted event names and incoming commands in order. Send Ctrl+C twice for cleanup. All launcher exits were 0. No provider calls or requested workspace writes.

Emit hello, then delay session.state for 1.2 seconds with workspace / and an empty workspace_name. Type x and Enter before the state arrives. Base wrote only shutdown. The fix wrote prompt.submit with x once after state, then cancel and shutdown at cleanup. The first launch in D146 controls for a normal label.

Formatting, Clippy with warnings denied and Rust test compilation passed. Local suite execution awaits coordination. CI, independent review and installed acceptance remain pending.

From the repository root, set CARGO_TARGET_DIR to the absolute build directory for the revision under test. Use the fixture from the PR checkout for both binaries. Inspect `$FIX/trace` after exit.

```sh
export HOME="$(mktemp -d)"
export FIX="$(mktemp -d)" SCENARIO=root
"$CARGO_TARGET_DIR/debug/nexus-tui" --live --sidecar "$PWD/docs/evidence/v1.4.2/defects/DR74/fixture.mjs" --node "$(command -v node)" -- -w "$FIX"
```
