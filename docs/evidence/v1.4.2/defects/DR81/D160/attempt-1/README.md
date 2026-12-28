# D160 · Sidecar restart

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `992d502713172579c1c1eab3311a2cbdcc7fb736`. Linux 160 × 40 PTY in disposable homes and workspaces. Built with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Fixture SHA-256 `16b535f18ddb0f6bed339cfee9599b33416e124bde7fe50753fb8f086af3dacb`, driver `fe291e351c12e9a5af5aca73fef7f2b63f3038ae77c0618f216bf95ac0438cfd`. No provider.

Send a verified result with prior-id and 1234 input and 567 output tokens. Crash after the frame appears. Press r and inspect the idle screen, then submit a new turn and check fresh-id and 88 input and 22 output tokens. Repeat with a failed replacement process and with the inspector focused at crash time.

- Base retained prior-id and the old usage on idle and failed reconnects. With focus the first restart key was swallowed and cleanup had to release focus.
- Node 22.22.2 and 24.21.0 each passed all three patched controls. The first restart key started a replacement, no stale receipt or usage remained and all four successful reconnects displayed the new receipt and usage. Six viewers exited 0.
- Rust controls additionally exercise a failed spawn, retained transcript entry and crash key dispatch. Automated execution, independent review and installed acceptance pending.

## Replay from the repository root on Linux x86_64

Use a Rust toolchain, Python 3 and npm. The original sidecar is `restart.mjs`.
The historical driver above is available via
`git show 235cfee58:docs/evidence/v1.4.2/defects/DR81/D160/attempt-1/restart.py`.
Use the current `restart.py` (SHA-256
`08e10381bc6929fa333174bc325ddb9fa67f0c1065892b2c336bc0ce06fa169e`)
for a readiness check before inspecting the idle or failed replacement. The second fixture
`restart-fixed.mjs` also emits the idle event after the fresh turn
(SHA-256 `becf11b4417bb6522ae76549d6b331f95b09c70601247659ef1efd7cd4229dc7`).

```sh
set -e
D=$(mktemp -d)
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export CARGO_TARGET_DIR="$D/target" HOME="$D/home"
mkdir -p "$HOME"
export XDG_CONFIG_HOME="$HOME/.config" XDG_CACHE_HOME="$HOME/.cache" XDG_DATA_HOME="$HOME/.local/share"
cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui
for v in 22.22.2 24.21.0; do
  npm install --prefix "$D/node-$v" --no-fund --no-audit --ignore-scripts --fetch-retries=1 "node-linux-x64@$v"
done
E="$PWD/docs/evidence/v1.4.2/defects/DR81/D160/attempt-1"
export PYTHONPATH="$PWD/cli/test/helpers" PYTHONDONTWRITEBYTECODE=1
for v in 22.22.2 24.21.0; do
  node_bin="$D/node-$v/node_modules/node-linux-x64/bin/node"
  "$node_bin" --version
  for fixture in restart.mjs restart-fixed.mjs; do
    export HOME="$(mktemp -d)"
    export XDG_CONFIG_HOME="$HOME/.config" XDG_CACHE_HOME="$HOME/.cache" XDG_DATA_HOME="$HOME/.local/share"
    python3 "$E/restart.py" "$CARGO_TARGET_DIR/debug/nexus-tui" "$E/$fixture" "$node_bin"
  done
done
```

Read each printed frame as well as the exit status. Expect `idle`, `fail`
and `focus` to show `attempt 2` and viewer exit 0. The driver waits up to eight seconds
for count 2 and either model2 with the idle send hint or exit code 9 with
the crash prompt. A cleanup retry must meet the same condition and still
fails the control. The transcript
may retain `history-prior-id`. Reject prior-id after the inspector’s Evidence label or
stale usage (`1234 in`). Both successful modes must reach fresh-id and
88 input tokens before the driver exits.
