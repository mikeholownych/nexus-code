# DR59 · D110–111 · Patch round trips

DR59 · D110–111 on `da4ac8588b0824574694205b86536ccde43a1348`, including DR04. Integrate after #1424, #1425 and #1426. Patch application previously normalized mixed files to CRLF and treated Git metadata as context. Track source rows through insertions and replacements. Use the actual added line endings in Git diffs. Accept a single ordinary Git text preamble only when it matches the selected file. Reject unsupported binary, multi-file and mismatched inputs before mutation.

Use isolated HOME and XDG directories and a worktree-specific CARGO_TARGET_DIR.
Build in core with CARGO_BUILD_JOBS=4, CARGO_PROFILE_TEST_DEBUG=0 and CARGO_PROFILE_DEV_DEBUG=0.
From the repository root replay the same fixtures against each worker.

```sh
python3 docs/evidence/v1.4.2/defects/DR59/check.py "$CARGO_TARGET_DIR/debug/harness-core"
```

Each JSON line contains a case label, input bytes in hex, patch, worker reply, final bytes in hex and pass flag.
The first 27 cases passed 9/27 on the base. The initial fix passed 28/32 after adding
five controls. Adding a missing CRLF, deleting an unterminated tail and inserting
CRLF with Git and native diffs still failed. The final implementation addresses all four.

The disposable RPC replay passed 11/32 on both the base and DR58 (exit 1 each). At `6ddb62e530a27eecf64d1fa079267f68f1b46f71` it passed 32/32 (exit 0), including eight git diff and eight native git_diff round trips. It checks the persisted bytes and returned SHA-256 or verifies refusal without mutation.

On the patched source these exited 0.

- `NEXUS_FMT_BASE=da4ac8588 make fmt-check`
- In core, `cargo test --workspace --locked --no-run`, `cargo clippy --workspace --all-targets --locked -- -D warnings` and `cargo build --locked --bins`

Full automated execution awaits suite coordination. CI, independent review and installed acceptance remain pending.

## Compatibility and documentation

No CLI, RPC or configuration changes. Preambles with quoted or renamed paths, mode changes and binary payloads are outside the supported subset. Index metadata is syntax-checked. The existing expected_sha256 guard remains authoritative for byte identity.

## Reference coding

XERJ found the main-branch patch_file definition and Goose crates/goose-cli/src/commands/review/handler.rs:1064. The peer excerpt concerned untracked files and offered no reusable hunk parser. Extended the DR04 parser in core/src/file_ops.rs:2025 and checked real native output from core/src/git_ops.rs:192–218. No peer code copied.

The first combined replay inherited an alternate Git index. Eight native
diff cases received empty patches because Git staged fixtures outside the
temporary repository. Clearing the override restored 32/32. The replay
now strips inherited Git variables for both processes. With explicit
alternate index, worktree and repository overrides, the combined worker
passed 32/32 and the overrides were untouched.
