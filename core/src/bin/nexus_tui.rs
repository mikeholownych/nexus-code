use std::{
    env, fs,
    io::{self, IsTerminal},
    path::PathBuf,
    time::Duration,
};

use crossterm::event::{self, Event, KeyCode, KeyEventKind};
use ratatui::{
    Terminal,
    backend::TestBackend,
    layout::{Constraint, Direction, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span, Text},
    widgets::{Block, Borders, Clear, List, ListItem, ListState, Paragraph, Wrap},
};
use serde::Deserialize;

#[path = "nexus_tui/cards.rs"]
pub mod cards;
#[path = "nexus_tui/composer.rs"]
mod composer;
#[path = "nexus_tui/diff_view.rs"]
mod diff_view;
#[path = "nexus_tui/highlight.rs"]
mod highlight;
#[path = "nexus_tui/inspector.rs"]
pub mod inspector;
#[path = "nexus_tui/live.rs"]
mod live;
#[path = "nexus_tui/live_state.rs"]
mod live_state;
#[path = "nexus_tui/live_view.rs"]
mod live_view;
#[path = "nexus_tui/markdown.rs"]
mod markdown;
#[path = "nexus_tui/models.rs"]
mod models;
#[path = "nexus_tui/protocol.rs"]
mod protocol;
#[path = "nexus_tui/redact.rs"]
mod redact;
#[path = "nexus_tui/review.rs"]
mod review;
#[path = "nexus_tui/sidecar.rs"]
mod sidecar;
#[path = "nexus_tui/slash.rs"]
mod slash;
#[path = "nexus_tui/theme.rs"]
mod theme;

use crate::theme::{ACCENT, CARD as SURFACE, MUTED};

fn theme_accent(theme: &str) -> Color {
    match theme {
        "catppuccin" => Color::Rgb(0x89, 0xb4, 0xfa),
        "nord" => Color::Rgb(0x88, 0xc0, 0xd0),
        "dracula" => Color::Rgb(0xbd, 0x93, 0xf9),
        "monochrome" => Color::Reset,
        _ => ACCENT,
    }
}

#[derive(Clone, Debug, Deserialize)]
struct Snapshot {
    model: String,
    workspace: String,
    task_id: String,
    objective: String,
    activity: Vec<Activity>,
    plan: Vec<Milestone>,
    validation: Option<Validation>,
    context: String,
    status: String,
    #[serde(default)]
    theme: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Activity {
    kind: String,
    title: String,
    summary: String,
    detail: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Milestone {
    name: String,
    status: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Validation {
    status: String,
    candidate_id: Option<String>,
    verifier: Option<String>,
}

#[derive(Default)]
struct AppState {
    selected: usize,
    scroll: usize,
    detail: Option<DetailRows>,
    overlay: Overlay,
    done: bool,
}

#[derive(Default, PartialEq)]
enum Overlay {
    #[default]
    None,
    Detail,
    Help,
    Validation,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args_os().skip(1);
    let first = args.next().ok_or(
        "usage: nexus-tui [--plain] SNAPSHOT.json\n       nexus-tui --live [--check] [--sidecar PATH] [--node BIN] [-- SIDECAR_ARGS...]",
    )?;
    if first == "--live" {
        let rest = args.map(|arg| arg.to_string_lossy().into_owned()).collect();
        std::process::exit(live::main(rest, &mut io::stderr()));
    }
    if first == "--check" {
        let rest = vec!["--check".to_string()];
        std::process::exit(live::main(rest, &mut io::stderr()));
    }
    if first == "--version" {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let plain = first == "--plain";
    let snapshot_path = PathBuf::from(if plain {
        args.next()
            .ok_or("usage: nexus-tui --plain SNAPSHOT.json")?
    } else {
        first
    });
    let snapshot: Snapshot = serde_json::from_slice(&fs::read(&snapshot_path)?)?;
    if plain {
        let backend = TestBackend::new(100, 30);
        let mut terminal = Terminal::new(backend)?;
        terminal.draw(|frame| render(frame, &snapshot, &mut AppState::default()))?;
        print!("{}", terminal.backend());
        return Ok(());
    }
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err("interactive Nexus TUI requires a terminal".into());
    }

    let depth = snapshot_depth(&snapshot, theme::Depth::from_env());
    theme::apply_backend_policy(depth);
    drop(ratatui::try_init()?);
    let backend = ratatui::backend::CrosstermBackend::new(theme::SgrWriter::new(
        io::stdout(),
        depth == theme::Depth::Ansi16,
    ));
    let mut terminal = Terminal::new(backend)?;
    let result = run(&mut terminal, &snapshot, depth);
    ratatui::restore();
    result?;
    Ok(())
}

fn run<B: ratatui::backend::Backend>(
    terminal: &mut Terminal<B>,
    snapshot: &Snapshot,
    depth: theme::Depth,
) -> Result<(), Box<dyn std::error::Error>>
where
    B::Error: 'static,
{
    let mut state = AppState::default();
    draw_snapshot(terminal, snapshot, &mut state, depth)?;
    while !state.done {
        if event::poll(Duration::from_secs(1))? {
            match event::read()? {
                Event::Resize(_, _) => {
                    draw_snapshot(terminal, snapshot, &mut state, depth)?;
                }
                Event::Key(key) => {
                    if key.kind != KeyEventKind::Press {
                        continue;
                    }
                    handle_key(&mut state, snapshot, key.code);
                    draw_snapshot(terminal, snapshot, &mut state, depth)?;
                }
                _ => {}
            }
        }
    }
    Ok(())
}

fn handle_key(state: &mut AppState, snapshot: &Snapshot, code: KeyCode) {
    match state.overlay {
        Overlay::Detail | Overlay::Help | Overlay::Validation => match code {
            KeyCode::Esc | KeyCode::Char('q') => state.overlay = Overlay::None,
            KeyCode::Home if state.overlay == Overlay::Detail => state.scroll = 0,
            KeyCode::End if state.overlay == Overlay::Detail => state.scroll = usize::MAX,
            KeyCode::Up | KeyCode::Char('k') => state.scroll = state.scroll.saturating_sub(1),
            KeyCode::Down | KeyCode::Char('j') => state.scroll = state.scroll.saturating_add(1),
            _ => {}
        },
        Overlay::None => match code {
            KeyCode::Char('q') | KeyCode::Esc => state.done = true,
            KeyCode::Up | KeyCode::Char('k') => {
                state.selected = state.selected.saturating_sub(1);
                state.scroll = 0;
            }
            KeyCode::Down | KeyCode::Char('j') => {
                state.selected =
                    (state.selected + 1).min(snapshot.activity.len().saturating_sub(1));
                state.scroll = 0;
            }
            KeyCode::Enter | KeyCode::Char('d') if !snapshot.activity.is_empty() => {
                state.overlay = Overlay::Detail;
                state.scroll = 0;
            }
            KeyCode::Char('v') if snapshot.validation.is_some() => {
                state.overlay = Overlay::Validation;
                state.scroll = 0;
            }
            KeyCode::Char('?') | KeyCode::F(1) => {
                state.overlay = Overlay::Help;
                state.scroll = 0;
            }
            _ => {}
        },
    }
}

fn snapshot_depth(snapshot: &Snapshot, depth: theme::Depth) -> theme::Depth {
    if snapshot.theme == "monochrome" {
        theme::Depth::Mono
    } else {
        depth
    }
}

fn draw_snapshot<B: ratatui::backend::Backend>(
    terminal: &mut Terminal<B>,
    snapshot: &Snapshot,
    state: &mut AppState,
    depth: theme::Depth,
) -> Result<(), B::Error> {
    terminal.draw(|frame| {
        render(frame, snapshot, state);
        theme::downsample(frame.buffer_mut(), snapshot_depth(snapshot, depth));
    })?;
    Ok(())
}

fn badge_style(theme: &str) -> Style {
    if theme == "monochrome" {
        Style::default().add_modifier(Modifier::BOLD)
    } else {
        Style::default()
            .fg(theme_accent(theme))
            .bg(SURFACE)
            .add_modifier(Modifier::BOLD)
    }
}

fn semantic_style(theme: &str, color: Color) -> Style {
    if theme == "monochrome" {
        let modifier = match color {
            theme::PASS => Modifier::BOLD,
            theme::WARNING => Modifier::UNDERLINED,
            theme::FAILED => Modifier::BOLD | Modifier::UNDERLINED,
            _ => Modifier::empty(),
        };
        Style::default().fg(Color::Reset).add_modifier(modifier)
    } else {
        Style::default().fg(color)
    }
}

fn render(frame: &mut ratatui::Frame, data: &Snapshot, state: &mut AppState) {
    let area = frame.area();
    if area.width < 58 || area.height < 14 {
        frame.render_widget(
            Paragraph::new("Need 58 columns × 14 rows. Press q to return.")
                .style(Style::default().fg(theme_accent(&data.theme))),
            area,
        );
        return;
    }

    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),
            Constraint::Min(5),
            Constraint::Length(2),
        ])
        .split(area);
    render_header(frame, root[0], data);

    // A wide but short terminal still needs the compact, stacked context layout: beside activity it would clip the
    // validation summary and active milestone below the fold. Side-by-side earns its space once both dimensions fit.
    let columns = if area.width >= 96 && area.height >= 24 {
        Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Percentage(62), Constraint::Percentage(38)])
            .split(root[1])
    } else {
        Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Percentage(64), Constraint::Percentage(36)])
            .split(root[1])
    };
    render_activity(frame, columns[0], data, state);
    frame
        .buffer_mut()
        .set_style(columns[1], Style::default().bg(theme::INSPECTOR));
    render_context(frame, columns[1], data);
    render_footer(frame, root[2], data);

    match state.overlay {
        Overlay::None => {}
        Overlay::Detail => render_detail(frame, data, state),
        Overlay::Help => render_help(frame, state),
        Overlay::Validation => render_validation(frame, data, state),
    }
}

fn render_header(frame: &mut ratatui::Frame, area: Rect, data: &Snapshot) {
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Length(1)])
        .split(area);
    let status_color = match data.status.as_str() {
        "VERIFIED" | "COMPLETE" | "NO CHANGES" | "IDLE" => theme::PASS,
        "UNVERIFIED" | "STOPPING" | "BLOCKED" | "LIMIT_REACHED" | "INCOMPLETE" => theme::WARNING,
        "FAILED" | "INTERRUPTED" | "NEEDS ATTENTION" => theme::FAILED,
        _ => theme_accent(&data.theme),
    };
    let mut top_spans = vec![
        Span::styled("  NEXUS", badge_style(&data.theme)),
        Span::styled(
            " · ",
            Style::default().fg(MUTED).add_modifier(Modifier::BOLD),
        ),
        Span::styled(
            short_path(&data.workspace, if area.width < 82 { 16 } else { 28 }),
            Style::default().fg(Color::Reset),
        ),
    ];
    if area.width >= 82 {
        top_spans.extend([
            Span::raw(" · "),
            Span::styled(one_line(&data.model, 20), Style::default().fg(MUTED)),
        ]);
    }
    top_spans.extend([
        Span::raw(" · "),
        Span::styled(
            one_line(&data.status, (area.width / 3) as usize),
            semantic_style(&data.theme, status_color).add_modifier(Modifier::BOLD),
        ),
    ]);
    let top = Line::from(top_spans);
    frame.render_widget(
        Paragraph::new(top).style(Style::default().bg(SURFACE)),
        rows[0],
    );
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(
                " OBJECTIVE  ",
                Style::default()
                    .fg(theme_accent(&data.theme))
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                one_line(&data.objective, area.width.saturating_sub(14) as usize),
                Style::default().fg(Color::Reset),
            ),
        ])),
        rows[1],
    );
}

fn render_activity(frame: &mut ratatui::Frame, area: Rect, data: &Snapshot, state: &mut AppState) {
    let items = if data.activity.is_empty() {
        vec![ListItem::new(Line::from(Span::styled(
            "No work recorded yet. Start with a prompt in the REPL.",
            Style::default().fg(MUTED),
        )))]
    } else {
        data.activity
            .iter()
            .enumerate()
            .map(|(index, event)| {
                let (glyph, color) = match event.kind.as_str() {
                    "finding" => ("✳", theme::WARNING),
                    "failure" => ("×", theme::FAILED),
                    "warning" => ("!", theme::WARNING),
                    "change" => ("▸", theme_accent(&data.theme)),
                    "tool" => ("·", MUTED),
                    _ => ("◦", Color::Reset),
                };
                let marker = if index == state.selected { "▎" } else { " " };
                ListItem::new(vec![
                    Line::from(vec![
                        Span::styled(marker, Style::default().fg(theme_accent(&data.theme))),
                        Span::styled(
                            format!(" {glyph} "),
                            semantic_style(&data.theme, color).add_modifier(Modifier::BOLD),
                        ),
                        Span::styled(
                            diff_view::safe_text(&event.title),
                            Style::default()
                                .fg(Color::Reset)
                                .add_modifier(Modifier::BOLD),
                        ),
                    ]),
                    Line::from(Span::styled(
                        format!(
                            "    {}",
                            one_line(&event.summary, area.width.saturating_sub(8) as usize)
                        ),
                        Style::default().fg(MUTED),
                    )),
                ])
            })
            .collect()
    };
    let list = List::new(items)
        .block(
            Block::default()
                .borders(Borders::LEFT)
                .border_style(Style::default().fg(theme::HAIRLINE))
                .title(Span::styled(
                    "  RECENT SIGNAL  ",
                    Style::default()
                        .fg(theme_accent(&data.theme))
                        .add_modifier(Modifier::BOLD),
                )),
        )
        .highlight_style(
            Style::default()
                .bg(theme::SELECTED)
                .add_modifier(Modifier::BOLD),
        );
    let mut list_state =
        ListState::default().with_selected((!data.activity.is_empty()).then_some(state.selected));
    frame.render_stateful_widget(list, area, &mut list_state);
}

fn render_context(frame: &mut ratatui::Frame, area: Rect, data: &Snapshot) {
    if area.height <= 6 {
        let validation = data
            .validation
            .as_ref()
            .map(|receipt| receipt.status.as_str())
            .unwrap_or("Not verified");
        let active = data
            .plan
            .iter()
            .find(|item| item.status == "in_progress")
            .map(|item| item.name.as_str())
            .unwrap_or("No active milestone");
        let compact = Text::from(vec![
            Line::from(vec![
                Span::styled(
                    "VALIDATION  ",
                    Style::default()
                        .fg(theme_accent(&data.theme))
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    diff_view::safe_text(validation),
                    semantic_style(
                        &data.theme,
                        if validation == "PASSED" {
                            theme::PASS
                        } else {
                            theme::WARNING
                        },
                    ),
                ),
            ]),
            Line::from(vec![
                Span::styled(
                    "PLAN  ",
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    one_line(active, area.width.saturating_sub(8) as usize),
                    Style::default().fg(Color::Reset),
                ),
            ]),
        ]);
        frame.render_widget(Paragraph::new(compact).wrap(Wrap { trim: true }), area);
        return;
    }
    let mut lines = vec![Line::from(Span::styled(
        "  VALIDATION",
        Style::default()
            .fg(theme_accent(&data.theme))
            .add_modifier(Modifier::BOLD),
    ))];
    if let Some(validation) = &data.validation {
        let color = if validation.status == "PASSED" {
            theme::PASS
        } else {
            theme::FAILED
        };
        lines.push(Line::from(Span::styled(
            format!("  {}", diff_view::safe_text(&validation.status)),
            semantic_style(&data.theme, color).add_modifier(Modifier::BOLD),
        )));
        if let Some(id) = &validation.candidate_id {
            lines.push(Line::from(Span::styled(
                format!("  Candidate {}", short_path(id, 18)),
                Style::default().fg(MUTED),
            )));
        }
    } else {
        lines.push(Line::from(Span::styled(
            "  Not verified",
            Style::default().fg(MUTED),
        )));
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "  PLAN",
        Style::default()
            .fg(theme_accent(&data.theme))
            .add_modifier(Modifier::BOLD),
    )));
    if data.plan.is_empty() {
        lines.push(Line::from(Span::styled(
            "  No milestones",
            Style::default().fg(MUTED),
        )));
    } else {
        // Prefer the tail when idle. Shift the window just enough to include
        // the active milestone, accounting for shorter stacked layouts.
        let capacity = usize::from(area.height).saturating_sub(lines.len()).min(5);
        let tail = data.plan.len().saturating_sub(capacity);
        let start = data
            .plan
            .iter()
            .position(|item| item.status == "in_progress")
            .map_or(tail, |active| active.min(tail));
        for item in data.plan.iter().skip(start).take(capacity) {
            let (glyph, color) = match item.status.as_str() {
                "completed" => ("✓", theme::PASS),
                "in_progress" => ("●", theme_accent(&data.theme)),
                _ => ("○", MUTED),
            };
            lines.push(Line::from(vec![
                Span::styled(format!("  {glyph} "), semantic_style(&data.theme, color)),
                Span::styled(
                    one_line(&item.name, area.width.saturating_sub(8) as usize),
                    Style::default().fg(Color::Reset),
                ),
            ]));
        }
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "  CONTEXT",
        Style::default()
            .fg(theme_accent(&data.theme))
            .add_modifier(Modifier::BOLD),
    )));
    lines.push(Line::from(Span::styled(
        format!("  {}", diff_view::safe_text(&data.context)),
        Style::default().fg(MUTED),
    )));
    lines.push(Line::from(Span::styled(
        format!("  Task {}", short_path(&data.task_id, 18)),
        Style::default().fg(MUTED),
    )));
    frame.render_widget(
        Paragraph::new(Text::from(lines)).wrap(Wrap { trim: true }),
        area,
    );
}

fn render_footer(frame: &mut ratatui::Frame, area: Rect, data: &Snapshot) {
    let mut actions = vec![
        ("↑↓", "move"),
        ("enter", "inspect"),
        ("?", "help"),
        ("q", "return"),
    ];
    if data.validation.is_some() {
        actions.push(("v", "validation"));
    }
    render_dock(frame, area, &actions);
}

/// Fit whole actions, never orphaning a key or slicing a wide character.
fn render_dock(frame: &mut ratatui::Frame, area: Rect, actions: &[(&str, &str)]) {
    let key = Style::default().fg(theme::KEY).add_modifier(Modifier::BOLD);
    let label = Style::default().fg(theme::LABEL);
    let mut spans = vec![Span::raw("  ")];
    let mut remaining = usize::from(area.width.saturating_sub(4));
    for &(shortcut, action) in actions {
        let separator = if spans.len() == 1 { "" } else { " · " };
        let width = unicode_width::UnicodeWidthStr::width(shortcut)
            + unicode_width::UnicodeWidthStr::width(action)
            + separator.chars().count()
            + 1;
        if width <= remaining {
            spans.extend([
                Span::styled(separator, label),
                Span::styled(shortcut, key),
                Span::styled(format!(" {action}"), label),
            ]);
            remaining -= width;
        }
    }
    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

// A snapshot is immutable. Reflow only when the selection or available width changes.
struct DetailRows {
    selected: usize,
    width: u16,
    lines: Vec<String>,
}

fn render_detail(frame: &mut ratatui::Frame, data: &Snapshot, state: &mut AppState) {
    let Some(item) = data.activity.get(state.selected) else {
        return;
    };
    let width = centered(frame.area(), 84, 18).width.saturating_sub(2);
    let selected = state.selected;
    if state
        .detail
        .as_ref()
        .is_some_and(|d| d.selected != selected || d.width != width)
    {
        state.detail = None;
    }
    let detail = state.detail.get_or_insert_with(|| DetailRows {
        selected,
        width,
        lines: item
            .detail
            .split('\n')
            .flat_map(|line| diff_view::wrap_at_breaks(&diff_view::safe_text(line), width.into()))
            .collect(),
    });
    let rows = detail.lines.len();
    let height = rows.saturating_add(4).clamp(7, 18) as u16;
    let area = centered(frame.area(), 84, height);
    let visible = usize::from(area.height.saturating_sub(2));
    state.scroll = state.scroll.min(rows.saturating_sub(visible));
    // Ratatui's Paragraph::scroll takes a u16. Slice before rendering instead.
    let end = (state.scroll + visible).min(rows);
    let window = detail.lines[state.scroll..end]
        .iter()
        .map(|line| Line::from(line.as_str()))
        .collect::<Vec<_>>();
    frame.render_widget(Clear, area);
    frame.render_widget(
        Paragraph::new(window).block(
            Block::default()
                .title(format!(
                    "  {} · evidence · Esc close · ↑↓ scroll  ",
                    diff_view::safe_text(&item.title)
                ))
                .borders(Borders::ALL)
                .border_style(Style::default().fg(theme::HAIRLINE))
                .style(Style::default().bg(SURFACE)),
        ),
        area,
    );
}

fn render_validation(frame: &mut ratatui::Frame, data: &Snapshot, state: &AppState) {
    let Some(receipt) = &data.validation else {
        return;
    };
    let content = format!(
        "Status: {}\nCandidate: {}\nVerifier: {}\n\nA validation receipt describes a check bound to a candidate. A passed receipt does not claim that unrun checks passed.",
        diff_view::safe_text(&receipt.status),
        diff_view::safe_text(receipt.candidate_id.as_deref().unwrap_or("unavailable")),
        diff_view::safe_text(receipt.verifier.as_deref().unwrap_or("unavailable"))
    );
    let area = centered(frame.area(), 72, 14);
    frame.render_widget(Clear, area);
    frame.render_widget(
        Paragraph::new(content)
            .scroll((u16::try_from(state.scroll).unwrap_or(u16::MAX), 0))
            .wrap(Wrap { trim: false })
            .block(
                Block::default()
                    .title("  VALIDATION RECEIPT  ")
                    .borders(Borders::ALL)
                    .border_style(Style::default().fg(theme::HAIRLINE))
                    .style(Style::default().bg(SURFACE)),
            ),
        area,
    );
}

fn render_help(frame: &mut ratatui::Frame, state: &AppState) {
    let area = centered(frame.area(), 64, 14);
    frame.render_widget(Clear, area);
    frame.render_widget(Paragraph::new("Navigate activity   ↑/↓ or j/k\nInspect selected item   enter or d\nInspect validation   v\nScroll detail   ↑/↓\nClose detail/help   Esc\nReturn to REPL   q\n\nThe session view summarizes activity. Full tool output remains available in each evidence view.").scroll((u16::try_from(state.scroll).unwrap_or(u16::MAX), 0)).wrap(Wrap { trim: false }).block(Block::default().title("  NEXUS KEYS  ").borders(Borders::ALL).border_style(Style::default().fg(theme::HAIRLINE)).style(Style::default().bg(SURFACE))), area);
}

fn centered(area: Rect, width: u16, height: u16) -> Rect {
    let width = width.min(area.width.saturating_sub(4)).max(1);
    let height = height.min(area.height.saturating_sub(2)).max(1);
    Rect::new(
        area.x + (area.width - width) / 2,
        area.y + (area.height - height) / 2,
        width,
        height,
    )
}

fn one_line(value: &str, max: usize) -> String {
    let normalized = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean = diff_view::safe_text(&normalized);
    if max == 0 {
        return String::new();
    }
    if unicode_width::UnicodeWidthStr::width(clean.as_str()) <= max {
        clean
    } else {
        let mut clipped = String::new();
        let mut width: usize = 0;
        for grapheme in unicode_segmentation::UnicodeSegmentation::graphemes(clean.as_str(), true) {
            let grapheme_width = unicode_width::UnicodeWidthStr::width(grapheme);
            if width.saturating_add(grapheme_width) > max - 1 {
                break;
            }
            clipped.push_str(grapheme);
            width += grapheme_width;
        }
        format!("{clipped}…")
    }
}

fn short_path(value: &str, max: usize) -> String {
    one_line(value.rsplit('/').next().unwrap_or(value), max)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Snapshot {
        serde_json::from_str(r#"{
          "model":"fixture-model","workspace":"/tmp/long-workspace-name","task_id":"task-abc123",
          "objective":"Map the current request lifecycle and explain verified behavior",
          "activity":[{"kind":"finding","title":"Lifecycle map","summary":"Found 3 validated transitions","detail":"Complete evidence line one\nComplete evidence line two"}],
          "plan":[{"name":"Inspect lifecycle","status":"completed"},{"name":"Verify behavior","status":"in_progress"}],
          "validation":{"status":"PASSED","candidate_id":"candidate-123456","verifier":"cargo test"},
          "context":"18 messages","status":"IDLE"
        }"#).unwrap()
    }

    #[test]
    fn plan_window_keeps_active_item_visible_across_sizes() {
        for active in [Some(0), Some(3), Some(7), None] {
            let mut data = fixture();
            data.plan = (0..8)
                .map(|i| Milestone {
                    name: format!("Step{i}"),
                    status: if active == Some(i) {
                        "in_progress"
                    } else {
                        "pending"
                    }
                    .into(),
                })
                .collect();
            for (width, height) in [(58, 14), (80, 24), (96, 24), (120, 40)] {
                let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
                terminal
                    .draw(|frame| render(frame, &data, &mut AppState::default()))
                    .unwrap();
                let screen = terminal.backend().to_string();
                if let Some(i) = active {
                    assert!(screen.contains(&format!("Step{i}")), "{screen}");
                } else if width == 58 {
                    assert!(screen.contains("No active milestone"), "{screen}");
                } else {
                    assert!(screen.contains("Step7"), "{screen}");
                }
            }
        }
    }

    #[test]
    fn evidence_scroll_tracks_wrapping_resize_and_selection() {
        let mut data = fixture();
        let mut long = data.activity[0].clone();
        long.detail = format!("{}EndMarker", "wrap ".repeat(230));
        data.activity.push(long);
        let mut state = AppState::default();
        let mut terminal = Terminal::new(TestBackend::new(58, 14)).unwrap();
        let draw = |term: &mut Terminal<TestBackend>, state: &mut AppState| {
            term.draw(|frame| render(frame, &data, state)).unwrap();
            term.backend().to_string()
        };
        handle_key(&mut state, &data, KeyCode::Enter);
        handle_key(&mut state, &data, KeyCode::Down);
        handle_key(&mut state, &data, KeyCode::Down);
        assert!(draw(&mut terminal, &mut state).contains("Complete evidence line one"));
        assert_eq!(state.scroll, 0);
        for key in [KeyCode::Esc, KeyCode::Down, KeyCode::Enter] {
            handle_key(&mut state, &data, key);
        }
        for _ in 0..50 {
            handle_key(&mut state, &data, KeyCode::Down);
            draw(&mut terminal, &mut state);
        }
        assert!(draw(&mut terminal, &mut state).contains("EndMarker"));
        let narrow = state.scroll;
        assert!(narrow > 0);
        handle_key(&mut state, &data, KeyCode::Up);
        draw(&mut terminal, &mut state);
        assert_eq!(state.scroll, narrow - 1);
        terminal.backend_mut().resize(120, 40);
        assert!(draw(&mut terminal, &mut state).contains("EndMarker"));
        assert_eq!(state.scroll, 0);
        for key in [KeyCode::Esc, KeyCode::Up, KeyCode::Enter] {
            handle_key(&mut state, &data, key);
        }
        assert!(draw(&mut terminal, &mut state).contains("Complete evidence line two"));
    }

    #[test]
    fn evidence_reaches_both_ends_across_the_u16_boundary() {
        for count in [65_534, 65_535, 65_536, 65_556] {
            let mut data = fixture();
            data.activity[0].detail = format!(
                "FirstMarker\n{}LastMarker",
                "ordinary row\n".repeat(count - 2)
            );
            let mut state = AppState::default();
            handle_key(&mut state, &data, KeyCode::Enter);
            let mut terminal = Terminal::new(TestBackend::new(100, 30)).unwrap();
            let mut draw = |state: &mut AppState| {
                terminal.draw(|frame| render(frame, &data, state)).unwrap();
                terminal.backend().to_string()
            };
            assert!(draw(&mut state).contains("FirstMarker"));
            state.scroll = count - 17;
            assert!(!draw(&mut state).contains("LastMarker"));
            handle_key(&mut state, &data, KeyCode::Down);
            assert!(draw(&mut state).contains("LastMarker"));
            assert_eq!(state.scroll, count - 16);
            handle_key(&mut state, &data, KeyCode::Home);
            assert!(draw(&mut state).contains("FirstMarker"));
        }
        let mut data = fixture();
        data.activity[0].detail = format!(
            "FirstMarker\n{}LastMarker",
            ("x".repeat(60) + "\n").repeat(33_000)
        );
        let mut state = AppState::default();
        let mut terminal = Terminal::new(TestBackend::new(58, 14)).unwrap();
        handle_key(&mut state, &data, KeyCode::Enter);
        handle_key(&mut state, &data, KeyCode::End);
        terminal
            .draw(|frame| render(frame, &data, &mut state))
            .unwrap();
        assert!(state.scroll > usize::from(u16::MAX));
        assert!(terminal.backend().to_string().contains("LastMarker"));
        terminal.backend_mut().resize(100, 30);
        terminal
            .draw(|frame| render(frame, &data, &mut state))
            .unwrap();
        assert_eq!(state.scroll, 33_002 - 16);
        assert!(terminal.backend().to_string().contains("LastMarker"));
    }

    #[test]
    fn compact_terminal_keeps_objective_and_validation_visible() {
        let data = fixture();
        let backend = TestBackend::new(76, 20);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| render(frame, &data, &mut AppState::default()))
            .unwrap();
        let rendered = terminal.backend().to_string();
        assert!(rendered.contains("OBJECTIVE"));
        assert!(rendered.contains("Lifecycle map"));
        assert!(rendered.contains("PASSED"));
        assert!(rendered.contains("Verify behavior"));
        assert!(rendered.contains("q return"));
    }

    #[test]
    fn short_wide_terminal_stacks_context_below_activity() {
        let mut terminal = Terminal::new(TestBackend::new(160, 14)).unwrap();
        terminal
            .draw(|frame| render(frame, &fixture(), &mut AppState::default()))
            .unwrap();
        let rows = terminal.backend().to_string();
        let validation_row = rows
            .lines()
            .position(|row| row.contains("VALIDATION"))
            .expect("validation summary remains visible");
        assert!(
            validation_row >= 9,
            "short terminals should stack the context below activity: {rows}"
        );
        assert!(
            rows.contains("Verify behavior"),
            "active milestone stays visible: {rows}"
        );
    }

    #[test]
    fn wide_tall_terminal_keeps_context_beside_activity() {
        let mut terminal = Terminal::new(TestBackend::new(160, 30)).unwrap();
        terminal
            .draw(|frame| render(frame, &fixture(), &mut AppState::default()))
            .unwrap();
        let rendered = terminal.backend().to_string();
        let validation_row = rendered
            .lines()
            .find(|row| row.contains("VALIDATION"))
            .expect("validation summary remains visible");
        assert!(validation_row.find("VALIDATION").unwrap() >= 96);
    }

    #[test]
    fn snapshot_titles_and_evidence_show_terminal_controls_visibly() {
        let mut data = fixture();
        data.activity[0].title = "Review\u{1b}[31m \u{202e}result".into();
        data.activity[0].detail = "Evidence\u{1b}[31m\nSecond line \u{202e}tail".into();
        let mut state = AppState {
            overlay: Overlay::Detail,
            ..AppState::default()
        };
        let mut terminal = Terminal::new(TestBackend::new(100, 30)).unwrap();
        terminal
            .draw(|frame| render(frame, &data, &mut state))
            .unwrap();
        let rendered = terminal.backend().to_string();
        assert!(rendered.contains("␛[31m"), "{rendered}");
        assert!(rendered.contains("<U+202E>"), "{rendered}");
        assert!(!rendered.contains('\u{1b}') && !rendered.contains('\u{202e}'));

        let receipt = data.validation.as_mut().unwrap();
        receipt.status = "PASSED\u{1b}[31m".into();
        receipt.verifier = Some("cargo test \u{202e}ignored".into());
        state.overlay = Overlay::Validation;
        terminal
            .draw(|frame| render(frame, &data, &mut state))
            .unwrap();
        let rendered = terminal.backend().to_string();
        assert!(rendered.contains("␛[31m"), "{rendered}");
        assert!(rendered.contains("<U+202E>"), "{rendered}");
        assert!(!rendered.contains('\u{1b}') && !rendered.contains('\u{202e}'));
    }

    #[test]
    fn narrow_terminal_shows_recovery_instruction() {
        let backend = TestBackend::new(44, 12);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| render(frame, &fixture(), &mut AppState::default()))
            .unwrap();
        let rendered = terminal.backend().to_string();
        assert!(rendered.contains("58"));
        assert!(rendered.contains("14 rows"));
        assert!(!rendered.contains("wider terminal"));
    }

    #[test]
    fn short_wide_terminal_names_its_height_requirement() {
        let backend = TestBackend::new(160, 10);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| render(frame, &fixture(), &mut AppState::default()))
            .unwrap();
        let rendered = terminal.backend().to_string();
        assert!(rendered.contains("14 rows"));
        assert!(!rendered.contains("wider terminal"));
    }

    #[test]
    fn evidence_overlay_keeps_complete_tool_output_inspectable() {
        let data = fixture();
        let mut state = AppState {
            overlay: Overlay::Detail,
            ..AppState::default()
        };
        let backend = TestBackend::new(80, 24);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| render(frame, &data, &mut state))
            .unwrap();
        let rendered = terminal.backend().to_string();
        assert!(rendered.contains("Complete evidence line one"));
        assert!(rendered.contains("Complete evidence line two"));
    }

    #[test]
    fn selected_theme_changes_the_primary_accent() {
        assert_ne!(theme_accent("default"), theme_accent("dracula"));
        assert_eq!(theme_accent("unknown"), ACCENT);
    }

    #[test]
    fn terminal_themes_use_tonal_surfaces_and_preset_accents() {
        assert_eq!(ACCENT, theme::ACCENT);
        assert_eq!(MUTED, Color::Rgb(125, 133, 144));
        assert_eq!(SURFACE, Color::Rgb(20, 23, 29));
        assert_eq!(theme_accent("catppuccin"), Color::Rgb(0x89, 0xb4, 0xfa));
        assert_eq!(theme_accent("nord"), Color::Rgb(0x88, 0xc0, 0xd0));
        assert_eq!(theme_accent("dracula"), Color::Rgb(0xbd, 0x93, 0xf9));
        assert_eq!(theme_accent("monochrome"), Color::Reset);
    }

    #[test]
    fn monochrome_theme_uses_text_semantics_and_a_readable_brand_badge() {
        for (color, modifier) in [
            (theme::PASS, Modifier::BOLD),
            (theme::WARNING, Modifier::UNDERLINED),
            (theme::FAILED, Modifier::BOLD | Modifier::UNDERLINED),
        ] {
            let style = semantic_style("monochrome", color);
            assert_eq!(style.fg, Some(Color::Reset));
            assert!(
                style.add_modifier.contains(modifier),
                "{color:?}: {style:?}"
            );
        }
        let badge = badge_style("monochrome");
        assert!(badge.fg.is_none() || badge.fg == Some(Color::Reset));
        assert!(badge.add_modifier.contains(Modifier::BOLD));
    }

    #[test]
    fn monochrome_preset_overrides_rgb_capability() {
        let mut data = fixture();
        data.theme = "monochrome".into();
        let mut terminal = Terminal::new(TestBackend::new(120, 40)).unwrap();
        draw_snapshot(
            &mut terminal,
            &data,
            &mut AppState::default(),
            theme::Depth::TrueColor,
        )
        .unwrap();
        assert!(
            terminal
                .backend()
                .buffer()
                .content
                .iter()
                .all(|cell| cell.fg == Color::Reset
                    && cell.bg == Color::Reset
                    && !cell.modifier.contains(Modifier::REVERSED))
        );
    }

    #[test]
    fn snapshot_terminal_depth_policy_clears_colors_but_preserves_selection() {
        let mut terminal = Terminal::new(TestBackend::new(100, 30)).unwrap();
        let mut state = AppState::default();
        draw_snapshot(&mut terminal, &fixture(), &mut state, theme::Depth::Mono).unwrap();
        let cells = &terminal.backend().buffer().content;
        assert!(
            cells
                .iter()
                .all(|cell| cell.fg == Color::Reset && cell.bg == Color::Reset)
        );
        assert!(
            cells
                .iter()
                .any(|cell| cell.symbol() == "▎" && cell.modifier.contains(Modifier::BOLD))
        );
    }

    #[test]
    fn compact_labels_fit_terminal_cells_and_show_control_characters_safely() {
        let cjk = one_line("界界界", 4);
        assert!(
            unicode_width::UnicodeWidthStr::width(cjk.as_str()) <= 4,
            "{cjk:?}"
        );
        assert!(cjk.ends_with('…'), "{cjk:?}");

        let emoji = one_line("👩‍👩‍👧‍👦abcd", 5);
        assert!(
            unicode_width::UnicodeWidthStr::width(emoji.as_str()) <= 5,
            "{emoji:?}"
        );
        assert!(emoji.ends_with('…'), "{emoji:?}");

        let control = one_line("safe\u{1b}[31m", 20);
        assert!(!control.contains('\u{1b}'), "{control:?}");
        assert!(control.contains('␛'), "{control:?}");

        assert_eq!(one_line("long", 0), "");
        assert_eq!(one_line("long", 1), "…");
    }
}
