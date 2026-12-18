# D143 · Startup confirmation

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `63dcf0f6dffddb4c406ac4388c9c8c4d85678b10`. Linux debug build, Node 24, disposable home and workspace. No provider. Built each binary with `cargo build --manifest-path core/Cargo.toml --locked --bin nexus-tui` (exit 0). The manual sidecar fixture SHA-256 was `2e1fa36acf1eb03890eacb4a68b9ee920323a119dc4f60aeb90d7734e3f463da`. The permanent PTY test uses a separate inline equivalent in `cli/test/tui_multiline_e2e.test.ts`.

Run the live binary through util-linux script with a 115 × 35 PTY and a recording fixture that emits hello then withholds idle session.state. Type x, Enter, Ctrl+L and unsent. Release readiness without another Enter. Use Ctrl+C twice at cleanup. Observe the entire command stream.

- Base failed the no-submit oracle. It wrote prompt.submit with text unsent, cancel and shutdown. Exit 0 after cleanup.
- Fixed build retained the replacement draft and wrote only shutdown at cleanup. Exit 0. Terminal modes restored.
- Positive control on both builds left x unchanged. Exactly one prompt.submit with text x, one cancel and one shutdown. Exit 0.
- No workspace file mutations requested. Only the fixture logs and readiness marker changed.

New unit controls cover Ctrl+C, Ctrl+L, backspace, typing, paste, reconfirmation and cursor navigation. Clippy, formatting, CLI build, direct TypeScript fixture checking and Rust test compilation passed. Local automated execution awaits suite coordination. Independent review, merge CI and installed acceptance remain open.
