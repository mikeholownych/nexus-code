//! Deterministic fuzzing entry points shared by the standalone `core/fuzz` libFuzzer binaries and
//! the `cargo test` regression suite (`core/tests/fuzz_targets.rs`).

use std::fs;
use std::path::Path;

use crate::file_ops::{PatchFileArgs, patch_file, resolve_safe_path, sha256_hex};
use crate::unified_diff;

const MAX_FUZZ_BYTES: usize = 64 * 1024;
const MAX_PATCH_CONTENT_BYTES: usize = 4 * 1024;

/// Exercise unified diff parsing and summary accessors on arbitrary UTF-8 and lossy byte slices.
pub fn fuzz_unified_diff(data: &[u8]) {
    let slice = &data[..data.len().min(MAX_FUZZ_BYTES)];
    if let Ok(utf8) = std::str::from_utf8(slice) {
        exercise_patch(utf8);
    }
    let lossy = String::from_utf8_lossy(slice);
    exercise_patch(lossy.as_ref());
}

fn exercise_patch(text: &str) {
    let patch = unified_diff::parse(text);
    let _total_lines = patch.line_count();
    for file in &patch.files {
        let _path = file.path();
        let _counts = file.counts();
        let _lines = file.line_count();
        for hunk in &file.hunks {
            let (start, end) = hunk.old_span();
            assert!(
                start <= end,
                "invalid hunk old_span: start={start} > end={end}"
            );
        }
    }
}

/// Exercise `file_ops::resolve_safe_path` and verify any `Ok` resolution remains strictly inside
/// `workspace_canon` and never escapes into `outside_canon`.
pub fn fuzz_safe_path(data: &[u8], workspace: &Path, outside_canon: Option<&Path>) {
    let slice = &data[..data.len().min(4096)];
    let workspace_canon = workspace
        .canonicalize()
        .expect("fuzz workspace must canonicalize");

    if let Ok(utf8) = std::str::from_utf8(slice) {
        check_safe_path(utf8, &workspace_canon, outside_canon);
    }
    let lossy = String::from_utf8_lossy(slice);
    check_safe_path(lossy.as_ref(), &workspace_canon, outside_canon);
}

fn check_safe_path(candidate: &str, workspace_canon: &Path, outside_canon: Option<&Path>) {
    if let Ok(resolved) = resolve_safe_path(workspace_canon, candidate) {
        let raw = resolved.to_string_lossy();
        assert!(!raw.contains('\0'), "resolved path contained NUL byte");
        assert!(
            resolved.starts_with(workspace_canon),
            "resolve_safe_path escaped workspace: {} not under {}",
            resolved.display(),
            workspace_canon.display()
        );
        if let Some(outside) = outside_canon {
            assert!(
                !resolved.starts_with(outside),
                "resolve_safe_path reached external directory: {}",
                resolved.display()
            );
        }
        if resolved.exists()
            && let Ok(canon) = resolved.canonicalize()
        {
            assert!(
                canon.starts_with(workspace_canon),
                "existing resolved path symlink-escaped workspace: {}",
                canon.display()
            );
            if let Some(outside) = outside_canon {
                assert!(
                    !canon.starts_with(outside),
                    "existing resolved path canonicalized into external directory: {}",
                    canon.display()
                );
            }
        }
    }
}

/// Exercise `file_ops::patch_file` with attacker-controlled path, file contents, patch body, and
/// expected-sha256 flags while enforcing postconditions and outside-canary integrity.
pub fn fuzz_patch_file(
    data: &[u8],
    workspace: &Path,
    canary_path: Option<&Path>,
    canary_expected: Option<&[u8]>,
) {
    let slice = &data[..data.len().min(MAX_PATCH_CONTENT_BYTES * 2)];
    let flags = slice.first().copied().unwrap_or(0);
    let body = slice.get(1..).unwrap_or(&[]);

    // Split bytes deterministically into (rel_path, seed_content, patch_text).
    let (head, patch_bytes) = split_on_zero(body);
    let (path_bytes, seed_bytes) = split_on_zero(head);

    let rel_path = if flags & 1 == 0 {
        "target.txt".to_string()
    } else {
        let candidate = String::from_utf8_lossy(&path_bytes[..path_bytes.len().min(256)]);
        if candidate.is_empty() {
            "target.txt".to_string()
        } else {
            candidate.into_owned()
        }
    };

    let seed_len = seed_bytes.len().min(MAX_PATCH_CONTENT_BYTES);
    let seed = &seed_bytes[..seed_len];
    let target_file = workspace.join("target.txt");
    fs::write(&target_file, seed).expect("fuzz workspace seed write must succeed");

    let expected_sha256 = if (flags & 2) != 0 {
        Some(sha256_hex(seed))
    } else if (flags & 4) != 0 {
        Some("0000000000000000000000000000000000000000000000000000000000000000".to_string())
    } else {
        None
    };

    let patch = String::from_utf8_lossy(patch_bytes).into_owned();
    let result = patch_file(
        PatchFileArgs {
            path: rel_path.clone(),
            patch,
            expected_sha256,
        },
        workspace,
    );

    if let Ok(applied) = result {
        assert!(
            applied.applied_hunks <= applied.total_hunks,
            "applied_hunks ({}) exceeded total_hunks ({})",
            applied.applied_hunks,
            applied.total_hunks
        );
        if let Some(reported_hash) = applied.content_sha256
            && let Ok(actual_bytes) = fs::read(workspace.join(&applied.path))
        {
            assert_eq!(
                reported_hash,
                sha256_hex(&actual_bytes),
                "patch_file returned stale SHA-256"
            );
        }
    }

    if let (Some(canary), Some(expected)) = (canary_path, canary_expected) {
        let actual = fs::read(canary).expect("outside canary must stay readable");
        assert_eq!(actual.as_slice(), expected, "outside canary modified!");
    }
}

fn split_on_zero(bytes: &[u8]) -> (&[u8], &[u8]) {
    if let Some(pos) = bytes.iter().position(|b| *b == 0) {
        (&bytes[..pos], &bytes[pos + 1..])
    } else {
        let mid = bytes.len() / 2;
        (&bytes[..mid], &bytes[mid..])
    }
}
