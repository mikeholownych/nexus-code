# D166 · Wrapped detail viewport

Linux with an isolated home and dedicated tmux socket. Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `cf75e3c2b28e31bcee03b7d15a5bae3a035a13ab`. Before building each revision, run `export CARGO_TARGET_DIR="$(mktemp -d)"` and retain that variable for launch. Built both with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Use the [snapshot procedure](../../D165/attempt-1/README.md#snapshot-procedure) interactively, resize with tmux resize-window and inspect visible rows using capture-pane. No provider involved.

At 80×24 press Enter and Down twice on a two-line detail. Base hid both lines. The patched viewer retained both. Press q, Down and Enter to open a second detail containing 230 repetitions of the word wrap followed by a space and a final EndMarker. Press Down 50 times and enlarge to 120×40. Base showed zero wrapped lines before and after enlargement. The patch showed 16 then 15 and retained EndMarker in both. At 58×14 the patched viewport also retained EndMarker after scrolling and enlargement.

Inline TestBackend controls in `core/src/bin/nexus_tui.rs` exercise the same renderer. Independent review and installed acceptance pending.
