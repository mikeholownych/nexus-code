# D23 · Unicode search parity

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `09df1b318ac4ddf2b370a8901cdf8766b0fcfe77`. Linux, isolated home and temporary workspace. Build both with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core` (exit 0). Compare `harness-core -w REPO call -t trigram_search -a JSON` with a direct lowercase substring scan. Native calls exited 0. Probe SHA-256 `abb7a9fb5524aa7269be6f8eabfbbde813192966f7d8950cc4f705b0f12a527e`.

Restrict the search to inside, with another matching file outside. Write one line each for École, abc, İstanbul, Kite, CAFÉ, xy, ΟΣ and i followed by U+0307. Probe with é, École, école, éCOLE, İSTANBUL, i followed by U+0307 and s, kite, KITE, café, x, xy, ΟΣ, ος, İ, nothing and ABC.

Base matched the direct scan in 10 of 16 cases. The six misses examined zero candidates. The patch matched all 16. Separate patched controls found İstanbul with an expanding lowercase mapping and École on line 2 after a malformed UTF-8 first line. Both files required fallback. Inline controls also exercise a one-key budget. CI, review and installed acceptance pending.
