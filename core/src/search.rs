use ignore::WalkBuilder;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;

/// Maximum serialized result size for model-visible directory tools.
const MAX_MODEL_RESULT_BYTES: usize = 32 * 1024;
const MAX_LISTED_ENTRIES: usize = 512;

fn json_string_bytes(value: &str) -> usize {
    2 + value
        .chars()
        .map(|ch| match ch {
            '"' | '\\' | '\u{0008}' | '\u{000c}' | '\n' | '\r' | '\t' => 2,
            ch if ch <= '\u{001f}' => 6,
            ch => ch.len_utf8(),
        })
        .sum::<usize>()
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ListDirArgs {
    #[serde(default = "default_dot")]
    pub path: String,
    #[serde(default = "default_max_depth")]
    pub max_depth: usize,
}

fn default_dot() -> String {
    ".".to_string()
}

fn default_max_depth() -> usize {
    3
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FileEntry {
    pub path: String,
    pub is_dir: bool,
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ListDirResult {
    pub base_path: String,
    pub total_entries: usize,
    pub entries: Vec<FileEntry>,
    pub truncated: bool,
    pub omitted_entries: usize,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SearchCodeArgs {
    pub query: String,
    #[serde(default)]
    pub is_regex: bool,
    #[serde(default = "default_max_results")]
    pub max_results: usize,
    pub file_pattern: Option<String>,
}

fn default_max_results() -> usize {
    50
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SearchMatch {
    pub file: String,
    pub line_number: usize,
    pub line_text: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SearchCodeResult {
    pub query: String,
    pub total_matches: usize,
    pub matches: Vec<SearchMatch>,
}

pub fn list_dir(args: ListDirArgs, base_dir: &Path) -> Result<ListDirResult, String> {
    let target = crate::file_ops::resolve_safe_path(base_dir, &args.path)?;
    if !target.exists() {
        return Err(format!("Path does not exist: {}", args.path));
    }

    let walker = WalkBuilder::new(&target)
        .max_depth(Some(args.max_depth))
        .hidden(true)
        .git_ignore(true)
        .build();

    let mut entries = Vec::new();
    let mut total_entries = 0;
    let mut result_bytes = json_string_bytes(&args.path) + 256;
    let mut omitted_entries = 0;

    for result in walker {
        match result {
            Ok(entry) => {
                let path = entry.path();
                if path == target {
                    continue;
                }

                let rel_path = path
                    .strip_prefix(base_dir)
                    .unwrap_or(path)
                    .to_string_lossy()
                    .replace('\\', "/");

                let metadata = entry.metadata().ok();
                let is_dir = metadata.as_ref().map(|m| m.is_dir()).unwrap_or(false);
                let size = metadata.as_ref().map(|m| m.len());
                total_entries += 1;
                // The fixed allowance covers the JSON field names, booleans, size and separators.
                let entry_bytes = json_string_bytes(&rel_path) + 64;
                if entries.len() >= MAX_LISTED_ENTRIES
                    || result_bytes + entry_bytes > MAX_MODEL_RESULT_BYTES
                {
                    omitted_entries += 1;
                    continue;
                }
                result_bytes += entry_bytes;
                entries.push(FileEntry {
                    path: rel_path,
                    is_dir,
                    size_bytes: if is_dir { None } else { size },
                });
            }
            Err(_) => {
                // Ignore unreadable files
                continue;
            }
        }
    }

    Ok(ListDirResult {
        base_path: args.path,
        total_entries,
        entries,
        truncated: omitted_entries > 0,
        omitted_entries,
    })
}

pub fn search_code(args: SearchCodeArgs, base_dir: &Path) -> Result<SearchCodeResult, String> {
    let pattern = if args.is_regex {
        Regex::new(&args.query).map_err(|e| format!("Invalid regex pattern: {e}"))?
    } else {
        Regex::new(&regex::escape(&args.query)).map_err(|e| format!("Regex escape error: {e}"))?
    };

    let file_filter = if let Some(ref fp) = args.file_pattern {
        Some(Regex::new(fp).map_err(|e| format!("Invalid file pattern regex: {e}"))?)
    } else {
        None
    };

    let walker = WalkBuilder::new(base_dir)
        .hidden(true)
        .git_ignore(true)
        .build();

    let mut matches = Vec::new();

    for result in walker {
        if matches.len() >= args.max_results {
            break;
        }

        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };

        if entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            let path = entry.path();

            let rel_path = path
                .strip_prefix(base_dir)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/");

            if let Some(ref filter) = file_filter {
                if !filter.is_match(&rel_path) {
                    continue;
                }
            }

            // Read lines if text file
            if let Ok(file) = File::open(path) {
                let reader = BufReader::new(file);
                for (idx, line_res) in reader.lines().enumerate() {
                    if matches.len() >= args.max_results {
                        break;
                    }
                    if let Ok(line) = line_res {
                        if pattern.is_match(&line) {
                            matches.push(SearchMatch {
                                file: rel_path.clone(),
                                line_number: idx + 1,
                                line_text: line.trim().to_string(),
                            });
                        }
                    } else {
                        // Probably binary, break out of this file
                        break;
                    }
                }
            }
        }
    }

    Ok(SearchCodeResult {
        query: args.query,
        total_matches: matches.len(),
        matches,
    })
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FindFilesArgs {
    pub pattern: String,
    #[serde(default = "default_max_results")]
    pub max_results: usize,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FindFilesResult {
    pub pattern: String,
    pub total_matches: usize,
    pub files: Vec<String>,
}

/// Match bare globs at any depth. Only a complete ** component may span
/// directories, and **/ also matches a path with no directory prefix.
fn file_pattern(pattern: &str) -> Result<Regex, String> {
    if !pattern.contains(['*', '?']) {
        return Regex::new(&format!("(?i){}", regex::escape(pattern)))
            .map_err(|e| format!("Invalid pattern: {e}"));
    }

    let mut expression = String::from(r"(?is)\A");
    if !pattern.contains('/') {
        expression.push_str("(?:[^/]+/)*");
    }
    // A leading slash anchors at the workspace root. Trailing slashes
    // denote directories, which the file-only walk never emits.
    let mut components = pattern
        .strip_prefix('/')
        .unwrap_or(pattern)
        .split('/')
        .peekable();
    while let Some(part) = components.next() {
        if part == "**" {
            expression.push_str(if components.peek().is_some() {
                "(?:[^/]+/)*"
            } else {
                ".*"
            });
            continue;
        }
        expression.push_str(
            &regex::escape(part)
                .replace(r"\*", "[^/]*")
                .replace(r"\?", "[^/]"),
        );
        if components.peek().is_some() {
            expression.push('/');
        }
    }
    expression.push_str(r"\z");
    Regex::new(&expression).map_err(|e| format!("Invalid glob pattern: {e}"))
}

pub fn find_files(args: FindFilesArgs, base_dir: &Path) -> Result<FindFilesResult, String> {
    let pattern = args.pattern.trim();
    let regex_pattern = file_pattern(pattern)?;

    let walker = WalkBuilder::new(base_dir)
        .hidden(true)
        .git_ignore(true)
        .build();

    let mut matches = Vec::new();

    for result in walker {
        if matches.len() >= args.max_results {
            break;
        }

        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };

        if entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            let path = entry.path();
            let rel_path = path
                .strip_prefix(base_dir)
                .unwrap_or(path)
                .to_string_lossy()
                .to_string();

            // Use slash-separated patterns on all platforms. Keep the native
            // path for the result and leave backslashes in user input intact.
            let candidate = rel_path.replace(std::path::MAIN_SEPARATOR, "/");
            if regex_pattern.is_match(&candidate) {
                matches.push(rel_path);
            }
        }
    }

    Ok(FindFilesResult {
        pattern: args.pattern,
        total_matches: matches.len(),
        files: matches,
    })
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SearchSymbolsArgs {
    pub query: Option<String>,
    #[serde(default = "default_max_results")]
    pub max_results: usize,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SymbolEntry {
    pub file: String,
    pub line_number: usize,
    pub kind: String,
    pub symbol: String,
    pub signature: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SearchSymbolsResult {
    pub total_matches: usize,
    pub symbols: Vec<SymbolEntry>,
}

pub fn search_symbols(
    args: SearchSymbolsArgs,
    base_dir: &Path,
) -> Result<SearchSymbolsResult, String> {
    // Regex matching function, struct, class, interface, enum, def across major languages
    let symbol_regex = Regex::new(
        r"(?m)^\s*(?:pub\s+)?(?:async\s+)?(?:export\s+)?(?:default\s+)?(fn|function|def|class|struct|interface|trait|type|enum|func)\s+([A-Za-z0-9_]+)"
    ).map_err(|e| format!("Symbol regex error: {e}"))?;

    let filter_pattern = args.query.as_ref().map(|q| q.to_lowercase());

    let walker = WalkBuilder::new(base_dir)
        .hidden(true)
        .git_ignore(true)
        .build();

    let mut matches = Vec::new();

    for result in walker {
        if matches.len() >= args.max_results {
            break;
        }

        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };

        if entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            let path = entry.path();
            let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
            if !matches!(
                ext,
                "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go" | "c" | "cpp" | "h" | "hpp"
            ) {
                continue;
            }

            let rel_path = path
                .strip_prefix(base_dir)
                .unwrap_or(path)
                .to_string_lossy()
                .to_string();

            if let Ok(file) = File::open(path) {
                let reader = BufReader::new(file);
                for (idx, line_res) in reader.lines().enumerate() {
                    if matches.len() >= args.max_results {
                        break;
                    }
                    if let Ok(line) = line_res {
                        if let Some(caps) = symbol_regex.captures(&line) {
                            let kind = caps.get(1).map_or("", |m| m.as_str()).to_string();
                            let name = caps.get(2).map_or("", |m| m.as_str()).to_string();

                            if let Some(ref filter) = filter_pattern {
                                if !name.to_lowercase().contains(filter) {
                                    continue;
                                }
                            }

                            matches.push(SymbolEntry {
                                file: rel_path.clone(),
                                line_number: idx + 1,
                                kind,
                                symbol: name,
                                signature: line.trim().to_string(),
                            });
                        }
                    }
                }
            }
        }
    }

    Ok(SearchSymbolsResult {
        total_matches: matches.len(),
        symbols: matches,
    })
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FileTreeArgs {
    #[serde(default = "default_dot")]
    pub path: String,
    #[serde(default = "default_tree_depth")]
    pub max_depth: usize,
}

fn default_tree_depth() -> usize {
    3
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FileTreeResult {
    pub root: String,
    pub total_directories: usize,
    pub total_files: usize,
    pub tree: String,
    pub truncated: bool,
    pub omitted_entries: usize,
}

pub fn file_tree(args: FileTreeArgs, base_dir: &Path) -> Result<FileTreeResult, String> {
    let target = crate::file_ops::resolve_safe_path(base_dir, &args.path)?;
    if !target.exists() {
        return Err(format!("Path does not exist: {}", args.path));
    }

    let (mut total_dirs, mut total_files) = (0, 0);
    for entry in WalkBuilder::new(&target)
        .max_depth(Some(args.max_depth))
        .hidden(true)
        .git_ignore(true)
        .build()
        .flatten()
    {
        if entry.path() == target {
            continue;
        }
        if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            total_dirs += 1;
        } else {
            total_files += 1;
        }
    }
    struct TreeState {
        out: String,
        output_bytes: usize,
        truncated: bool,
        output_full: bool,
        included_entries: usize,
    }

    let initial_output = format!("{}\n", args.path);
    let initial_bytes = json_string_bytes(&initial_output) + json_string_bytes(&args.path) + 256;
    let mut state = TreeState {
        out: initial_output,
        output_bytes: initial_bytes,
        truncated: false,
        output_full: false,
        included_entries: 0,
    };

    fn build_tree(dir: &Path, prefix: &str, depth: usize, max_depth: usize, state: &mut TreeState) {
        if depth >= max_depth || state.output_full {
            return;
        }

        let walker = WalkBuilder::new(dir)
            .max_depth(Some(1))
            .hidden(true)
            .git_ignore(true)
            .build();
        let mut entries = BTreeMap::new();
        let mut directory_truncated = false;
        for entry in walker.flatten().filter(|entry| entry.path() != dir) {
            let path = entry.path().to_path_buf();
            if entries.len() < MAX_LISTED_ENTRIES {
                entries.insert(path, entry);
            } else {
                directory_truncated = true;
                let largest = entries.last_key_value().map(|(path, _)| path.clone());
                if largest.as_ref().is_some_and(|largest| path < *largest) {
                    entries.pop_last();
                    entries.insert(path, entry);
                }
            }
        }

        if directory_truncated {
            state.truncated = true;
        }
        let count = entries.len();

        for (i, entry) in entries.values().enumerate() {
            let is_last = i == count - 1 && !directory_truncated;
            let branch = if is_last { "└── " } else { "├── " };
            let child_prefix = if is_last { "    " } else { "│   " };

            let file_name = entry.file_name().to_string_lossy();
            let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);

            if is_dir {
                let line = format!("{}{}{}/\n", prefix, branch, file_name);
                if state.output_full
                    || state.output_bytes + json_string_bytes(&line) > MAX_MODEL_RESULT_BYTES
                {
                    state.truncated = true;
                    state.output_full = true;
                } else {
                    state.output_bytes += json_string_bytes(&line);
                    state.out.push_str(&line);
                    state.included_entries += 1;
                }
                let next_prefix = format!("{}{}", prefix, child_prefix);
                build_tree(entry.path(), &next_prefix, depth + 1, max_depth, state);
            } else {
                let line = format!("{}{}{}\n", prefix, branch, file_name);
                if state.output_full
                    || state.output_bytes + json_string_bytes(&line) > MAX_MODEL_RESULT_BYTES
                {
                    state.truncated = true;
                    state.output_full = true;
                } else {
                    state.output_bytes += json_string_bytes(&line);
                    state.out.push_str(&line);
                    state.included_entries += 1;
                }
            }
        }
    }

    build_tree(&target, "", 0, args.max_depth, &mut state);
    let mut output = state.out;
    let mut truncated = state.truncated;
    let included_entries = state.included_entries;
    let total_entries: usize = total_dirs + total_files;
    let omitted_entries = total_entries.saturating_sub(included_entries);
    truncated |= omitted_entries > 0;
    if truncated {
        output.push_str(&format!("\n[TRUNCATED: {omitted_entries} entries omitted; narrow the path or reduce max_depth]\n"));
    }

    Ok(FileTreeResult {
        root: args.path,
        total_directories: total_dirs,
        total_files,
        tree: output,
        truncated,
        omitted_entries,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File};
    use std::io::Write;

    #[test]
    fn test_file_tree_and_find_files() {
        let dir = std::env::temp_dir().join(format!("test_search_{}", std::process::id()));
        let sub = dir.join("src");
        fs::create_dir_all(&sub).unwrap();

        let mut f1 = File::create(sub.join("main.rs")).unwrap();
        writeln!(f1, "fn main() {{\n    println!(\"Hello\");\n}}").unwrap();

        let mut f2 = File::create(dir.join("README.md")).unwrap();
        writeln!(f2, "# Test Readme").unwrap();

        let tree_res = file_tree(
            FileTreeArgs {
                path: ".".into(),
                max_depth: 3,
            },
            &dir,
        )
        .unwrap();

        assert!(tree_res.total_files >= 2);
        assert!(tree_res.tree.contains("main.rs"));
        assert!(tree_res.tree.contains("README.md"));

        let found = find_files(
            FindFilesArgs {
                pattern: "*.rs".into(),
                max_results: 10,
            },
            &dir,
        )
        .unwrap();

        assert_eq!(found.files.len(), 1);
        assert!(found.files[0].ends_with("main.rs"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn wildcard_components_agree_with_ignore_file_matches() {
        use ignore::overrides::OverrideBuilder;

        for pattern in [
            "**/*.ts",
            "*.ts",
            "src/*.ts",
            "src/**/*.ts",
            "src/**",
            "src*",
            "/src/*.ts",
            "/*.ts",
            "src/*/",
            "**/",
            "a**b",
            "src/s?b.ts",
        ] {
            let mut builder = OverrideBuilder::new(".");
            builder
                .case_insensitive(true)
                .unwrap()
                .add(pattern)
                .unwrap();
            let oracle = builder.build().unwrap();
            let actual = file_pattern(pattern).unwrap();
            for path in [
                "root.ts",
                "src/sub.ts",
                "src/deep/sub.ts",
                "src/main.rs",
                "src1",
                "ab",
                "a12b",
                "a/b",
                "nested/abb",
                "nested/src/sub.ts",
            ] {
                assert_eq!(
                    actual.is_match(path),
                    oracle.matched(path, false).is_whitelist(),
                    "{pattern} against {path}"
                );
            }
        }
    }

    #[test]
    fn find_files_globs_respect_components_ignores_and_caps() {
        let dir = std::env::temp_dir().join(format!("find-globs-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        drop(git2::Repository::init(&dir).unwrap());
        fs::create_dir_all(dir.join("src/deep")).unwrap();
        fs::create_dir_all(dir.join(".hidden")).unwrap();
        fs::write(dir.join(".private.ts"), "").unwrap();
        fs::write(dir.join(".hidden/example.ts"), "").unwrap();
        for name in [
            "root.ts",
            "src/sub.ts",
            "src/deep/sub.ts",
            "src/main.rs",
            "ignored.ts",
        ] {
            fs::write(dir.join(name), "").unwrap();
        }
        fs::write(dir.join(".gitignore"), "ignored.ts\n").unwrap();
        let find = |pattern: &str, max_results| {
            let result = find_files(
                FindFilesArgs {
                    pattern: pattern.into(),
                    max_results,
                },
                &dir,
            )
            .unwrap();
            assert_eq!(result.total_matches, result.files.len());
            let mut names: Vec<_> = result.files.iter().map(|p| p.replace('\\', "/")).collect();
            names.sort();
            names
        };
        let all = ["root.ts", "src/deep/sub.ts", "src/sub.ts"];
        assert_eq!(find("**/*.ts", 10), all);
        assert_eq!(find("*.TS", 10), all);
        assert_eq!(find("src/*.ts", 10), ["src/sub.ts"]);
        assert_eq!(find("src/**/*.ts", 10), &all[1..]);
        assert_eq!(find("src/s?b.ts", 10), ["src/sub.ts"]);
        assert!(find("src?sub.ts", 10).is_empty());
        assert_eq!(find("src/deep", 10), ["src/deep/sub.ts"]);
        assert_eq!(find("*.rs", 10), ["src/main.rs"]);
        assert_eq!(find("src/**", 10).len(), 3);
        assert_eq!(find("**/*.ts", 1).len(), 1);
        assert!(find("**/*.ts", 0).is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn directory_results_are_bounded_and_report_omissions() {
        let dir = std::env::temp_dir().join(format!(
            "test_search_bounded_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        for index in 0..2_000 {
            fs::write(dir.join(format!("entry-{index:04}.txt")), b"").unwrap();
        }

        let listed = list_dir(
            ListDirArgs {
                path: ".".into(),
                max_depth: 1,
            },
            &dir,
        )
        .unwrap();
        assert_eq!(listed.total_entries, 2_000);
        assert!(listed.truncated);
        assert_eq!(
            listed.omitted_entries,
            listed.total_entries - listed.entries.len()
        );
        assert!(serde_json::to_vec(&listed).unwrap().len() <= MAX_MODEL_RESULT_BYTES);

        let tree = file_tree(
            FileTreeArgs {
                path: ".".into(),
                max_depth: 2,
            },
            &dir,
        )
        .unwrap();
        assert_eq!(tree.total_files, 2_000);
        assert!(tree.truncated);
        assert!(tree.omitted_entries > 0);
        assert!(tree.tree.contains("[TRUNCATED:"));
        assert!(serde_json::to_vec(&tree).unwrap().len() <= MAX_MODEL_RESULT_BYTES);

        fs::remove_dir_all(dir).unwrap();
    }
}
