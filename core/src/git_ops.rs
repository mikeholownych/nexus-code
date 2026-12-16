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

/**
 * Query repository status natively via git2 (Candidate #06)
 */
pub fn git_status(base_dir: &Path) -> Result<GitStatusResult, String> {
    let repo = open_workspace_repo(base_dir)?;

    let head_branch = repo
        .head()
        .ok()
        .and_then(|h| h.shorthand().ok().map(|s| s.to_string()))
        .unwrap_or_else(|| "HEAD (detached)".to_string());

    let mut opts = StatusOptions::new();
    opts.include_untracked(true).recurse_untracked_dirs(true);

    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|e| format!("Failed to query git statuses: {e}"))?;

    let mut staged = Vec::new();
    let mut modified = Vec::new();
    let mut untracked = Vec::new();

    for entry in statuses.iter() {
        let status = entry.status();
        let path = entry.path().unwrap_or("").to_string();

        if status.is_index_new() || status.is_index_modified() || status.is_index_deleted() {
            staged.push(path.clone());
        }
        if status.is_wt_modified() || status.is_wt_deleted() {
            modified.push(path.clone());
        }
        if status.is_wt_new() {
            untracked.push(path);
        }
    }

    let total = staged.len() + modified.len() + untracked.len();
    Ok(GitStatusResult {
        branch: head_branch,
        is_clean: total == 0,
        staged,
        modified,
        untracked,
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
        diff_opts.pathspec(filter);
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
                    .ok_or_else(|| format!("Commit {id} timestamp outside ISO calendar range"))?,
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
    use super::*;
    use std::fs;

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
    fn dr61_git_and_file_times_represent_the_same_instant() {
        use harness_core::file_ops::{FileInfoArgs, file_info};
        use std::time::{Duration, UNIX_EPOCH};

        let dir = std::env::temp_dir().join(format!("nexus-iso-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let info = || {
            file_info(
                FileInfoArgs {
                    path: "sample".into(),
                },
                &dir,
            )
            .unwrap()
        };
        assert!(info().modified_iso.is_none());
        let seconds = 951_827_696; // 2000-02-29T12:34:56Z
        let file = fs::File::create(dir.join("sample")).unwrap();
        file.set_modified(UNIX_EPOCH + Duration::from_secs(seconds))
            .unwrap();
        drop(file);
        let repo = Repository::init(&dir).unwrap();
        let tree = repo
            .find_tree(repo.treebuilder(None).unwrap().write().unwrap())
            .unwrap();
        let time = git2::Time::new(seconds as i64, 345);
        let who = git2::Signature::new("Fixture", "test@example.invalid", &time).unwrap();
        repo.commit(Some("HEAD"), &who, &who, "test", &tree, &[])
            .unwrap();
        let log = git_log(GitLogArgs { max_commits: 1 }, &dir).unwrap();
        let modified = info().modified_iso.unwrap();
        let committed = &log.commits[0].time_iso;
        assert_eq!(committed, "2000-02-29T12:34:56Z");
        assert_eq!(&modified, committed);
        #[cfg(unix)]
        assert!(
            std::process::Command::new("python3")
                .args([
                    "-I",
                    "-c",
                    r#"
from datetime import datetime, timezone
import sys
for text in sys.argv[1:]:
    value = datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    assert value.timestamp() == 951827696
"#,
                    committed,
                    &modified
                ])
                .status()
                .unwrap()
                .success()
        );
        drop(tree);
        drop(repo);
        fs::remove_dir_all(dir).unwrap();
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
