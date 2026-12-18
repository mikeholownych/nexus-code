# DR57 · D106–108

Linux, disposable files-only workers with isolated HOME, XDG and Cargo target. Integrate after #1424. The selected base is `da4ac8588b0824574694205b86536ccde43a1348`. DR56 source is `172a75b62`. The edit fix is `d2999a1d3b4b74d15c0d2e27fbc70c476b378bec`. Git merge-tree with DR56 head `236b5e0cf` yielded `a715e93b06bc76eb39f7f4dc83a2cb39b1fe1d58` without conflicts.

Run from each source checkout’s repository root with the reviewed commit available locally. The base lacks the replay script, so extract the same check.py from the reviewed commit for every run (SHA-256 `f0a39f2b87714b9db913e9e593c88c75e9823058ddabcfd96c33be5ecc3b3537`).

```sh
scratch=$(mktemp -d) || exit 1
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export HOME="$scratch/home" CARGO_TARGET_DIR="$scratch/target"
export XDG_CONFIG_HOME="$HOME/.config" XDG_CACHE_HOME="$HOME/.cache"
export XDG_DATA_HOME="$HOME/.local/share" XDG_STATE_HOME="$HOME/.local/state"
mkdir -p "$HOME"
git show c36f051e19d22ad3288f1e03129753f159818a96:docs/evidence/v1.4.2/defects/DR57/check.py > "$scratch/check.py" || exit 1
(cd core && cargo build --locked --bin harness-core)
python3 "$scratch/check.py" "$CARGO_TARGET_DIR/debug/harness-core" > "$scratch/edits.jsonl"
```

Each row records the case, arguments, input, worker reply, output bytes in hex and assertion. Success requires the exact count and the SHA-256 of the resulting bytes. Refusal requires unchanged bytes. The base and DR56 each passed 11/21 and the script exited 1. The patched worker passed 21/21, script exit 0. Each worker exited 0.

- D106. Single replacement of aba in ababa wrote zba, and the Unicode overlap also wrote incorrectly. Both now refuse. Explicit replace_all consumes disjoint matches left to right.
- D107. An empty search wrote into the empty file in both modes and inserted between characters in nonempty files in replace_all mode. All six empty-target combinations now refuse. Deleting a nonempty snippet with an empty replacement succeeds.
- D108. Matching LF followed by b in a CRLF file produced 61 0d 0d 0a 63 0d 0a. The result is now 61 0d 0a 63 0d 0a. Complete matches in mixed files leave unrelated terminators intact. Searches matching only a partial terminator refuse before relaxed line matching.

A separate direct comparison used all strings of one through six characters over a and 雪, all distinct substrings of widths one through four and both modes. For single edits the oracle counted startswith at every offset and required exactly one match. For replace_all it used Python str.count and str.replace. Replacements were z. Compared count, disk bytes and digest for 2376 cases with zero differences, exit 0.

## Source gates

Keep the isolated environment above. Set CARGO_PROFILE_TEST_DEBUG and CARGO_PROFILE_DEV_DEBUG to 0 and CARGO_BUILD_JOBS to 4 for the new target. These all exited 0.

```sh
NEXUS_FMT_BASE=da4ac8588 make fmt-check
(cd core && cargo test --workspace --locked --no-run)
(cd core && cargo clippy --workspace --all-targets --locked -- -D warnings)
(cd core && cargo build --locked --bins)
```

Automated execution awaits suite coordination. No installed, remote or cross-platform acceptance is claimed.
