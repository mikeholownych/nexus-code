# Nexus Core Fuzz Targets (`cargo-fuzz`)

Standalone `libFuzzer` harness crate for `harness-core` (`docs/v1.4.0/SDK.md` row 63 / §11.1.6):

- `unified_diff`: parses arbitrary UTF-8 and lossy unified diff streams via `harness_core::unified_diff::parse` and verifies span bounds.
- `safe_path`: exercises `harness_core::file_ops::resolve_safe_path` against traversal, NUL bytes, and escaping symlinks.
- `patch_file`: exercises `harness_core::file_ops::patch_file` with untrusted relative paths, seed content, hashes, and unified diffs while preserving an external canary.

## Running

With `nightly` + `cargo-fuzz` installed (`cd core`):

```bash
cargo +nightly fuzz run unified_diff -- -max_total_time=60
cargo +nightly fuzz run safe_path -- -max_total_time=60
cargo +nightly fuzz run patch_file -- -max_total_time=60
```

Deterministic stable-Rust regression verification (runs in CI):

```bash
cargo test --locked --manifest-path core/Cargo.toml --test fuzz_targets
```
