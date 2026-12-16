# Inspector session review

Release `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `c0ebb5e80302c33fb56d66f22479ef4b81f8167a`. Linux 140 × 35 PTY, disposable home and workspace, Node 22.22.2 and 24.21.0. Built with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Scripted sidecar SHA-256 `8582c25d21a42e332ae7fe07f77263edcd2104843b3186307a35ddea7c77b610`, manual driver `571e1d7042baf59bfaee7d61265e333c7d3d9c264d9dfc8641d05f179e183a6e`. No provider. Focus the inspector with Ctrl+B, press Enter and inspect the rendered frame and protocol before closing. All viewers exited 0. CI, independent review and installed acceptance pending.

Emit e1 for wanted.ts, e2 for other.ts and e3 for wanted.ts. Return the session ledger in reverse order, then repeat without wanted.ts. Both base controls requested e1. Both patched runtimes displayed the net wanted.ts change on the first run and a missing-file explanation on the second. No operation requests. Without a ledger the Rust control selects the latest operation and a confirmed empty ledger suppresses transcript rows.

## Replay

From the PR root, choose each Node version on PATH before starting. Use a fresh shell and separate build directory for each revision. For earlier revisions use the fixtures from this PR and the binary built at the recorded base.

```sh
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export HOME="$(mktemp -d)" CARGO_TARGET_DIR="$(mktemp -d)"
export XDG_CONFIG_HOME="$HOME/.config" XDG_CACHE_HOME="$HOME/.cache" XDG_DATA_HOME="$HOME/.local/share"
cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui
unset FIX_MODE
d="$PWD/docs/evidence/v1.4.2/defects/DR80"
PYTHONPATH="$PWD/cli/test/helpers" python3 -B "$d/net.py" "$CARGO_TARGET_DIR/debug/nexus-tui" "$d/net.mjs" "$(command -v node)"
```
