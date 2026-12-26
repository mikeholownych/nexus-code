//! Pure unified-diff parser shared between `nexus-tui` rendering and the F-1 fuzz harness.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Context,
    Added,
    Removed,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DLine {
    pub kind: Kind,
    pub old: Option<u32>,
    pub new: Option<u32>,
    pub text: String,
    /// The file ends here without a final newline.
    pub no_eol: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Hunk {
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    /// Text after the closing `@@` (git's enclosing-function context), if any.
    pub section: String,
    pub lines: Vec<DLine>,
}

impl Hunk {
    /// First old-file line the hunk covers, and the first line after it.
    pub fn old_span(&self) -> (u64, u64) {
        if self.old_count == 0 {
            let start = u64::from(self.old_start) + 1;
            (start, start)
        } else {
            let start = u64::from(self.old_start);
            (start, start + u64::from(self.old_count))
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Added,
    Modified,
    Deleted,
    Renamed,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FilePatch {
    pub old_path: Option<String>,
    pub new_path: Option<String>,
    pub status: Status,
    /// Why there is no line detail (binary file, …).
    pub notes: Vec<String>,
    pub hunks: Vec<Hunk>,
    saw_old_header: bool,
}

impl FilePatch {
    fn new(status: Status) -> Self {
        FilePatch {
            old_path: None,
            new_path: None,
            status,
            notes: Vec::new(),
            hunks: Vec::new(),
            saw_old_header: false,
        }
    }

    pub fn path(&self) -> &str {
        self.new_path
            .as_deref()
            .or(self.old_path.as_deref())
            .unwrap_or("(unnamed)")
    }

    pub fn counts(&self) -> (usize, usize) {
        let lines = self.hunks.iter().flat_map(|h| &h.lines);
        let (mut added, mut removed) = (0, 0);
        for line in lines {
            match line.kind {
                Kind::Added => added += 1,
                Kind::Removed => removed += 1,
                Kind::Context => {}
            }
        }
        (added, removed)
    }

    pub fn line_count(&self) -> usize {
        self.hunks.iter().map(|h| h.lines.len()).sum()
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Patch {
    pub files: Vec<FilePatch>,
    /// Optional out-of-band truncation information. Text parsing never infers it from file content.
    pub truncated: Option<String>,
}

impl Patch {
    pub fn line_count(&self) -> usize {
        self.files.iter().map(FilePatch::line_count).sum()
    }
}

fn strip_prefix(path: &str, prefix: &str) -> Option<String> {
    let path = path.trim_end_matches('\t');
    if path == "/dev/null" {
        return None;
    }
    Some(path.strip_prefix(prefix).unwrap_or(path).to_string())
}

fn hunk_header(line: &str) -> Option<Hunk> {
    let rest = line.strip_prefix("@@ -")?;
    let (ranges, section) = rest.split_once(" @@").unwrap_or((rest, ""));
    let (old, new) = ranges.split_once(" +")?;
    let range = |text: &str| -> Option<(u32, u32)> {
        match text.split_once(',') {
            Some((start, count)) => Some((start.parse().ok()?, count.parse().ok()?)),
            None => Some((text.parse().ok()?, 1)),
        }
    };
    let (old_start, old_count) = range(old)?;
    let (new_start, new_count) = range(new)?;
    Some(Hunk {
        old_start,
        old_count,
        new_start,
        new_count,
        section: section.trim().to_string(),
        lines: Vec::new(),
    })
}

/// Parses a unified diff (git's or the sidecar's). Hunk bodies are read by their counts, so a removed line whose
/// text starts with `-- ` is never mistaken for a file header.
pub fn parse(text: &str) -> Patch {
    let mut patch = Patch::default();
    let mut current: Option<FilePatch> = None;
    // Lines still owed by the open hunk (old side, new side), and the next line numbers.
    let mut owed = (0u32, 0u32);
    let mut next = (0u32, 0u32);
    // `split_terminator`: text cut at a newline inside a hunk must not gain a blank context row.
    for raw in text.split_terminator('\n') {
        let line = raw;
        if owed != (0, 0)
            && let Some(file) = current.as_mut()
            && let Some(hunk) = file.hunks.last_mut()
        {
            let (kind, body) = match line.chars().next() {
                Some(' ') => (Some(Kind::Context), &line[1..]),
                None => (Some(Kind::Context), ""),
                Some('-') => (Some(Kind::Removed), &line[1..]),
                Some('+') => (Some(Kind::Added), &line[1..]),
                Some('\\') => {
                    if let Some(last) = hunk.lines.last_mut() {
                        last.no_eol = true;
                    }
                    continue;
                }
                _ => (None, ""),
            };
            if let Some(kind) = kind {
                let old = (kind != Kind::Added).then_some(next.0);
                let new = (kind != Kind::Removed).then_some(next.1);
                if kind != Kind::Added {
                    next.0 = next.0.saturating_add(1);
                    owed.0 = owed.0.saturating_sub(1);
                }
                if kind != Kind::Removed {
                    next.1 = next.1.saturating_add(1);
                    owed.1 = owed.1.saturating_sub(1);
                }
                hunk.lines.push(DLine {
                    kind,
                    old,
                    new,
                    text: body.to_string(),
                    no_eol: false,
                });
                continue;
            }
            owed = (0, 0);
        }
        if line.starts_with('\\') {
            // The marker after a hunk's last line, once its counts are satisfied.
            if let Some(last) = current
                .as_mut()
                .and_then(|f| f.hunks.last_mut())
                .and_then(|h| h.lines.last_mut())
            {
                last.no_eol = true;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("diff --git ") {
            patch.files.extend(current.take());
            let mut file = FilePatch::new(Status::Modified);
            if let Some((a, b)) = rest.rsplit_once(" b/") {
                file.old_path = strip_prefix(a, "a/");
                file.new_path = Some(b.to_string());
            }
            current = Some(file);
        } else if let Some(rest) = line.strip_prefix("--- ") {
            if current
                .as_ref()
                .is_none_or(|f| f.saw_old_header || !f.hunks.is_empty())
            {
                patch.files.extend(current.take());
                current = Some(FilePatch::new(Status::Modified));
            }
            let file = current.as_mut().expect("a file section is open");
            file.saw_old_header = true;
            file.old_path = strip_prefix(rest, "a/");
            if file.old_path.is_none() {
                file.status = Status::Added;
            }
        } else if let Some(rest) = line.strip_prefix("+++ ") {
            let file = current.get_or_insert_with(|| FilePatch::new(Status::Modified));
            file.new_path = strip_prefix(rest, "b/");
            if file.new_path.is_none() {
                file.status = Status::Deleted;
            }
        } else if line.starts_with("@@ ") {
            if let Some(hunk) = hunk_header(line) {
                owed = (hunk.old_count, hunk.new_count);
                next = (hunk.old_start.max(1), hunk.new_start.max(1));
                if hunk.old_count == 0 {
                    next.0 = hunk.old_start.saturating_add(1);
                }
                if hunk.new_count == 0 {
                    next.1 = hunk.new_start.saturating_add(1);
                }
                current
                    .get_or_insert_with(|| FilePatch::new(Status::Modified))
                    .hunks
                    .push(hunk);
            }
        } else if let Some(file) = current.as_mut() {
            if line.starts_with("new file mode") {
                file.status = Status::Added;
                file.old_path = None;
            } else if line.starts_with("deleted file mode") {
                file.status = Status::Deleted;
                file.new_path = None;
            } else if let Some(from) = line.strip_prefix("rename from ") {
                file.status = Status::Renamed;
                file.old_path = Some(from.to_string());
            } else if let Some(to) = line.strip_prefix("rename to ") {
                file.status = Status::Renamed;
                file.new_path = Some(to.to_string());
            } else if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
                file.notes.push("binary file — no line diff".to_string());
            }
        }
    }
    patch.files.extend(current);
    patch
}

#[cfg(test)]
mod literal_marker_tests {
    use super::parse;
    #[test]
    fn marker_like_content_remains_literal_in_each_hunk_kind() {
        let patch = parse(
            "--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n context…[truncated 5 chars]\n-old…[truncated 6 chars]\n+new…[truncated 7 chars]\n",
        );
        let lines = &patch.files[0].hunks[0].lines;
        assert_eq!(lines[0].text, "context…[truncated 5 chars]");
        assert_eq!(lines[1].text, "old…[truncated 6 chars]");
        assert_eq!(lines[2].text, "new…[truncated 7 chars]");
        assert!(patch.truncated.is_none());
    }

    #[test]
    fn text_cut_at_a_newline_inside_a_hunk_gains_no_blank_row() {
        let patch = parse("--- /dev/null\n+++ b/a\n@@ -0,0 +1,9 @@\n+one\n+two\n");
        let lines = &patch.files[0].hunks[0].lines;
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[1].text, "two");
    }
}
