# Inspector session review

Release `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `c0ebb5e80302c33fb56d66f22479ef4b81f8167a`. Linux 140 × 35 PTY, disposable home and workspace, Node 22.22.2 and 24.21.0. Built with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Scripted sidecar SHA-256 `8582c25d21a42e332ae7fe07f77263edcd2104843b3186307a35ddea7c77b610`, manual driver `571e1d7042baf59bfaee7d61265e333c7d3d9c264d9dfc8641d05f179e183a6e`. No provider. Focus the inspector with Ctrl+B, press Enter and inspect the rendered frame and protocol before closing. All viewers exited 0. CI, independent review and installed acceptance pending.

Show two session files without any transcript cards. Base sent no command on Enter. On both Node versions the patched viewer issued one diff request with --review-json session and selected wanted.ts by path, even though the reply reversed the order.
