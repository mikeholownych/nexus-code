use crate::{live_state::Gate, theme};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::{
    Frame,
    layout::{Constraint, Direction, Layout, Rect},
    style::{Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, Paragraph},
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

pub const DRAWER_WIDTH: u16 = 34;

#[derive(Clone, Copy, Debug)]
pub struct PlanItem<'a> {
    pub text: &'a str,
    pub status: &'a str,
}

#[derive(Clone, Copy, Debug)]
pub struct ModifiedFile<'a> {
    pub unknown: bool,
    pub path: &'a str,
    pub added: usize,
    pub removed: usize,
}

#[derive(Clone, Copy, Debug)]
pub struct InspectorData<'a> {
    pub settled_turns: Option<u64>,
    pub children: &'a [crate::protocol::child_detail::ChildStatus],
    pub goal: Option<&'a crate::protocol::GoalProgress>,
    pub goal_stale: bool,
    pub rules: Option<&'a crate::protocol::RulesSummary>,
    pub memory: Option<&'a crate::protocol::MemorySummary>,
    pub totals: Option<&'a crate::protocol::SessionFiles>,
    pub waiver: Option<&'a crate::protocol::Waiver>,
    pub plan: &'a [PlanItem<'a>],
    pub files: &'a [ModifiedFile<'a>],
    pub gate: &'a Gate,
    pub busy: bool,
    pub verdict: &'a str,
    pub receipt_id: Option<&'a str>,
    pub posture_summary: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    JumpToDiff(usize),
    OpenChild(usize),
}

#[derive(Clone, Debug, Default)]
pub struct InspectorState {
    visibility_override: Option<bool>,
    selected_file: usize,
    selected_child: Option<usize>,
    /// Down moved past the last task: the first file is selected, not the start of the list.
    in_files: bool,
}

impl InspectorState {
    pub fn is_visible(&self, _terminal_width: u16) -> bool {
        self.visibility_override.unwrap_or(false)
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

    /// Navigate the one-level task list before the file list.
    pub fn handle_key_with_children(
        &mut self,
        key: KeyEvent,
        width: u16,
        files: usize,
        children: usize,
    ) -> Option<Action> {
        if children == 0 {
            self.selected_child = None;
            return self.handle_key(key, width, files);
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) {
            return self.handle_key(key, width, files);
        }
        self.selected_child = self.selected_child.filter(|i| *i < children);
        self.in_files &= files > 0;
        match key.code {
            KeyCode::Down | KeyCode::Char('j') => {
                match self.selected_child {
                    Some(i) if i + 1 < children => self.selected_child = Some(i + 1),
                    Some(_) if files > 0 => {
                        self.selected_child = None;
                        self.selected_file = 0;
                        self.in_files = true;
                    }
                    Some(_) => {}
                    None if self.selected_file == 0 && !self.in_files => {
                        self.selected_child = Some(0)
                    }
                    None => {
                        self.selected_file = (self.selected_file + 1).min(files.saturating_sub(1));
                    }
                }
                None
            }
            KeyCode::Up | KeyCode::Char('k') => {
                match self.selected_child {
                    Some(i) => self.selected_child = Some(i.saturating_sub(1)),
                    None if self.selected_file == 0 => {
                        self.selected_child = Some(children - 1);
                        self.in_files = false;
                    }
                    None => self.selected_file -= 1,
                }
                None
            }
            KeyCode::Enter => self.selected_child.map(Action::OpenChild).or_else(|| {
                (files > 0).then_some(Action::JumpToDiff(
                    self.selected_file.min(files.saturating_sub(1)),
                ))
            }),
            _ => None,
        }
    }

    pub fn selected_child(&self) -> Option<usize> {
        self.selected_child
    }

    pub fn selected_file(&self) -> usize {
        self.selected_file
    }
}

pub fn render(frame: &mut Frame<'_>, area: Rect, data: &InspectorData<'_>, state: &InspectorState) {
    let mut header_title = match data.posture_summary.filter(|s| !s.is_empty()) {
        Some(posture) => format!(" Inspector · {posture} "),
        None => " Inspector ".to_string(),
    };
    if let Some(turns) = data.settled_turns {
        let suffix = format!(" · turns {turns}");
        if UnicodeWidthStr::width(header_title.as_str())
            + UnicodeWidthStr::width(suffix.as_str())
            + 2
            <= usize::from(area.width)
        {
            header_title.push_str(&suffix);
        }
    }
    let panel = Block::default()
        .title(header_title)
        .borders(Borders::NONE)
        .padding(ratatui::widgets::Padding::horizontal(1))
        .style(Style::default().bg(theme::INSPECTOR));
    let mut inner = panel.inner(area);
    frame.render_widget(panel, area);
    if inner.width == 0 || inner.height == 0 {
        return;
    }

    if let Some(goal) = data.goal {
        // Reserve the receipt and waiver rows before displaying goal details.
        let reserve = if data.waiver.is_some() { 9 } else { 6 };
        let rows = if inner.height >= reserve + 8 {
            4
        } else if inner.height >= reserve + 3
            || (goal.pause_line.is_some() && inner.height > reserve)
        {
            1
        } else {
            0
        };
        if rows > 0 {
            let areas = Layout::default()
                .direction(Direction::Vertical)
                .constraints([Constraint::Length(rows), Constraint::Min(0)])
                .split(inner);
            let turns = goal.turn_limit.map_or_else(
                || goal.turns.to_string(),
                |n| format!("{}/{}", goal.turns, n),
            );
            let tokens = goal
                .tokens_used
                .map_or_else(|| "unknown".into(), |n| n.to_string());
            let turn_detail = goal
                .turns_remaining
                .map_or(String::new(), |n| format!(" · {n} left"));
            let token_detail = match (goal.token_limit, goal.tokens_remaining) {
                (Some(cap), Some(left)) => {
                    format!("Tokens ~{}k left · ~{}k cap", left / 1000, cap / 1000)
                }
                (Some(cap), None) => format!("Tokens {tokens} / {cap}"),
                _ => format!("Tokens {tokens}"),
            };
            let review = if data.goal_stale {
                "stale"
            } else if let Some(reason) = &goal.stop {
                reason
            } else {
                &goal.review
            };
            let gate = if data.goal_stale {
                "stale"
            } else if goal.status == "SETTLED" && goal.gate == "verified" {
                "verified"
            } else {
                "unconfirmed"
            };
            let lines = if rows == 1 {
                let pause = goal
                    .pause_line
                    .as_deref()
                    .map(|line| line.split(" · ").next().unwrap_or(line));
                vec![fit_line(
                    vec![Span::raw(pause.map(str::to_owned).unwrap_or_else(|| {
                        format!(
                            "Goal {} · {}{}",
                            turns,
                            goal.status,
                            if data.goal_stale { " · stale" } else { "" }
                        )
                    }))],
                    inner.width,
                )]
            } else {
                vec![
                    Line::styled(
                        format!("Goal {turns}{turn_detail}"),
                        Style::default().fg(theme::PROSE),
                    ),
                    Line::raw(format!(
                        "Checks {}/{} · {}",
                        goal.checks_passed, goal.checks_total, goal.checks
                    )),
                    Line::raw(format!("Review {review} · {gate}")),
                    Line::raw(goal.pause_line.clone().unwrap_or(token_detail)),
                ]
            };
            frame.render_widget(Paragraph::new(lines), areas[0]);
            inner = areas[1];
        }
    }

    // Rules and memory take rows only while the sections below, the receipt and any waiver keep theirs.
    let plan_rows = (data.plan.len() as u16
        + if data.children.is_empty() {
            1
        } else {
            2 + data.children.len() as u16
        })
    .clamp(2, 6);
    let status_rows = if data.waiver.is_some() { 9 } else { 6 };
    let reserve = plan_rows + 2 + status_rows;
    let mut lines = Vec::new();
    if let Some(rules) = data.rules
        && inner.height > reserve
    {
        lines.push(rules_line(rules, inner.width));
    }
    if let Some(memory) = data.memory {
        let used = lines.len() as u16;
        let detail = memory_lines(memory, inner.width);
        if inner.height >= reserve + used + detail.len() as u16 {
            lines.extend(detail);
        } else if inner.height > reserve + used {
            lines.push(memory_line(memory, inner.width));
        }
    }
    if !lines.is_empty() {
        let areas = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(lines.len() as u16), Constraint::Min(0)])
            .split(inner);
        frame.render_widget(Paragraph::new(lines), areas[0]);
        inner = areas[1];
    }

    // With nothing modified the section is a header and one line, and the receipt sits directly under it: a calm empty
    // state rather than a tall blank gap. The slack goes below the receipt.
    // Unknown is not zero: an older sidecar or missing history reports no totals, and that must not read as "clean".
    let no_files = data.files.is_empty() && data.totals.is_none_or(|t| t.total == 0);
    let confirmed_empty = data.files.is_empty() && data.totals.is_some_and(|t| t.total == 0);
    // The compact empty layout only when it leaves every section its rows; a short drawer keeps the original layout so
    // the receipt and any prior waiver are not squeezed.
    let compact = no_files && inner.height >= plan_rows + 2 + status_rows;
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints(if compact {
            vec![
                Constraint::Length(plan_rows),
                Constraint::Length(2),
                Constraint::Length(status_rows),
                Constraint::Min(0),
            ]
        } else {
            vec![
                Constraint::Length(plan_rows),
                Constraint::Min(2),
                Constraint::Length(status_rows),
            ]
        })
        .split(inner);
    let width = usize::from(inner.width);
    let section = |title: &str| {
        let label = format!(" {title} ");
        Line::from(vec![
            Span::styled(
                label.clone(),
                Style::default()
                    .fg(theme::PROSE)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                "─".repeat(width.saturating_sub(label.width())),
                Style::default().fg(theme::HAIRLINE),
            ),
        ])
    };
    let muted = Style::default().fg(theme::MUTED);
    let mut plan = vec![section(if data.children.is_empty() {
        "Plan"
    } else {
        "Tasks"
    })];
    if !data.children.is_empty() {
        plan.push(Line::raw(" Parent session"));
        let rows = chunks[0].height.saturating_sub(2) as usize;
        let first = state
            .selected_child()
            .map_or(0, |index| (index + 1).saturating_sub(rows));
        for (index, child) in data.children.iter().enumerate().skip(first).take(rows) {
            let (mark, color, label) = crate::cards::delegate_state(&child.status);
            plan.push(fit_line(
                vec![
                    Span::styled(
                        format!(
                            "{} {mark} ",
                            if state.selected_child() == Some(index) {
                                " ▎"
                            } else {
                                "  "
                            }
                        ),
                        Style::default().fg(color),
                    ),
                    Span::raw(format!("{} · {label}", child.profile)),
                ],
                inner.width,
            ));
        }
    }
    if data.plan.is_empty() && data.children.is_empty() {
        plan.push(Line::styled("  No plan reported", muted));
    }
    let current = data
        .plan
        .iter()
        .position(|item| item.status == "in_progress")
        .unwrap_or(0);
    let offset = current.saturating_sub(1).min(
        data.plan
            .len()
            .saturating_sub(chunks[0].height.saturating_sub(1) as usize),
    );
    for item in data.plan.iter().skip(offset) {
        let (mark, color) = match item.status {
            "completed" => ("✓", theme::PASS),
            "in_progress" => ("●", theme::WARNING),
            "failed" => ("×", theme::FAILED),
            _ => ("○", theme::MUTED),
        };
        plan.push(fit_line(
            vec![
                Span::styled(format!(" {mark} "), Style::default().fg(color)),
                Span::raw(item.text),
            ],
            inner.width,
        ));
    }
    frame.render_widget(Paragraph::new(plan), chunks[0]);

    let mut files = vec![section("Modified Files")];
    if no_files {
        files.push(Line::styled(
            if confirmed_empty {
                "  No files modified yet"
            } else {
                "  No change history reported"
            },
            muted,
        ));
    } else if let Some(totals) = data.totals {
        let count = if totals.total > data.files.len() {
            format!("{}/{}", data.files.len(), totals.total)
        } else {
            totals.total.to_string()
        };
        let stats = match (totals.added, totals.removed) {
            (Some(a), Some(r)) => format!("+{a} −{r}"),
            _ => "— partial".to_string(),
        };
        files.push(Line::styled(
            format!("  Session · {count} · {stats}"),
            muted,
        ));
    } else if !data.files.is_empty() {
        files.push(Line::styled("  Observed changes", muted));
    }
    let selected = state.selected_file.min(data.files.len().saturating_sub(1));
    let start = (selected + 1).saturating_sub(chunks[1].height.saturating_sub(2) as usize);
    for (i, file) in data.files.iter().enumerate().skip(start) {
        let counts = if file.unknown {
            " —".to_string()
        } else {
            format!(" +{} −{}", file.added, file.removed)
        };
        let room = width.saturating_sub(counts.width() + 2);
        let name = crate::live_view::suffix(file.path, room);
        let gap = room.saturating_sub(name.width());
        let (prefix, color) = if i == selected {
            ("▎ ", theme::ACCENT)
        } else {
            ("  ", theme::PROSE)
        };
        files.push(Line::from(vec![
            Span::styled(format!("{prefix}{name}"), Style::default().fg(color)),
            Span::styled(format!("{}{counts}", " ".repeat(gap)), muted),
        ]));
    }
    frame.render_widget(Paragraph::new(files), chunks[1]);

    let row = |key: &str, value: &str, color| {
        let gap = width.saturating_sub(key.width() + value.width() + 1).max(1);
        fit_line(
            vec![
                Span::styled(format!(" {key}"), muted),
                Span::raw(" ".repeat(gap)),
                Span::styled(value.to_owned(), Style::default().fg(color)),
            ],
            inner.width,
        )
    };
    let mut status = vec![section("Verification / Receipt")];
    let (label, color) = if data.busy {
        ("● In Progress", theme::WARNING)
    } else {
        match data.gate {
            Gate::Verified { .. } => ("✓ Verified", theme::PASS),
            Gate::Stale => ("Stale receipt", theme::WARNING),
            Gate::Invalid => ("Invalid signature", theme::FAILED),
            Gate::Unavailable => ("Unavailable", theme::MUTED),
            Gate::NotApplicable => ("N/A · no worktree", theme::MUTED),
            Gate::Pending => ("Pending verification", theme::MUTED),
        }
    };
    status.push(row("Verdict", label, color));
    if !data.busy
        && let Gate::Verified { digest, checked_at } = data.gate
    {
        status.push(row(
            "HMAC-SHA256",
            &format!("{}…", digest.chars().take(12).collect::<String>()),
            theme::PASS,
        ));
        status.push(row("Checked", checked_at, theme::MUTED));
    } else {
        status.push(row("Receipt", "—", theme::MUTED));
    }
    if let Some(waiver) = data.waiver {
        let scope = format!(
            "{}@{}",
            waiver.branch,
            waiver.head.chars().take(10).collect::<String>()
        );
        status.push(Line::styled(
            " ● Prior merge waiver",
            Style::default().fg(theme::WARNING),
        ));
        status.push(row(
            "Scope",
            &crate::live_view::suffix(&scope, width.saturating_sub(8)),
            theme::WARNING,
        ));
        status.push(row("Reason", &waiver.reason, theme::WARNING));
    }
    if !data.verdict.is_empty() {
        status.push(row("Turn", data.verdict, theme::MUTED));
    }
    if let Some(id) = data.receipt_id {
        status.push(row("Evidence", id, theme::MUTED));
    }
    frame.render_widget(Paragraph::new(status), chunks[2]);
}

/// `1234567` as `1,234,567`.
fn grouped(value: u64) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

fn rules_line(rules: &crate::protocol::RulesSummary, width: u16) -> Line<'static> {
    let count = format!("Rules {}", grouped(rules.active));
    let tokens = format!(" · ~{} tok", grouped(rules.estimated_tokens));
    let alert = match rules.budget.as_str() {
        "ok" if rules.warnings == 0 => String::new(),
        "ok" => format!(" · !{}", grouped(rules.warnings)),
        _ => " · ! budget".to_string(),
    };
    let warning = Style::default().fg(theme::WARNING);
    let whole = count.len() + tokens.chars().count() + alert.chars().count();
    let mut spans = vec![Span::styled(count, Style::default().fg(theme::PROSE))];
    if whole - 2 <= usize::from(width) {
        spans.push(Span::raw(tokens));
    }
    spans.push(Span::styled(alert, warning));
    fit_line(spans, width)
}

fn memory_head(memory: &crate::protocol::MemorySummary) -> Vec<Span<'static>> {
    let about = if memory.estimated { "~" } else { "" };
    let mut spans = vec![Span::styled(
        format!(
            "Memory {about}{}/{}",
            grouped(memory.total_tokens),
            grouped(memory.limit_tokens)
        ),
        Style::default().fg(theme::PROSE),
    )];
    if memory.attention() > 0 {
        spans.push(Span::styled(
            format!(" · !{}", grouped(memory.attention())),
            Style::default().fg(theme::WARNING),
        ));
    }
    spans
}

/// The one-row form: the total, what needs attention and where to look.
fn memory_line(memory: &crate::protocol::MemorySummary, width: u16) -> Line<'static> {
    let mut spans = memory_head(memory);
    spans.push(Span::raw(" · /memory"));
    fit_line(spans, width)
}

fn memory_lines(memory: &crate::protocol::MemorySummary, width: u16) -> Vec<Line<'static>> {
    let slot = |name: &str, usage: &crate::protocol::MemorySlotUse| {
        format!(
            "{name} {}/{}",
            grouped(usage.used_tokens),
            grouped(usage.limit_tokens)
        )
    };
    let mut slots = vec![
        slot("Prefix", &memory.prefix),
        slot("Recall", &memory.recall),
        slot("Working", &memory.working),
    ];
    if let Some(child) = &memory.subagent {
        slots.push(slot("Subagent", &child.slot));
    }
    let mut lines = vec![fit_line(memory_head(memory), width)];
    // Two slots share a row where both fit.
    if width >= 42 {
        for pair in slots.chunks(2) {
            let text = match pair {
                [left, right] => format!("{left:<21}{right}"),
                rest => rest.concat(),
            };
            lines.push(fit_line(vec![Span::raw(text)], width));
        }
    } else {
        for text in slots {
            lines.push(fit_line(vec![Span::raw(text)], width));
        }
    }
    lines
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
            settled_turns: None,
            children: &[],
            goal: None,
            goal_stale: false,
            rules: None,
            memory: None,
            plan: &[
                PlanItem {
                    text: "parse input",
                    status: "completed",
                },
                PlanItem {
                    text: "verify output",
                    status: "pending",
                },
            ],
            files: &[
                ModifiedFile {
                    unknown: false,
                    path: "src/α.rs",
                    added: 3,
                    removed: 1,
                },
                ModifiedFile {
                    unknown: false,
                    path: "README.md",
                    added: 0,
                    removed: 2,
                },
            ],
            totals: None,
            waiver: None,
            gate: &Gate::Pending,
            busy: false,
            verdict: "VERIFIED",
            receipt_id: Some("receipt-42"),
            posture_summary: Some("local · trusted · bwrap · workspace"),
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
    fn rules_and_memory_rows_give_way_to_the_receipt_and_show_only_what_fits() {
        let rules = |budget: &str, warnings: u64| -> crate::protocol::RulesSummary {
            serde_json::from_value(
                serde_json::json!({"session":"s","sequence":1,"generation":"g","stage":"dev",
                "active":3,"estimated_tokens":920,"warnings":warnings,"omitted":0,"budget":budget}),
            )
            .unwrap()
        };
        let memory: crate::protocol::MemorySummary = serde_json::from_value(serde_json::json!({
            "session_id":"s","revision":1,"estimated":true,"total_tokens":3260,"limit_tokens":6000,"total_bytes":3260,"warnings":0,
            "prefix":{"used_tokens":1200,"limit_tokens":2000,"omitted":0},"recall":{"used_tokens":1600,"limit_tokens":2500,"omitted":2},
            "working":{"used_tokens":460,"limit_tokens":1500,"omitted":0},
            "subagent":{"child_id":"child-1","used_tokens":780,"limit_tokens":1000,"omitted":0}
        }))
        .unwrap();
        let draw = |width: u16, height: u16, rules: &crate::protocol::RulesSummary| -> String {
            let data = InspectorData {
                rules: Some(rules),
                memory: Some(&memory),
                ..sample()
            };
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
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
            let buffer = terminal.backend().buffer().clone();
            (0..height)
                .map(|y| {
                    (0..width)
                        .map(|x| buffer[(x, y)].symbol())
                        .collect::<String>()
                        + "\n"
                })
                .collect()
        };
        let plain = |width: u16, height: u16| -> String {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            terminal
                .draw(|frame| {
                    render(
                        frame,
                        Rect::new(0, 0, width, height),
                        &sample(),
                        &InspectorState::default(),
                    )
                })
                .unwrap();
            terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .map(|c| c.symbol())
                .collect()
        };
        let tall = draw(34, 40, &rules("ok", 1));
        for want in [
            "Rules 3 · ~920 tok · !1",
            "Memory ~3,260/6,000 · !2",
            "Prefix 1,200/2,000",
            "Recall 1,600/2,500",
            "Working 460/1,500",
            "Subagent 780/1,000",
        ] {
            assert!(tall.contains(want), "{want}\n{tall}");
        }
        let wide = draw(60, 40, &rules("ok", 0));
        assert!(
            wide.contains("Prefix 1,200/2,000   Recall 1,600/2,500"),
            "{wide}"
        );
        assert!(
            wide.contains("Working 460/1,500    Subagent 780/1,000"),
            "{wide}"
        );
        assert!(draw(22, 40, &rules("partial", 1)).contains("Rules 3 · ! budget"));
        let short = draw(34, 14, &rules("ok", 0));
        assert!(
            short.contains("Memory ~3,260/6,000 · !2") && !short.contains("Prefix"),
            "{short}"
        );
        // The receipt keeps every row it had without these lines.
        assert!(
            plain(34, 9).contains("Receipt") == draw(34, 9, &rules("ok", 0)).contains("Receipt")
        );
        assert!(!draw(34, 8, &rules("ok", 0)).contains("Rules 3"));
        assert_eq!(grouped(0), "0");
        assert_eq!(grouped(1_234_567), "1,234,567");
    }

    #[test]
    fn a_full_plan_keeps_its_rows_before_rules_and_memory_get_any() {
        let rules: crate::protocol::RulesSummary = serde_json::from_value(
            serde_json::json!({"session":"s","sequence":1,"generation":"g","stage":"dev",
            "active":3,"estimated_tokens":920,"warnings":0,"omitted":0,"budget":"ok"}),
        )
        .unwrap();
        let slot = serde_json::json!({"used_tokens":1,"limit_tokens":2000,"omitted":0});
        let memory: crate::protocol::MemorySummary = serde_json::from_value(serde_json::json!({
            "session_id":"s","revision":1,"estimated":true,"total_tokens":3,"limit_tokens":6000,"total_bytes":3,
            "warnings":0,"prefix":slot,"recall":slot,"working":slot,"subagent":null
        }))
        .unwrap();
        let plan: Vec<PlanItem> = ["one", "two", "three", "four", "five"]
            .map(|text| PlanItem {
                text,
                status: "pending",
            })
            .into();
        let draw = |height: u16, summaries: bool| -> String {
            let data = InspectorData {
                plan: &plan,
                rules: summaries.then_some(&rules),
                memory: summaries.then_some(&memory),
                ..sample()
            };
            let mut terminal = Terminal::new(TestBackend::new(40, height)).unwrap();
            terminal
                .draw(|frame| {
                    let area = Rect::new(0, 0, 40, height);
                    render(frame, area, &data, &InspectorState::default())
                })
                .unwrap();
            terminal.backend().to_string()
        };
        for height in 8..24 {
            let (without, with) = (draw(height, false), draw(height, true));
            for item in [
                "one",
                "two",
                "three",
                "four",
                "five",
                "Receipt",
                "Modified Files",
            ] {
                assert_eq!(
                    without.contains(item),
                    with.contains(item),
                    "{item} at {height} rows\n{without}\n{with}"
                );
            }
        }
        assert!(draw(23, true).contains("Rules 3") && draw(23, true).contains("Memory ~3/6,000"));
    }

    #[test]
    fn goal_layout_respects_width_height_and_explicit_visibility() {
        let goal: crate::protocol::GoalProgress = serde_json::from_value(serde_json::json!({
            "session":"session-fixture", "goal":"goal-fixture", "generation":1, "sequence":2,
            "phase":"CHECK", "status":"ACTIVE", "stop":"STALLED_DIFF", "pause_line":"Paused: STALLED_DIFF · Review the diff.", "turns":2, "turn_limit":5,
            "checks_passed":1, "checks_total":2, "checks":"PENDING", "review":"NOT_STARTED",
            "tokens_used":1200, "tokens_reserved":0, "token_limit":5000, "deadline_ms":null, "gate":"pending"
        })).unwrap();
        let mut state = InspectorState::default();
        for width in [85, 119, 120, 140] {
            assert!(!state.is_visible(width));
            let data = InspectorData {
                settled_turns: None,
                children: &[],
                goal: Some(&goal),
                goal_stale: false,
                ..sample()
            };
            let mut terminal = Terminal::new(TestBackend::new(34, 24)).unwrap();
            terminal
                .draw(|frame| render(frame, Rect::new(0, 0, 34, 24), &data, &state))
                .unwrap();
            let text: String = terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .map(|c| c.symbol())
                .collect();
            assert!(
                text.contains("Goal 2/5")
                    && text.contains("Checks 1/2")
                    && text.contains("Paused: STALLED_DIFF")
            );
            let mut short = Terminal::new(TestBackend::new(34, 9)).unwrap();
            short
                .draw(|frame| render(frame, Rect::new(0, 0, 34, 9), &data, &state))
                .unwrap();
            let compact: String = short
                .backend()
                .buffer()
                .content()
                .iter()
                .map(|c| c.symbol())
                .collect();
            assert!(compact.contains("Paused: STALLED_DIFF"));
        }
        state.handle_key(
            KeyEvent::new(KeyCode::Char('b'), KeyModifiers::CONTROL),
            140,
            0,
        );
        assert!(state.is_visible(140));
        state.handle_key(
            KeyEvent::new(KeyCode::Char('b'), KeyModifiers::CONTROL),
            85,
            0,
        );
        assert!(!state.is_visible(85));
    }

    #[test]
    fn default_collapsed_and_right_drawer_width_cover_requested_sizes() {
        let mut state = InspectorState::default();
        assert!(!state.is_visible(80));
        assert!(!state.is_visible(120));
        assert!(!state.is_visible(160));
        assert_eq!(state.drawer_width(120), 0);
        state.handle_key(
            KeyEvent::new(KeyCode::Char('b'), KeyModifiers::CONTROL),
            120,
            2,
        );
        assert!(state.is_visible(120));
        assert_eq!(state.drawer_width(120), 34);
        assert_eq!(state.drawer_width(160), 34);
    }

    #[test]
    fn the_task_list_scrolls_to_the_selected_child() {
        let children: Vec<crate::protocol::child_detail::ChildStatus> = (0..5)
            .map(|i| {
                serde_json::from_value(serde_json::json!({
                    "key": {"session": "s", "parent": "p", "child": format!("e{i}")},
                    "profile": format!("worker{i}"), "status": "running"
                }))
                .unwrap()
            })
            .collect();
        let data = InspectorData {
            children: &children,
            ..sample()
        };
        let mut state = InspectorState::default();
        for _ in 0..5 {
            state.handle_key_with_children(
                KeyEvent::new(KeyCode::Down, KeyModifiers::NONE),
                80,
                2,
                5,
            );
        }
        assert_eq!(state.selected_child(), Some(4));
        let mut terminal = Terminal::new(TestBackend::new(34, 24)).unwrap();
        terminal
            .draw(|frame| render(frame, Rect::new(0, 0, 34, 24), &data, &state))
            .unwrap();
        let text: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(text.contains("worker4") && !text.contains("worker0"));
    }

    #[test]
    fn rh_tasks_are_one_level_and_enter_selects_the_child_before_files() {
        let mut state = InspectorState::default();
        let key = |code| KeyEvent::new(code, KeyModifiers::NONE);
        assert_eq!(
            state.handle_key_with_children(key(KeyCode::Enter), 80, 2, 2),
            Some(Action::JumpToDiff(0))
        );
        state.handle_key_with_children(key(KeyCode::Down), 80, 2, 2);
        assert_eq!(
            state.handle_key_with_children(key(KeyCode::Enter), 80, 2, 2),
            Some(Action::OpenChild(0))
        );
        state.handle_key_with_children(key(KeyCode::Down), 80, 2, 2);
        assert_eq!(
            state.handle_key_with_children(key(KeyCode::Enter), 80, 2, 2),
            Some(Action::OpenChild(1))
        );
        for (code, expected) in [
            (KeyCode::Down, Action::JumpToDiff(0)),
            (KeyCode::Down, Action::JumpToDiff(1)),
            (KeyCode::Down, Action::JumpToDiff(1)),
            (KeyCode::Up, Action::JumpToDiff(0)),
            (KeyCode::Up, Action::OpenChild(1)),
            (KeyCode::Down, Action::JumpToDiff(0)),
        ] {
            state.handle_key_with_children(key(code), 80, 2, 2);
            assert_eq!(
                state.handle_key_with_children(key(KeyCode::Enter), 80, 2, 2),
                Some(expected)
            );
        }
        // With no files, Down stays on the last task.
        let mut state = InspectorState::default();
        for _ in 0..4 {
            state.handle_key_with_children(key(KeyCode::Down), 80, 0, 2);
        }
        assert_eq!(state.selected_child(), Some(1));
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
            assert!(output.contains("−1"));
        }
    }

    #[test]
    fn a_short_drawer_keeps_the_prior_waiver_visible_with_and_without_files() {
        let waiver = crate::protocol::Waiver {
            branch: "feature".into(),
            head: "0123456789abcdef0123456789abcdef01234567".into(),
            reason: "reviewed by hand".into(),
            recorded_at: "2026-12-14T00:00:00Z".into(),
        };
        let plan = [
            PlanItem {
                text: "one",
                status: "completed",
            },
            PlanItem {
                text: "two",
                status: "completed",
            },
            PlanItem {
                text: "three",
                status: "in_progress",
            },
            PlanItem {
                text: "four",
                status: "pending",
            },
        ];
        for with_files in [false, true] {
            let mut data = sample();
            data.plan = &plan;
            data.waiver = Some(&waiver);
            if !with_files {
                data.files = &[];
            }
            // Nine rows inside the border: too short for the compact layout.
            let mut terminal = Terminal::new(TestBackend::new(60, 11)).unwrap();
            terminal
                .draw(|frame| {
                    render(
                        frame,
                        Rect::new(0, 0, 60, 11),
                        &data,
                        &InspectorState::default(),
                    )
                })
                .unwrap();
            let text: String = terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .map(|c| c.symbol())
                .collect();
            assert!(
                text.contains("Prior merge waiver"),
                "files={with_files}: {text}"
            );
        }
    }

    #[test]
    fn the_empty_states_survive_tiny_and_odd_sizes_without_panicking() {
        for (width, height) in [
            (1, 1),
            (4, 3),
            (23, 6),
            (30, 8),
            (40, 10),
            (200, 5),
            (9, 60),
        ] {
            for totals in [
                None,
                Some(crate::protocol::SessionFiles {
                    total: 0,
                    added: Some(0),
                    removed: Some(0),
                    files: Vec::new(),
                }),
            ] {
                let mut data = sample();
                data.files = &[];
                data.totals = totals.as_ref();
                let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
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
            }
        }
    }

    #[test]
    fn an_empty_modified_files_section_says_so_and_pulls_the_receipt_up() {
        for (width, height) in [(80, 24), (120, 40), (160, 50)] {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let mut data = sample();
            data.files = &[];
            let zero = crate::protocol::SessionFiles {
                total: 0,
                added: Some(0),
                removed: Some(0),
                files: Vec::new(),
            };
            data.totals = Some(&zero);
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
            let rows: Vec<String> = (0..height)
                .map(|y| {
                    (0..width)
                        .map(|x| buffer[(x, y)].symbol())
                        .collect::<String>()
                })
                .collect();
            let at = |needle: &str| rows.iter().position(|r| r.contains(needle)).unwrap();
            let (header, receipt) = (at("Modified Files"), at("Verification / Receipt"));
            assert!(
                rows[header + 1].contains("No files modified yet"),
                "{rows:#?}"
            );
            assert_eq!(
                receipt,
                header + 2,
                "no blank gap above the receipt at {width}x{height}"
            );
            let cell = (0..width)
                .find(|x| buffer[(*x, (header + 1) as u16)].symbol() == "N")
                .unwrap();
            assert_eq!(buffer[(cell, (header + 1) as u16)].fg, theme::MUTED);
            // Totals the sidecar never reported are unknown, not zero.
            data.totals = None;
            let mut unknown = Terminal::new(TestBackend::new(width, height)).unwrap();
            unknown
                .draw(|frame| {
                    render(
                        frame,
                        Rect::new(0, 0, width, height),
                        &data,
                        &InspectorState::default(),
                    )
                })
                .unwrap();
            let text: String = unknown
                .backend()
                .buffer()
                .content()
                .iter()
                .map(|c| c.symbol())
                .collect();
            assert!(text.contains("No change history reported"), "{text}");
            assert!(!text.contains("No files modified yet") && !text.contains("Session ·"));
        }
        // With files the section keeps its tall, scrolling layout.
        let output = screen(120, 40);
        assert!(!output.contains("No files modified yet"));
    }

    #[test]
    fn unicode_and_long_values_are_safely_truncated() {
        let data = InspectorData {
            settled_turns: None,
            children: &[],
            goal: None,
            goal_stale: false,
            rules: None,
            memory: None,
            plan: &[PlanItem {
                text: "🧪🧪 é very long checklist entry",
                status: "pending",
            }],
            files: &[ModifiedFile {
                unknown: false,
                path: "🧪/文件/超長い名前.rs",
                added: 100,
                removed: 999,
            }],
            totals: None,
            waiver: None,
            gate: &Gate::Pending,
            busy: false,
            verdict: "非常に長いVERDICT値",
            receipt_id: Some("🧾/receipt/with/a/very/long/identifier"),
            posture_summary: None,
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
