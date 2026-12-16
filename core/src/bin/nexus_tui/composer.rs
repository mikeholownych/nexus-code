//! Multi-line prompt editor for the live composer: a text buffer with a grapheme-aware cursor, readline-style
//! editing, and in-memory prompt history. Pure; the view asks it for a wrapped layout.
use unicode_segmentation::{GraphemeCursor, UnicodeSegmentation};
use unicode_width::UnicodeWidthStr;

const HISTORY_LIMIT: usize = 200;
/// Pastes with a line break, or longer than this many characters, become a paste buffer instead of draft text.
pub const PASTE_BUFFER_CHARS: usize = 800;
/// Only byte offsets recorded in pastes represent objects. A literal U+FFFC is ordinary text.
const OBJECT: &str = "\u{fffc}";
const TOKEN_LIMIT: u32 = 0xFFFD;
/// Columns taken by the `› ` / `  ` prefix in front of every composer row.
pub const PREFIX_WIDTH: u16 = 2;
const TAB: &str = "    ";

/// Pasted text held outside the draft. The draft holds a single placeholder character for it, so the paste moves,
/// deletes and wraps as one unit, and its content reaches the agent exactly as pasted.
#[derive(Clone, Debug, PartialEq)]
pub struct Paste {
    offset: usize,
    pub number: u32,
    pub content: String,
}

/// A paste of this many lines or fewer shows its first line beside the label in the composer (D-25).
const PREVIEW_MAX_LINES: usize = 6;

impl Paste {
    /// `[Pasted text #1: 24 lines]`, or the character count for one long line.
    pub fn label(&self) -> String {
        let lines = self.content.lines().count().max(1);
        if self.content.contains('\n') {
            let unit = if lines == 1 { "line" } else { "lines" };
            format!("[Pasted text #{}: {lines} {unit}]", self.number)
        } else {
            format!(
                "[Pasted text #{}: {} chars]",
                self.number,
                self.content.chars().count()
            )
        }
    }

    /// The composer row text: the label, and for a short multi-line paste its first non-blank line, so the user
    /// can see what was pasted without ctrl+o. The label alone is what the transcript and the sent prompt show.
    fn row_label(&self) -> String {
        let label = self.label();
        if !self.content.contains('\n') || self.content.lines().count() > PREVIEW_MAX_LINES {
            return label;
        }
        match self
            .content
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
        {
            Some(first) => {
                let first: String = first
                    .chars()
                    .filter(|c| !c.is_control() || *c == '\t')
                    .collect();
                format!("{label} {}…", first.replace('\t', " "))
            }
            None => label,
        }
    }
}

/// What a draft is made of, without the recall history: enough to put a refused prompt back as it was typed.
#[derive(Clone, Debug)]
pub struct Draft {
    text: String,
    pastes: Vec<Paste>,
    paste_seq: u32,
    cursor: usize,
}

#[derive(Clone, Debug, Default)]
pub struct Composer {
    text: String,
    /// Live paste buffers in increasing byte-offset order.
    pastes: Vec<Paste>,
    paste_seq: u32,
    /// Byte offset into `text`, always on a grapheme boundary.
    cursor: usize,
    history: Vec<String>,
    /// Index into `history` while recalling; `None` while editing a draft.
    recall: Option<usize>,
    /// The draft being edited when recall started; Down past the newest prompt brings it back.
    stash: Option<Draft>,
}

/// Composer rows after wrapping (tabs expanded), and the cursor's row and column (column after the prefix).
#[derive(Clone, Debug, PartialEq)]
pub struct ComposerLayout {
    pub rows: Vec<String>,
    pub cursor: (usize, u16),
}

impl From<&str> for Composer {
    fn from(text: &str) -> Self {
        let mut composer = Composer::default();
        composer.insert(text);
        composer
    }
}

impl PartialEq<&str> for Composer {
    fn eq(&self, other: &&str) -> bool {
        self.text == *other
    }
}

impl Composer {
    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    #[cfg(test)]
    pub fn cursor(&self) -> usize {
        self.cursor
    }

    pub fn clear(&mut self) {
        self.edited();
        self.text.clear();
        self.pastes.clear();
        self.cursor = 0;
    }

    /// A bracketed (or detected) paste. A paste with a line break, or a long one, becomes a paste buffer shown as
    /// `[Pasted text #n: N lines]`; its content is kept exactly, apart from terminal line endings (CR, CRLF) which
    /// become newlines. Short single-line pastes are ordinary draft text.
    pub fn paste(&mut self, text: &str) {
        let content = text.replace("\r\n", "\n").replace('\r', "\n");
        if content.is_empty() {
            return;
        }
        if !content.contains('\n') && content.chars().count() <= PASTE_BUFFER_CHARS {
            self.insert(&content);
            return;
        }
        if self.paste_seq + 1 >= TOKEN_LIMIT {
            self.insert(&content);
            return;
        }
        self.paste_seq += 1;
        let number = self.paste_seq;
        let offset = self.cursor;
        self.replace(offset, offset, OBJECT);
        let index = self.pastes.partition_point(|paste| paste.offset < offset);
        self.pastes.insert(
            index,
            Paste {
                offset,
                number,
                content,
            },
        );
    }

    /// Update the ordered object locations for every edit, including deletion
    /// of a range with a mixture of buffers and ordinary text.
    fn replace(&mut self, start: usize, end: usize, text: &str) {
        self.edited();
        self.pastes.retain_mut(|paste| {
            if paste.offset < start {
                return true;
            }
            if paste.offset < end {
                return false;
            }
            paste.offset = paste.offset - (end - start) + text.len();
            true
        });
        self.text.replace_range(start..end, text);
        self.place_after_edit(start + text.len());
    }

    /// A paste may supply arguments, never part of the command name.
    pub fn before_first_paste(&self) -> Option<&str> {
        self.pastes.first().map(|p| &self.text[..p.offset])
    }

    fn paste_at(&self, offset: usize) -> Option<&Paste> {
        self.pastes
            .binary_search_by_key(&offset, |p| p.offset)
            .ok()
            .map(|i| &self.pastes[i])
    }

    /// Prefer the object immediately before the cursor.
    pub fn paste_at_cursor(&self) -> Option<&Paste> {
        // An adjacent grapheme may include both a paste and a combining mark.
        // Only tracked offsets denote objects, even next to literal U+FFFC.
        let start = self.previous_boundary().unwrap_or(self.cursor);
        let end = self.next_boundary().unwrap_or(self.cursor);
        let index = self.pastes.partition_point(|p| p.offset < start);
        self.pastes.get(index).filter(|p| p.offset < end)
    }

    pub fn expand_paste_at_cursor(&mut self) -> bool {
        let Some(paste) = self.paste_at_cursor() else {
            return false;
        };
        let at = paste.offset;
        let content = paste.content.clone();
        self.replace(at, at + OBJECT.len(), &content);
        true
    }

    fn render_draft(&self, labels: bool) -> String {
        let mut out = String::with_capacity(self.text.len());
        let mut start = 0;
        for paste in &self.pastes {
            out.push_str(&self.text[start..paste.offset]);
            if labels {
                out.push_str(&paste.label());
            } else {
                out.push_str(&paste.content);
            }
            start = paste.offset + OBJECT.len();
        }
        out.push_str(&self.text[start..]);
        out
    }

    pub fn expand(&self) -> String {
        self.render_draft(false)
    }

    pub fn display(&self) -> String {
        self.render_draft(true)
    }

    pub fn snapshot_draft(&self) -> Draft {
        Draft {
            text: self.text.clone(),
            pastes: self.pastes.clone(),
            paste_seq: self.paste_seq,
            cursor: self.cursor,
        }
    }

    /// Puts a snapshot back; the recall history, kept for the whole session, is left as it is.
    pub fn restore_draft(&mut self, draft: &Draft) {
        self.text = draft.text.clone();
        self.pastes = draft.pastes.clone();
        self.paste_seq = draft.paste_seq;
        self.cursor = draft.cursor;
        self.recall = None;
        self.stash = None;
    }

    /// A paste buffer by number, while the draft still holds it.
    pub fn paste_buffer(&self, number: u32) -> Option<&Paste> {
        self.pastes.iter().find(|p| p.number == number)
    }

    /// Inserts at the cursor. Carriage returns become newlines; control characters other than newline and tab
    /// are dropped (the terminal would not show them and they would throw off the cursor column).
    pub fn insert(&mut self, text: &str) {
        let clean: String = text
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .chars()
            .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
            .collect();
        if clean.is_empty() {
            return;
        }
        self.replace(self.cursor, self.cursor, &clean);
    }

    pub fn backspace(&mut self) {
        if let Some(start) = self.previous_boundary() {
            self.remove(start, self.cursor);
        }
    }

    pub fn delete(&mut self) {
        if let Some(end) = self.next_boundary() {
            self.remove(self.cursor, end);
        }
    }

    pub fn left(&mut self) {
        if let Some(at) = self.previous_boundary() {
            self.cursor = at;
        }
    }

    pub fn right(&mut self) {
        if let Some(at) = self.next_boundary() {
            self.cursor = at;
        }
    }

    pub fn word_left(&mut self) {
        self.cursor = self.word_start();
    }

    pub fn word_right(&mut self) {
        let rest = &self.text[self.cursor..];
        let spaces = rest.len() - rest.trim_start().len();
        let word = rest[spaces..]
            .find(char::is_whitespace)
            .unwrap_or(rest.len() - spaces);
        self.cursor += spaces + word;
    }

    pub fn delete_word_back(&mut self) {
        let start = self.word_start();
        self.remove(start, self.cursor);
    }

    pub fn line_start(&mut self) {
        self.cursor = self.current_line_start();
    }

    pub fn line_end(&mut self) {
        self.cursor = self.current_line_end();
    }

    pub fn at_end(&self) -> bool {
        self.cursor == self.text.len()
    }

    pub fn kill_to_line_start(&mut self) {
        let start = self.current_line_start();
        self.remove(start, self.cursor);
    }

    pub fn kill_to_line_end(&mut self) {
        let end = self.current_line_end();
        self.remove(self.cursor, end);
    }

    /// Moves to the previous line; on the first line, recalls the previous prompt.
    pub fn up(&mut self) {
        let start = self.current_line_start();
        if start == 0 {
            self.recall_older();
            return;
        }
        let column = self.text[start..self.cursor].graphemes(true).count();
        let previous = self.text[..start - 1].rfind('\n').map_or(0, |at| at + 1);
        self.cursor = self.offset_in_line(previous, start - 1, column);
    }

    /// Moves to the next line; on the last line, steps forward through recalled prompts.
    pub fn down(&mut self) {
        let end = self.current_line_end();
        if end == self.text.len() {
            self.recall_newer();
            return;
        }
        let column = self.text[self.current_line_start()..self.cursor]
            .graphemes(true)
            .count();
        let next = end + 1;
        let next_end = self.text[next..]
            .find('\n')
            .map_or(self.text.len(), |at| next + at);
        self.cursor = self.offset_in_line(next, next_end, column);
    }

    /// Hands the draft over for submission with every paste expanded, records it in history, and starts an empty
    /// draft.
    pub fn take(&mut self) -> String {
        let text = self.expand();
        self.text.clear();
        self.pastes.clear();
        self.cursor = 0;
        self.recall = None;
        self.stash = None;
        if !text.trim().is_empty() && self.history.last() != Some(&text) {
            self.history.push(text.clone());
            if self.history.len() > HISTORY_LIMIT {
                self.history.remove(0);
            }
        }
        text
    }

    /// Wraps the draft into rows of at most `width - PREFIX_WIDTH` columns, breaking between graphemes, and
    /// finds the cursor. A cursor at the end of a full row moves to the start of a new row.
    pub fn layout(&self, width: u16) -> ComposerLayout {
        let room = usize::from(width.saturating_sub(PREFIX_WIDTH).max(1));
        let column = |used: usize| u16::try_from(used).unwrap_or(u16::MAX);
        let mut rows = vec![String::new()];
        let mut cursor = (0, 0);
        let mut offset = 0;
        for (index, line) in self.text.split('\n').enumerate() {
            if index > 0 {
                rows.push(String::new());
                offset += 1;
            }
            let mut used = 0;
            for grapheme in line.graphemes(true) {
                let label = self
                    .paste_at(offset)
                    .map(|paste| fit(&paste.row_label(), room));
                let shown = match &label {
                    Some(label) => label.as_str(),
                    None if grapheme == "\t" => TAB,
                    None => grapheme,
                };
                let cols = shown.width();
                if used > 0 && used + cols > room {
                    rows.push(String::new());
                    used = 0;
                }
                if offset == self.cursor {
                    cursor = (rows.len() - 1, column(used));
                }
                if let Some(row) = rows.last_mut() {
                    row.push_str(shown);
                }
                used += cols;
                offset += grapheme.len();
            }
            if offset == self.cursor {
                if used >= room {
                    // A following newline already supplies the next row.
                    cursor = (rows.len(), 0);
                    if offset == self.text.len() {
                        rows.push(String::new());
                    }
                } else {
                    cursor = (rows.len() - 1, column(used));
                }
            }
        }
        ComposerLayout { rows, cursor }
    }

    #[cfg(test)]
    pub fn pastes(&self) -> &[Paste] {
        &self.pastes
    }

    /// Any edit ends history recall; the recalled text becomes the draft.
    fn edited(&mut self) {
        self.recall = None;
        self.stash = None;
    }

    fn remove(&mut self, start: usize, end: usize) {
        if start < end {
            self.replace(start, end, "");
        }
    }

    /// An edit can join the text on either side into one grapheme. Keep the caret
    /// after that grapheme so Backspace and Left operate on the full cluster.
    fn place_after_edit(&mut self, at: usize) {
        debug_assert!(self.text.is_char_boundary(at));
        let mut cursor = GraphemeCursor::new(at, self.text.len(), true);
        self.cursor = if cursor.is_boundary(&self.text, 0).expect("complete draft") {
            at
        } else {
            cursor
                .next_boundary(&self.text, 0)
                .expect("complete draft")
                .unwrap_or(self.text.len())
        };
    }

    fn previous_boundary(&self) -> Option<usize> {
        self.text[..self.cursor]
            .grapheme_indices(true)
            .next_back()
            .map(|(index, _)| index)
    }

    fn next_boundary(&self) -> Option<usize> {
        self.text[self.cursor..]
            .graphemes(true)
            .next()
            .map(|grapheme| self.cursor + grapheme.len())
    }

    fn word_start(&self) -> usize {
        let before = self.text[..self.cursor].trim_end();
        before
            .char_indices()
            .rev()
            .find(|(_, c)| c.is_whitespace())
            .map_or(0, |(index, c)| index + c.len_utf8())
    }

    fn current_line_start(&self) -> usize {
        self.text[..self.cursor].rfind('\n').map_or(0, |at| at + 1)
    }

    fn current_line_end(&self) -> usize {
        self.text[self.cursor..]
            .find('\n')
            .map_or(self.text.len(), |at| self.cursor + at)
    }

    /// Byte offset of the `column`-th grapheme of the line `start..end`, or `end` when the line is shorter.
    fn offset_in_line(&self, start: usize, end: usize, column: usize) -> usize {
        self.text[start..end]
            .grapheme_indices(true)
            .nth(column)
            .map_or(end, |(index, _)| start + index)
    }

    fn recall_older(&mut self) {
        let index = match self.recall {
            None if self.history.is_empty() => return,
            None => {
                self.stash = Some(self.snapshot_draft());
                self.pastes.clear();
                self.history.len() - 1
            }
            Some(0) => return,
            Some(index) => index - 1,
        };
        self.recall = Some(index);
        self.text = self.history[index].clone();
        self.cursor = self.text.len();
    }

    fn recall_newer(&mut self) {
        let Some(index) = self.recall else {
            return;
        };
        if index + 1 < self.history.len() {
            self.recall = Some(index + 1);
            self.text = self.history[index + 1].clone();
        } else {
            self.recall = None;
            if let Some(draft) = self.stash.take() {
                self.text = draft.text;
                self.pastes = draft.pastes;
            }
        }
        self.cursor = self.text.len();
    }
}

/// `label` cut to `room` columns (with an ellipsis) so a placeholder never overflows its row.
fn fit(label: &str, room: usize) -> String {
    if label.width() <= room {
        return label.to_string();
    }
    let mut out = String::new();
    for c in label.chars() {
        if out.width() + 2 > room {
            break;
        }
        out.push(c);
    }
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restoring_a_draft_brings_back_its_text_and_pastes_but_keeps_the_history_made_since() {
        let mut composer = Composer::default();
        composer.insert("see ");
        composer.paste("line one\nline two");
        let draft = composer.snapshot_draft();
        composer.take();
        composer.insert("typed while waiting");
        composer.take();
        composer.restore_draft(&draft);
        assert_eq!(composer.display(), "see [Pasted text #1: 2 lines]");
        assert_eq!(composer.expand(), "see line one\nline two");
        composer.clear();
        composer.up();
        assert_eq!(
            composer.text(),
            "typed while waiting",
            "the entry made while the gate ran is still there"
        );
    }

    #[test]
    fn multiline_and_long_pastes_become_buffers_that_expand_exactly() {
        let mut composer = Composer::default();
        composer.insert("fix ");
        let pasted = "  é—中文 🦀\ttab\r\nline two  \r\n\r\n/exit\nlast";
        composer.paste(pasted);
        composer.insert(" and ");
        composer.paste(&"y".repeat(PASTE_BUFFER_CHARS + 1));
        composer.insert(" done");
        assert_eq!(composer.pastes().len(), 2);
        assert_eq!(
            composer.display(),
            format!(
                "fix [Pasted text #1: 5 lines] and [Pasted text #2: {} chars] done",
                PASTE_BUFFER_CHARS + 1
            )
        );
        let expected = format!(
            "fix   é—中文 🦀\ttab\nline two  \n\n/exit\nlast and {} done",
            "y".repeat(PASTE_BUFFER_CHARS + 1)
        );
        assert_eq!(
            composer.take(),
            expected,
            "CRLF from the terminal becomes LF; everything else is exact"
        );
        assert!(composer.pastes().is_empty());
    }

    #[test]
    fn short_pastes_and_typed_private_use_characters_are_plain_text() {
        let mut composer = Composer::default();
        composer.paste("hello");
        composer.insert("\u{F0001}x");
        assert_eq!(composer.text(), "hello\u{F0001}x");
        assert!(composer.pastes().is_empty());
    }

    #[test]
    fn literal_objects_survive_expansion_history_and_draft_recall() {
        let mut c = Composer::default();
        let literal = "\u{f0001}\nabc\u{fffc}";
        c.paste(literal);
        assert!(c.expand_paste_at_cursor());
        assert!(c.paste_at_cursor().is_none());
        assert_eq!(c.take(), literal);
        c.paste("other\nbuffer");
        c.up();
        assert_eq!(c.expand(), literal);
        assert!(c.paste_at_cursor().is_none());
        c.down();
        assert_eq!(c.take(), "other\nbuffer");
    }

    #[test]
    fn edits_shift_only_tracked_objects_and_drop_deleted_buffers() {
        let mut c = Composer::from("\u{fffc}");
        c.paste("second\nblock");
        c.left();
        c.paste("\u{f0002}\nfirst");
        c.insert("界");
        assert_eq!(c.expand(), "\u{fffc}\u{f0002}\nfirst界second\nblock");
        c.backspace();
        assert!(c.expand_paste_at_cursor());
        assert_eq!(c.expand(), "\u{fffc}\u{f0002}\nfirstsecond\nblock");
        c.delete();
        assert!(c.pastes().is_empty());
        assert_eq!(c.take(), "\u{fffc}\u{f0002}\nfirst");
    }

    #[test]
    fn paste_actions_preserve_an_attached_combining_mark() {
        let mut c = Composer::from("\u{301}b");
        c.line_start();
        c.paste("x\ny");
        assert_eq!(c.paste_at_cursor().unwrap().content, "x\ny");
        assert!(c.expand_paste_at_cursor());
        assert_eq!(c.text(), "x\ny\u{301}b");
        assert_eq!(c.cursor(), "x\ny\u{301}".len());
    }

    #[test]
    fn a_paste_buffer_moves_deletes_and_expands_as_one_unit() {
        let mut composer = Composer::default();
        composer.insert("a");
        composer.paste("one\ntwo");
        composer.insert("b");
        composer.left();
        assert_eq!(composer.paste_at_cursor().map(|p| p.number), Some(1));
        composer.left();
        assert_eq!(
            composer.cursor(),
            1,
            "one Left crosses the whole placeholder"
        );
        composer.right();
        composer.backspace();
        assert_eq!(composer.expand(), "ab", "backspace removes the buffer");
        composer.paste("x\ny");
        assert!(composer.expand_paste_at_cursor());
        assert_eq!(
            composer.text(),
            "ax\nyb",
            "ctrl+x leaves ordinary, editable text"
        );
        assert!(composer.paste_at_cursor().is_none());
    }

    #[test]
    fn a_paste_label_takes_its_display_width_and_never_overflows_a_row() {
        let mut composer = Composer::default();
        composer.paste("1\n2\n3");
        let layout = composer.layout(80);
        assert_eq!(
            layout.rows,
            vec!["[Pasted text #1: 3 lines] 1…".to_string()]
        );
        assert_eq!(layout.cursor, (0, 28));
        let narrow = composer.layout(14);
        assert!(
            narrow.rows.iter().all(|row| row.width() <= 12),
            "{:?}",
            narrow.rows
        );
    }

    #[test]
    fn a_short_paste_shows_its_first_line_and_a_long_one_only_the_label() {
        // D-25: a short paste used to show only the label.
        let mut composer = Composer::default();
        composer.paste("\n  alpha one\nbeta\ngamma\ndelta");
        assert_eq!(
            composer.layout(80).rows,
            vec!["[Pasted text #1: 5 lines] alpha one…".to_string()]
        );
        assert_eq!(
            composer.display(),
            "[Pasted text #1: 5 lines]",
            "the label alone is what is sent and shown in the transcript"
        );
        let mut long = Composer::default();
        long.paste(&"row\n".repeat(24));
        assert_eq!(
            long.layout(80).rows,
            vec!["[Pasted text #1: 24 lines]".to_string()]
        );
        let mut coloured = Composer::default();
        coloured.paste("\u{1b}[31merror\u{7}\nnext");
        assert_eq!(
            coloured.layout(80).rows,
            vec!["[Pasted text #1: 2 lines] [31merror…".to_string()],
            "control characters never reach the row"
        );
        let mut narrow = Composer::default();
        narrow.paste("alpha one\nbeta");
        assert_eq!(
            narrow.layout(20).rows,
            vec!["[Pasted text #1: …".to_string(), String::new()],
            "the row is cut to the room, label first"
        );
    }

    fn typed(text: &str) -> Composer {
        let mut composer = Composer::default();
        composer.insert(text);
        composer
    }

    #[test]
    fn at_end_follows_the_cursor() {
        let mut composer = Composer::from("ab");
        assert!(composer.at_end());
        composer.left();
        assert!(!composer.at_end());
        composer.line_end();
        assert!(composer.at_end());
    }

    #[test]
    fn inserts_at_the_cursor_and_moves_by_grapheme() {
        let mut composer = typed("helo");
        composer.left();
        composer.insert("l");
        assert_eq!(composer.text(), "hello");
        assert_eq!(composer.cursor(), 4);
        let mut emoji = typed("a👩‍💻b");
        emoji.left();
        emoji.backspace();
        assert_eq!(emoji.text(), "ab");
        emoji.line_start();
        emoji.delete();
        assert_eq!(emoji.text(), "b");
    }

    #[test]
    fn word_motions_and_word_delete() {
        let mut composer = typed("fix the parser");
        composer.word_left();
        assert_eq!(composer.cursor(), 8);
        composer.word_left();
        assert_eq!(composer.cursor(), 4);
        composer.word_right();
        assert_eq!(composer.cursor(), 7);
        composer.line_end();
        composer.delete_word_back();
        assert_eq!(composer.text(), "fix the ");
    }

    #[test]
    fn line_keys_work_on_the_current_line() {
        let mut composer = typed("one\ntwo");
        composer.line_start();
        assert_eq!(composer.cursor(), 4);
        composer.kill_to_line_end();
        assert_eq!(composer.text(), "one\n");
        composer.insert("2");
        composer.up();
        assert_eq!(composer.cursor(), 1);
        composer.line_end();
        composer.kill_to_line_start();
        assert_eq!(composer.text(), "\n2");
    }

    #[test]
    fn up_and_down_keep_the_column_where_they_can() {
        let mut composer = typed("long line\nab");
        composer.up();
        assert_eq!(composer.cursor(), 2);
        composer.down();
        assert_eq!(composer.cursor(), 12);
    }

    #[test]
    fn history_recalls_prompts_and_restores_the_draft() {
        let mut composer = Composer::default();
        for prompt in ["first", "second", "second", "   "] {
            composer.insert(prompt);
            composer.take();
        }
        composer.insert("draft");
        composer.up();
        assert_eq!(composer.text(), "second");
        composer.up();
        assert_eq!(composer.text(), "first");
        composer.up();
        assert_eq!(composer.text(), "first");
        composer.down();
        assert_eq!(composer.text(), "second");
        composer.down();
        assert_eq!(composer.text(), "draft");
        composer.up();
        composer.insert("!");
        composer.down();
        assert_eq!(
            composer.text(),
            "second!",
            "editing a recalled prompt makes it the draft"
        );
    }

    fn assert_position(c: &Composer, byte: usize, row: usize, column: u16) {
        assert_eq!(c.cursor(), byte);
        assert_eq!(c.layout(20).cursor, (row, column));
    }

    #[test]
    fn edits_joining_graphemes_keep_the_cursor_after_the_cluster() {
        let mut c = typed("a👩💻");
        c.left();
        assert_position(&c, 5, 0, 3);
        c.insert("\u{200d}");
        assert_position(&c, 12, 0, 3);
        c.left();
        assert_position(&c, 1, 0, 1);
        c.right();
        assert_position(&c, 12, 0, 3);
        c.backspace();
        assert_eq!(c.text(), "a");
        assert_position(&c, 1, 0, 1);

        let mut c = typed("a👩\u{200d}\n💻");
        c.left();
        assert_position(&c, 9, 1, 0);
        c.backspace();
        assert_position(&c, 12, 0, 3);

        let mut c = typed("a\n\u{301}b");
        c.line_start();
        assert_position(&c, 2, 1, 0);
        c.left();
        assert_position(&c, 1, 0, 1);
        c.delete();
        assert_position(&c, 3, 0, 1);
        c.left();
        assert_position(&c, 0, 0, 0);
        c.right();
        assert_position(&c, 3, 0, 1);
    }

    #[test]
    fn expanding_a_paste_can_join_the_following_emoji() {
        let mut c = typed("💻");
        c.left();
        assert_position(&c, 0, 0, 0);
        c.paste("a\n👩\u{200d}");
        assert_eq!(c.cursor(), OBJECT.len());
        assert_eq!(
            c.layout(80).cursor,
            (0, c.pastes()[0].row_label().width() as u16)
        );
        assert!(c.expand_paste_at_cursor());
        assert_position(&c, 13, 1, 2);
        c.left();
        assert_position(&c, 2, 1, 0);
        c.right();
        assert_position(&c, 13, 1, 2);
    }

    #[test]
    fn full_line_before_a_newline_does_not_gain_a_cursor_row() {
        for first in ["abc", "a界"] {
            let mut c = Composer::from(format!("{first}\nxyz").as_str());
            assert_eq!(c.layout(5).rows, [first, "xyz", ""]);
            assert_eq!(c.layout(5).cursor, (2, 0));
            c.up();
            c.line_end();
            for byte in [first.len(), first.len() + 1] {
                assert_eq!(c.cursor(), byte);
                assert_eq!(c.layout(5).rows, [first, "xyz"]);
                assert_eq!(c.layout(5).cursor, (1, 0));
                c.right();
            }
            assert_eq!(c.cursor(), first.len() + 2);
            assert_eq!(c.layout(5).cursor, (1, 1));
        }
    }

    #[test]
    fn layout_wraps_by_character_and_places_the_cursor() {
        assert_eq!(
            typed("abcdefghij").layout(10),
            ComposerLayout {
                rows: vec!["abcdefgh".into(), "ij".into()],
                cursor: (1, 2)
            }
        );
        let mut two_lines = typed("ab\ncd");
        two_lines.up();
        two_lines.line_start();
        two_lines.right();
        assert_eq!(
            two_lines.layout(20),
            ComposerLayout {
                rows: vec!["ab".into(), "cd".into()],
                cursor: (0, 1)
            }
        );
        assert_eq!(
            typed("日本語の").layout(10),
            ComposerLayout {
                rows: vec!["日本語の".into(), String::new()],
                cursor: (1, 0)
            }
        );
        assert_eq!(
            typed("日本語の").layout(9),
            ComposerLayout {
                rows: vec!["日本語".into(), "の".into()],
                cursor: (1, 2)
            }
        );
        assert_eq!(
            typed("\tx").layout(20),
            ComposerLayout {
                rows: vec!["    x".into()],
                cursor: (0, 5)
            }
        );
        assert_eq!(
            Composer::default().layout(20),
            ComposerLayout {
                rows: vec![String::new()],
                cursor: (0, 0)
            }
        );
    }

    #[test]
    fn inserted_text_normalises_line_endings_and_drops_control_characters() {
        let composer = Composer::from("a\r\nb\rc\u{1b}[31md\u{7}\te");
        assert_eq!(composer, "a\nb\nc[31md\te");
    }
}
