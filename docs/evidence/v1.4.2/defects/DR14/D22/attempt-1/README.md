# D22 · File discovery

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `4eb5ef93412e26621d16ed730106f320464722a4`. Linux with a disposable home. Build both with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core` (exit 0). Initialize a temporary Git repository with root.ts, src/sub.ts, src/deep/sub.ts, src/main.rs and ignored.ts. Add ignored.ts to .gitignore. Use `harness-core -w REPO call -t find_files -a JSON` with each pattern and compare sorted results. Calls exited 0.

| Pattern | Base | Patched |
|---|---|---|
| `**/*.ts` | Both nested files | All three |
| `src/*.ts` | Both nested files | Only src/sub.ts |
| `*.ts` | All three | All three |
| `src/**/*.ts` | Deep file only | Both nested files |
| `src/s?b.ts` | src/sub.ts | src/sub.ts |
| `src?sub.ts` | src/sub.ts | Empty |
| `src/deep` | Deep file only | Deep file only |
| `*.rs` | src/main.rs | src/main.rs |

Both builds respected max_results 0 and 1 for `**/*.ts`. Patched controls also returned all three source files under `src/**` and all three nonignored TypeScript files for `*.TS`. Windows separators require platform qualification.

## Replay

Run from each revision root. The table covers eight patterns. Two cap checks and two supplemental patterns bring the patched comparison to twelve. A slash-free glob such as `src*` matches basenames at any depth and no longer selects every file under a matching directory. Use `src/**` for that tree. Patterns use forward slashes on every platform. Leading slashes anchor wildcard patterns at the workspace root. Directory-only globs return no files. Plain literal substring matching remains unchanged.

```sh
(
set -eu
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export HOME="$(mktemp -d)" CARGO_TARGET_DIR="$(mktemp -d)"
cargo build --locked --manifest-path core/Cargo.toml --bin harness-core
repo="$(mktemp -d)"
git init -q "$repo"
mkdir -p "$repo/src/deep"
touch "$repo/root.ts" "$repo/src/sub.ts" "$repo/src/deep/sub.ts" "$repo/src/main.rs" "$repo/ignored.ts"
echo ignored.ts > "$repo/.gitignore"
for pattern in '**/*.ts' 'src/*.ts' '*.ts' 'src/**/*.ts' 'src/s?b.ts' 'src?sub.ts' 'src/deep' '*.rs' 'src/**' '*.TS'; do
  "$CARGO_TARGET_DIR/debug/harness-core" -w "$repo" call -t find_files -a "{\"pattern\":\"$pattern\",\"max_results\":10}"
done
for cap in 0 1; do
  "$CARGO_TARGET_DIR/debug/harness-core" -w "$repo" call -t find_files -a "{\"pattern\":\"**/*.ts\",\"max_results\":$cap}"
done
)
```
