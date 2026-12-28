# D155 · Inspector focus across key bursts

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `778b994d42edc90477e6b572a39b685fa4c32292`. Build with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Linux, disposable home and workspace. Run the live binary under a 110 × 35 PTY with a recording fixture that emits hello, an idle state and two file.diff events with evidence one and two. No provider. Manual fixture SHA-256 `1b610043801579ef71b6041a9c2115c35042cd08ca77e1b63c2f9783faa87804`, driver `be4eddd8472918578f7c42ac196ed79f1e9e4d22c8f8217f5998f67994cae23a`.

Type draft, focus the inspector with Ctrl+B and send j then Enter separately. Repeat with one grouped write. Repeat with an empty composer and jj plus Enter in one write. Inspect the panel and every protocol command. Close with Esc, Tab and Ctrl+C.

- Base opened the second diff only for separate writes. Grouped input submitted draftj or jj and cleanup cancelled the turn. All three viewers exited 0.
- Patched controls on Node 22.22.2 and 24.21.0 opened the second diff in all six cases. Each wrote one tool.detail for evidence two and one shutdown. No prompt or cancel. All six viewers exited 0.

The automated PTY control uses an equivalent inline fixture. CI, independent review and installed acceptance pending.
