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

const MAX_PREVIEW_LINES: usize = 4;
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
        let mut preview_note = None;
        metadata.preview = if metadata.preview.is_empty() {
            detail
                .lines()
                .take(MAX_PREVIEW_LINES)
                .map(str::to_owned)
                .collect()
        } else if metadata.preview.len() > MAX_PREVIEW_LINES {
            let source_note = metadata
                .preview
                .first()
                .filter(|line| line.starts_with("… ") && line.contains(" earlier lines"))
                .cloned();
            let lines = metadata
                .preview
                .into_iter()
                .skip(usize::from(source_note.is_some()))
                .collect::<Vec<_>>();
            let omitted = source_note
                .as_deref()
                .and_then(|note| note.split_whitespace().nth(1))
                .and_then(|count| count.parse::<usize>().ok())
                .unwrap_or_else(|| metadata.total_lines.saturating_sub(lines.len()));
            if let Some(note) = source_note {
                preview_note = Some(format!("{note} · output preview abbreviated"));
            } else if omitted > 0 {
                preview_note = Some(format!(
                    "… {omitted} earlier lines · output preview abbreviated"
                ));
            }
            let mut tail = lines
                .into_iter()
                .rev()
                .take(MAX_PREVIEW_LINES - 1)
                .collect::<Vec<_>>();
            tail.reverse();
            tail
        } else {
            metadata
                .preview
                .into_iter()
                .take(MAX_PREVIEW_LINES)
                .collect()
        };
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

/// Draw bordered tool cards. Collapsed cards show their metadata and at most four preview lines.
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
    let marker = if state.is_expanded(index) {
        "▼"
    } else {
        "▶"
    };
    let style = if index == state.selected {
        Style::default()
            .fg(Color::Cyan)
            .add_modifier(Modifier::BOLD)
    } else {
        Style::default()
    };
    let exit = card
        .metadata
        .exit_status
        .map_or_else(|| "running".to_owned(), |code| format!("exit {code}"));
    let duration = format_duration(card.metadata.duration_ms);
    let block = Block::default().borders(Borders::ALL);
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let header_area = Rect::new(inner.x, inner.y, inner.width, inner.height.min(1));
    let full_metadata = format!(
        " · {} · {exit} · {duration} · {} lines",
        card.result, card.metadata.total_lines
    );
    let metadata = if usize::from(inner.width)
        < UnicodeWidthStr::width(full_metadata.as_str()).saturating_add(6)
    {
        let result = match card.result.as_str() {
            "completed" | "success" => "ok",
            "failed" => "fail",
            other => other,
        };
        let short_exit = card
            .metadata
            .exit_status
            .map_or_else(|| "…".to_owned(), |code| code.to_string());
        format!(
            " · {result} {short_exit} {duration} {}L",
            card.metadata.total_lines
        )
    } else {
        full_metadata
    };
    let name_width = usize::from(inner.width)
        .saturating_sub(UnicodeWidthStr::width(metadata.as_str()))
        .saturating_sub(2);
    let name = truncate_label(&card.tool_name, name_width);
    let header = Line::from(vec![
        Span::styled(format!("{marker} {name}"), style),
        Span::raw(metadata),
    ]);
    frame.render_widget(Paragraph::new(header), header_area);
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
                .map(|line| {
                    Line::from(Span::styled(
                        line.as_str(),
                        Style::default().fg(Color::DarkGray),
                    ))
                })
                .collect::<Vec<_>>();
            if let Some(note) = &card.preview_note {
                preview.insert(
                    0,
                    Line::from(Span::styled(
                        note.as_str(),
                        Style::default().fg(Color::DarkGray),
                    )),
                );
            }
            frame.render_widget(Paragraph::new(preview).wrap(Wrap { trim: false }), body);
        }
    }
    true
}

fn truncate_label(label: &str, width: usize) -> String {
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

fn format_duration(duration_ms: u64) -> String {
    if duration_ms < 1_000 {
        format!("{duration_ms}ms")
    } else {
        format!("{:.2}s", duration_ms as f64 / 1_000.0)
    }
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
                spans.push(Span::raw("  "));
            }
            let status_color = status_color(&pill.status);
            spans.push(Span::styled(
                format!("[{}]", pill.label),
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
        "done" | "complete" | "completed" | "success" | "passed" | "trusted" | "off" => {
            Color::Green
        }
        "active" | "running" | "in progress" | "in_progress" | "review" => Color::Yellow,
        "blocked" | "failed" | "error" | "denied" | "untrusted" => Color::Red,
        "pending" | "queued" | "skipped" => Color::DarkGray,
        _ => Color::Gray,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use ratatui::{Terminal, backend::TestBackend, layout::Rect};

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
                "completed",
                "exit 0",
                "42ms",
                "7 lines",
                "line one",
                "line three",
                "exit 2",
                "1.25s",
                "5 lines",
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
                .find(|cell| cell.symbol() == "l" && cell.fg == Color::DarkGray)
                .unwrap();
            assert_eq!(preview_cell.fg, Color::DarkGray);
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
    fn long_tool_labels_leave_exit_duration_and_line_count_visible_at_86_columns() {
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
        assert!(text.contains("exit 0 · 50ms · 121 lines"), "{text:?}");
        assert!(text.contains("Run seq"), "{text:?}");
    }

    #[test]
    fn long_output_cards_show_omission_count_and_tail_within_four_preview_rows() {
        let preview = std::iter::once("… 115 earlier lines".to_owned())
            .chain(
                (116..=120)
                    .map(|line| line.to_string())
                    .chain(std::iter::once("esc:end".to_owned())),
            )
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
        assert!(text.contains("… 115 earlier lines"), "{text:?}");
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
        assert_eq!(state.card_height(0), Some(6));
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
            .find(|cell| cell.symbol() == "[")
            .unwrap();
        assert_eq!(done_cell.fg, Color::Green);
        let active_cell = buffer
            .content
            .iter()
            .find(|cell| cell.symbol() == "[" && cell.fg == Color::Yellow)
            .unwrap();
        assert_eq!(active_cell.fg, Color::Yellow);
        let blocked_cell = buffer
            .content
            .iter()
            .find(|cell| cell.symbol() == "R" && cell.fg == Color::Red)
            .unwrap();
        assert_eq!(blocked_cell.fg, Color::Red);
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
            ("review", Color::Yellow),
            ("trusted", Color::Green),
            ("off", Color::Green),
            ("untrusted", Color::Red),
        ] {
            let index = row_text.find(status).unwrap();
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
