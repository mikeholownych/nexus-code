use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, Read};
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

use crate::file_ops::MAX_READ_BYTES;

/// Aggregate index budget per search. Per-file admission (MAX_READ_BYTES) does not bound the
/// inverted index: each distinct 3-byte window allocates a HashMap entry and a HashSet<PathBuf>,
/// so many files (or one adversarial file) can still exhaust the worker. `index_directory` stops
/// admitting files once the byte/file budget is reached, and `index_file` stops adding new trigram
/// keys once the entry budget is reached.
pub const MAX_INDEX_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_INDEX_ENTRIES: usize = 1_000_000;
pub const MAX_INDEX_FILES: usize = 50_000;

#[derive(Debug, Serialize, Deserialize)]
pub struct TrigramSearchArgs {
    pub query: String,
    pub path: Option<String>,
    #[serde(default = "default_max_results")]
    pub max_results: usize,
}

fn default_max_results() -> usize {
    50
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TrigramMatch {
    pub file: String,
    pub line_number: usize,
    pub line: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TrigramSearchResult {
    pub query: String,
    pub candidate_files_examined: usize,
    pub total_matches: usize,
    pub matches: Vec<TrigramMatch>,
}

/**
 * High-performance Inverted Trigram Index for Code Search Acceleration (Candidate #10)
 */
pub struct TrigramIndex {
    index: HashMap<[u8; 3], HashSet<PathBuf>>,
    indexed_files: HashSet<PathBuf>,
    /// Admitted files whose trigrams cannot safely rule out a match.
    scan_always: HashSet<PathBuf>,
    indexed_bytes: usize,
    max_index_bytes: usize,
    max_index_entries: usize,
    max_index_files: usize,
}

impl Default for TrigramIndex {
    fn default() -> Self {
        Self::new()
    }
}

impl TrigramIndex {
    pub fn new() -> Self {
        Self::with_limits(MAX_INDEX_BYTES, MAX_INDEX_ENTRIES, MAX_INDEX_FILES)
    }

    pub fn with_limits(
        max_index_bytes: usize,
        max_index_entries: usize,
        max_index_files: usize,
    ) -> Self {
        Self {
            index: HashMap::new(),
            indexed_files: HashSet::new(),
            scan_always: HashSet::new(),
            indexed_bytes: 0,
            max_index_bytes,
            max_index_entries,
            max_index_files,
        }
    }

    pub fn index_directory(&mut self, base_dir: &Path) {
        for entry in WalkDir::new(base_dir).into_iter().filter_map(|e| e.ok()) {
            if self.indexed_files.len() >= self.max_index_files {
                break;
            }
            let p = entry.path();
            if p.is_file() {
                let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("");
                if matches!(
                    ext,
                    "rs" | "ts" | "js" | "py" | "go" | "c" | "cpp" | "json" | "md" | "toml"
                ) {
                    // Skip a file that would push the aggregate input over the byte budget before
                    // reading it (metadata is advisory; the exact check is below).
                    let file_len = entry.metadata().map(|m| m.len() as usize).unwrap_or(0);
                    if self.indexed_bytes.saturating_add(file_len) > self.max_index_bytes {
                        continue;
                    }
                    if let Ok(f) = File::open(p) {
                        // Bound each file like every other reader (REQ-SEC-107): an unbounded
                        // read_to_end plus one index entry per 3-byte window is a memory DoS.
                        let mut buf = Vec::new();
                        if f.take(MAX_READ_BYTES as u64 + 1)
                            .read_to_end(&mut buf)
                            .is_ok()
                            && buf.len() <= MAX_READ_BYTES
                            && self.indexed_bytes.saturating_add(buf.len()) <= self.max_index_bytes
                        {
                            self.indexed_bytes = self.indexed_bytes.saturating_add(buf.len());
                            self.index_file(p, &buf);
                        }
                    }
                }
            }
        }
    }

    pub fn index_file(&mut self, path: &Path, content: &[u8]) {
        self.indexed_files.insert(path.to_path_buf());
        // Match the final line scan's Unicode lowercase mapping. Invalid UTF-8
        // can coexist with valid lines. If folding expands the admitted byte
        // count, scan this file directly instead of growing the index budget.
        let Ok(text) = std::str::from_utf8(content) else {
            self.scan_always.insert(path.to_owned());
            return;
        };
        let folded = text.to_lowercase();
        if folded.len() > content.len() {
            self.scan_always.insert(path.to_owned());
            return;
        }
        for window in folded.as_bytes().windows(3) {
            let key = [window[0], window[1], window[2]];
            // Enforce the aggregate entry budget: once full, do not add new trigram keys.
            if !self.index.contains_key(&key) && self.index.len() >= self.max_index_entries {
                self.scan_always.insert(path.to_owned());
                break;
            }
            self.index
                .entry(key)
                .or_default()
                .insert(path.to_path_buf());
        }
    }

    pub fn find_candidate_files(&self, query: &str) -> Option<HashSet<PathBuf>> {
        let folded = query.to_lowercase();
        let q_bytes = folded.as_bytes();
        if q_bytes.len() < 3 {
            return None;
        }

        let mut candidate_set: Option<HashSet<PathBuf>> = None;
        for window in q_bytes.windows(3) {
            let key = [window[0], window[1], window[2]];
            if let Some(matches) = self.index.get(&key) {
                candidate_set = match candidate_set {
                    None => Some(matches.clone()),
                    Some(prev) => Some(prev.intersection(matches).cloned().collect()),
                };
            } else {
                return Some(self.scan_always.clone());
            }
        }

        if let Some(files) = &mut candidate_set {
            files.extend(self.scan_always.iter().cloned());
        }
        candidate_set
    }
}

/**
 * Execute accelerated trigram search over workspace
 */
pub fn execute_trigram_search(
    args: TrigramSearchArgs,
    base_dir: &Path,
) -> Result<TrigramSearchResult, String> {
    let mut index = TrigramIndex::new();
    let search_root = if let Some(ref rel) = args.path {
        // Confine the caller-supplied path to the workspace, exactly like every other
        // file/search tool; base_dir.join(rel) would follow `..` or an absolute path
        // out of the workspace and read host files.
        crate::file_ops::resolve_safe_path(base_dir, rel)?
    } else {
        base_dir.to_path_buf()
    };

    index.index_directory(&search_root);

    let candidates = index.find_candidate_files(&args.query);
    let files_to_scan: Vec<PathBuf> = match candidates {
        Some(set) => set.into_iter().collect(),
        None => index.indexed_files.into_iter().collect(),
    };

    let candidate_count = files_to_scan.len();
    let mut matches = Vec::new();
    let lower_q = args.query.to_lowercase();

    for file_path in files_to_scan {
        if matches.len() >= args.max_results {
            break;
        }

        if let Ok(file) = File::open(&file_path) {
            let reader = std::io::BufReader::new(file);
            let rel = file_path
                .strip_prefix(base_dir)
                .unwrap_or(&file_path)
                .to_string_lossy()
                .to_string();

            for (idx, line_res) in reader.lines().enumerate() {
                if matches.len() >= args.max_results {
                    break;
                }
                if let Ok(line) = line_res {
                    if line.to_lowercase().contains(&lower_q) {
                        matches.push(TrigramMatch {
                            file: rel.clone(),
                            line_number: idx + 1,
                            line: line.trim().to_string(),
                        });
                    }
                }
            }
        }
    }

    Ok(TrigramSearchResult {
        query: args.query,
        candidate_files_examined: candidate_count,
        total_matches: matches.len(),
        matches,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_trigram_indexing() {
        let mut index = TrigramIndex::new();
        let path1 = PathBuf::from("a.rs");
        let path2 = PathBuf::from("b.rs");

        index.index_file(&path1, b"fn calculate_tax() -> u64");
        index.index_file(&path2, b"fn format_invoice() -> String");

        let candidates = index.find_candidate_files("tax").unwrap();
        assert!(candidates.contains(&path1));
        assert!(!candidates.contains(&path2));

        let candidates_inv = index.find_candidate_files("invoice").unwrap();
        assert!(candidates_inv.contains(&path2));
        assert!(!candidates_inv.contains(&path1));
    }

    #[test]
    fn unicode_candidates_agree_with_direct_lowercase_search() {
        let root = std::env::temp_dir().join(format!("trigram_unicode_{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let inside = root.join("inside");
        std::fs::create_dir(&inside).unwrap();
        let lines = ["École", "CAFÉ", "Kite", "ΟΣ", "xy", "İstanbul", "i\u{307}"];
        std::fs::write(root.join("outside.rs"), "École").unwrap();
        for (n, text) in lines.iter().enumerate() {
            std::fs::write(inside.join(format!("{n}.rs")), text).unwrap();
        }
        for query in [
            "é",
            "École",
            "école",
            "éCOLE",
            "café",
            "kite",
            "KITE",
            "ΟΣ",
            "ος",
            "xy",
            "İ",
            "İSTANBUL",
            "i\u{307}s",
            "missing",
        ] {
            let result = execute_trigram_search(
                TrigramSearchArgs {
                    query: query.into(),
                    path: Some("inside".into()),
                    max_results: 50,
                },
                &root,
            )
            .unwrap();
            let mut actual: Vec<_> = result.matches.iter().map(|m| m.line.as_str()).collect();
            let mut expected: Vec<_> = lines
                .iter()
                .copied()
                .filter(|line| line.to_lowercase().contains(&query.to_lowercase()))
                .collect();
            actual.sort();
            expected.sort();
            assert_eq!(actual, expected, "{query}");
        }
        // Literal expectations independently distinguish lowercasing from
        // full case folding and final sigma from the medial form.
        std::fs::write(inside.join("more.rs"), "Straße\nΟΣΑ\nΤΕΛΟΣ\n").unwrap();
        for (query, expected) in [
            ("STRAẞE", vec!["Straße"]),
            ("STRASSE", vec![]),
            ("οσα", vec!["ΟΣΑ"]),
            ("τελος", vec!["ΤΕΛΟΣ"]),
            ("τελοσ", vec![]),
        ] {
            let result = execute_trigram_search(
                TrigramSearchArgs {
                    query: query.into(),
                    path: Some("inside".into()),
                    max_results: 50,
                },
                &root,
            )
            .unwrap();
            let actual: Vec<_> = result.matches.iter().map(|m| m.line.as_str()).collect();
            assert_eq!(actual, expected, "{query}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn incomplete_indexes_keep_only_admitted_fallbacks_in_the_candidate_set() {
        let mut index = TrigramIndex::with_limits(256, 1, 3);
        index.index_file(Path::new("complete.rs"), b"aaa");
        index.index_file(Path::new("partial.rs"), b"aaabbb");
        index.index_file(Path::new("mixed.rs"), b"\xff\nbbb");
        for query in ["bbb", "aaabbb"] {
            assert_eq!(
                index.find_candidate_files(query).unwrap(),
                HashSet::from([PathBuf::from("partial.rs"), PathBuf::from("mixed.rs")])
            );
        }
        assert_eq!(index.index.len(), 1);
    }

    #[test]
    fn test_trigram_search_confines_the_caller_path() {
        let root = std::env::temp_dir().join(format!("test_trigram_jail_{}", std::process::id()));
        let workspace = root.join("workspace");
        let outside = root.join("outside");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(
            outside.join("leak.rs"),
            "const S3CR3T_TOKEN = \"hunter2\";\n",
        )
        .unwrap();
        std::fs::write(
            workspace.join("in.rs"),
            "const S3CR3T_TOKEN = \"inside\";\n",
        )
        .unwrap();

        // An absolute path outside the workspace is rejected instead of read.
        let absolute = execute_trigram_search(
            TrigramSearchArgs {
                query: "S3CR3T_TOKEN".into(),
                path: Some(outside.to_string_lossy().into_owned()),
                max_results: 50,
            },
            &workspace,
        );
        assert!(
            absolute.is_err(),
            "an absolute path outside the workspace must be refused: {absolute:?}"
        );

        // A `..` traversal is rejected too.
        let traversal = execute_trigram_search(
            TrigramSearchArgs {
                query: "S3CR3T_TOKEN".into(),
                path: Some("../outside".into()),
                max_results: 50,
            },
            &workspace,
        );
        assert!(
            traversal.is_err(),
            "a `..` traversal must be refused: {traversal:?}"
        );

        // A relative path inside the workspace still works.
        let inside = execute_trigram_search(
            TrigramSearchArgs {
                query: "S3CR3T_TOKEN".into(),
                path: Some(".".into()),
                max_results: 50,
            },
            &workspace,
        );
        let inside = inside.expect("an in-workspace path stays searchable");
        assert!(inside.matches.iter().any(|m| m.file.ends_with("in.rs")));

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn test_trigram_index_skips_files_above_the_read_limit() {
        let dir = std::env::temp_dir().join(format!("test_trigram_limit_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let big = dir.join("big.rs");
        std::fs::write(&big, vec![b'x'; MAX_READ_BYTES + 1]).unwrap();

        let mut index = TrigramIndex::new();
        index.index_directory(&dir);
        assert!(
            index.indexed_files.is_empty(),
            "a file above the read limit must not be indexed"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn test_trigram_index_respects_the_aggregate_byte_budget() {
        let dir = std::env::temp_dir().join(format!("test_trigram_budget_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // Two 64-byte files with a 100-byte budget: the first is admitted, the second skipped.
        std::fs::write(dir.join("a.rs"), "x".repeat(64)).unwrap();
        std::fs::write(dir.join("b.rs"), "y".repeat(64)).unwrap();

        let mut index = TrigramIndex::with_limits(100, 1_000_000, 1_000);
        index.index_directory(&dir);
        assert!(
            index.indexed_bytes <= 100,
            "aggregate indexed bytes exceed the budget: {}",
            index.indexed_bytes
        );
        assert_eq!(
            index.indexed_files.len(),
            1,
            "the file that would exceed the byte budget must be skipped"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn test_trigram_index_respects_the_entry_budget() {
        // A file with many distinct trigrams, but only four entries allowed.
        let mut index = TrigramIndex::with_limits(1_000_000, 4, 1_000);
        index.index_file(Path::new("x.rs"), "abcdefghij".repeat(100).as_bytes());
        assert!(
            index.index.len() <= 4,
            "trigram entries exceed the budget: {}",
            index.index.len()
        );
    }
}
