use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::{
    Frame,
    layout::{Constraint, Direction, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, Paragraph},
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

pub const DRAWER_WIDTH: u16 = 34;
pub const AUTO_SHOW_WIDTH: u16 = 120;

#[derive(Clone, Copy, Debug)]
pub struct PlanItem<'a> {
    pub text: &'a str,
    pub complete: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct ModifiedFile<'a> {
    pub path: &'a str,
    pub added: usize,
    pub removed: usize,
}

#[derive(Clone, Copy, Debug)]
pub struct InspectorData<'a> {
    pub plan: &'a [PlanItem<'a>],
    pub files: &'a [ModifiedFile<'a>],
    pub verdict: &'a str,
    pub receipt_id: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    JumpToDiff(usize),
}

#[derive(Clone, Debug, Default)]
pub struct InspectorState {
    visibility_override: Option<bool>,
    selected_file: usize,
}

impl InspectorState {
    pub fn is_visible(&self, terminal_width: u16) -> bool {
        self.visibility_override
            .unwrap_or(terminal_width >= AUTO_SHOW_WIDTH)
    }

    pub fn drawer_width(&self, terminal_width: u16) -> u16 {
        if self.is_visible(terminal_width) {
            DRAWER_WIDTH.min(terminal_width)
        } else {
            0
        }
    }

    /// Handles the inspector's keys. Ctrl+B toggles visibility; arrows or j/k select changed files; Enter asks the
    /// caller to open the selected file in its existing diff view.
    pub fn handle_key(
        &mut self,
        key: KeyEvent,
        terminal_width: u16,
        file_count: usize,
    ) -> Option<Action> {
        if key.modifiers.contains(KeyModifiers::CONTROL)
            && matches!(key.code, KeyCode::Char('b' | 'B'))
        {
            self.visibility_override = Some(!self.is_visible(terminal_width));
            return None;
        }
        if file_count == 0 {
            self.selected_file = 0;
            return None;
        }
        match key.code {
            KeyCode::Down | KeyCode::Char('j') => {
                self.selected_file = (self.selected_file + 1).min(file_count - 1);
                None
            }
            KeyCode::Up | KeyCode::Char('k') => {
                self.selected_file = self.selected_file.saturating_sub(1);
                None
            }
            KeyCode::Enter => Some(Action::JumpToDiff(self.selected_file.min(file_count - 1))),
            _ => None,
        }
    }

    pub fn selected_file(&self) -> usize {
        self.selected_file
    }
}

pub fn render(frame: &mut Frame<'_>, area: Rect, data: &InspectorData<'_>, state: &InspectorState) {
    let panel = Block::default()
        .title(" Inspector · Modified Files ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(Color::DarkGray));
    let inner = panel.inner(area);
    frame.render_widget(panel, area);
    if inner.width == 0 || inner.height == 0 {
        return;
    }

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(6),
            Constraint::Min(4),
            Constraint::Length(4),
        ])
        .split(inner);

    let plan_lines = data
        .plan
        .iter()
        .map(|item| {
            let (mark, color) = if item.complete {
                ("✓", Color::Green)
            } else {
                ("○", Color::DarkGray)
            };
            fit_line(
                vec![
                    Span::styled(format!("{mark} "), Style::default().fg(color)),
                    Span::raw(item.text),
                ],
                chunks[0].width,
            )
        })
        .collect::<Vec<_>>();
    frame.render_widget(
        Paragraph::new(plan_lines).block(Block::default().title(" Plan ")),
        chunks[0],
    );

    let file_lines = data
        .files
        .iter()
        .enumerate()
        .map(|(index, file)| {
            let prefix = if index == state.selected_file {
                ">"
            } else {
                " "
            };
            let text = format!("{prefix} {}  +{}/-{}", file.path, file.added, file.removed);
            let color = if index == state.selected_file {
                Color::Cyan
            } else {
                Color::Reset
            };
            fit_line(
                vec![Span::styled(text, Style::default().fg(color))],
                chunks[1].width,
            )
        })
        .collect::<Vec<_>>();
    frame.render_widget(
        Paragraph::new(file_lines).block(Block::default().title(" Modified Files ")),
        chunks[1],
    );

    let receipt = data.receipt_id.unwrap_or("none");
    let status = vec![
        fit_line(
            vec![Span::styled(
                "Verification",
                Style::default().add_modifier(Modifier::BOLD),
            )],
            chunks[2].width,
        ),
        fit_line(
            vec![Span::raw(format!("Verdict: {}", data.verdict))],
            chunks[2].width,
        ),
        fit_line(
            vec![Span::raw(format!("Receipt: {receipt}"))],
            chunks[2].width,
        ),
    ];
    frame.render_widget(
        Paragraph::new(status).block(Block::default().title(" Verification / Receipt ")),
        chunks[2],
    );
}

fn fit_line<'a>(spans: Vec<Span<'a>>, width: u16) -> Line<'a> {
    let limit = usize::from(width);
    let mut used = 0;
    let mut output = Vec::new();
    for span in spans {
        let mut text = String::new();
        for grapheme in span.content.graphemes(true) {
            let grapheme_width = UnicodeWidthStr::width(grapheme);
            if used + grapheme_width > limit {
                break;
            }
            used += grapheme_width;
            text.push_str(grapheme);
        }
        output.push(Span::styled(text, span.style));
        if used >= limit {
            break;
        }
    }
    Line::from(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use ratatui::{Terminal, backend::TestBackend, layout::Rect};

    fn sample() -> InspectorData<'static> {
        InspectorData {
            plan: &[
                PlanItem {
                    text: "parse input",
                    complete: true,
                },
                PlanItem {
                    text: "verify output",
                    complete: false,
                },
            ],
            files: &[
                ModifiedFile {
                    path: "src/α.rs",
                    added: 3,
                    removed: 1,
                },
                ModifiedFile {
                    path: "README.md",
                    added: 0,
                    removed: 2,
                },
            ],
            verdict: "VERIFIED",
            receipt_id: Some("receipt-42"),
        }
    }

    fn screen(width: u16, height: u16) -> String {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        let data = sample();
        terminal
            .draw(|frame| {
                render(
                    frame,
                    Rect::new(0, 0, width, height),
                    &data,
                    &InspectorState::default(),
                )
            })
            .unwrap();
        let buffer = terminal.backend().buffer();
        (0..height)
            .map(|y| {
                (0..width)
                    .map(|x| buffer[(x, y)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn auto_visibility_and_right_drawer_width_cover_requested_sizes() {
        let state = InspectorState::default();
        assert!(!state.is_visible(80));
        assert!(state.is_visible(120));
        assert!(state.is_visible(160));
        assert_eq!(state.drawer_width(120), 34);
        assert_eq!(state.drawer_width(160), 34);
    }

    #[test]
    fn ctrl_b_overrides_auto_visibility_and_enter_jumps_to_selected_diff() {
        let mut state = InspectorState::default();
        assert_eq!(
            state.handle_key(
                KeyEvent::new(KeyCode::Char('b'), KeyModifiers::CONTROL),
                80,
                2
            ),
            None
        );
        assert!(state.is_visible(80));
        state.handle_key(KeyEvent::new(KeyCode::Down, KeyModifiers::NONE), 80, 2);
        assert_eq!(
            state.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE), 80, 2),
            Some(Action::JumpToDiff(1))
        );
        state.handle_key(
            KeyEvent::new(KeyCode::Char('b'), KeyModifiers::CONTROL),
            120,
            2,
        );
        assert!(!state.is_visible(120));
    }

    #[test]
    fn drawer_renders_plan_files_and_receipt_at_all_targeted_sizes_without_panicking() {
        for (width, height) in [(80, 24), (120, 40), (160, 50)] {
            let output = screen(width, height);
            assert!(output.contains("Plan"));
            assert!(output.contains("Modified Files"));
            assert!(output.contains("VERIFIED"));
            assert!(output.contains("receipt-42"));
            assert!(output.contains("+3"));
            assert!(output.contains("/-1"));
        }
    }

    #[test]
    fn unicode_and_long_values_are_safely_truncated() {
        let data = InspectorData {
            plan: &[PlanItem {
                text: "🧪🧪 é very long checklist entry",
                complete: false,
            }],
            files: &[ModifiedFile {
                path: "🧪/文件/超長い名前.rs",
                added: 100,
                removed: 999,
            }],
            verdict: "非常に長いVERDICT値",
            receipt_id: Some("🧾/receipt/with/a/very/long/identifier"),
        };
        let mut terminal = Terminal::new(TestBackend::new(34, 8)).unwrap();
        terminal
            .draw(|frame| {
                render(
                    frame,
                    Rect::new(0, 0, 34, 8),
                    &data,
                    &InspectorState::default(),
                )
            })
            .unwrap();
    }
}
