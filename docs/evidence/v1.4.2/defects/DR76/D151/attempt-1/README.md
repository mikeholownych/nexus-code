# Composer paste fidelity

Prerequisite #1402 at `401e0d4ed70e50c6cfc7167048a92a00fb7992b7`, source `752ee8d3ed11dab09ec1719e51c5abf5e6894ddc`. Linux 110 × 35 PTY, disposable home and workspace, Node 22.22.2 and 24.21.0. Built with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Recording fixture SHA-256 `e437c43dafcecd25f7dc9165a72315d9cb4392fe4f424dba6c22a7f153255db9`, driver `cd74a38737424f7d808224a426ca10c45a62a15f2677a8eb0b78ead1d52a89ec`. No provider. Wait for the paste label before the next key. Inspect protocol commands before interrupt cleanup. All viewers exited 0. CI, independent review and installed qualification pending.

Type /exit and a space, paste two lines, Enter. Base wrote shutdown without submitting. Both patched runs sent one prompt with the entire objective. On each Node version a single paste beginning with /exit likewise submitted one prompt, and a typed /commit followed by the same two-line paste sent one slash command with the multiline body.

## Replay

From the PR root, choose each Node version on PATH before starting. Use a fresh shell and separate build directory for each revision. For earlier revisions use the fixtures from this PR and the binary built at the recorded base.

```sh
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export HOME="$(mktemp -d)" CARGO_TARGET_DIR="$(mktemp -d)"
export XDG_CONFIG_HOME="$HOME/.config" XDG_CACHE_HOME="$HOME/.cache" XDG_DATA_HOME="$HOME/.local/share"
cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui
unset BUSY
d="$PWD/docs/evidence/v1.4.2/defects/DR76"
PYTHONPATH="$PWD/cli/test/helpers" python3 -B "$d/data.py" "$CARGO_TARGET_DIR/debug/nexus-tui" "$d/panel.mjs" "$(command -v node)"
```

The replay driver now reports missing sidecar output explicitly. Its updated SHA-256 is `30e4c1da54161c67e52d78b3ce53ead760bc879de635dcc72e7c9552af587991`. The original hash above records the measured run.
