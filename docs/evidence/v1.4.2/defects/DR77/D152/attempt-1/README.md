# Returned messages

Base #1412 `1c3a6c4f864eb01df5cd574301f1d37d7213167e`, source `e3f5aef09fcb71ce50027de5299939610c3da556`. Linux 140 × 35 PTY with a disposable workspace and home. Built with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` and `npm --prefix cli run build` (exit 0). Scripted sidecar using the built formatSafeSidecarEvent, SHA-256 `d6a670df3913e85c8041e18776a8b4f434be70a4d347d66f1c552fd88efb26c2`, driver `1a7595986303606e5cca1b79a9104249b1c35d4760dedebd03c7b8ea261566fc`. No provider. The first probe waited for the idle hint and timed out because a restored buffer shows paste controls. Final probes waited for a notice after delivery or the matching refusal. All final viewers exited 0 on Node 22.22.2 and 24.21.0. CI, installed acceptance and independent review pending.

Submit a steering message with 65,000 x characters and END. Send two cancelled acknowledgements with the bounded echo, go idle and submit again. Base sent 128,047 characters ending in chars]. Both patched runs sent 65,003 ending in xxxEND. Independently verified sidecar projection for 63,999, 64,000, 64,001 and 65,003 characters on both runtimes. The last echo still carried the 1,003-character truncation marker.

## Replay

From the PR root, choose each Node version on PATH before starting. Use a fresh shell and separate build directory for each revision. For earlier revisions use the fixtures from this PR and the binary built at the recorded base.

```sh
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export HOME="$(mktemp -d)" CARGO_TARGET_DIR="$(mktemp -d)"
export XDG_CONFIG_HOME="$HOME/.config" XDG_CACHE_HOME="$HOME/.cache" XDG_DATA_HOME="$HOME/.local/share"
cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui
npm --prefix cli run build
export SIDECAR="$PWD/cli/dist/sidecar.js"
d="$PWD/docs/evidence/v1.4.2/defects/DR77"
PYTHONPATH="$PWD/cli/test/helpers" python3 -B "$d/return.py" "$CARGO_TARGET_DIR/debug/nexus-tui" "$d/return.mjs" "$(command -v node)"
```
