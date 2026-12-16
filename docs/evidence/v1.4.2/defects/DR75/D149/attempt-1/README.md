# D149 · Composer observations

Base , source . Linux, disposable home. Compiled a standalone Rust 2024 display probe against each composer.rs and the locked unicode-segmentation and unicode-width libraries. Both exited 0. The probe prints draft bytes and layout for manual comparison. SHA-256 .

At width 5, insert abc, newline, xyz. Press Up then End, then Right. Base changed from three rows to two, removing the blank middle row while the cursor stayed at cell (1, 0). Patched rows stayed abc and xyz at both byte 3 and byte 4.

An extended display probe on the patched build substituted a界 for abc. It retained the trailing cursor row at true end of input, and two rows at both byte 4 and byte 5 with the cursor at cell (1, 0).
