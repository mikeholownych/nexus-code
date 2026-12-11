use crossterm::event::{KeyCode, KeyEvent};
use ratatui::{
    Frame,
    layout::{Constraint, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Paragraph, Wrap},
};

/// A tool call card with a compact summary and optional full detail.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ToolCallCard {
    pub name: String,
    pub summary: String,
    pub detail: String,
}

impl ToolCallCard {
    pub fn new(
        name: impl Into<String>,
        summary: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            name: name.into(),
            summary: summary.into(),
            detail: detail.into(),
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

    pub fn selected(&self) -> usize {
        self.selected
    }

    pub fn is_expanded(&self, index: usize) -> bool {
        self.expanded.get(index).copied().unwrap_or(false)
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

/// Draw the tool cards into the supplied area. Cards are clipped by Ratatui to the viewport.
pub fn render_tool_cards(frame: &mut Frame<'_>, area: Rect, state: &CardsState) {
    let mut y = area.y;
    for (index, card) in state.cards.iter().enumerate() {
        if y >= area.y.saturating_add(area.height) {
            break;
        }
        let header_height: u16 = 1;
        let body_height = if state.is_expanded(index) {
            card.detail.lines().count().clamp(1, 6) as u16
        } else {
            0
        };
        let card_height = header_height.saturating_add(body_height);
        let rect = Rect::new(
            area.x,
            y,
            area.width,
            card_height.min(area.y.saturating_add(area.height).saturating_sub(y)),
        );
        let marker = if state.is_expanded(index) {
            "▾"
        } else {
            "▸"
        };
        let style = if index == state.selected {
            Style::default()
                .fg(Color::Cyan)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
        };
        let header = Line::from(vec![
            Span::styled(format!("{marker} {}", card.name), style),
            Span::raw(format!("  {}", card.summary)),
        ]);
        frame.render_widget(Paragraph::new(header), rect);
        if body_height > 0 && rect.height > 1 {
            let body = Rect::new(
                rect.x,
                rect.y.saturating_add(1),
                rect.width,
                rect.height.saturating_sub(1),
            );
            frame.render_widget(
                Paragraph::new(card.detail.as_str()).wrap(Wrap { trim: false }),
                body,
            );
        }
        y = y.saturating_add(card_height);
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
            spans.push(Span::styled(
                format!("[{}]", pill.label),
                Style::default().fg(Color::Cyan),
            ));
            spans.push(Span::raw(format!(" {}", pill.status)));
        }
        frame.render_widget(
            Paragraph::new(Line::from(spans)).wrap(Wrap { trim: true }),
            *row,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use ratatui::{Terminal, backend::TestBackend, layout::Rect};

    fn calls() -> Vec<ToolCallCard> {
        vec![
            ToolCallCard::new("read", "src/main.rs", "line one\nline two"),
            ToolCallCard::new("search", "Find symbols", "matched 3 files"),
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
            assert!(buffer_text(terminal.backend()).contains("read"));
        }

        let backend = TestBackend::new(8, 4);
        let mut terminal = Terminal::new(backend).unwrap();
        let state = CardsState::new(vec![ToolCallCard::new(
            "🔧非常に長いツール名",
            "要約🙂要約🙂",
            "詳細🧪詳細🧪",
        )]);
        terminal
            .draw(|frame| render_tool_cards(frame, frame.area(), &state))
            .unwrap();
    }

    #[test]
    fn tab_navigates_and_enter_expands_or_collapses_selected_card() {
        let mut state = CardsState::new(calls());
        assert_eq!(state.selected(), 0);
        state.on_key(key(KeyCode::Tab));
        assert_eq!(state.selected(), 1);
        state.on_key(key(KeyCode::Enter));
        assert!(state.is_expanded(1));
        state.on_key(key(KeyCode::Enter));
        assert!(!state.is_expanded(1));
        state.on_key(key(KeyCode::Tab));
        assert_eq!(state.selected(), 0);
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
