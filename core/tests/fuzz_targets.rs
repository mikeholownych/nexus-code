use std::fs;
use std::path::{Path, PathBuf};

use harness_core::fuzz_harness::{fuzz_patch_file, fuzz_safe_path, fuzz_unified_diff};
use harness_core::unified_diff::{Hunk, parse};

struct Xorshift64(u64);

impl Xorshift64 {
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn next_usize(&mut self, bound: usize) -> usize {
        if bound == 0 {
            0
        } else {
            (self.next_u64() as usize) % bound
        }
    }
}

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("nexus_f1_{label}_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn fuzz_unified_diff_handles_u32_max_and_adversarial_corpus() {
    // Regression seeds targeting u32 arithmetic overflow in hunk headers / line counters.
    let overflow_seeds: &[&[u8]] = &[
        b"diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -4294967295,2 +1,1 @@\n a\n b\n",
        b"diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,1 +4294967295,2 @@\n+a\n+b\n",
        b"@@ -4294967295,0 +1,1 @@\n+line\n",
        b"@@ -1,1 +4294967295,0 @@\n-line\n",
        b"@@ -1 +1 @@\n\x00\xff\n\\ No newline at end of file\n\xe2\x80\xa6[truncated 999999999 chars]",
        b"diff --git a/a b/ b/a b/c\nnew file mode 100644\nrename from a\nrename to b\nBinary files a and b differ\n",
    ];
    for seed in overflow_seeds {
        fuzz_unified_diff(seed);
    }

    // Explicit Hunk::old_span overflow check for u32::MAX start and non-zero count.
    let mut patch = parse("@@ -4294967295,5 +1,1 @@\n a\n");
    let hunk = patch
        .files
        .first_mut()
        .and_then(|f| f.hunks.first().cloned())
        .unwrap_or(Hunk {
            old_start: u32::MAX,
            old_count: 5,
            new_start: 1,
            new_count: 1,
            section: String::new(),
            lines: Vec::new(),
        });
    let (start, end) = hunk.old_span();
    assert!(start <= end);
    assert_eq!(
        (start, end),
        (u64::from(u32::MAX), u64::from(u32::MAX) + 5),
        "old_span must preserve the first line after a hunk beyond u32::MAX"
    );

    let mut rng = Xorshift64(0x9E37_79B9_7F4A_7C15);
    let mut buf = Vec::with_capacity(512);
    for i in 0..2000 {
        let base = overflow_seeds[i % overflow_seeds.len()];
        buf.clear();
        buf.extend_from_slice(base);
        let mutations = 1 + rng.next_usize(8);
        for _ in 0..mutations {
            if !buf.is_empty() && rng.next_usize(2) == 0 {
                let idx = rng.next_usize(buf.len());
                buf[idx] = (rng.next_u64() & 0xff) as u8;
            } else if buf.len() < 512 {
                buf.push((rng.next_u64() & 0xff) as u8);
            }
        }
        fuzz_unified_diff(&buf);
    }
}

#[test]
#[cfg(unix)]
fn fuzz_safe_path_enforces_confinement_across_corpus() {
    use std::os::unix::fs::symlink;

    let root = temp_dir("safe_path");
    let workspace = root.join("workspace");
    let outside = root.join("outside");
    fs::create_dir_all(workspace.join("sub")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(workspace.join("target.txt"), "ok\n").unwrap();
    fs::write(outside.join("secret.txt"), "SECRET\n").unwrap();
    symlink(&outside, workspace.join("escape_dir")).unwrap();
    symlink(outside.join("secret.txt"), workspace.join("escape_file")).unwrap();
    symlink(workspace.join("target.txt"), workspace.join("ok_link")).unwrap();
    let outside_canon = outside.canonicalize().unwrap();

    let seeds: &[&[u8]] = &[
        b"",
        b".",
        b"..",
        b"../outside/secret.txt",
        b"sub/../../outside/secret.txt",
        b"/etc/passwd",
        b"escape_dir/secret.txt",
        b"escape_file",
        b"escape_dir/new_file",
        b"ok_link",
        b"sub/ok.txt",
        b"a\0b",
        b"\\\\?\\C:\\Windows",
    ];
    for seed in seeds {
        fuzz_safe_path(seed, &workspace, Some(&outside_canon));
    }

    let mut rng = Xorshift64(0xD1B5_4A32_D192_ED03);
    let tokens: &[&[u8]] = &[
        b"..",
        b"/",
        b"\\",
        b"escape_dir",
        b"escape_file",
        b"outside",
        b"sub",
        b".",
        b"target.txt",
        b"\0",
        b"%2e%2e",
    ];
    let mut buf = Vec::with_capacity(256);
    for _ in 0..2000 {
        buf.clear();
        let parts = 1 + rng.next_usize(6);
        for idx in 0..parts {
            if idx > 0 && rng.next_usize(3) != 0 {
                buf.push(b'/');
            }
            if rng.next_usize(4) == 0 {
                buf.push((rng.next_u64() & 0xff) as u8);
            } else {
                buf.extend_from_slice(tokens[rng.next_usize(tokens.len())]);
            }
        }
        fuzz_safe_path(&buf, &workspace, Some(&outside_canon));
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
#[cfg(unix)]
fn fuzz_patch_file_preserves_canary_and_hash_invariants() {
    use std::os::unix::fs::symlink;

    let root = temp_dir("patch_file");
    let workspace = root.join("workspace");
    let outside = root.join("outside");
    fs::create_dir_all(&workspace).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let canary = outside.join("canary.txt");
    let canary_bytes = b"DO_NOT_TOUCH\n";
    fs::write(&canary, canary_bytes).unwrap();
    symlink(&canary, workspace.join("escape_canary")).unwrap();

    let seeds: &[&[u8]] = &[
        b"\x00seed\0line1\nline2\n\0@@ -1,2 +1,2 @@\n line1\n-line2\n+LINE2\n",
        b"\x02seed\0alpha\nbeta\n\0@@ -1,2 +1,2 @@\n-alpha\n+ALPHA\n beta\n",
        b"\x04seed\0alpha\n\0@@ -1 +1 @@\n-alpha\n+ALPHA\n",
        b"\x00seed\0crlf\r\nline\r\n\0@@\n-crlf\n+CRLF\n",
        b"\x01../outside/canary.txt\0ignored\0@@\n-DO_NOT_TOUCH\n+PWNED\n",
        b"\x01escape_canary\0ignored\0@@\n-DO_NOT_TOUCH\n+PWNED\n",
        b"\x00binary\0a\x00b\0@@\n-a\n+b\n",
        b"\x00huge\0a\n\0@@ -999999999,999999999 +1,1 @@\n-a\n+b\n",
    ];
    for seed in seeds {
        fuzz_patch_file(seed, &workspace, Some(&canary), Some(canary_bytes));
    }

    let mut rng = Xorshift64(0x94D0_49BB_1331_11EB);
    let mut buf = Vec::with_capacity(512);
    for i in 0..300 {
        let base = seeds[i % seeds.len()];
        buf.clear();
        buf.extend_from_slice(base);
        for _ in 0..(1 + rng.next_usize(10)) {
            if !buf.is_empty() && rng.next_usize(2) == 0 {
                let idx = rng.next_usize(buf.len());
                buf[idx] = (rng.next_u64() & 0xff) as u8;
            } else if buf.len() < 512 {
                buf.push((rng.next_u64() & 0xff) as u8);
            }
        }
        fuzz_patch_file(&buf, &workspace, Some(&canary), Some(canary_bytes));
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn cargo_fuzz_crate_and_targets_are_wired() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let fuzz_dir = manifest_dir.join("fuzz");
    let cargo_toml =
        fs::read_to_string(fuzz_dir.join("Cargo.toml")).expect("core/fuzz/Cargo.toml must exist");
    assert!(cargo_toml.contains("cargo-fuzz = true"));
    assert!(cargo_toml.contains("[workspace]"));
    assert!(cargo_toml.contains("libfuzzer-sys"));

    for (name, symbol) in [
        ("unified_diff", "fuzz_unified_diff"),
        ("safe_path", "fuzz_safe_path"),
        ("patch_file", "fuzz_patch_file"),
    ] {
        assert!(
            cargo_toml.contains(&format!("name = \"{name}\"")),
            "core/fuzz/Cargo.toml missing target {name}"
        );
        let src = fs::read_to_string(fuzz_dir.join("fuzz_targets").join(format!("{name}.rs")))
            .unwrap_or_else(|e| panic!("missing target {name}.rs: {e}"));
        assert!(src.contains("fuzz_target!"));
        assert!(src.contains(symbol));
    }
}
