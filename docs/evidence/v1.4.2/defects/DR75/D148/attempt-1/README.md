# D148 · Composer observations

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `634e34926f6b122f1bd3330de7d33028067d2ab5`. Linux, disposable home. Compiled a standalone Rust 2024 display probe against each composer.rs and the locked unicode-segmentation and unicode-width libraries. Both exited 0. The probe prints draft bytes and layout for manual comparison. SHA-256 `eb897e19c62dd4744ad183c32ea8a814ce5b1706f403950bbc4cb788ba56effa`.

At width 20, start with a followed by woman and laptop emoji. Press Left and insert U+200D. Base reported byte 8 and cell (0, 0). Backspace left a and the laptop. Patched output was byte 12 and cell (0, 3). Backspace left just a at byte 1 and cell (0, 1).

Deleting the newline between the joiner and laptop reproduced the same cursor defect and correction. Expanding a paste of a, newline, woman and joiner before the laptop changed from byte 9 and cell (0, 0) to byte 13 and cell (1, 2). Additional combining mark and arrow checks are in composer.rs.
