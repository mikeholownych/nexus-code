use crate::theme;
use crossterm::event::{KeyCode, KeyEvent};
use ratatui::{
    Frame,
    layout::{Constraint, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, Paragraph, Wrap},
};
use std::collections::HashMap;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

const MAX_PREVIEW_LINES: usize = 3;
const MAX_DETAIL_LINES: usize = 12;

/// A tool call with stable identity and bounded collapsed and expanded content.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ToolCallCard {
    pub call_id: String,
    pub tool_name: String,
    pub result: String,
    pub metadata: ToolCallMetadata,
    pub preview_note: Option<String>,
    pub detail: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ToolCallMetadata {
    pub exit_status: Option<i32>,
    pub duration_ms: u64,
    pub total_lines: usize,
    pub preview: Vec<String>,
}

impl ToolCallCard {
    pub fn new(
        call_id: impl Into<String>,
        tool_name: impl Into<String>,
        result: impl Into<String>,
        mut metadata: ToolCallMetadata,
        detail: impl Into<String>,
    ) -> Self {
        let detail = detail.into();
        if metadata.preview.is_empty() {
            metadata.preview = detail.lines().map(str::to_owned).collect();
        }
        metadata
            .preview
            .drain(..metadata.preview.len().saturating_sub(MAX_PREVIEW_LINES));
        let omitted = metadata.total_lines.saturating_sub(metadata.preview.len());
        let preview_note =
            (omitted > 0).then(|| format!("+{omitted} more lines (enter to expand)"));
        Self {
            call_id: call_id.into(),
            tool_name: tool_name.into(),
            result: result.into(),
            metadata,
            preview_note,
            detail,
        }
    }
}

/// Keyboard state for navigating and expanding tool cards.
#[derive(Clone, Debug, Default)]
pub struct CardsState {
    cards: Vec<ToolCallCard>,
    selected: usize,
    expanded: Vec<bool>,
}

impl CardsState {
    pub fn new(cards: Vec<ToolCallCard>) -> Self {
        let expanded = vec![false; cards.len()];
        Self {
            cards,
            selected: 0,
            expanded,
        }
    }

    /// Replace the latest transcript cards while retaining UI state by stable call ID.
    /// New calls start collapsed. If the selected call disappeared, selection falls back
    /// to the nearest valid index in the refreshed list.
    pub fn sync_cards(&mut self, cards: Vec<ToolCallCard>) {
        let selected_call_id = self
            .cards
            .get(self.selected)
            .map(|card| card.call_id.clone());
        let old_selected = self.selected;
        let old_expanded = self
            .cards
            .iter()
            .zip(&self.expanded)
            .map(|(card, expanded)| (card.call_id.clone(), *expanded))
            .collect::<HashMap<_, _>>();

        self.expanded = cards
            .iter()
            .map(|card| old_expanded.get(&card.call_id).copied().unwrap_or(false))
            .collect();
        self.selected = selected_call_id
            .and_then(|call_id| cards.iter().position(|card| card.call_id == call_id))
            .unwrap_or_else(|| old_selected.min(cards.len().saturating_sub(1)));
        self.cards = cards;
    }

    pub fn selected(&self) -> usize {
        self.selected
    }

    pub fn cards(&self) -> &[ToolCallCard] {
        &self.cards
    }

    pub fn is_expanded(&self, index: usize) -> bool {
        self.expanded.get(index).copied().unwrap_or(false)
    }

    /// Full height needed to draw the indexed card, including its border.
    pub fn card_height(&self, index: usize) -> Option<u16> {
        let card = self.cards.get(index)?;
        let content_lines = if self.is_expanded(index) {
            card.detail.lines().count().clamp(1, MAX_DETAIL_LINES)
        } else {
            card.metadata.preview.len() + usize::from(card.preview_note.is_some())
        };
        Some((content_lines as u16).saturating_add(3))
    }

    /// Tab advances focus; Enter toggles the focused card. Other keys are ignored.
    pub fn on_key(&mut self, key: KeyEvent) -> bool {
        if self.cards.is_empty() {
            return false;
        }
        match key.code {
            KeyCode::Tab => {
                self.selected = (self.selected + 1) % self.cards.len();
                true
            }
            KeyCode::Enter => {
                self.expanded[self.selected] = !self.expanded[self.selected];
                true
            }
            _ => false,
        }
    }
}

/// Draw bordered tool cards. Collapsed cards show their metadata and at most three preview lines.
pub fn render_tool_cards(frame: &mut Frame<'_>, area: Rect, state: &CardsState) {
    let mut y = area.y;
    for index in 0..state.cards.len() {
        if y >= area.y.saturating_add(area.height) {
            break;
        }
        let card_height = state.card_height(index).unwrap_or_default();
        let rect = Rect::new(
            area.x,
            y,
            area.width,
            card_height.min(area.y.saturating_add(area.height).saturating_sub(y)),
        );
        render_tool_card(frame, rect, state, index);
        y = y.saturating_add(card_height);
    }
}

/// Render one card into a transcript-owned rectangle. Returns false for an invalid index or empty area.
pub fn render_tool_card(
    frame: &mut Frame<'_>,
    area: Rect,
    state: &CardsState,
    index: usize,
) -> bool {
    let Some(card) = state.cards.get(index) else {
        return false;
    };
    if area.is_empty() {
        return false;
    }
    let (marker, color) = match card.result.as_str() {
        "failed" => ("×", theme::FAILED),
        "running" => ("●", theme::WARNING),
        "success" | "completed" => ("✓", theme::PASS),
        _ => ("·", theme::MUTED),
    };
    let name = match card.metadata.exit_status {
        Some(code) if code != 0 => format!("{} · exit {code}", card.tool_name),
        _ => card.tool_name.clone(),
    };
    let selected = index == state.selected;
    let block = Block::default()
        .borders(Borders::ALL)
        .style(Style::default().bg(if selected {
            theme::SELECTED
        } else {
            theme::CARD
        }))
        .border_style(Style::default().fg(theme::HAIRLINE));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    if selected {
        for y in inner.top()..inner.bottom() {
            frame.buffer_mut()[(area.x, y)]
                .set_symbol("▎")
                .set_fg(theme::ACCENT);
        }
    }
    let heading = header(
        &name,
        marker,
        color,
        Some(card.metadata.duration_ms),
        inner.width.into(),
    );
    frame.render_widget(
        Paragraph::new(heading),
        Rect::new(inner.x, inner.y, inner.width, inner.height.min(1)),
    );
    if inner.height > 1 {
        let body = Rect::new(
            inner.x,
            inner.y.saturating_add(1),
            inner.width,
            inner.height.saturating_sub(1),
        );
        if state.is_expanded(index) {
            frame.render_widget(
                Paragraph::new(card.detail.as_str()).wrap(Wrap { trim: false }),
                body,
            );
        } else {
            let mut preview = card
                .metadata
                .preview
                .iter()
                .map(|line| snippet(line, inner.width.into()))
                .collect::<Vec<_>>();
            if let Some(note) = &card.preview_note {
                preview.push(Line::from(Span::styled(
                    note.as_str(),
                    Style::default().fg(theme::SNIPPET),
                )));
            }
            frame.render_widget(Paragraph::new(preview).wrap(Wrap { trim: false }), body);
        }
    }
    true
}

pub(crate) fn truncate_label(label: &str, width: usize) -> String {
    if UnicodeWidthStr::width(label) <= width {
        return label.to_owned();
    }
    if width == 0 {
        return String::new();
    }
    let mut result = String::new();
    let mut used = 0usize;
    for grapheme in label.graphemes(true) {
        let grapheme_width = UnicodeWidthStr::width(grapheme);
        if used.saturating_add(grapheme_width) > width.saturating_sub(1) {
            break;
        }
        result.push_str(grapheme);
        used += grapheme_width;
    }
    result.push('…');
    result
}

pub fn delegate_state(status: &str) -> (&'static str, Color, &'static str) {
    match status {
        "completed" | "succeeded" => ("✓", theme::PASS, "Completed"),
        "cancelled" => ("⊘", theme::MUTED, "Cancelled with parent turn"),
        "deadline" => ("⊘", theme::WARNING, "Deadline exceeded"),
        "interrupted" => ("⊘", theme::WARNING, "Interrupted"),
        "not_started" => ("○", theme::MUTED, "Not started · batch invalid"),
        "denied" => ("○", theme::MUTED, "Denied"),
        "needs_input" => ("?", theme::WARNING, "Awaiting input"),
        "invalid" => ("×", theme::FAILED, "Invalid inputs"),
        "running" => ("●", theme::WARNING, "Running"),
        "blocked" => ("○", theme::MUTED, "Blocked · did not run"),
        _ => ("×", theme::FAILED, "Failed"),
    }
}

pub fn format_duration(ms: u64) -> String {
    if ms >= 60_000 {
        format!("{}m {:02}s", ms / 60_000, ms / 1000 % 60)
    } else {
        format!("{}.{:02}s", ms / 1000, ms % 1000 / 10)
    }
}

pub fn header(
    title: &str,
    mark: &str,
    color: Color,
    elapsed: Option<u64>,
    width: usize,
) -> Line<'static> {
    let time = elapsed.map_or_else(|| "—".into(), format_duration);
    header_with_time(title, mark, color, &time, width)
}

pub fn header_with_time(
    title: &str,
    mark: &str,
    color: Color,
    time: &str,
    width: usize,
) -> Line<'static> {
    let room = width.saturating_sub(4);
    let timed = room >= time.len() + 8;
    let name = truncate_label(title, if timed { room - time.len() - 2 } else { room });
    let gap = room.saturating_sub(name.width() + time.len());
    let mut spans = vec![
        Span::styled(format!("  {mark} "), Style::default().fg(color)),
        Span::styled(name, Style::default().fg(theme::PROSE)),
    ];
    if timed {
        spans.push(Span::styled(
            format!("{}{time}", " ".repeat(gap)),
            Style::default().fg(theme::DURATION),
        ));
    }
    Line::from(spans)
}

fn snippet(row: &str, width: usize) -> Line<'static> {
    let text = truncate_label(&crate::diff_view::safe_text(row), width.saturating_sub(2));
    let mut spans = vec![Span::raw("  ")];
    let mut rest = text.as_str();
    if let Some((path, tail)) = rest.split_once(':')
        && !path.is_empty()
        && !path.starts_with('/')
        && !path.split('/').any(|s| s == "..")
        && !path.contains(char::is_whitespace)
    {
        let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0 {
            let meta = Style::default().fg(theme::MUTED);
            spans.push(Span::styled(format!("{path}:"), meta));
            spans.push(Span::styled(
                tail[..digits].to_string(),
                meta.add_modifier(Modifier::BOLD),
            ));
            rest = &tail[digits..];
            if let Some(col) = rest.strip_prefix(':') {
                let count = col.bytes().take_while(u8::is_ascii_digit).count();
                if count > 0 {
                    spans.push(Span::styled(rest[..=count].to_string(), meta));
                    rest = &col[count..];
                }
            }
        }
    }
    spans.push(Span::styled(
        rest.to_owned(),
        Style::default().fg(theme::SNIPPET),
    ));
    Line::from(spans)
}

pub fn preview(
    output: &crate::live_state::ToolOutput,
    available: bool,
    width: usize,
) -> Vec<Line<'static>> {
    preview_lines(output, available, width, MAX_PREVIEW_LINES)
}

pub fn preview_lines(
    output: &crate::live_state::ToolOutput,
    available: bool,
    width: usize,
    max_lines: usize,
) -> Vec<Line<'static>> {
    if output.preview.is_empty() || max_lines == 0 {
        return vec![];
    }
    let mut rows: Vec<_> = output
        .preview
        .rsplit('\n')
        .take(max_lines)
        .map(|row| snippet(row, width))
        .collect();
    rows.reverse();
    let hidden = output.lines.saturating_sub(rows.len() as u64);
    let note = if output.detail_capped {
        "Output capped".into()
    } else if !available && hidden > 0 {
        "More output unavailable".into()
    } else if hidden > 0 {
        format!("+{hidden} more lines (enter to expand)")
    } else if output.lines == 0 {
        "More output".into()
    } else {
        return rows;
    };
    rows.push(Line::from(Span::styled(
        truncate_label(&format!("  {note}"), width),
        Style::default().fg(theme::MUTED),
    )));
    rows
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StatusPill {
    pub label: String,
    pub status: String,
}

impl StatusPill {
    pub fn new(label: impl Into<String>, status: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            status: status.into(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StatusGroup {
    pub label: String,
    pub pills: Vec<StatusPill>,
}

impl StatusGroup {
    pub fn new(label: impl Into<String>, pills: Vec<StatusPill>) -> Self {
        Self {
            label: label.into(),
            pills,
        }
    }
}

/// Render named groups of plan or requirement status pills, one row per group.
pub fn render_status_groups(frame: &mut Frame<'_>, area: Rect, groups: &[StatusGroup]) {
    if area.is_empty() || groups.is_empty() {
        return;
    }
    let constraints = vec![Constraint::Length(1); groups.len()];
    let rows = Layout::vertical(constraints).split(area);
    for (group, row) in groups.iter().zip(rows.iter()) {
        let mut spans = vec![Span::styled(
            format!("{}: ", group.label),
            Style::default().add_modifier(Modifier::BOLD),
        )];
        for (index, pill) in group.pills.iter().enumerate() {
            if index > 0 {
                spans.push(Span::styled(" · ", Style::default().fg(theme::MUTED)));
            }
            let status_color = status_color(&pill.status);
            spans.push(Span::styled(
                pill.label.clone(),
                Style::default().fg(status_color),
            ));
            spans.push(Span::styled(
                format!(" {}", pill.status),
                Style::default().fg(status_color),
            ));
        }
        frame.render_widget(
            Paragraph::new(Line::from(spans)).wrap(Wrap { trim: true }),
            *row,
        );
    }
}

fn status_color(status: &str) -> Color {
    match status.to_ascii_lowercase().as_str() {
        "done" | "complete" | "completed" | "success" | "passed" => theme::PASS,
        "active" | "running" | "in progress" | "in_progress" | "review" | "off" | "untrusted" => {
            theme::WARNING
        }
        "blocked" | "failed" | "error" | "denied" => theme::FAILED,
        "pending" | "queued" | "skipped" => theme::SNIPPET,
        _ => theme::MUTED,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use ratatui::{Terminal, backend::TestBackend, layout::Rect};

    #[test]
    fn narrow_card_reserves_elapsed_cells_and_clips_at_grapheme_boundaries() {
        let line = header(&"検査".repeat(30), "✓", theme::PASS, Some(5320), 40);
        assert_eq!(line.width(), 40);
        assert!(line.to_string().contains('…'));
        assert!(line.to_string().ends_with("  5.32s"));
        assert_eq!(line.spans.last().unwrap().style.fg, Some(theme::DURATION));
        assert!(
            header("Tests", "✓", theme::PASS, Some(125000), 40)
                .to_string()
                .ends_with("2m 05s")
        );
        assert!(
            header("Tests", "✓", theme::PASS, None, 40)
                .to_string()
                .ends_with('—')
        );
        let row = snippet("src/one.rs:21:4 snippet", 40);
        assert_eq!(row.spans[2].content, "21");
        assert!(row.spans[2].style.add_modifier.contains(Modifier::BOLD));
        assert_eq!(row.spans.last().unwrap().style.fg, Some(theme::SNIPPET));
    }

    fn calls() -> Vec<ToolCallCard> {
        vec![
            ToolCallCard::new(
                "call-read-1",
                "read",
                "completed",
                ToolCallMetadata {
                    exit_status: Some(0),
                    duration_ms: 42,
                    total_lines: 7,
                    preview: vec!["line one".into(), "line two".into(), "line three".into()],
                },
                "line one\nline two\nline three\nline four\nline five\nline six\nline seven",
            ),
            ToolCallCard::new(
                "call-search-2",
                "search",
                "failed",
                ToolCallMetadata {
                    exit_status: Some(2),
                    duration_ms: 1_250,
                    total_lines: 5,
                    preview: vec![
                        "matched 3 files".into(),
                        "src/main.rs".into(),
                        "src/lib.rs".into(),
                    ],
                },
                "matched 3 files\nsrc/main.rs\nsrc/lib.rs\ntests/a.rs\ntests/b.rs",
            ),
        ]
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn cards_render_at_supported_terminal_sizes_and_truncate_unicode_safely() {
        for (width, height) in [(80, 24), (120, 40), (160, 50)] {
            let backend = TestBackend::new(width, height);
            let mut terminal = Terminal::new(backend).unwrap();
            let state = CardsState::new(calls());
            terminal
                .draw(|frame| render_tool_cards(frame, frame.area(), &state))
                .unwrap();
            let text = buffer_text(terminal.backend());
            for expected in [
                "┌",
                "read",
                "✓ read",
                "0.04s",
                "+4 more lines",
                "line one",
                "line three",
                "exit 2",
                "1.25s",
                "+2 more lines",
            ] {
                assert!(text.contains(expected), "missing {expected:?} in {text:?}");
            }
            assert!(
                text.find("line four").is_none(),
                "collapsed preview must be bounded: {text:?}"
            );
            let preview_cell = terminal
                .backend()
                .buffer()
                .content
                .iter()
                .find(|cell| cell.symbol() == "l" && cell.fg == theme::SNIPPET)
                .unwrap();
            assert_eq!(preview_cell.fg, theme::SNIPPET);
        }

        let backend = TestBackend::new(8, 4);
        let mut terminal = Terminal::new(backend).unwrap();
        let state = CardsState::new(vec![ToolCallCard::new(
            "call-ユニコード",
            "🔧非常に長いツール名",
            "completed",
            ToolCallMetadata {
                exit_status: Some(0),
                duration_ms: 9_999,
                total_lines: 12,
                preview: vec!["要約🙂要約🙂要約🙂".into(), "詳細🧪詳細🧪詳細🧪".into()],
            },
            "詳細🧪詳細🧪詳細🧪",
        )]);
        terminal
            .draw(|frame| render_tool_cards(frame, frame.area(), &state))
            .unwrap();
        assert_eq!(state.cards()[0].call_id, "call-ユニコード");
    }

    #[test]
    fn long_tool_labels_reserve_duration_and_keep_omission_counts_at_86_columns() {
        let state = CardsState::new(vec![ToolCallCard::new(
            "call-long",
            "Run seq 1 120; printf 'esc:'\\033]52;c;SGk=\\007 end\\n'",
            "success",
            ToolCallMetadata {
                exit_status: Some(0),
                duration_ms: 50,
                total_lines: 121,
                preview: vec!["114".into(), "115".into(), "116".into(), "117".into()],
            },
            "114\n115\n116\n117",
        )]);
        let backend = TestBackend::new(86, 8);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| render_tool_cards(frame, frame.area(), &state))
            .unwrap();
        let text = buffer_text(terminal.backend());
        assert!(
            text.contains("0.05s") && text.contains("+118 more lines"),
            "{text:?}"
        );
        assert!(text.contains("Run seq"), "{text:?}");
    }

    #[test]
    fn long_output_cards_show_omission_count_and_three_tail_rows() {
        let preview = (113..=120)
            .map(|line| line.to_string())
            .chain(std::iter::once("esc:end".to_owned()))
            .collect::<Vec<_>>();
        let state = CardsState::new(vec![ToolCallCard::new(
            "call-output",
            "Run seq 1 120",
            "success",
            ToolCallMetadata {
                exit_status: Some(0),
                duration_ms: 50,
                total_lines: 121,
                preview: preview.clone(),
            },
            preview.join("\n"),
        )]);
        let backend = TestBackend::new(86, 9);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| render_tool_cards(frame, frame.area(), &state))
            .unwrap();
        let text = buffer_text(terminal.backend());
        assert!(
            text.contains("+118 more lines (enter to expand)"),
            "{text:?}"
        );
        assert!(
            text.contains("119") && text.contains("120") && text.contains("esc:end"),
            "{text:?}"
        );
        assert!(
            !text.lines().any(|line| line.trim() == "116"),
            "the collapsed preview should show the tail: {text:?}"
        );
        assert_eq!(state.card_height(0), Some(7));
    }

    #[test]
    fn tab_navigates_and_enter_expands_or_collapses_selected_card() {
        let mut state = CardsState::new(calls());
        assert_eq!(state.selected(), 0);
        state.on_key(key(KeyCode::Tab));
        assert_eq!(state.selected(), 1);
        state.on_key(key(KeyCode::Enter));
        assert!(state.is_expanded(1));
        let backend = TestBackend::new(80, 20);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| render_tool_cards(frame, frame.area(), &state))
            .unwrap();
        assert!(buffer_text(terminal.backend()).contains("tests/b.rs"));
        state.on_key(key(KeyCode::Enter));
        assert!(!state.is_expanded(1));
        terminal
            .draw(|frame| render_tool_cards(frame, frame.area(), &state))
            .unwrap();
        assert!(!buffer_text(terminal.backend()).contains("tests/b.rs"));
        state.on_key(key(KeyCode::Tab));
        assert_eq!(state.selected(), 0);
    }

    #[test]
    fn syncing_live_cards_preserves_survivors_and_collapses_new_calls() {
        let mut state = CardsState::new(calls());
        state.on_key(key(KeyCode::Tab));
        state.on_key(key(KeyCode::Enter));
        state.sync_cards(vec![
            ToolCallCard::new(
                "call-new",
                "write",
                "completed",
                ToolCallMetadata {
                    exit_status: Some(0),
                    duration_ms: 10,
                    total_lines: 2,
                    preview: vec!["created".into(), "file.rs".into()],
                },
                "created\nfile.rs",
            ),
            ToolCallCard::new(
                "call-read-1",
                "read",
                "completed",
                ToolCallMetadata {
                    exit_status: Some(0),
                    duration_ms: 50,
                    total_lines: 7,
                    preview: vec!["refreshed read".into()],
                },
                "refreshed read",
            ),
            ToolCallCard::new(
                "call-search-2",
                "completed",
                "completed",
                ToolCallMetadata {
                    exit_status: Some(0),
                    duration_ms: 2_000,
                    total_lines: 1,
                    preview: vec!["updated result".into()],
                },
                "updated detail",
            ),
        ]);

        assert_eq!(state.selected(), 2);
        assert!(state.is_expanded(2));
        assert!(!state.is_expanded(0));
        assert!(!state.is_expanded(1));
        let terminal_backend = TestBackend::new(80, 24);
        let mut terminal = Terminal::new(terminal_backend).unwrap();
        terminal
            .draw(|frame| render_tool_cards(frame, frame.area(), &state))
            .unwrap();
        let text = buffer_text(terminal.backend());
        for expected in [
            "write",
            "created",
            "refreshed read",
            "2.00s",
            "updated detail",
        ] {
            assert!(text.contains(expected), "missing {expected:?} in {text:?}");
        }
        assert_eq!(state.cards()[2].call_id, "call-search-2");
    }

    #[test]
    fn one_card_renderer_respects_transcript_rect_and_reports_height() {
        let state = CardsState::new(calls());
        assert_eq!(state.card_height(0), Some(7));
        assert_eq!(state.card_height(99), None);
        let backend = TestBackend::new(40, 10);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| {
                assert!(render_tool_card(frame, Rect::new(2, 2, 24, 5), &state, 0));
            })
            .unwrap();
        let text = buffer_text(terminal.backend());
        assert!(text.contains("read"), "card was not rendered: {text:?}");
        assert!(
            !text.contains("search"),
            "renderer drew a sibling card: {text:?}"
        );
    }

    #[test]
    fn grouped_status_pills_show_plan_and_requirement_states() {
        let groups = vec![
            StatusGroup::new(
                "Plan",
                vec![
                    StatusPill::new("Explore", "done"),
                    StatusPill::new("Build", "active"),
                ],
            ),
            StatusGroup::new("Requirements", vec![StatusPill::new("R1", "blocked")]),
        ];
        let backend = TestBackend::new(80, 8);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| render_status_groups(frame, Rect::new(0, 0, 80, 8), &groups))
            .unwrap();
        let text = buffer_text(terminal.backend());
        for expected in [
            "Plan",
            "Explore",
            "done",
            "Build",
            "active",
            "Requirements",
            "R1",
            "blocked",
        ] {
            assert!(text.contains(expected), "missing {expected:?} in {text:?}");
        }
        let buffer = terminal.backend().buffer();
        let done_cell = buffer
            .content
            .iter()
            .find(|cell| cell.symbol() == "E")
            .unwrap();
        assert_eq!(done_cell.fg, theme::PASS);
        let active_cell = buffer
            .content
            .iter()
            .find(|cell| cell.symbol() == "B" && cell.fg == theme::WARNING)
            .unwrap();
        assert_eq!(active_cell.fg, theme::WARNING);
        let blocked_cell = buffer
            .content
            .iter()
            .find(|cell| cell.symbol() == "R" && cell.fg == theme::FAILED)
            .unwrap();
        assert_eq!(blocked_cell.fg, theme::FAILED);
    }

    #[test]
    fn access_and_sandbox_pills_use_meaningful_state_colors() {
        let groups = vec![StatusGroup::new(
            "Execution",
            vec![
                StatusPill::new("Review", "review"),
                StatusPill::new("Trusted", "trusted"),
                StatusPill::new("Sandbox", "off"),
                StatusPill::new("Untrusted", "untrusted"),
            ],
        )];
        let backend = TestBackend::new(120, 4);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| render_status_groups(frame, frame.area(), &groups))
            .unwrap();
        let row = &terminal.backend().buffer().content[..120];
        let row_text = row.iter().map(|cell| cell.symbol()).collect::<String>();
        for (status, expected_color) in [
            ("review", theme::WARNING),
            ("trusted", theme::MUTED),
            ("off", theme::WARNING),
            ("untrusted", theme::WARNING),
        ] {
            let index = row_text[..row_text.find(status).unwrap()].chars().count();
            assert_eq!(row[index].fg, expected_color, "wrong color for {status}");
        }
    }

    fn buffer_text(backend: &TestBackend) -> String {
        backend
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect::<Vec<_>>()
            .join("")
    }
}
