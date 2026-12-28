# DR58 · D109 · Edit preflight

## Problem and resulting behavior

DR58 · D109 on `da4ac8588b0824574694205b86536ccde43a1348`. Integrate **after #1424 and #1425**. A valid TypeScript file containing `const a = /[)]/;` blocked an unrelated edit. The delimiter preflight now skips JS and TS regex literals, including escapes and character classes, and keeps checking actual delimiters in division and JSX expressions. After a failed regex scan, a reverse pass bounds repeated lookahead on unfinished patterns.

## Reproduction

Use an isolated HOME, XDG directories and per-worktree CARGO_TARGET_DIR.
Build under core with CARGO_BUILD_JOBS=4, CARGO_PROFILE_TEST_DEBUG=0 and CARGO_PROFILE_DEV_DEBUG=0.
From the repository root run the same script against each worker.

```sh
python3 docs/evidence/v1.4.2/defects/DR58/check.py "$CARGO_TARGET_DIR/debug/harness-core"
```

Each JSON line contains the extension, source prefix, expected acceptance,
RPC reply, final bytes in hex and the comparison result. All 38 failures on
both older workers were refusals of legal edits. The DR57 worker was built at
d2999a1d3. Three inline Rust tests cover token context, bounded fallback and
edit behavior at core/src/file_ops.rs:2500,2529,2546.



The RPC replay in docs/evidence/v1.4.2/defects/DR58/check.py passed 36/74 on both the release base and DR57 (exit 1 each). At `111cf92c83e53d15c3c5ed87738076d407bb7b8c` all 74 passed (exit 0). Four supplemental direct edits passed, including refusal of a 100,000-character malformed pattern with unchanged bytes.

On the patched source these exited 0.

- `NEXUS_FMT_BASE=da4ac8588 make fmt-check`
- In core, `cargo test --workspace --locked --no-run`, `cargo clippy --workspace --all-targets --locked -- -D warnings` and `cargo build --locked --bins`

Full automated execution awaits suite coordination. CI, independent review and installed acceptance remain pending.

## Compatibility and documentation

No CLI, RPC or configuration changes. The delimiter check remains lexical. It does not validate regex grammar, arbitrary JSX text or every TypeScript context.

## Reference coding

XERJ identified core/src/file_ops.rs:1005 and OpenCode packages/tui/src/parsers-config.ts:199. The latter configures highlighting. It supplied no division handling. Kept the worker dependency set unchanged and adapted the bounded suffix approach from #1408 core/src/cst.rs:157. No external code copied.
