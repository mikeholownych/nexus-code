# D167 · Scroll beyond 65,535 rows

The previous DR84 head d83ae1165 still saturated the evidence offset at u16::MAX in core/src/bin/nexus_tui.rs:638. At 65,556 rows and 16 visible rows the last full viewport starts at 65,540.

Source d540a26761783e5c65e870a2ec3800581137fc55 caches wrapped rows for the current immutable selection and width, then renders only the visible slice. Memory for this cache scales with the selected detail. Home and End jump to the first and last viewport.

Follow the [snapshot procedure](../../D165/attempt-1/README.md#snapshot-procedure) with a fresh `HOME=$(mktemp -d)` and only the first activity. Set its detail to FirstMarker, ordinary rows and LastMarker on separate lines. At 100×30, check 65,534, 65,535, 65,536 and 65,556 total lines. Also use 33,000 intervening lines of 60 ASCII x characters at 58×14, then enlarge to 100×30. Enter shows the first marker, End shows the last, Up hides it, Down restores it and Home returns to the first. The last marker stays visible on enlargement.

The first narrow capture after one second preceded the first rendered detail (exit 1). The same session displayed both markers on navigation. Waiting for FirstMarker before navigating passed all five cases (exit 0). Repeated D166 with the updated binary. Both short lines remained visible after two Down events and the wrapped end marker remained visible after 50 Down events and enlargement.

In core, cargo build --locked --bin nexus-tui, cargo test --workspace --locked --no-run and cargo clippy --workspace --all-targets --locked -- -D warnings exited 0. NEXUS_FMT_BASE=b8f23fc22 make fmt-check exited 0. Automated test execution and installed qualification remain pending.
