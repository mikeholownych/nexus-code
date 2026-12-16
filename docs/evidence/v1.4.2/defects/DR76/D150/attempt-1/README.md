# Composer paste fidelity

Prerequisite #1402 at `401e0d4ed70e50c6cfc7167048a92a00fb7992b7`, source `752ee8d3ed11dab09ec1719e51c5abf5e6894ddc`. Linux 110 × 35 PTY, disposable home and workspace, Node 22.22.2 and 24.21.0. Built with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Recording fixture SHA-256 `e437c43dafcecd25f7dc9165a72315d9cb4392fe4f424dba6c22a7f153255db9`, driver `cd74a38737424f7d808224a426ca10c45a62a15f2677a8eb0b78ead1d52a89ec`. No provider. Wait for the paste label before the next key. Inspect protocol commands before interrupt cleanup. All viewers exited 0. CI, independent review and installed qualification pending.

Bracketed paste of U+F0001, LF and abc, Ctrl+X, Enter. Base submitted an extra LF and abc. Both patched runs submitted the original text exactly once. Rust controls also cover a literal U+FFFC, multiple buffers, removal and history.
