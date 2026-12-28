# Live inspector focus

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `98a4f8f7766fa0c8d444a4812bf629b03bc81e0d`. Linux PTY 140 × 35, disposable home and workspace, no provider. Built with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Recording sidecar sent hello and session.state, then logged input until shutdown. Fixture SHA-256 `e437c43dafcecd25f7dc9165a72315d9cb4392fe4f424dba6c22a7f153255db9`, manual driver `c9f7006f26fdc521ae67fc0e97ffb7676bfd14a6b3279595a6941bb399afa189`.

Type draft, Ctrl+B, shrink to 85 columns, type x, widen to 140, type y. Base retained draft and swallowed both keys. Patched Node 22.22.2 and 24.21.0 showed draftxy, then Ctrl+C cleared the composer and another quit. Both exited 0 with shutdown only. Rust controls cover transcript focus, no intervening draw, explicit show and hide. Automated execution, independent review and installed acceptance pending.
