#![no_main]

use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;

use libfuzzer_sys::fuzz_target;

const CANARY_BYTES: &[u8] = b"DO_NOT_TOUCH\n";

fn patch_sandbox() -> &'static (PathBuf, PathBuf) {
    static DIRS: OnceLock<(PathBuf, PathBuf)> = OnceLock::new();
    DIRS.get_or_init(|| {
        let root =
            std::env::temp_dir().join(format!("nexus_fuzz_patch_file_{}", std::process::id()));
        let workspace = root.join("workspace");
        let outside = root.join("outside");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&workspace).expect("create patch fuzz workspace");
        fs::create_dir_all(&outside).expect("create patch fuzz outside");
        let canary = outside.join("canary.txt");
        fs::write(&canary, CANARY_BYTES).expect("seed canary");
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let _ = symlink(&canary, workspace.join("escape_canary"));
        }
        (workspace, canary)
    })
}

fuzz_target!(|data: &[u8]| {
    let (workspace, canary) = patch_sandbox();
    harness_core::fuzz_harness::fuzz_patch_file(data, workspace, Some(canary), Some(CANARY_BYTES));
});
