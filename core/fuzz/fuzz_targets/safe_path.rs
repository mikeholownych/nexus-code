#![no_main]

use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;

use libfuzzer_sys::fuzz_target;

fn sandbox_dirs() -> &'static (PathBuf, PathBuf) {
    static DIRS: OnceLock<(PathBuf, PathBuf)> = OnceLock::new();
    DIRS.get_or_init(|| {
        let root =
            std::env::temp_dir().join(format!("nexus_fuzz_safe_path_{}", std::process::id()));
        let workspace = root.join("workspace");
        let outside = root.join("outside");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(workspace.join("sub")).expect("create fuzz workspace");
        fs::create_dir_all(&outside).expect("create fuzz outside dir");
        fs::write(workspace.join("target.txt"), "ok\n").expect("seed target");
        fs::write(outside.join("secret.txt"), "secret\n").expect("seed secret");
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let _ = symlink(&outside, workspace.join("escape_dir"));
            let _ = symlink(outside.join("secret.txt"), workspace.join("escape_file"));
        }
        (
            workspace,
            outside.canonicalize().expect("canonicalize outside"),
        )
    })
}

fuzz_target!(|data: &[u8]| {
    let (workspace, outside_canon) = sandbox_dirs();
    harness_core::fuzz_harness::fuzz_safe_path(data, workspace, Some(outside_canon));
});
