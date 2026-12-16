# D160 · Sidecar restart

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `992d502713172579c1c1eab3311a2cbdcc7fb736`. Linux 160 × 40 PTY in disposable homes and workspaces. Built with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Fixture SHA-256 `16b535f18ddb0f6bed339cfee9599b33416e124bde7fe50753fb8f086af3dacb`, driver `fe291e351c12e9a5af5aca73fef7f2b63f3038ae77c0618f216bf95ac0438cfd`. No provider.

Send a verified result with prior-id and 1234 input and 567 output tokens. Crash after the frame appears. Press r and inspect the idle screen, then submit a new turn and check fresh-id and 88 input and 22 output tokens. Repeat with a failed replacement process and with the inspector focused at crash time.

- Base retained prior-id and the old usage on idle and failed reconnects. With focus the first restart key was swallowed and cleanup had to release focus.
- Node 22.22.2 and 24.21.0 each passed all three patched controls. The first restart key started a replacement, no stale receipt or usage remained and all four successful reconnects displayed the new receipt and usage. Six viewers exited 0.
- Rust controls additionally exercise a failed spawn, retained transcript entry and crash key dispatch. Automated execution, independent review and installed acceptance pending.
