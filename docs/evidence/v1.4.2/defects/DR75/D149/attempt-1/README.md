# D149 · Composer observations

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `634e34926f6b122f1bd3330de7d33028067d2ab5`. Linux, disposable home. Compiled a standalone Rust 2024 display probe against each composer.rs and the locked unicode-segmentation and unicode-width libraries. Both exited 0. The probe prints draft bytes and layout for manual comparison. SHA-256 `eb897e19c62dd4744ad183c32ea8a814ce5b1706f403950bbc4cb788ba56effa`.

At width 5, insert abc, newline, xyz. Press Up then End, then Right. Base changed from three rows to two, removing the blank middle row while the cursor stayed at cell (1, 0). Patched rows stayed abc and xyz at both byte 3 and byte 4.

An extended display probe on the patched build substituted a界 for abc. It retained the trailing cursor row at true end of input, and two rows at both byte 4 and byte 5 with the cursor at cell (1, 0).
