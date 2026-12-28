# Persistent worker startup and lifecycle

Linux, disposable workspace and home. Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `ee71525ad25b9fbada5e879d2eb5a90d214f6adb`. Built with `cargo build --locked --manifest-path core/Cargo.toml --bin harness-core` (exit 0). Direct RPC driver SHA-256 `1a7b40bc73f8e6407fe1ccdb10f86df250e4da4b1edf37db7330894357a90854`, Node control `00034c2e7fc2f3212183f9fad7ace3b8f94474ec05d910451deb678885de6509`. Workers exited 0. CI, installed acceptance and independent review pending.

Send six background commands to one worker, alternating unnamed and named. Record each shell PID before exec of sleep 0.4. After 600 ms inspect process state before calling list_services. Base retained six zombies and three stale names. Patched worker had zero remaining processes and zero names. Node 22.22.2 and 24.21.0 each confirmed that a named two-second sleep survived end_background, appeared in list_services and allowed clean shutdown.
