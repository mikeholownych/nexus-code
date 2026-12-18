# D112 · Unmerged paths

Linux, disposable Git repositories and home. Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, patched `2ee8a3f79eb734f6e22102c7064db1d1c52dc248`. Built both with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core`. Compared `harness-core -w REPO call --tool git_status --args '{}'` with `git status --porcelain=v1`. Both status commands and builds exited 0. No provider or CLI review commands used.

Create conflicting edits of a on two branches and merge. Git reported UU a but base returned clean and total_changes 0. Patched output reported conflicted [a], dirty and total_changes 1. Also observed AA and UD with the same result on the patched build. Each abort returned clean. Repeating each merge and staging a resolution gave staged [a] and no conflicts. Committing returned clean.

Permanent controls live in `core/src/git_ops.rs`. Independent review and installed acceptance pending.
