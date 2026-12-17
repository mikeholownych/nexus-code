# D113 · Type changes

Linux, disposable Git repositories and home. Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, patched `2ee8a3f79eb734f6e22102c7064db1d1c52dc248`. Built both with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core`. Compared `harness-core -w REPO call --tool git_status --args '{}'` with `git status --porcelain=v1`. Both status commands and builds exited 0. No provider or CLI review commands used.

Replace a tracked file with a symlink to target. Git showed a worktree T then an index T after git add. Base returned clean twice. Patched output moved a from modified to staged and stayed dirty. Repeated from a committed symlink to a regular file. Restoring the index alone left modified [a]. Restoring the worktree as well returned clean.

Permanent controls live in `core/src/git_ops.rs`. Independent review and installed acceptance pending.
