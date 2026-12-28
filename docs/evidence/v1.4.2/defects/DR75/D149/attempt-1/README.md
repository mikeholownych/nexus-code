# D149 · Composer observations

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `634e34926f6b122f1bd3330de7d33028067d2ab5`. Linux, disposable home. Compiled a standalone Rust 2024 display probe against each composer.rs and the locked unicode-segmentation and unicode-width libraries. Both exited 0. The probe prints draft bytes and layout for manual comparison. SHA-256 `eb897e19c62dd4744ad183c32ea8a814ce5b1706f403950bbc4cb788ba56effa`.

At width 5, insert abc, newline, xyz. Press Up then End, then Right. Base changed from three rows to two, removing the blank middle row while the cursor stayed at cell (1, 0). Patched rows stayed abc and xyz at both byte 3 and byte 4.

An extended display probe on the patched build substituted a界 for abc. It retained the trailing cursor row at true end of input, and two rows at both byte 4 and byte 5 with the cursor at cell (1, 0).

## Replay

Run from the PR root with Cargo and Rustup configured. Use an empty, dedicated target directory to isolate the locked build. The first source omits the two additional display cases on lines 5 and 6. Check its digest against the original above. The extended source has SHA-256 `6566a0e7da9b1d8aa773973c465d6366c7b219ad88de622742ad844c42ff3d32`.

```sh
(
set -eu
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export HOME="$(mktemp -d)" CARGO_TARGET_DIR="$(mktemp -d)"
cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui
deps="$CARGO_TARGET_DIR/debug/deps"
src=docs/evidence/v1.4.2/defects/DR75/show.rs
sed '5,6d' "$src" > "$HOME/original.rs"
sha256sum "$HOME/original.rs" "$src"
cp "$src" "$HOME/extended.rs"
for rev in b8f23fc22 634e34926; do
  git show "$rev:core/src/bin/nexus_tui/composer.rs" > "$HOME/composer.rs"
  for probe in original extended; do
    rustc --edition 2024 -A dead_code -L "dependency=$deps" \
      --extern "unicode_segmentation=$(ls "$deps"/libunicode_segmentation-*.rlib | head -1)" \
      --extern "unicode_width=$(echo "$deps"/libunicode_width-*.rlib)" \
      "$HOME/$probe.rs" -o "$HOME/display"
    "$HOME/display"
  done
done
)
```
