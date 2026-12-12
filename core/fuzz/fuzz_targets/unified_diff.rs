#![no_main]

use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    harness_core::fuzz_harness::fuzz_unified_diff(data);
});
