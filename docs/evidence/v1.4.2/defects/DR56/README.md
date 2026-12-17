# DR56 · Preserve file identity

D104 and D105. Linux, disposable directories, isolated HOME and XDG directories and an isolated Cargo target. Base `da4ac8588b0824574694205b86536ccde43a1348` includes DR04. The Rust and approval changes are at `172a75b62b406b6beb55e8f4f7f8dfdd0c80c162`. No installed, macOS or Windows qualification.

## Reproduction

Build a worker in each checkout. Use the same `check.py` from this directory with each worker. Script SHA-256 `2508580ec983bf726c88dfedbaa7a944bd47fb2b355e3124d579f474f92de096`.

```sh
(cd core && cargo build --locked --bin harness-core)
python3 docs/evidence/v1.4.2/defects/DR56/check.py "$CARGO_TARGET_DIR/debug/harness-core" > observations.jsonl
```

Each JSON line records the entry, absolute flag, RPC method, entries before, worker reply, entries after and assertion. File values are hex bytes and link values begin with an arrow. Keep raw records local because they include temporary paths. An initial setup attempt closed worker input before reading the reply and received no JSON. The recorded script reads the reply before closing input.

| Observation | Base | Patched |
|---|---:|---:|
| Matching cases | 44/78 | 78/78 |
| Wrong entry changed by delete | 7 | 0 |
| Wrong entry changed by write | 5 | 0 |
| Wrong entry changed by edit | 5 | 0 |
| Worker exits 0 | 78 | 78 |
| Script exit | 1 | 0 |

For D104 an absolute link to a directory lost both the directory and its nested file while the link remained. The same happened to a linked regular file. The patched versions report the link and remove only it. Directory links still require recursive permission. Both the containing directory and the referent must be confined.

For D105 leading or trailing whitespace and literal Unix backslashes could redirect operations to a trimmed or nested neighbor. The worker now refuses ambiguous spellings. The 34 baseline assertion failures include three mutations of the intended file via an absolute leading-space leaf that the stricter policy now refuses. Fourteen failures involved reads or metadata. Ordinary files, Unicode, broken links and external targets supplied controls.

The approval preview mirrored the old resolution rules. Direct calls to the built describeDeletion passed 4/10 on base (exit 1) and 10/10 after the first change. The final 13/13 run (exit 0) included absolute and relative file and directory links, a link outside pointing inside, ambiguous names, native file reads, trailing current-directory syntax, parent normalization and a leading BOM. Regression cases are in cli/test/delete_preview.test.ts and core/src/file_ops.rs.

## Source checks

Each of the following completed with exit 0 on the patched source.

```sh
npm --prefix cli ci --prefer-offline --ignore-scripts --no-audit --no-fund
npm --prefix cli run build
(cd cli && node_modules/.bin/tsc --ignoreConfig --noEmit --module nodenext --target es2022 --types node --strict --skipLibCheck test/delete_preview.test.ts)
NEXUS_FMT_BASE=da4ac8588 make fmt-check
(cd core && cargo test --workspace --locked --no-run)
(cd core && cargo clippy --workspace --all-targets --locked -- -D warnings)
(cd core && cargo build --locked --bins)
```

The workspace tests compiled. Execution awaits the shared suite claim. This change does not establish race-free deletion under concurrent parent replacement. Keep the data-loss rollout gate open pending independent review and target verification.
