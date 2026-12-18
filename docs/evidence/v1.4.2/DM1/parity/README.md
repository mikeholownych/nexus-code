# DM1 · Rust and sidecar wire compatibility

Base `415c39d72a90e98cf37661569cb0a1fe90b41008` contains the Rust codec from #1399. Source `7f14335a9c49e41d81815370f18c4741d83644f7`. Linux, isolated HOME and XDG directories, dedicated Cargo target, no provider or live store.

The new TypeScript test on the base failed standalone compilation with TS2307 for the missing memory_schema module (exit 1). With the implementation, the following commands exited 0.

```sh
npm --prefix cli ci --prefer-offline --ignore-scripts --no-audit --no-fund
npm --prefix cli run build
(cd cli && node_modules/.bin/tsc --ignoreConfig --noEmit --module nodenext --target es2022 --types node --strict --skipLibCheck test/memory_schema.test.ts)
NEXUS_FMT_BASE=415c39d72 make fmt-check
(cd core && cargo test --workspace --locked --no-run)
(cd core && cargo clippy --workspace --all-targets --locked -- -D warnings)
(cd core && cargo build --locked --bins)
```

## Direct comparisons

On Node 22.24.0 and 24.23.0 the built sidecar module and the Rust library agreed on 50 of 50 cases each. These were direct codec comparisons. The automated suites await the shared suite slot.

1. For each of the 35 rows of `core/tests/fixtures/memory_v1.json`, pass the UTF-8 bytes of `wire` unchanged to both implementations. Use `decodeMemory(kind, bytes)` followed by `encodeMemory(kind, record)`. In Rust use `FactTier::{User,Project}` for JSONL and `WorkingState`, `SessionDigest` or `MemoryCandidate` for single records. A valid case requires byte equality including LF. Invalid cases must fail decoding.
2. For working, digest and candidate, use the first valid row of each kind. Set next_step, summary or evidence_ref respectively to a crab emoji followed by a double quote. Append ASCII a characters to reach one byte below, at and one byte above 4096, 1536 and 2048 bytes respectively after JSON.stringify and LF.
3. For project and user, repeat the first nonempty valid record with sequential zero-padded 32-digit IDs until one more record would exceed 16384 or 4096 bytes. Pad the first statement after Run with ASCII a characters to the same three boundaries. Both implementations accepted the first two sizes and rejected the oversize input for each kind.

This evidence covers canonical wire format only. Storage, authorization, freshness, cross-tier uniqueness, token accounting and recovery remain separate gates. No new configuration, protocol negotiation or prompt injection.
