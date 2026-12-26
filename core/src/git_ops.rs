use git2::{DiffOptions, Repository, RepositoryOpenFlags, StatusOptions};
use serde::{Deserialize, Serialize};
use std::path::Path;

/// Maximum serialized result size for the model-visible diff tool.
const MAX_MODEL_RESULT_BYTES: usize = 32 * 1024;
const DIFF_METADATA_RESERVE_BYTES: usize = 256;

#[derive(Debug, Serialize, Deserialize)]
pub struct GitStatusResult {
    pub branch: String,
    pub is_clean: bool,
    pub staged: Vec<String>,
    pub modified: Vec<String>,
    pub untracked: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicted: Vec<String>,
    /// Category entries, so a path changed in both index and worktree counts twice.
    pub total_changes: usize,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GitDiffArgs {
    #[serde(default)]
    pub staged: bool,
    pub path_filter: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GitDiffResult {
    pub staged: bool,
    pub diff: String,
    pub files_changed: usize,
    pub truncated: bool,
    pub omitted_bytes: usize,
}

fn append_bounded_diff_part(
    part: &str,
    output: &mut String,
    encoded_bytes: &mut usize,
    truncated: &mut bool,
    omitted_bytes: &mut usize,
) {
    if *truncated {
        *omitted_bytes += part.len();
        return;
    }
    let available = MAX_MODEL_RESULT_BYTES - DIFF_METADATA_RESERVE_BYTES;
    let mut prefix_end = 0;
    for (index, ch) in part.char_indices() {
        let encoded = match ch {
            '"' | '\\' | '\u{0008}' | '\u{000c}' | '\n' | '\r' | '\t' => 2,
            ch if ch <= '\u{001f}' => 6,
            ch => ch.len_utf8(),
        };
        if *encoded_bytes + encoded > available {
            break;
        }
        prefix_end = index + ch.len_utf8();
        *encoded_bytes += encoded;
    }
    output.push_str(&part[..prefix_end]);
    if prefix_end < part.len() {
        *omitted_bytes += part.len() - prefix_end;
        *truncated = true;
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GitLogArgs {
    #[serde(default = "default_max_commits")]
    pub max_commits: usize,
}

fn default_max_commits() -> usize {
    10
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GitCommitEntry {
    pub id: String,
    pub author: String,
    pub summary: String,
    pub time_iso: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GitLogResult {
    pub commits: Vec<GitCommitEntry>,
    pub total_returned: usize,
}

/**
 * Opens the Git repository strictly at `base_dir` without walking parent directories (Decision #6 / F-09).
 * Supports both normal repositories (`.git/` directory) and linked Git worktrees (`.git` file) whose
 * workdir resolves to `base_dir`, while refusing to discover ancestor repositories outside the workspace.
 */
fn open_workspace_repo(base_dir: &Path) -> Result<Repository, String> {
    let canonical_base = std::fs::canonicalize(base_dir)
        .map_err(|e| format!("Failed to resolve workspace directory: {e}"))?;
    let empty_ceilings: [&std::ffi::OsStr; 0] = [];
    let repo = Repository::open_ext(
        &canonical_base,
        RepositoryOpenFlags::NO_SEARCH,
        empty_ceilings,
    )
    .map_err(|e| {
        format!("No git repository at workspace root (parent-directory discovery disabled): {e}")
    })?;
    if let Some(workdir) = repo.workdir() {
        let canonical_workdir = std::fs::canonicalize(workdir)
            .map_err(|e| format!("Failed to resolve repository workdir: {e}"))?;
        if canonical_workdir != canonical_base {
            return Err(format!(
                "Security Violation: Git repository workdir '{}' escapes workspace boundary '{}'.",
                canonical_workdir.display(),
                canonical_base.display()
            ));
        }
    }
    Ok(repo)
}

/// Preserve ordinary UTF-8 names. Reserve a leading quote for Git-style
/// quoted byte strings so that a literal spelling cannot impersonate one.
fn status_path(bytes: &[u8]) -> String {
    use std::fmt::Write;
    if let Ok(name) = std::str::from_utf8(bytes)
        && !name.starts_with('"')
    {
        return name.to_owned();
    }
    let mut quoted = String::from("\"");
    for &byte in bytes {
        match byte {
            b'"' | b'\\' => {
                quoted.push('\\');
                quoted.push(byte as char);
            }
            b' '..=b'~' => quoted.push(byte as char),
            _ => write!(quoted, "\\{byte:03o}").expect("writing a string"),
        }
    }
    quoted.push('"');
    quoted
}

/**
 * Query repository status natively via git2 (Candidate #06)
 */
pub fn git_status(base_dir: &Path) -> Result<GitStatusResult, String> {
    let repo = open_workspace_repo(base_dir)?;

    // Follow symbolic links individually. An unborn branch has no final
    // reference to resolve, but the last symbolic target still names it.
    let mut head = repo
        .find_reference("HEAD")
        .map_err(|e| format!("Cannot read HEAD: {e}"))?;
    let mut head_branch = "HEAD (detached)".to_owned();
    let mut visited = std::collections::HashSet::new();
    while let Some(target) = head.symbolic_target_bytes() {
        head_branch = status_path(target.strip_prefix(b"refs/heads/").unwrap_or(target));
        let Ok(name) = std::str::from_utf8(target) else {
            break;
        };
        if !visited.insert(name.to_owned()) {
            return Err("Cyclic symbolic HEAD".to_owned());
        }
        match repo.find_reference(name) {
            Ok(next) => head = next,
            Err(e) if e.code() == git2::ErrorCode::NotFound => break,
            Err(e) => return Err(format!("Cannot read symbolic HEAD target: {e}")),
        }
    }

    // Rename detection stays off. A staged move is a deletion plus an addition.
    let mut opts = StatusOptions::new();
    opts.include_untracked(true).recurse_untracked_dirs(true);

    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|e| format!("Failed to query git statuses: {e}"))?;

    let mut staged = Vec::new();
    let mut modified = Vec::new();
    let mut untracked = Vec::new();
    let mut conflicted = Vec::new();

    for entry in statuses.iter() {
        let status = entry.status();
        let path = status_path(entry.path_bytes());

        if status.is_conflicted() {
            conflicted.push(path);
            continue;
        }

        if status.is_index_new()
            || status.is_index_modified()
            || status.is_index_deleted()
            || status.is_index_typechange()
        {
            staged.push(path.clone());
        }
        if status.is_wt_modified() || status.is_wt_deleted() || status.is_wt_typechange() {
            modified.push(path.clone());
        }
        if status.is_wt_new() {
            untracked.push(path);
        }
    }

    let total = staged.len() + modified.len() + untracked.len() + conflicted.len();
    Ok(GitStatusResult {
        branch: head_branch,
        is_clean: total == 0,
        staged,
        modified,
        untracked,
        conflicted,
        total_changes: total,
    })
}

/**
 * Generate repository diff natively via git2 (Candidate #06)
 */
pub fn git_diff(args: GitDiffArgs, base_dir: &Path) -> Result<GitDiffResult, String> {
    let repo = open_workspace_repo(base_dir)?;

    let mut diff_opts = DiffOptions::new();
    if let Some(ref filter) = args.path_filter {
        diff_opts
            .pathspec(filter)
            .map_err(|e| format!("Failed to set git diff path filter: {e}"))?;
    }

    let diff = if args.staged {
        let head_tree = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
        repo.diff_tree_to_index(head_tree.as_ref(), None, Some(&mut diff_opts))
    } else {
        repo.diff_index_to_workdir(None, Some(&mut diff_opts))
    }
    .map_err(|e| format!("Failed to compute git diff: {e}"))?;

    let mut diff_text = String::new();
    let mut files_changed = 0;
    let mut diff_json_bytes = 2;
    let mut truncated = false;
    let mut omitted_bytes = 0;

    let _ = diff.print(git2::DiffFormat::Patch, |_delta, _hunk, line| {
        let origin = line.origin();
        if matches!(origin, '+' | '-' | ' ') {
            append_bounded_diff_part(
                &origin.to_string(),
                &mut diff_text,
                &mut diff_json_bytes,
                &mut truncated,
                &mut omitted_bytes,
            );
        }
        if origin == 'F' {
            files_changed += 1;
        }
        let content = String::from_utf8_lossy(line.content());
        append_bounded_diff_part(
            content.as_ref(),
            &mut diff_text,
            &mut diff_json_bytes,
            &mut truncated,
            &mut omitted_bytes,
        );
        true
    });

    if truncated {
        diff_text.push_str(&format!("\n[TRUNCATED: {omitted_bytes} bytes omitted; use a path filter or inspect smaller changes]\n"));
    }

    Ok(GitDiffResult {
        staged: args.staged,
        diff: diff_text,
        files_changed,
        truncated,
        omitted_bytes,
    })
}

/**
 * Retrieve commit history log natively via git2 (Candidate #06)
 */
pub fn git_log(args: GitLogArgs, base_dir: &Path) -> Result<GitLogResult, String> {
    let repo = open_workspace_repo(base_dir)?;

    let mut revwalk = repo
        .revwalk()
        .map_err(|e| format!("Failed to initialize git revwalk: {e}"))?;
    revwalk
        .push_head()
        .map_err(|e| format!("Failed to push HEAD: {e}"))?;

    let mut commits = Vec::new();
    for id in revwalk.take(args.max_commits).flatten() {
        if let Ok(commit) = repo.find_commit(id) {
            let time_secs = commit.time().seconds();
            let summary_str = commit.summary().ok().flatten().unwrap_or("").to_string();
            commits.push(GitCommitEntry {
                id: id.to_string(),
                author: commit.author().name().unwrap_or("Unknown").to_string(),
                summary: summary_str,
                time_iso: harness_core::file_ops::format_utc_timestamp(time_secs)
                    .unwrap_or_else(|| "unavailable".to_string()),
            });
        }
    }

    Ok(GitLogResult {
        total_returned: commits.len(),
        commits,
    })
}

#[cfg(test)]
mod tests {
    include!("../tests/support/utc.rs");
    #[test]
    fn git_log_formats_commit_time_as_utc_with_offset() {
        let dir = std::env::temp_dir().join(format!("nexus-git-time-{}", std::process::id()));
        let repo = git2::Repository::init(&dir).unwrap();
        let tree_id = repo.index().unwrap().write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let signature =
            git2::Signature::new("Test", "test@example.invalid", &git2::Time::new(0, -300))
                .unwrap();
        repo.commit(Some("HEAD"), &signature, &signature, "initial", &tree, &[])
            .unwrap();
        let result = super::git_log(super::GitLogArgs { max_commits: 1 }, &dir).unwrap();
        assert_eq!(parse_utc_seconds(&result.commits[0].time_iso), Some(0));
        drop(tree);
        drop(repo);
        std::fs::remove_dir_all(dir).unwrap();
    }

    use super::*;
    use std::fs;

    struct Fixture(std::path::PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    impl Fixture {
        fn new() -> Self {
            use std::sync::atomic::{AtomicUsize, Ordering};
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "native-status-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            let fixture = Self(path);
            fixture.git(&["init", "-q", "-b", "newbranch"]);
            fixture
        }

        fn run(&self, args: &[&str]) -> std::process::Output {
            std::process::Command::new("git")
                .current_dir(&self.0)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", self.0.join(".git/unused-config"))
                .env_remove("GIT_DIR")
                .env_remove("GIT_INDEX_FILE")
                .env_remove("GIT_WORK_TREE")
                .args([
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@example.invalid",
                ])
                .args(args)
                .output()
                .unwrap()
        }

        fn git(&self, args: &[&str]) -> String {
            let out = self.run(args);
            assert!(
                out.status.success(),
                "{args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap()
        }

        fn commit(&self) {
            self.git(&["add", "-A"]);
            self.git(&["commit", "--allow-empty", "-qm", "fixture"]);
        }

        fn status(&self, porcelain: &str) -> GitStatusResult {
            assert_eq!(self.git(&["status", "--porcelain=v1"]), porcelain);
            let status = git_status(&self.0).unwrap();
            assert_eq!(status.is_clean, porcelain.is_empty());
            assert_eq!(status.total_changes, porcelain.lines().count());
            status
        }
    }

    #[test]
    fn symbolic_head_survives_the_first_commit_and_detach_is_explicit() {
        let f = Fixture::new();
        for committed in [false, true] {
            if committed {
                f.commit();
            }
            let branch = f.git(&["symbolic-ref", "--short", "HEAD"]);
            assert_eq!(f.status("").branch, branch.trim_end());
        }
        f.git(&["checkout", "--detach", "-q"]);
        assert!(!f.run(&["symbolic-ref", "-q", "HEAD"]).status.success());
        let status = f.status("");
        assert_eq!(status.branch, "HEAD (detached)");
        let legacy = serde_json::to_value(status).unwrap();
        assert!(legacy.get("conflicted").is_none());
        assert!(
            serde_json::from_value::<GitStatusResult>(legacy)
                .unwrap()
                .conflicted
                .is_empty()
        );
    }

    #[test]
    fn chained_head_uses_the_last_target_before_and_after_commit() {
        let f = Fixture::new();
        f.git(&["symbolic-ref", "refs/heads/newbranch", "refs/heads/actual"]);
        assert_eq!(f.status("").branch, "actual");
        f.commit();
        assert_eq!(f.status("").branch, "actual");
        f.git(&["symbolic-ref", "refs/heads/actual", "refs/heads/newbranch"]);
        assert!(git_status(&f.0).is_err());
    }

    #[test]
    fn category_counts_include_both_sides_of_moves_and_mixed_changes() {
        let f = Fixture::new();
        fs::write(f.0.join("a"), "original\n").unwrap();
        f.commit();
        f.git(&["mv", "a", "b"]);
        let moved = git_status(&f.0).unwrap();
        assert_eq!(moved.staged, ["a", "b"]);
        assert_eq!(moved.total_changes, 2);
        f.commit();
        fs::write(f.0.join("b"), "index\n").unwrap();
        f.git(&["add", "b"]);
        fs::write(f.0.join("b"), "working tree\n").unwrap();
        assert_eq!(f.git(&["status", "--porcelain=v1"]), "MM b\n");
        let mixed = git_status(&f.0).unwrap();
        assert_eq!(mixed.staged, ["b"]);
        assert_eq!(mixed.modified, ["b"]);
        assert_eq!(mixed.total_changes, 2);
    }

    #[test]
    fn remaining_conflict_stages_match_porcelain() {
        for (code, stages) in [("DD", 1), ("AU", 2), ("UA", 4), ("DU", 5)] {
            let f = Fixture::new();
            fs::write(f.0.join("a"), "base\n").unwrap();
            f.commit();
            let repo = open_workspace_repo(&f.0).unwrap();
            let mut index = repo.index().unwrap();
            let path = Path::new("a");
            let mut entry = index.get_path(path, 0).unwrap();
            index.remove_path(path).unwrap();
            for stage in 1..=3 {
                if stages & (1 << (stage - 1)) != 0 {
                    entry.flags = (entry.flags & !0x3000) | (stage << 12);
                    index.add(&entry).unwrap();
                }
            }
            index.write().unwrap();
            let status = f.status(&format!("{code} a\n"));
            assert_eq!(status.conflicted, ["a"]);
            assert!(status.modified.is_empty() && status.staged.is_empty());
        }
    }

    #[test]
    fn conflicts_remain_dirty_until_resolved_or_aborted() {
        for code in ["UU", "AA", "UD"] {
            let f = Fixture::new();
            let file = f.0.join("a");
            if code != "AA" {
                fs::write(&file, "base\n").unwrap();
            }
            f.commit();
            f.git(&["checkout", "-qb", "other"]);
            if code == "UD" {
                fs::remove_file(&file).unwrap();
            } else {
                fs::write(&file, "other\n").unwrap();
            }
            f.commit();
            f.git(&["checkout", "-q", "newbranch"]);
            fs::write(&file, "local\n").unwrap();
            f.commit();
            for abort in [true, false] {
                assert_eq!(f.run(&["merge", "other"]).status.code(), Some(1));
                let status = f.status(&format!("{code} a\n"));
                assert_eq!(status.conflicted, ["a"]);
                assert!(status.modified.is_empty() && status.staged.is_empty());
                if abort {
                    f.git(&["merge", "--abort"]);
                } else {
                    fs::write(&file, "resolved\n").unwrap();
                    f.git(&["add", "a"]);
                    let resolved = f.status("M  a\n");
                    assert!(resolved.conflicted.is_empty());
                    assert_eq!(resolved.staged, ["a"]);
                    f.commit();
                }
                assert!(f.status("").conflicted.is_empty());
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn file_and_link_changes_preserve_index_and_worktree_dimensions() {
        let f = Fixture::new();
        let file = f.0.join("a");
        fs::write(&file, "base").unwrap();
        f.commit();
        for link in [true, false] {
            fs::remove_file(&file).unwrap();
            if link {
                std::os::unix::fs::symlink("target", &file).unwrap();
            } else {
                fs::write(&file, "base").unwrap();
            }
            assert_eq!(f.status(" T a\n").modified, ["a"]);
            f.git(&["add", "a"]);
            assert_eq!(f.status("T  a\n").staged, ["a"]);
            f.commit();
            f.status("");
        }
        fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink("target", &file).unwrap();
        f.git(&["add", "a"]);
        f.git(&["restore", "--staged", "a"]);
        assert_eq!(f.status(" T a\n").modified, ["a"]);
        f.git(&["restore", "a"]);
        f.status("");
    }

    #[test]
    fn raw_bytes_and_literal_git_quotes_stay_distinct() {
        assert_eq!(status_path(b"bad\xfe"), r#""bad\376""#);
        assert_eq!(status_path(b"bad\xff"), r#""bad\377""#);
        assert_eq!(status_path(br#""bad\376""#), r#""\"bad\\376\"""#);
        assert_eq!(status_path("café".as_bytes()), "café");
    }

    #[cfg(unix)]
    #[test]
    fn raw_names_survive_each_status_dimension() {
        use std::os::unix::ffi::OsStrExt;
        let f = Fixture::new();
        // macOS rejects invalid UTF-8 at file creation. Exercise names that
        // could impersonate the quoted byte strings on that filesystem.
        #[cfg(target_os = "macos")]
        let (files, names) = (
            [br#""bad\376""#, br#""bad\377""#],
            [r#""\"bad\\376\"""#, r#""\"bad\\377\"""#],
        );
        #[cfg(not(target_os = "macos"))]
        let (files, names) = ([b"bad\xfe", b"bad\xff"], [r#""bad\376""#, r#""bad\377""#]);
        let write = |content: &str| {
            for bytes in files {
                fs::write(f.0.join(std::ffi::OsStr::from_bytes(bytes)), content).unwrap();
            }
        };
        let expected = |code: &str| format!("{code} {}\n{code} {}\n", names[0], names[1]);
        write("initial");
        assert_eq!(f.status(&expected("??")).untracked, names);
        f.git(&["add", "-A"]);
        assert_eq!(f.status(&expected("A ")).staged, names);
        f.commit();
        write("changed");
        assert_eq!(f.status(&expected(" M")).modified, names);
    }

    #[test]
    fn test_git_status_and_log() {
        let repo_path = Path::new("..");
        if let Ok(status) = git_status(repo_path) {
            assert!(!status.branch.is_empty());
        }
        if let Ok(log) = git_log(GitLogArgs { max_commits: 5 }, repo_path) {
            assert!(log.total_returned <= 5);
        }
    }

    #[test]
    fn large_diff_is_bounded_and_marks_omitted_bytes() {
        let repo_path = std::env::temp_dir().join(format!(
            "test_git_diff_bounded_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&repo_path).unwrap();
        let repo = Repository::init(&repo_path).unwrap();
        let file_path = repo_path.join("large.txt");
        fs::write(&file_path, "initial\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("large.txt")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let signature = repo
            .signature()
            .unwrap_or_else(|_| git2::Signature::now("Test", "test@example.invalid").unwrap());
        repo.commit(Some("HEAD"), &signature, &signature, "initial", &tree, &[])
            .unwrap();
        fs::write(
            &file_path,
            format!("{}\n", "x".repeat(MAX_MODEL_RESULT_BYTES * 4)),
        )
        .unwrap();

        let result = git_diff(
            GitDiffArgs {
                staged: false,
                path_filter: None,
            },
            &repo_path,
        )
        .unwrap();
        assert!(result.truncated);
        assert!(result.omitted_bytes > 0);
        assert!(result.diff.contains("[TRUNCATED:"));
        assert!(serde_json::to_vec(&result).unwrap().len() <= MAX_MODEL_RESULT_BYTES);

        drop(tree);
        drop(repo);
        fs::remove_dir_all(repo_path).unwrap();
    }

    #[test]
    fn git_discovery_does_not_escape_workspace_to_parent_repo() {
        let parent_repo = std::env::temp_dir().join(format!(
            "test_git_parent_boundary_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let nested_workspace = parent_repo.join("isolated-subdir");
        fs::create_dir_all(&nested_workspace).unwrap();
        let repo = Repository::init(&parent_repo).unwrap();
        fs::write(parent_repo.join("secret.txt"), "parent-secret\n").unwrap();

        // At parent repo root, git_status succeeds.
        assert!(git_status(&parent_repo).is_ok());

        // Inside a non-git subdirectory, git_status / git_diff / git_log must NOT discover the parent repo.
        let status_err = git_status(&nested_workspace).unwrap_err();
        assert!(
            status_err.contains("parent-directory discovery disabled"),
            "unexpected status error: {status_err}"
        );
        let diff_err = git_diff(
            GitDiffArgs {
                staged: false,
                path_filter: None,
            },
            &nested_workspace,
        )
        .unwrap_err();
        assert!(
            diff_err.contains("parent-directory discovery disabled"),
            "unexpected diff error: {diff_err}"
        );
        let log_err = git_log(GitLogArgs { max_commits: 5 }, &nested_workspace).unwrap_err();
        assert!(
            log_err.contains("parent-directory discovery disabled"),
            "unexpected log error: {log_err}"
        );

        drop(repo);
        fs::remove_dir_all(parent_repo).unwrap();
    }
}
