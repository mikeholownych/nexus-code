# D26 · Declaration ranges

Linux with an isolated home. Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `93171225108b4a673f92e7fc806ed6fd74484daa`. Build both with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core` (exit 0). Run `harness-core -w REPO call -t TOOL -a JSON` with search_symbols, cst_symbols and outline_file in a disposable TypeScript and Python workspace. Calls exited 0. Primary probe SHA-256 `12d99bfda8c6c963208711cbec71532071f5f3611e86e3507b0078b08f4af70d`.

Follow a semicolon-free exported type alias with an exported function. Base CST absorbed the second declaration at lines 9–10. Patched CST kept 9–9 and 10–10 separately. Additional directory controls returned Label 3–3, after 4–4, a multiline function 5–7 and a multiline alias ending at EOF 8–9.

These are bounded lexical checks. Nested string interpolation and arbitrary language grammar remain outside the fixture coverage. Independent review, CI and installed acceptance pending.

## Replay

The shared [driver](../../demo.py) creates both source files and invokes all five combinations. The recorded hash above identifies the original Python source. The checked-in copy spells the fixture's trailing space as a hexadecimal escape to keep the same fixture bytes without trailing source whitespace. Run from the PR root with Cargo and Rustup configured. Supply the binary from each build to the PR copy of the driver.

```sh
(
set -eu
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export HOME="$(mktemp -d)" CARGO_TARGET_DIR="$(mktemp -d)"
cargo build --locked --manifest-path core/Cargo.toml --bin harness-core
python3 -B docs/evidence/v1.4.2/defects/DR16/demo.py "$CARGO_TARGET_DIR/debug/harness-core"
)
```
