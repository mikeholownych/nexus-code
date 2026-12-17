# D116 · Path encoding

Linux, disposable Git repositories and home. Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, patched `2ee8a3f79eb734f6e22102c7064db1d1c52dc248`. Built both with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core`. Compared `harness-core -w REPO call --tool git_status --args '{}'` with `git status --porcelain=v1`. Both status commands and builds exited 0. No provider or CLI review commands used.

Create names with ASCII prefix bad ending in bytes FE and FF. Stage both, then modify both. Base returned pairs of empty strings in untracked, staged and modified. Patched output retained distinct octal suffixes 376 and 377 in double-quoted paths, including after committing and editing again. A literal quoted lookalike with a backslash remained distinct. The UTF-8 name café remained unchanged.

Permanent controls live in `core/src/git_ops.rs`. Independent review and installed acceptance pending.
