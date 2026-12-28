# D114 · Branch identity

Linux, disposable Git repositories and home. Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, patched `2ee8a3f79eb734f6e22102c7064db1d1c52dc248`. Built both with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core`. Compared `harness-core -w REPO call --tool git_status --args '{}'` with `git status --porcelain=v1`. Both status commands and builds exited 0. No provider or CLI review commands used.

Initialize with git init -b newbranch. Base called the unborn branch HEAD (detached), then returned HEAD on detached checkout. Patched output agreed with git symbolic-ref -q --short HEAD before and after the first commit (newbranch). After git switch --detach, symbolic-ref exited 1 and status displayed HEAD (detached).

Permanent controls live in `core/src/git_ops.rs`. Independent review and installed acceptance pending.
