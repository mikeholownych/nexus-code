# D147 · Launcher option position

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `5b50452f8eaa58dd28f06ba5ca0c9a8eceaad502`. Built both with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0).

Manual Linux PTY, 115 × 35, isolated home and disposable workspace, Node 24.11.1. The recording fixture (SHA-256 `87692e022ec3d95a0e130c44622adf62ec7e2137233602da95da15b1ccd95722`) logs forwarded arguments, emitted event names and incoming commands in order. Launch with `nexus-tui --live --sidecar fixture.mjs --node node` and the arguments below or `-- -w WORKSPACE`. Send Ctrl+C twice for cleanup. All launcher exits were 0. No provider calls or requested workspace writes.

Pass -- --check to the live launcher. Base exited without starting the fixture. The patched fixture logged exactly one argument, --check, emitted hello and idle state, then received x via prompt.submit after typing x and Enter. The standalone --check control started no fixture on either build. Additional Rust controls cover option values and invalid flags.

Formatting, Clippy with warnings denied and Rust test compilation passed. Local suite execution awaits coordination. CI, independent review and installed acceptance remain pending.
