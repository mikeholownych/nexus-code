# Live inspector focus

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `98a4f8f7766fa0c8d444a4812bf629b03bc81e0d`. Linux PTY 140 × 35, disposable home and workspace, no provider. Built with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Recording sidecar sent hello and session.state, then logged input until shutdown. Fixture SHA-256 `e437c43dafcecd25f7dc9165a72315d9cb4392fe4f424dba6c22a7f153255db9`, manual driver `c9f7006f26fdc521ae67fc0e97ffb7676bfd14a6b3279595a6941bb399afa189`.

Press Ctrl+B then Ctrl+C with an idle draft or a busy session. Inspect the screen and protocol before cleanup. Base retained the draft or sent no cancel until Esc released focus. On Node 22.22.2 and 24.21.0 the patched viewer cleared the idle draft without a command or sent exactly one cancel when busy. Second Ctrl+C sent one shutdown, exit 0 in all four cases. Automated execution, independent review and installed acceptance pending.
