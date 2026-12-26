//! Live session state. Pure: protocol events and keys go in, actions come out. Outcomes are projected exactly as
//! the sidecar reports them.
use crate::composer::{Composer, Draft};
use crate::diff_view::{self, DiffCard, Patch};
use crate::theme::Depth;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use serde_json::Value;
use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::models::{AuthInfo, Connect, ConnectIntent, Fetch, Picker, PickerIntent, Step};
use crate::protocol::child_detail::{ChildDetail, ChildKey};
use crate::protocol::{
    Catalog, Command, Event, ReceiptSection, Review, Secret, SlashSpec, hello_mismatch,
};
use crate::review::{ReviewLine, review_lines};
use crate::slash::{self, Invocation};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ToolStatus {
    Running,
    Succeeded,
    Failed,
    Interrupted,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Tone {
    Good,
    Caution,
    Bad,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Entry {
    User(String),
    Assistant {
        turn_id: String,
        text: String,
    },
    Tool {
        call_id: String,
        tool: String,
        subject: String,
        status: ToolStatus,
        summary: String,
        evidence: String,
        /// The change this call made to a file, when it is a file edit that succeeded.
        diff: Option<Box<DiffCard>>,
        /// When it started (this client's clock), how long it took, and what a command printed.
        run: Box<ToolRun>,
    },
    Banner {
        heading: String,
        line: String,
        /// The outcome in words, its cause, the next action and any items it names (open requirements).
        outcome: Box<Outcome>,
        tone: Tone,
        /// Redacted `inferenceFailure.message`, when the turn reports one.
        failure: Option<String>,
        summary: Option<String>,
        notes: Option<String>,
    },
    Notice(String),
    /// A live status the sidecar keeps updating (a provider wait): later notices with the same key replace its text.
    Status {
        key: String,
        text: String,
    },
    /// A slash or `!` command as the operator typed it.
    Command(String),
    /// The full text of a submitted prompt that held paste buffers (the prompt line shows their labels).
    Pasted(String),
    /// A prompt the sidecar refused outright (no provider): it was put back in the composer, so the transcript marks it as not sent. Empty for the paste block that went with it.
    Unsent(String),
    /// A message of a resumed conversation, shown under the resume divider.
    Earlier {
        role: String,
        text: String,
    },
    /// A tool the agent called in a resumed conversation: name and subject (its result stays in the session record).
    EarlierTool {
        tool: String,
        subject: String,
        /// The operator declined this call; it never ran.
        denied: bool,
    },
    /// What a command reported. `diff` asks for unified-diff colouring.
    Output {
        success: bool,
        text: String,
        diff: bool,
        /// The sidecar clipped the workspace diff for transport.
        truncated: bool,
    },
    /// A quiet informational line from the sidecar or the view.
    Info(String),
    /// The operator's answer to an approval request.
    Decision {
        tool: String,
        subject: String,
        verdict: Verdict,
    },
    /// Steering the operator sent while the agent worked, and what became of it.
    Steer {
        id: String,
        /// As typed, with paste buffers shown by their labels.
        text: String,
        state: SteerState,
        message: String,
    },
    /// The change one file-edit call made, when no tool row for the call is in the transcript (it is otherwise
    /// shown on that row). A bounded preview; the call's detail record holds the whole diff.
    Diff {
        call_id: String,
        card: Box<DiffCard>,
    },
}

impl Entry {
    /// The edit card this entry shows, if any.
    pub fn card(&self) -> Option<&DiffCard> {
        match self {
            Entry::Tool {
                diff: Some(card), ..
            }
            | Entry::Diff { card, .. } => Some(card),
            _ => None,
        }
    }

    /// Entries the diff review opens: edit cards and successful workspace diffs.
    pub fn reviewable(&self) -> bool {
        self.card().is_some()
            || matches!(
                self,
                Entry::Output {
                    diff: true,
                    success: true,
                    ..
                }
            )
    }
}

/// What a call the operator declined says, in place of the model-facing sentence the sidecar sends the model.
const DENIED_BY_YOU: &str = "Denied by you";

/// A tool call's timing and, for commands, its output. Timing comes from this client's clock, so it is
/// presentation, not identity: two runs compare equal when their output does.
#[derive(Clone, Debug, Default)]
pub struct ToolRun {
    pub outcome: Option<String>,
    pub effects_unknown: bool,
    pub started: Option<Instant>,
    pub duration_ms: Option<u64>,
    pub output: Option<ToolOutput>,
    /// Number of consecutive identical tool calls collapsed into this row (`0` or `1` = single call).
    pub repeat_count: u32,
    /// Cumulative duration across repeated calls for computing average duration.
    pub total_duration_ms: u64,
    /// Canonical `(tool_name, normalized_args_summary)` signature for consecutive deduplication.
    pub canonical_sig: Option<(String, String)>,
    /// Line count from the latest `tool.end`, used to distinguish `read_file` slices.
    pub last_lines: Option<u64>,
}

impl PartialEq for ToolRun {
    fn eq(&self, other: &Self) -> bool {
        self.output == other.output
            && self.outcome == other.outcome
            && self.effects_unknown == other.effects_unknown
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ToolOutput {
    pub detail_capped: bool,
    /// The trailing lines (bounded by the sidecar), and how many lines there were in all.
    pub preview: String,
    pub lines: u64,
    pub exit_code: Option<i64>,
    pub timed_out: bool,
}

/// A turn's outcome as the operator reads it: derived only from the reported execution, outcome and reason.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Outcome {
    pub title: String,
    pub cause: Option<String>,
    pub next: Option<String>,
    pub items: Vec<String>,
}

/// Where operator steering stands, as the sidecar acknowledged it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SteerState {
    /// Written to the sidecar; no acknowledgement yet.
    Sending,
    /// Held for the agent's next step.
    Queued,
    /// Given to the agent.
    Applied,
    /// The turn was finishing; it starts a follow-up turn.
    Deferred,
    /// The turn ended first; the text went back to the composer.
    Cancelled,
    /// Nothing could take it (a command was running); the text went back to the composer.
    Rejected,
    /// The sidecar had already received it.
    Duplicate,
    /// The sidecar stopped before acknowledging it; the text went back to the composer.
    Lost,
}

impl SteerState {
    fn from_ack(status: &str) -> SteerState {
        match status {
            "queued" | "held" => SteerState::Queued,
            "applied" => SteerState::Applied,
            "deferred" => SteerState::Deferred,
            "cancelled" => SteerState::Cancelled,
            "duplicate" => SteerState::Duplicate,
            _ => SteerState::Rejected,
        }
    }

    /// Still owed an outcome by the sidecar.
    pub fn open(self) -> bool {
        matches!(
            self,
            SteerState::Sending | SteerState::Queued | SteerState::Deferred
        )
    }
}

/// What the running turn reported it is doing.
#[derive(Clone, Debug, PartialEq)]
pub struct Activity {
    pub phase: String,
    pub step: u64,
    pub segment: u64,
    pub tool: Option<String>,
    pub subject: Option<String>,
    /// The turn's step budget and time limit, when the sidecar reports them.
    pub max_steps: Option<u64>,
    pub max_minutes: Option<u64>,
    /// Reply text has arrived during this phase and step (the model is writing, not only thinking). A new phase or
    /// step starts without it.
    pub text_streaming: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Session {
    pub settled_turns: Option<u64>,
    pub workspace_name: String,
    pub model: String,
    pub mode: String,
    pub branch: Option<String>,
    pub dirty: u64,
    pub busy: bool,
    /// The saved session's id, when the sidecar reports it.
    pub session_id: Option<String>,
    pub posture: Option<crate::protocol::PostureInfo>,
    /// Surface facts the sidecar reports (v1.1.4 I-3); `None` from an older sidecar.
    pub read_only: Option<bool>,
    pub context_tokens: Option<u64>,
    pub context_limit: Option<u64>,
    pub endpoint_kind: Option<String>,
    pub role_routes: Vec<crate::protocol::RoleRouteInfo>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Link {
    Connecting,
    Ready,
    Crashed {
        code: Option<i32>,
        reason: String,
        stderr: Vec<String>,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    Send(Command),
    Quit,
    Restart,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Verdict {
    Approved,
    /// Approved, and every later action in the session runs without asking (the sidecar switches to auto).
    ApprovedForSession,
    Denied,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Focus {
    Composer,
    Transcript,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Approval {
    pub id: String,
    pub tool: String,
    pub subject: String,
    pub lines: Vec<ReviewLine>,
    /// The proposed file change as a diff, when the review carries one (drawn with the shared diff view).
    pub patch: Option<Patch>,
    /// The option Enter takes, drawn highlighted: Approve when the panel opens. ←/→ and Tab/Shift+Tab move it across
    /// every drawn option.
    pub focus: Verdict,
    pub scroll: usize,
    /// The panel has been drawn. No decision is taken before that (except Esc, which denies).
    pub shown: bool,
    /// The panel appeared while the operator's typing was in flight: until this moment a decision key (Enter, `y`, `n`,
    /// `a`) is part of that typing, not an answer, and is ignored with a notice.
    pub guard_until: Option<Instant>,
    /// "Approve all later actions" was chosen once (Enter on it, or `a`); Enter or `a` again confirms it.
    pub confirming: bool,
    /// When the approve-all question was last asked (or a key that would have confirmed it was ignored): a key that
    /// confirms it within `APPROVAL_CONFIRM_DELAY` is a double tap or a held key, not an answer.
    pub confirm_asked_at: Option<Instant>,
    /// Every row of the change has been on screen: `seen_through` reached its row count. Approve (and approve-all)
    /// wait for it; deny never does.
    pub read_all: bool,
    /// Rows from the top that were drawn, contiguously: advanced only by a frame whose window starts at or above this
    /// row, so a jump (End) never counts the rows it skipped. Reset when the panel's width changes (wrapping changes
    /// the rows).
    pub seen_through: usize,
    /// The panel width `seen_through` was counted at.
    pub seen_width: usize,
    /// When the last key that was text, not an answer, went to the draft from this panel: while the operator is in a
    /// run of typing, a `y`, `n`, `a` or Enter is part of it (the letter goes to the draft) and does not answer.
    pub last_text: Option<Instant>,
    /// Why the last key did not answer, shown on the panel until the next key (a narrow panel shows the part before
    /// " — ").
    pub notice: Option<&'static str>,
}

/// The decisions in the order the panel draws them (←/→ and Tab move through them).
pub const APPROVAL_OPTIONS: [Verdict; 3] = [
    Verdict::Approved,
    Verdict::ApprovedForSession,
    Verdict::Denied,
];

/// A panel's content: requested from the sidecar, then filled by its answer.
#[derive(Clone, Debug, PartialEq)]
pub enum Loaded<T> {
    Waiting,
    Ready(T),
    Failed(String),
}

/// A tool call's full record as the sidecar keeps it.
#[derive(Clone, Debug, PartialEq)]
pub struct ToolRecord {
    pub status: String,
    pub args: String,
    pub output: String,
    pub duration_ms: Option<u64>,
    /// The whole diff of the file change the call made.
    pub diff: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Detail {
    pub evidence: String,
    /// Request id; answers for other ids are ignored.
    pub request: String,
    pub tool: String,
    pub subject: String,
    pub record: Loaded<ToolRecord>,
    pub scroll: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ReceiptPanel {
    pub request: String,
    pub sections: Loaded<Vec<ReceiptSection>>,
    pub scroll: usize,
}

/// Scopes available in the session-aware diff review panel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionScope {
    Session,
    Turn,
    Working,
    Base,
}

impl SessionScope {
    pub fn as_arg(self) -> &'static str {
        match self {
            SessionScope::Session => "session",
            SessionScope::Turn => "turn",
            SessionScope::Working => "working",
            SessionScope::Base => "base",
        }
    }

    pub fn next(self) -> Self {
        match self {
            SessionScope::Session => SessionScope::Turn,
            SessionScope::Turn => SessionScope::Working,
            SessionScope::Working => SessionScope::Base,
            SessionScope::Base => SessionScope::Session,
        }
    }

    pub fn from_arg(arg: &str) -> Option<Self> {
        match arg.trim().to_ascii_lowercase().as_str() {
            "session" => Some(SessionScope::Session),
            "turn" => Some(SessionScope::Turn),
            "working" | "workspace" => Some(SessionScope::Working),
            "base" => Some(SessionScope::Base),
            _ => None,
        }
    }
}

/// Diff presentation mode inside the review overlay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiffViewMode {
    Unified,
    Split,
}

/// Active focus pane inside the multi-file session diff review overlay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReviewFocus {
    FileList,
    DiffPane,
}

/// In-flight mutation sent from the session diff review panel (`m` reviewed toggle or `u` safe file revert).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReviewMutation {
    ToggleReviewed(String),
    RevertFile(String),
    Hunk(String),
}

#[derive(Clone, Debug, PartialEq, Default, serde::Deserialize)]
pub struct HunkReview {
    #[serde(default)]
    pub(super) anchors: Vec<HunkAnchor>,
    #[serde(default)]
    pub(super) feedback: Vec<serde_json::Value>,
    #[serde(default)]
    pub(super) edits: Vec<serde_json::Value>,
    #[serde(skip)]
    pub(super) comment: Option<(String, String)>,
    #[serde(skip)]
    pub(super) confirmation: Option<String>,
    /// The row of the hunk chosen with `n`/`p`. A diff that fits the screen cannot scroll, so `top` cannot name it.
    #[serde(skip)]
    pub(super) cursor: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub(super) struct HunkAnchor {
    id: String,
    path: String,
    index: usize,
}

/// Multi-file session diff review state (file tree, ownership, validation linkage, safe revert).
#[derive(Clone, Debug, PartialEq)]
pub struct SessionReviewData {
    /// An inspector selection must still exist in the returned ledger.
    requested_path: Option<String>,
    /// The file to show again after a hunk edit, which may have returned it to its baseline and off the list.
    refresh_path: Option<String>,
    pub snapshot: diff_view::SessionDiffSnapshot,
    pub selected_file: usize,
    pub file_scroll: usize,
    pub focus: ReviewFocus,
    pub show_sidebar: bool,
    pub stale: bool,
    pub pending_revert: Option<String>,
    pub hunk: HunkReview,
    pub action_request: Option<(String, ReviewMutation)>,
    pub banner: Option<(Tone, String)>,
}

/// What the diff review shows: one operation's own change, a raw `/diff` workspace snapshot, or structured session review.
#[derive(Clone, Debug, PartialEq)]
pub enum ReviewScope {
    /// The edit card at transcript `entry`, whose call's full diff comes from its evidence record.
    Operation { entry: usize, path: String },
    /// The `/diff` output at transcript `entry`.
    Workspace { entry: usize },
    /// Structured, session-aware diff review (`Session`, `Turn`, `Working`, `Base`).
    Session { scope: SessionScope },
}

/// A diff ready to review: parsed once, with its logical rows and measurements.
#[derive(Clone, Debug, PartialEq)]
pub struct ReviewContent {
    pub patch: Patch,
    pub rows: Vec<diff_view::Row>,
    pub split_rows: Vec<diff_view::SplitRow>,
    pub num_width: usize,
    pub max_width: usize,
    /// Why what is shown is not the whole diff, and how to get the rest.
    pub limit: Option<String>,
}

impl ReviewContent {
    pub fn new(patch: Patch, limit: Option<String>) -> Self {
        let rows = diff_view::panel_rows_with_context(&patch, false, false);
        let split_rows = diff_view::split_panel_rows(&patch, false, false);
        Self::with_rows(patch, rows, split_rows, limit)
    }

    /// One operation's diff: the panel heading already names its file, so the per-file heading row is left out.
    pub fn operation(patch: Patch, limit: Option<String>) -> Self {
        let rows = diff_view::panel_rows_with_context(&patch, false, true);
        let split_rows = diff_view::split_panel_rows(&patch, false, true);
        Self::with_rows(patch, rows, split_rows, limit)
    }

    /// Builds content for a single file inside the session diff review overlay.
    pub fn for_session_file(entry: &diff_view::ReviewFileEntry, compact: bool) -> Self {
        let patch = diff_view::parse(&entry.diff);
        let rows = diff_view::panel_rows_with_context(&patch, compact, true);
        let split_rows = diff_view::split_panel_rows(&patch, compact, true);
        Self::with_rows(patch, rows, split_rows, entry.note.clone())
    }

    pub fn rebuild_rows(&mut self, compact: bool, omit_file_heading: bool) {
        self.rows = diff_view::panel_rows_with_context(&self.patch, compact, omit_file_heading);
        self.split_rows = diff_view::split_panel_rows(&self.patch, compact, omit_file_heading);
    }

    fn with_rows(
        patch: Patch,
        rows: Vec<diff_view::Row>,
        split_rows: Vec<diff_view::SplitRow>,
        limit: Option<String>,
    ) -> Self {
        let num_width = diff_view::patch_num_width(&patch);
        let max_width = diff_view::patch_max_width(&patch);
        ReviewContent {
            patch,
            rows,
            split_rows,
            num_width,
            max_width,
            limit,
        }
    }
}

/// The full diff review panel.
#[derive(Clone, Debug, PartialEq)]
pub struct DiffReview {
    /// Request id of the detail or review snapshot record it waits for.
    pub request: String,
    pub scope: ReviewScope,
    pub content: Loaded<ReviewContent>,
    /// First logical row shown.
    pub top: usize,
    /// Columns panned right (when not wrapping).
    pub left: usize,
    pub wrap: bool,
    pub view_mode: DiffViewMode,
    pub compact_context: bool,
    pub session: Option<Box<SessionReviewData>>,
}

/// A decision key within this long of the panel first being drawn is ignored when typing was in flight as it
/// appeared. The guard lasts until `max(this, APPROVAL_REPEAT_QUIET after the last key)`, and each ignored key restarts
/// it for a full `APPROVAL_REPEAT_QUIET`.
pub const APPROVAL_GUARD: Duration = Duration::from_millis(250);
/// A decision key this soon after text typed into the draft from the open panel is part of that typing (people type
/// several keys a second), not an answer: its letter goes to the draft and the panel says so. A deliberate answer
/// after a pause is not affected.
pub const APPROVAL_TYPING_RUN: Duration = Duration::from_millis(300);
/// A decision key must come this long after the last key before the panel opened (a held key's first auto-repeat
/// arrives after the initial repeat delay, typically 250 to 660 ms; X11's default is 660 ms, accessibility settings can be longer).
pub const APPROVAL_REPEAT_QUIET: Duration = Duration::from_millis(1000);
/// The confirming key of the approve-all question is ignored this soon after the question was asked (and after each
/// ignored press, so a held or auto-repeating key stays inert until it is released).
pub const APPROVAL_CONFIRM_DELAY: Duration = APPROVAL_REPEAT_QUIET;

impl Approval {
    /// Input that arrived in bulk (a paste, or keys queued together) while this panel is open went to the draft. Its
    /// last key may still be held, so the typing run starts and the guard stretches to a full repeat window: the
    /// key's auto-repeat, which begins after about 660 ms, is then ignored too.
    fn bulk_input_at(&mut self, now: Instant) {
        self.last_text = Some(now);
        self.rearm_guard(now);
    }

    /// Decision keys stay inert until `APPROVAL_REPEAT_QUIET` after `now` (never shortening a longer guard).
    fn rearm_guard(&mut self, now: Instant) {
        self.guard_until = Some(
            self.guard_until
                .map_or(now + APPROVAL_REPEAT_QUIET, |until| {
                    until.max(now + APPROVAL_REPEAT_QUIET)
                }),
        );
    }
}
const APPROVAL_CONFIRM_JUST_OPENED: &str =
    "ignored: confirm question just opened — press again to approve all later actions";
const APPROVAL_UNSEEN: &str = "not approved: read every row first — scroll down (↓) until the whole change has been on screen";
/// What the panel says when it ignores a key typed before the operator could see it.
const APPROVAL_TYPING: &str =
    "ignored: you were typing — letters went to your draft; pause, then press the key to answer";
const APPROVAL_IGNORED: &str =
    "ignored: panel just opened — that key was typed before you could see it; press it again";
/// Typing is in flight when the panel appears if the last key (typed, or answering the previous approval) came this
/// soon before it.
pub const APPROVAL_IN_FLIGHT: Duration = Duration::from_secs(1);

/// Modal panels. While one is open it receives every key except Ctrl-C.
#[derive(Clone, Debug, PartialEq)]
pub enum Overlay {
    Approval(Approval),
    CheckpointChoice {
        id: String,
        message: String,
        selected: Option<usize>,
    },
    Help {
        scroll: usize,
    },
    Detail(Detail),
    Receipt(ReceiptPanel),
    /// `/model`: choose a model from any connected provider.
    Models(Picker),
    /// ctrl+p in the picker (or `/connect`): connect a provider.
    Connect(Connect),
    /// ctrl+o in the composer: a paste buffer's full content.
    Paste {
        number: u32,
        scroll: usize,
    },
    /// ctrl+d, or enter on an edit card or workspace diff: the complete diff.
    Review(DiffReview),
}

/// What the last frame measured. Key handling uses it for page sizes, and it clamps scrolling at the top.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LiveLayout {
    pub transcript_rows: usize,
    /// Largest useful `scroll_back`; `usize::MAX` when the frame did not reach the top of the transcript.
    pub scroll_limit: usize,
    pub overlay_rows: usize,
    pub overlay_limit: usize,
    /// Set when the frame moved the transcript window to show the selected tool call: the `scroll_back` it drew.
    pub followed: Option<usize>,
    /// Columns the diff review can still pan right, and its content width.
    pub overlay_hlimit: usize,
    /// Rendered width of the diff review pane (used to keep split-view fallback navigation in sync).
    pub overlay_diff_width: usize,
    /// The transcript row at the top of the window: (entry index, line index in the entry, row within the line).
    pub top: Option<(usize, usize, usize)>,
    /// Set when the frame kept the window on `LiveState::anchor` while content arrived: the `scroll_back` it drew.
    pub anchored: Option<usize>,
    /// The approval panel was drawn with its heading, decisions and at least one row of the change visible.
    pub approval_drawn: bool,
    /// The approval panel's rows: how many its change has at the drawn width, the first one in the window, and one past
    /// the last one drawn.
    pub approval_total: usize,
    pub approval_top: usize,
    pub approval_seen_to: usize,
    /// The columns those rows wrap to.
    pub approval_width: usize,
    /// Where the change's rows are drawn (what a test reads back from the screen).
    pub approval_body: ratatui::layout::Rect,
    /// Where the transcript was drawn, and the entry each of its rows belongs to (what a mouse click is matched against).
    pub transcript_area: ratatui::layout::Rect,
    pub row_entries: Vec<usize>,
}

/// Transcript rows one wheel notch moves.
const WHEEL_ROWS: usize = 3;

/// Tool calls whose result the turn banner already reports.
const HIDDEN_TOOLS: &[&str] = &["task_completed"];

fn tool_signature(tool: &str, subject: &str) -> (String, String) {
    let normalized = subject.split_whitespace().collect::<Vec<_>>().join(" ");
    (tool.trim().to_owned(), normalized)
}

fn read_subject_has_range(subject: &str) -> bool {
    if subject.contains('(') && subject.contains(')') {
        return true;
    }
    subject.rsplit_once(':').is_some_and(|(_, tail)| {
        !tail.is_empty()
            && tail
                .chars()
                .all(|c| c.is_ascii_digit() || matches!(c, '-' | '–'))
    })
}

/// The prompt just sent, kept until the turn is accepted: the id, the draft, and the transcript entries pushed for it
/// (the prompt line, then the paste block when it held paste buffers).
struct SentPrompt {
    id: String,
    draft: Draft,
    entry: usize,
    pasted: bool,
}

/// A point-in-time observation from the sidecar's read-only worktree gate.
/// A turn outcome or evidence handle cannot construct a verified observation.
#[derive(Debug, Default)]
pub enum Gate {
    #[default]
    Pending,
    Verified {
        digest: String,
        checked_at: String,
    },
    Stale,
    Invalid,
    Unavailable,
    NotApplicable,
}

impl Gate {
    fn checked(status: Value, branch: Option<&str>) -> Self {
        #[derive(serde::Deserialize)]
        struct Reply {
            schema_version: u32,
            valid: bool,
            reason: String,
            branch: Option<String>,
            head: Option<String>,
            tree: Option<String>,
            receipt_digest: Option<String>,
            checked_at: String,
        }
        let Ok(r) = serde_json::from_value::<Reply>(status) else {
            return Self::Pending;
        };
        // The sidecar emits Date.toISOString() in UTC. Reject malformed and partial observations.
        let timestamp = b"0000-00-00T00:00:00.000Z";
        if r.schema_version != 1
            || r.valid != (r.reason == "match")
            || r.checked_at.len() != timestamp.len()
            || !r.checked_at.bytes().zip(timestamp).all(|(byte, &pattern)| {
                if pattern == b'0' {
                    byte.is_ascii_digit()
                } else {
                    byte == pattern
                }
            })
        {
            return Self::Pending;
        }
        if r.reason == "not_a_worktree" {
            return Self::NotApplicable;
        }
        if branch.is_none_or(str::is_empty) || r.branch.as_deref() != branch {
            return Self::Pending;
        }
        let hex =
            |s: &str| s.bytes().all(|b| b.is_ascii_hexdigit()) && !s.bytes().all(|b| b == b'0');
        match r.reason.as_str() {
            "match" => {
                let (Some(head), Some(tree), Some(digest)) = (r.head, r.tree, r.receipt_digest)
                else {
                    return Self::Pending;
                };
                if !matches!(head.len(), 40 | 64)
                    || tree.len() != head.len()
                    || digest.len() != 64
                    || !hex(&head)
                    || !hex(&tree)
                    || !hex(&digest)
                {
                    return Self::Pending;
                }
                Self::Verified {
                    digest,
                    checked_at: r.checked_at,
                }
            }
            "stale_head" | "wrong_tree" | "rules_stale" => Self::Stale,
            "signature_invalid" | "proof_invalid" => Self::Invalid,
            "key_unavailable" | "registry_unreadable" => Self::Unavailable,
            _ => Self::Pending,
        }
    }
}

pub struct LiveState {
    pub goal: Option<crate::protocol::GoalProgress>,
    /// None while unknown or unsupported; an interface must not show that as zero.
    pub rules: Option<crate::protocol::RulesSummary>,
    pub memory: Option<crate::protocol::MemorySummary>,
    rules_supported: bool,
    memory_supported: bool,
    goal_supported: bool,
    goal_negotiating: bool,
    pub child_detail: Option<ChildDetail>,
    pub children: Vec<crate::protocol::child_detail::ChildStatus>,
    child_stream_supported: bool,
    pub plan: Vec<crate::protocol::PlanPhase>,
    pub session_files: Option<crate::protocol::SessionFiles>,
    pub waiver: Option<crate::protocol::Waiver>,
    pub workspace: String,
    pub gate: Gate,
    gate_supported: bool,
    gate_request: Option<String>,
    pub link: Link,
    session_received: bool,
    pub session: Session,
    pub transcript: Vec<Entry>,
    pub composer: Composer,
    turn_seq: u64,
    /// Id of the submitted prompt the sidecar has not yet answered with a `turn.result`.
    pending: Option<String>,
    /// The draft as it was when the last prompt was sent (text, paste buffers, cursor), so a prompt the sidecar refuses outright can be put back whole.
    sent_prompt: Option<SentPrompt>,
    /// The raw cause behind the latest provider notice, shown by `/details`.
    provider_cause: Option<String>,
    /// Ctrl-C or Esc already asked the running turn to stop; another Ctrl-C quits.
    cancel_requested: bool,
    /// When cancel was requested.
    cancel_started: Option<Instant>,
    pub focus: Focus,
    pub overlay: Option<Overlay>,
    /// Transcript rows hidden below the viewport; 0 follows the newest line.
    pub scroll_back: usize,
    /// Quit was requested; the frame says so while the sidecar shuts down.
    pub closing: bool,
    layout: LiveLayout,
    pub commands: Vec<SlashSpec>,
    slash_seq: u64,
    /// Highlighted completion row.
    slash_pick: usize,
    /// Esc hid the completion list; editing the draft shows it again.
    slash_dismissed: bool,
    /// Transcript index of the selected tool call (transcript focus only).
    pub selected: Option<usize>,
    /// The next frame should move the window to show the selection.
    pub follow: bool,
    panel_seq: u64,
    /// Commands a sidecar event asked to send (the live loop drains them after applying events).
    outbox: Vec<Action>,
    /// What the running turn last reported doing.
    pub activity: Option<Activity>,
    /// The provider's stream is silent: (when the sidecar reported it, seconds of silence it reported). The silence
    /// shown is this plus the time since, so it keeps counting between reports.
    pub stall: Option<(Instant, u64)>,
    /// When the current turn started (this client's clock); drives the elapsed time while busy.
    pub turn_started: Option<Instant>,
    steer_seq: u64,
    /// Exact text of steering the sidecar still owes an outcome for, by id, to give back if it is not applied.
    steer_texts: HashMap<String, String>,
    /// The clock frames are drawn at; the live loop advances it before each draw.
    pub now: Instant,
    /// Colours the terminal can show.
    pub depth: Depth,
    /// While scrolled back: the row the window keeps at its top as entries arrive or grow below it, as (entry index,
    /// line index in the entry, row within the line). Counted from the start so an entry that grows (a streaming
    /// answer) does not move it; the frame clamps it if the entry or the line shrank or the width changed.
    pub anchor: Option<(usize, usize, usize)>,
    /// Transcript index of the newest entry the diff review can open.
    pub last_reviewable: Option<usize>,
    /// Output arrived below the window while the operator was scrolled back.
    pub unseen: bool,
    /// When the operator last pressed a character, Enter, Backspace or Delete (typing, or answering an approval): an
    /// approval panel that appears soon after starts with its guard on.
    last_key: Option<Instant>,
    /// Approvals waiting behind an open panel (or another approval), oldest first.
    pending_approvals: std::collections::VecDeque<Approval>,
    /// Enter was pressed while the agent was starting: send the draft once it is ready.
    pub submit_when_ready: bool,
    /// The next assistant text starts a new reply (a new model step began since the last text).
    assistant_break: bool,
    /// Whether this session has been saved/persisted to disk (e.g. after a completed turn or history restore).
    pub session_saved: bool,
    /// The terminal reports Shift+Enter as its own key (kitty keyboard protocol): only then is it advertised.
    pub shift_enter: bool,
    /// Mouse capture is on: the wheel scrolls and a click selects a tool call.
    pub mouse: bool,
    /// The terminal clipboard (OSC 52) may be written; `NEXUS_OSC52=off` clears it.
    pub osc52: bool,
    /// On the stopped-sidecar screen with a draft: Esc was pressed once and the screen asks for it again.
    pub quit_asked: bool,
    /// Text the live loop is to put on the terminal clipboard before the next frame (written once, then cleared).
    clipboard: Option<String>,
    /// Verbose tool trace mode (`Ctrl+O` / `Ctrl+T`): expands stdout/stderr on successful tool calls.
    pub verbose_tools: bool,
}

impl LiveState {
    pub fn new() -> Self {
        LiveState {
            goal: None,
            rules: None,
            memory: None,
            rules_supported: false,
            memory_supported: false,
            goal_supported: false,
            goal_negotiating: false,
            child_detail: None,
            children: Vec::new(),
            child_stream_supported: false,
            plan: Vec::new(),
            session_files: None,
            waiver: None,
            workspace: String::new(),
            gate: Gate::Pending,
            gate_supported: false,
            gate_request: None,
            link: Link::Connecting,
            session_received: false,
            session: Session::default(),
            transcript: Vec::new(),
            composer: Composer::default(),
            turn_seq: 0,
            pending: None,
            sent_prompt: None,
            provider_cause: None,
            cancel_requested: false,
            cancel_started: None,
            focus: Focus::Composer,
            overlay: None,
            scroll_back: 0,
            closing: false,
            layout: LiveLayout::default(),
            commands: Vec::new(),
            slash_seq: 0,
            slash_pick: 0,
            slash_dismissed: false,
            selected: None,
            follow: false,
            panel_seq: 0,
            outbox: Vec::new(),
            activity: None,
            stall: None,
            turn_started: None,
            steer_seq: 0,
            steer_texts: HashMap::new(),
            now: Instant::now(),
            depth: Depth::TrueColor,
            shift_enter: false,
            mouse: false,
            osc52: true,
            quit_asked: false,
            clipboard: None,
            anchor: None,
            last_reviewable: None,
            unseen: false,
            assistant_break: false,
            last_key: None,
            pending_approvals: std::collections::VecDeque::new(),
            submit_when_ready: false,
            session_saved: false,
            verbose_tools: false,
        }
    }

    /// Advances the drawing clock (the live loop calls it before each frame).
    pub fn set_now(&mut self, now: Instant) {
        self.now = now;
    }

    /// The activity indicator animates only while a turn runs on a live link.
    pub fn animating(&self) -> bool {
        self.session.busy && self.link == Link::Ready && !self.closing && !self.connecting()
    }

    /// Puts returned steering back into the draft (at the end, as a paste buffer when it is long or multi-line).
    fn restore_draft(&mut self, text: &str) {
        if text.trim().is_empty() {
            return;
        }
        if !self.composer.is_empty() {
            self.composer.line_end();
            while !self.composer.at_end() {
                self.composer.down();
                self.composer.line_end();
            }
            self.composer.insert("\n");
            // Enter would send everything in the draft as one message: say so, never join messages silently.
            self.transcript.push(Entry::Notice(
                "Another message was added to the draft; Enter sends the whole draft as one message; edit the draft if you want them sent separately.".into(),
            ));
        }
        self.composer.paste(text);
    }

    /// A `/copy` that found no clipboard tool: the text is queued for an OSC 52 write by the live loop, which owns the
    /// terminal. Refused here, with a line saying so, when the switch is off or the text is too large for one request.
    fn request_clipboard(&mut self, text: String) {
        if text.is_empty() {
            // An empty OSC 52 payload clears the clipboard on xterm-family terminals.
        } else if !self.osc52 {
            self.transcript.push(Entry::Notice(
                "The terminal clipboard request was not sent: NEXUS_OSC52=off is set for the TUI."
                    .into(),
            ));
        } else if text.len() > crate::live::OSC52_MAX_BYTES {
            self.transcript.push(Entry::Notice(format!(
                "The terminal clipboard request was not sent: {} bytes is over the {} an OSC 52 request carries.",
                text.len(),
                crate::live::OSC52_MAX_BYTES
            )));
        } else {
            self.clipboard = Some(text);
        }
    }

    /// The text queued for the terminal clipboard, once.
    pub fn take_clipboard(&mut self) -> Option<String> {
        self.clipboard.take()
    }

    /// Commands queued while applying sidecar events.
    pub fn take_outbox(&mut self) -> Vec<Action> {
        std::mem::take(&mut self.outbox)
    }

    fn next_id(&mut self, prefix: char) -> String {
        self.panel_seq += 1;
        format!("{prefix}{}", self.panel_seq)
    }

    /// Opens the model picker and asks the sidecar for the catalog.
    fn open_models(&mut self, connect: bool, only: Option<String>) -> Option<Action> {
        if self.link != Link::Ready {
            return None;
        }
        let id = self.next_id('m');
        let mut picker = Picker::new(id.clone());
        picker.connect_on_load = connect;
        picker.only = only;
        self.overlay = Some(Overlay::Models(picker));
        Some(Action::Send(Command::ModelsList { id }))
    }

    fn on_models_key(&mut self, key: KeyEvent) -> Option<Action> {
        let local_setup_id = match &self.overlay {
            Some(Overlay::Models(picker)) => picker.local_endpoint_setup_id.clone(),
            _ => None,
        };
        // A list still being fetched is cancelled with the picker.
        let listing = match &self.overlay {
            Some(Overlay::Models(picker)) if matches!(picker.catalog, Fetch::Waiting) => {
                Some(picker.request.clone())
            }
            _ => None,
        };
        let Some(Overlay::Models(picker)) = &mut self.overlay else {
            return None;
        };
        let providers = match &picker.catalog {
            Fetch::Ready(catalog) => catalog.providers.clone(),
            _ => Vec::new(),
        };
        match picker.on_key(key)? {
            PickerIntent::Close => {
                self.overlay = None;
                local_setup_id
                    .map(|id| Action::Send(Command::ProviderLocalCancel { id }))
                    .or_else(|| listing.map(|id| Action::Send(Command::ProviderCancel { id })))
            }
            PickerIntent::Select { provider, model } => {
                self.overlay = None;
                let id = local_setup_id.unwrap_or_else(|| self.next_id('x'));
                self.transcript
                    .push(Entry::Command(format!("/model {provider} {model}")));
                Some(Action::Send(Command::ModelSelect {
                    id,
                    provider,
                    model,
                }))
            }
            PickerIntent::Connect(at) => {
                if let Some(id) = local_setup_id {
                    self.outbox
                        .push(Action::Send(Command::ProviderLocalCancel { id }));
                }
                let (flow, intent) = Connect::new(providers, at.as_deref());
                self.overlay = Some(Overlay::Connect(flow));
                intent.and_then(|intent| self.connect_intent(intent))
            }
        }
    }

    fn connect_intent(&mut self, intent: ConnectIntent) -> Option<Action> {
        match intent {
            ConnectIntent::Back => self.open_models(false, None),
            ConnectIntent::Connect {
                provider,
                method,
                key,
            } => {
                let id = self.next_id('c');
                if let Some(Overlay::Connect(flow)) = &mut self.overlay {
                    flow.step = Step::Waiting {
                        request: id.clone(),
                        provider: provider.clone(),
                        method: method.clone(),
                        auth: None,
                    };
                }
                Some(Action::Send(Command::ProviderConnect {
                    id,
                    provider,
                    method,
                    key: key.map(Secret),
                    endpoint: None,
                }))
            }
            ConnectIntent::LocalEndpoint { endpoint, key } => {
                let id = self.next_id('c');
                if let Some(Overlay::Connect(flow)) = &mut self.overlay {
                    flow.step = Step::Waiting {
                        request: id.clone(),
                        provider: "appliance".into(),
                        method: "local-endpoint".into(),
                        auth: None,
                    };
                }
                Some(Action::Send(Command::ProviderConnect {
                    id,
                    provider: "appliance".into(),
                    method: "local-endpoint".into(),
                    key,
                    endpoint: Some(endpoint),
                }))
            }
            ConnectIntent::Cancel { request } => {
                Some(Action::Send(Command::ProviderCancel { id: request }))
            }
            ConnectIntent::Disconnect { provider } => {
                let id = self.next_id('c');
                Some(Action::Send(Command::ProviderDisconnect { id, provider }))
            }
        }
    }

    fn on_connect_key(&mut self, key: KeyEvent) -> Option<Action> {
        let Some(Overlay::Connect(flow)) = &mut self.overlay else {
            return None;
        };
        let intent = flow.on_key(key)?;
        self.connect_intent(intent)
    }

    fn on_catalog(&mut self, id: String, catalog: Catalog) {
        match &mut self.overlay {
            Some(Overlay::Models(picker)) if picker.request == id => {
                let providers = catalog.providers.clone();
                picker.catalog = Fetch::Ready(catalog);
                picker.focus_current();
                if picker.connect_on_load {
                    let (flow, intent) = Connect::new(providers, None);
                    self.overlay = Some(Overlay::Connect(flow));
                    if let Some(action) = intent.and_then(|intent| self.connect_intent(intent)) {
                        self.outbox.push(action);
                    }
                }
            }
            Some(Overlay::Connect(flow)) if flow.refresh.as_deref() == Some(id.as_str()) => {
                flow.providers = catalog.providers;
                flow.refresh = None;
            }
            _ => {}
        }
    }

    fn on_provider_result(&mut self, id: String, provider: String, success: bool, message: String) {
        if let Some(Overlay::Connect(flow)) = &mut self.overlay {
            let waiting = matches!(&flow.step, Step::Waiting { request, .. } if *request == id);
            let local_setup = matches!(&flow.step, Step::Waiting { request, method, .. } if *request == id && method == "local-endpoint");
            if waiting {
                if flow.on_result(&id, success, message.clone()) {
                    self.transcript.push(Entry::Info(message));
                    // Connected: show that provider's models.
                    if let Some(action) = self.open_models(false, Some(provider)) {
                        self.outbox.push(action);
                        if local_setup
                            && success
                            && let Some(Overlay::Models(picker)) = &mut self.overlay
                        {
                            picker.local_endpoint_setup_id = Some(id.clone());
                        }
                    }
                }
                return;
            }
            // A disconnect (or a late answer): report it and refresh the provider list.
            flow.notice = Some((success, message));
            let refresh = self.next_id('m');
            if let Some(Overlay::Connect(flow)) = &mut self.overlay {
                flow.refresh = Some(refresh.clone());
            }
            self.outbox
                .push(Action::Send(Command::ModelsList { id: refresh }));
            return;
        }
        self.transcript.push(Entry::Output {
            success,
            text: message,
            diff: false,
            truncated: false,
        });
    }

    pub fn cancel_requested(&self) -> bool {
        self.cancel_requested
    }

    pub fn cancel_started(&self) -> Option<Instant> {
        self.cancel_started
    }

    pub fn running_tool(&self) -> Option<&str> {
        for entry in self.transcript.iter().rev() {
            if let Entry::Tool {
                tool,
                status: ToolStatus::Running,
                ..
            } = entry
            {
                return Some(tool.as_str());
            }
        }
        if let Some(activity) = &self.activity
            && let Some(tool) = &activity.tool
        {
            return Some(tool.as_str());
        }
        None
    }

    /// No session yet: the link is starting, or `hello` arrived but the first `session.state` has not.
    pub fn connecting(&self) -> bool {
        match self.link {
            Link::Connecting => true,
            Link::Ready => !self.session_received,
            Link::Crashed { .. } => false,
        }
    }

    pub fn refresh_gate(&mut self) -> Option<Action> {
        self.waiver = None;
        self.gate = Gate::Pending;
        if !self.gate_supported
            || self.session.busy
            || self.link != Link::Ready
            || self.workspace.is_empty()
            || self.gate_request.is_some()
        {
            return None;
        }
        let id = self.next_id('g');
        self.gate_request = Some(id.clone());
        Some(Action::Send(Command::GateStatus {
            id,
            cwd: self.workspace.clone(),
        }))
    }

    pub fn apply(&mut self, event: Event) {
        // Only locally outstanding steering can change the transcript or draft.
        // Terminal acknowledgements remove this ID, so replays need no tombstones.
        if let Event::SteerAck { id, .. } = &event
            && !self.steer_texts.contains_key(id)
            && self
                .child_detail
                .as_ref()
                .and_then(|d| d.pending_steer.as_ref())
                .is_none_or(|(pending, _)| pending != id)
        {
            return;
        }
        if matches!(
            event,
            Event::ToolStart { .. } | Event::FileDiff { .. } | Event::SessionResumed { .. }
        ) {
            self.session_files = None;
        }
        // Invalidate before dispatch. A new idle session snapshot establishes a fresh request generation.
        if matches!(
            event,
            Event::SessionState { .. }
                | Event::SessionResumed { .. }
                | Event::ToolStart { .. }
                | Event::FileDiff { .. }
                | Event::TurnResult { .. }
                | Event::History { .. }
        ) {
            self.waiver = None;
            self.gate = Gate::Pending;
            self.gate_request = None;
        }
        let content = matches!(
            event,
            Event::AssistantDelta { .. }
                | Event::ToolStart { .. }
                | Event::ToolEnd { .. }
                | Event::FileDiff { .. }
                | Event::TurnResult { .. }
                | Event::Notice { .. }
                | Event::SlashResult { .. }
                | Event::SteerAck { .. }
                | Event::History { .. }
        );
        self.guard_queued_draft(|state| state.apply_event(event));
        self.promote_pending_approval();
        self.release_hidden_child();
        if self.submit_when_ready && self.link == Link::Ready && !self.connecting() {
            self.submit_when_ready = false;
            if let Some(action) = self.submit() {
                self.outbox.push(action);
            }
        }
        if content && self.scroll_back > 0 {
            self.unseen = true;
        }
    }

    /// The refused prompt stays in the transcript where it was typed, marked as not sent (it is back in the composer):
    /// the entries are replaced in place, so no index (scroll anchor, selection, review target) moves.
    fn mark_unsent(&mut self, sent: &SentPrompt) {
        if let Some(Entry::User(text)) = self.transcript.get(sent.entry) {
            let text = text.clone();
            self.transcript[sent.entry] = Entry::Unsent(text);
            if sent.pasted && matches!(self.transcript.get(sent.entry + 1), Some(Entry::Pasted(_)))
            {
                self.transcript[sent.entry + 1] = Entry::Unsent(String::new());
            }
        }
    }

    fn apply_event(&mut self, event: Event) {
        if let Event::SteerAck { id, status, .. } = &event
            && let Some(detail) = &mut self.child_detail
            && detail
                .pending_steer
                .as_ref()
                .is_some_and(|(pending, _)| pending == id)
        {
            if status == "rejected" || status == "cancelled" {
                detail.steer_input = detail.pending_steer.take().map(|(_, text)| text);
            } else {
                detail.pending_steer = None;
                detail.steer_input = None;
            }
            return;
        }
        // Guidance the sidecar refused with an error goes back into the input, as a rejected acknowledgement does.
        if let Event::Error { id: Some(id), .. } = &event
            && let Some(detail) = &mut self.child_detail
            && detail
                .pending_steer
                .as_ref()
                .is_some_and(|(pending, _)| pending == id)
        {
            detail.steer_input = detail.pending_steer.take().map(|(_, text)| text);
        }
        // The turn started: the prompt was accepted, so the copy of the draft (paste buffers included) is dropped.
        // No turn id is compared on purpose: `activity` carries none, and a submit is only possible when no turn is
        // pending (the previous `turn.result` cleared it), so the sidecar has nothing else to report until it has
        // accepted or refused this prompt; a stray event could only come from a sidecar that is not the one we sent to.
        if matches!(
            event,
            Event::Activity { .. }
                | Event::AssistantDelta { .. }
                | Event::ToolStart { .. }
                | Event::TurnResult { .. }
        ) {
            self.sent_prompt = None;
        }
        // Provider output or a tool starting means the stream is not silent any more.
        if matches!(
            event,
            Event::AssistantDelta { .. } | Event::ToolStart { .. }
        ) {
            self.stall = None;
        }
        if matches!(self.link, Link::Crashed { .. }) {
            return;
        }
        match event {
            // Compatible by range overlap when the sidecar announces a range, by exact version when it is older.
            // Negotiate the optional snapshots only with peers that advertise one of them.
            Event::Hello {
                protocol,
                commands,
                protocol_min,
                protocol_max,
                capabilities,
                ..
            } => match hello_mismatch(protocol, protocol_min, protocol_max) {
                None => {
                    self.goal_supported = false;
                    self.rules_supported = false;
                    self.memory_supported = false;
                    // A new sidecar numbers its snapshots from the start.
                    self.rules = None;
                    self.memory = None;
                    self.goal_negotiating = capabilities.iter().any(|c| {
                        matches!(c.as_str(), "goal.progress" | "rules.summary" | "memory_v1")
                    });
                    if self.goal_negotiating {
                        self.outbox.push(Action::Send(Command::Initialize {
                            id: "tui-goal-initialize".into(),
                            client: crate::protocol::ClientInfo {
                                name: "nexus-tui".into(),
                                version: env!("CARGO_PKG_VERSION").into(),
                            },
                            protocol_min: crate::protocol::PROTOCOL_MIN,
                            protocol_max: crate::protocol::PROTOCOL_MAX,
                            experimental: false,
                        }));
                    }
                    self.child_stream_supported =
                        capabilities.iter().any(|c| c == "child.subscribe");
                    self.commands = commands;
                    self.link = Link::Ready;
                }
                Some(reason) => self.fail(reason, None, Vec::new()),
            },
            Event::Initialized {
                id,
                protocol,
                capabilities,
                ..
            } => {
                if self.goal_negotiating && id == "tui-goal-initialize" {
                    self.goal_negotiating = false;
                    let offers = |name: &str| {
                        protocol == crate::protocol::PROTOCOL_VERSION
                            && capabilities.iter().any(|c| c == name)
                    };
                    self.goal_supported = offers("goal.progress");
                    self.rules_supported = offers("rules.summary");
                    self.memory_supported = offers("memory_v1");
                }
            }
            Event::ChildDetail { event } => {
                if let Some(detail) = &mut self.child_detail
                    && detail.event(event)
                {
                    self.outbox.push(Action::Send(Command::ChildSubscribe {
                        key: detail.key.clone(),
                    }));
                }
            }
            Event::AttachmentStored { .. } => {}
            Event::ChildSnapshot { snapshot } => {
                if let Some(detail) = &mut self.child_detail {
                    detail.snapshot(snapshot);
                }
            }
            Event::ChildStatus {
                key,
                child_id,
                profile,
                status,
            } => {
                let child = crate::protocol::child_detail::ChildStatus {
                    key: *key,
                    child_id,
                    profile,
                    status,
                };
                if child.valid(self.session.session_id.as_deref()) {
                    if let Some(detail) = &mut self.child_detail
                        && detail.key == child.key
                    {
                        detail.child_id = child.child_id.clone();
                    }
                    if let Some(old) = self.children.iter_mut().find(|c| c.key == child.key) {
                        *old = child;
                    } else {
                        if self.children.len() >= 64 {
                            self.children.remove(0);
                        }
                        self.children.push(child);
                    }
                }
            }
            Event::Error { id: Some(id), .. }
                if self
                    .child_detail
                    .as_ref()
                    .is_some_and(|d| id == format!("child:{}", d.key.child)) =>
            {
                self.child_detail = None;
                if let Some(Overlay::Detail(panel)) = &self.overlay {
                    self.outbox.push(Action::Send(Command::ToolDetail {
                        id: panel.request.clone(),
                        evidence: panel.evidence.clone(),
                    }));
                }
            }
            // Only an experimental protocol client requests resume; the TUI never sends it.
            Event::SessionResumed { .. } => {}
            Event::GateStatusResult { id, status, waiver } => {
                if self.gate_request.as_ref() == Some(&id) {
                    self.gate_request = None;
                    // A registry waiver records a past merge decision, never permission for this tree.
                    self.waiver = waiver.filter(|w| {
                        status["schema_version"] == 1
                            && Some(&w.branch) == self.session.branch.as_ref()
                            && status["branch"] == w.branch
                            && status["head"] == w.head
                            && matches!(w.head.len(), 40 | 64)
                            && w.head.bytes().all(|b| b.is_ascii_hexdigit())
                            && !w.reason.trim().is_empty()
                            && !w.recorded_at.is_empty()
                    });
                    self.gate = Gate::checked(status, self.session.branch.as_deref());
                }
            }
            Event::Error { id: Some(id), .. } if self.gate_request.as_ref() == Some(&id) => {
                self.gate_request = None;
                self.gate = Gate::Unavailable;
            }
            // Flight-recorder chain verification is separate from the worktree gate.
            Event::ReceiptVerifyResult { .. } => {}
            Event::SessionState {
                workspace,
                gate_status,
                goal,
                rules,
                memory,
                settled_turns,
                session_files,
                plan,
                workspace_name,
                model,
                mode,
                git,
                busy,
                session,
                posture,
                read_only,
                context_tokens,
                context_limit,
                endpoint_kind,
                role_routes,
            } => {
                self.session.settled_turns = settled_turns;
                if self.session.session_id != session {
                    self.goal = None;
                    self.rules = None;
                    self.memory = None;
                    self.children.clear();
                }
                if self.rules_supported {
                    match rules {
                        Some(next)
                            if next.valid_for(session.as_deref())
                                && self
                                    .rules
                                    .as_ref()
                                    .is_none_or(|old| next.sequence > old.sequence) =>
                        {
                            self.rules = Some(*next);
                        }
                        None => self.rules = None,
                        _ => {}
                    }
                }
                if self.memory_supported {
                    match memory {
                        Some(next)
                            if next.valid_for(session.as_deref())
                                && self
                                    .memory
                                    .as_ref()
                                    .is_none_or(|old| next.revision > old.revision) =>
                        {
                            self.memory = Some(*next);
                        }
                        None => self.memory = None,
                        _ => {}
                    }
                }
                if self.goal_supported {
                    match goal {
                        Some(next) if next.valid_for(session.as_deref()) => {
                            let newer = self.goal.as_ref().is_none_or(|old| {
                                next.generation > old.generation
                                    || (next.generation == old.generation
                                        && next.sequence > old.sequence)
                            });
                            if newer {
                                if self.goal.as_ref().is_none_or(|old| old.goal != next.goal) {
                                    self.transcript.push(Entry::Info(format!(
                                        "Goal {} · Ctrl+B opens progress in the inspector.",
                                        next.status
                                    )));
                                }
                                self.goal = Some(*next);
                            }
                        }
                        None => self.goal = None,
                        _ => {}
                    }
                }
                if self.session.session_id != session
                    && let Some(child) = self.child_detail.take()
                {
                    self.outbox
                        .push(Action::Send(Command::ChildUnsubscribe { key: child.key }));
                    if matches!(self.overlay, Some(Overlay::Detail(_))) {
                        self.overlay = None;
                    }
                }
                self.session_received = true;
                self.workspace = workspace;
                self.plan = plan;
                self.session_files = session_files.filter(|f| !busy && f.total >= f.files.len());
                self.gate_supported = gate_status;
                self.session = Session {
                    settled_turns,
                    session_id: session,
                    workspace_name,
                    model,
                    mode,
                    branch: git.as_ref().map(|git| git.branch.clone()),
                    dirty: git.map_or(0, |git| git.dirty),
                    busy,
                    posture: posture.map(|posture| *posture),
                    read_only,
                    context_tokens,
                    context_limit,
                    endpoint_kind,
                    role_routes,
                };
                self.cancel_requested &= busy;
                if !self.cancel_requested {
                    self.cancel_started = None;
                }
                self.link = Link::Ready;
                if busy && self.turn_started.is_none() {
                    self.turn_started = Some(Instant::now());
                }
                if let Some(action) = self.refresh_gate() {
                    self.outbox.push(action);
                }
                if !busy {
                    self.turn_started = None;
                    self.activity = None;
                    self.stall = None;
                }
            }
            Event::StreamStall {
                stalled,
                silent_secs,
            } => {
                self.stall = stalled.then(|| (Instant::now(), silent_secs));
            }
            Event::Activity {
                profile,
                phase,
                step,
                segment,
                tool,
                subject,
                max_steps,
                max_minutes,
            } => {
                self.stall = None;
                if self
                    .activity
                    .as_ref()
                    .is_none_or(|previous| previous.step != step)
                {
                    self.assistant_break = true;
                }
                let text_streaming = self.activity.as_ref().is_some_and(|previous| {
                    previous.phase == phase && previous.step == step && previous.text_streaming
                });
                self.activity = Some(Activity {
                    phase,
                    step,
                    segment,
                    tool,
                    subject: profile.or(subject),
                    max_steps,
                    max_minutes,
                    text_streaming,
                });
            }
            Event::FileDiff {
                call_id,
                evidence,
                path,
                kind,
                added,
                removed,
                preview,
                truncated,
                total_lines,
                diff_lines,
                hunks,
                full_path,
                note,
            } => {
                let card = Box::new(DiffCard {
                    evidence,
                    path: diff_view::safe_text(&path),
                    kind,
                    added,
                    removed,
                    preview: diff_view::parse(&preview),
                    truncated,
                    total_lines,
                    diff_lines,
                    hunks,
                    note,
                    full_path,
                });
                self.attach_diff(call_id, card);
                if let Some(Overlay::Review(review)) = &mut self.overlay
                    && let Some(session) = &mut review.session
                {
                    session.stale = true;
                }
            }
            Event::SteerAck {
                id,
                status,
                message,
                ..
            } => {
                let state = SteerState::from_ack(&status);
                if let Some(Entry::Steer {
                    state: slot,
                    message: note,
                    ..
                }) = self
                    .transcript
                    .iter_mut()
                    .rev()
                    .find(|entry| matches!(entry, Entry::Steer { id: sent, .. } if *sent == id))
                {
                    // A resend can produce queued -> duplicate -> applied.
                    // The duplicate concerns the resend, not the pending original.
                    if state == SteerState::Duplicate && *slot != SteerState::Sending {
                        return;
                    }
                    *slot = state;
                    *note = message;
                }
                if !state.open()
                    && let Some(original) = self.steer_texts.remove(&id)
                    && matches!(state, SteerState::Cancelled | SteerState::Rejected)
                {
                    // The wire echo is sanitized and may have been truncated.
                    self.restore_draft(&original);
                }
            }
            // One entry per model reply: text after a new step (a tool call, a continuation) starts a new one.
            Event::AssistantDelta { turn_id, text } => {
                if let Some(activity) = self.activity.as_mut().filter(|_| !text.is_empty()) {
                    activity.text_streaming = true;
                }
                match self.transcript.last_mut() {
                    Some(Entry::Assistant {
                        turn_id: last,
                        text: body,
                    }) if *last == turn_id && !self.assistant_break => body.push_str(&text),
                    _ => {
                        self.assistant_break = false;
                        self.transcript.push(Entry::Assistant { turn_id, text });
                    }
                }
            }
            Event::ToolStart {
                profile,
                display_title,
                call_id,
                tool,
                subject,
                child_id: _,
                evidence,
            } => {
                if !HIDDEN_TOOLS.contains(&tool.as_str()) {
                    let sig = tool_signature(&tool, &subject);
                    let subject = if tool == "spawn_subagent" {
                        profile.unwrap_or(subject)
                    } else if tool == "run_command" {
                        display_title.unwrap_or_else(|| "Run shell command".into())
                    } else {
                        subject
                    };
                    let collapsed = if tool != "spawn_subagent"
                        && (tool != "read_file" || read_subject_has_range(&subject))
                        && let Some(Entry::Tool {
                            call_id: prev_id,
                            tool: prev_tool,
                            subject: prev_subject,
                            status: prev_status,
                            evidence: prev_evidence,
                            diff: None,
                            run,
                            ..
                        }) = self.transcript.last_mut()
                        && *prev_status == ToolStatus::Succeeded
                        && (run.canonical_sig.as_ref().is_some_and(|prev| prev == &sig)
                            || (run.canonical_sig.is_none()
                                && tool_signature(prev_tool, prev_subject) == sig))
                    {
                        *prev_id = call_id.clone();
                        *prev_evidence = evidence.clone();
                        *prev_status = ToolStatus::Running;
                        if run.repeat_count <= 1 {
                            run.total_duration_ms = run.duration_ms.unwrap_or(0);
                        }
                        run.repeat_count = run.repeat_count.max(1).saturating_add(1);
                        run.output = None;
                        run.last_lines = None;
                        run.started = Some(self.now.max(Instant::now()));
                        true
                    } else {
                        false
                    };
                    if !collapsed {
                        self.transcript.push(Entry::Tool {
                            call_id,
                            tool,
                            subject,
                            status: ToolStatus::Running,
                            summary: String::new(),
                            evidence,
                            diff: None,
                            run: Box::new(ToolRun {
                                started: Some(self.now.max(Instant::now())),
                                repeat_count: 1,
                                canonical_sig: Some(sig),
                                ..ToolRun::default()
                            }),
                        });
                    }
                }
            }
            Event::ToolEnd {
                profile,
                outcome,
                effects_unknown,
                evidence,
                detail_capped,
                call_id,
                tool,
                success,
                summary,
                lines,
                preview,
                exit_code,
                duration_ms,
                timed_out,
                denied,
            } => {
                if let (Some(child), Some(Overlay::Detail(panel))) =
                    (&self.child_detail, &self.overlay)
                    && child.key.child == evidence
                    && panel.evidence == evidence
                {
                    self.outbox.push(Action::Send(Command::ToolDetail {
                        id: panel.request.clone(),
                        evidence: evidence.clone(),
                    }));
                }
                if tool == "spawn_subagent"
                    && matches!(outcome.as_deref(), Some("invalid" | "not_started"))
                    && !evidence.is_empty()
                    && !self.transcript.iter().any(
                        |e| matches!(e, Entry::Tool {evidence: handle,..} if *handle == evidence),
                    )
                {
                    self.transcript.push(Entry::Tool {
                        call_id: call_id.clone(),
                        tool: tool.clone(),
                        subject: profile.clone().unwrap_or_default(),
                        status: ToolStatus::Running,
                        summary: String::new(),
                        evidence: evidence.clone(),
                        diff: None,
                        run: Box::default(),
                    });
                }
                let open = self.transcript.iter_mut().rev().find(|entry| {
                    matches!(entry, Entry::Tool { call_id: id, tool: name, evidence: handle, status: ToolStatus::Running, .. }
                        if *id == call_id && *name == tool && (evidence.is_empty() || handle.is_empty() || *handle == evidence))
                });
                if let Some(Entry::Tool {
                    status,
                    summary: slot,
                    subject,
                    diff,
                    run,
                    ..
                }) = open
                {
                    if tool == "spawn_subagent" {
                        if let Some(profile) = profile {
                            *subject = profile;
                        }
                        run.outcome = outcome;
                        run.effects_unknown = effects_unknown;
                    }
                    *status = if success {
                        ToolStatus::Succeeded
                    } else {
                        ToolStatus::Failed
                    };
                    if denied {
                        // The operator's own decision, in a sentence. The call never ran, so the time it waited for the
                        // decision is not a run time: none is shown.
                        *status = ToolStatus::Failed;
                        *slot = DENIED_BY_YOU.to_string();
                        run.duration_ms = None;
                    } else {
                        *slot = summary;
                        if run.repeat_count > 1 {
                            if let Some(ms) = duration_ms {
                                run.total_duration_ms = run.total_duration_ms.saturating_add(ms);
                                run.duration_ms = Some(
                                    run.total_duration_ms / u64::from(run.repeat_count.max(1)),
                                );
                            }
                        } else {
                            run.duration_ms = duration_ms;
                            run.total_duration_ms = duration_ms.unwrap_or(0);
                        }
                    }
                    run.last_lines = Some(lines);
                    if let Some(preview) = preview {
                        run.output = Some(ToolOutput {
                            detail_capped,
                            preview,
                            lines,
                            exit_code,
                            timed_out,
                        });
                    } else {
                        run.output = None;
                    }
                    // A failed call never shows a change as if it had succeeded.
                    if !success {
                        *diff = None;
                    }
                }
                if tool == "read_file" && success && !denied && self.transcript.len() >= 2 {
                    let last_idx = self.transcript.len() - 1;
                    let should_merge =
                        match (&self.transcript[last_idx - 1], &self.transcript[last_idx]) {
                            (
                                Entry::Tool {
                                    tool: prev_tool,
                                    subject: prev_subject,
                                    status: ToolStatus::Succeeded,
                                    summary: prev_summary,
                                    diff: None,
                                    run: prev_run,
                                    ..
                                },
                                Entry::Tool {
                                    call_id: cur_id,
                                    tool: cur_tool,
                                    subject: cur_subject,
                                    status: ToolStatus::Succeeded,
                                    summary: cur_summary,
                                    diff: None,
                                    run: cur_run,
                                    ..
                                },
                            ) => {
                                cur_id == &call_id
                                    && prev_tool == "read_file"
                                    && cur_tool == "read_file"
                                    && cur_run.repeat_count <= 1
                                    && tool_signature(prev_tool, prev_subject)
                                        == tool_signature(cur_tool, cur_subject)
                                    && prev_summary == cur_summary
                                    && prev_run.last_lines == cur_run.last_lines
                            }
                            _ => false,
                        };
                    if should_merge
                        && let Some(Entry::Tool {
                            call_id: cur_id,
                            evidence: cur_evidence,
                            run: cur_run,
                            ..
                        }) = self.transcript.pop()
                        && let Some(Entry::Tool {
                            call_id: prev_id,
                            evidence: prev_evidence,
                            run: prev_run,
                            ..
                        }) = self.transcript.last_mut()
                    {
                        *prev_id = cur_id;
                        *prev_evidence = cur_evidence;
                        if prev_run.repeat_count <= 1 {
                            prev_run.total_duration_ms = prev_run.duration_ms.unwrap_or(0);
                        }
                        prev_run.repeat_count = prev_run.repeat_count.max(1).saturating_add(1);
                        if let Some(ms) = cur_run.duration_ms {
                            prev_run.total_duration_ms =
                                prev_run.total_duration_ms.saturating_add(ms);
                            prev_run.duration_ms = Some(
                                prev_run.total_duration_ms
                                    / u64::from(prev_run.repeat_count.max(1)),
                            );
                        }
                        prev_run.output = cur_run.output;
                        prev_run.last_lines = cur_run.last_lines;
                    }
                }
            }
            Event::ApprovalRequest {
                id,
                tool,
                subject,
                review,
            } => {
                let lines = review_lines(review.as_ref().unwrap_or(&Review::Unknown));
                let text: String = lines
                    .iter()
                    .map(|line| line.text.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                // The diff view draws only what the parser took in; a patch whose hunk counts do not match its rows (the
                // applier ignores the counts) or that names several files is drawn as plain rows instead, so nothing the
                // review lists is left off the panel.
                let hunk_rows = lines
                    .iter()
                    .skip_while(|line| !line.text.starts_with("@@"))
                    .filter(|line| {
                        !line.text.starts_with("@@")
                            && !line.text.starts_with("… preview truncated")
                    })
                    .count();
                let mut patch = Some(diff_view::parse(&text)).filter(|patch| {
                    patch.files.len() == 1
                        && patch.files.iter().any(|file| !file.hunks.is_empty())
                        && patch.line_count() == hunk_rows
                });
                // The review says whether the file is new; its diff headers do not (no /dev/null side).
                if let (Some(patch), Some(Review::Change { created: true, .. })) =
                    (patch.as_mut(), review.as_ref())
                    && let Some(file) = patch.files.first_mut()
                {
                    file.status = diff_view::Status::Added;
                }
                let approval = Approval {
                    id,
                    tool,
                    subject,
                    lines,
                    patch,
                    focus: Verdict::Approved,
                    scroll: 0,
                    shown: false,
                    // Set when the panel is first drawn.
                    guard_until: None,
                    confirming: false,
                    confirm_asked_at: None,
                    read_all: false,
                    seen_through: 0,
                    seen_width: 0,
                    last_text: None,
                    notice: None,
                };
                // Another panel is open: the approval waits behind it (a key meant for that panel must never answer
                // it), and opens as soon as that panel closes.
                // An approval already open is never replaced by a later one: that one waits too.
                match &self.overlay {
                    None => self.overlay = Some(Overlay::Approval(approval)),
                    Some(_) => self.pending_approvals.push_back(approval),
                }
            }
            Event::CheckpointChoiceRequest { id, message } => {
                self.overlay = Some(Overlay::CheckpointChoice {
                    id,
                    message,
                    selected: None,
                });
            }
            Event::TurnResult {
                heading,
                line,
                turn,
                model_summary,
                saved,
                ..
            } => {
                self.pending = None;
                self.cancel_requested = false;
                self.cancel_started = None;
                self.activity = None;
                self.children.clear();
                // A turn whose record the sidecar could not write must not advertise a session to resume.
                self.session_saved |= saved;
                self.interrupt_running_tools();
                self.close_approval();
                let (summary, notes) =
                    model_summary.map_or((None, None), |model| (Some(model.summary), model.notes));
                self.transcript.push(Entry::Banner {
                    heading,
                    line,
                    outcome: Box::new(outcome_for(&turn)),
                    tone: tone_for(&turn),
                    failure: turn["inferenceFailure"]["message"]
                        .as_str()
                        .map(str::to_string),
                    summary,
                    notes,
                });
            }
            Event::Error {
                id: Some(id),
                code,
                message,
            } if self.issued_panel(&id) => {
                let waiting = self.waiting_panel() == Some(id.as_str());
                let message = format!("{code}: {message}");
                match &mut self.overlay {
                    // A connect or model-select answer with no panel waiting for it still reaches the operator.
                    _ if !waiting && id.starts_with(['c', 'x']) => {
                        self.transcript.push(Entry::Notice(message))
                    }
                    Some(Overlay::Review(review))
                        if review
                            .session
                            .as_ref()
                            .and_then(|s| s.action_request.as_ref())
                            .is_some_and(|(req_id, _)| req_id == &id) =>
                    {
                        if let Some(session) = &mut review.session {
                            session.action_request = None;
                            session.banner = Some((Tone::Bad, message));
                        }
                    }
                    _ if !waiting => {}
                    Some(Overlay::Detail(detail)) => detail.record = Loaded::Failed(message),
                    Some(Overlay::Review(review)) => review.content = Loaded::Failed(message),
                    Some(Overlay::Receipt(panel)) => panel.sections = Loaded::Failed(message),
                    Some(Overlay::Models(picker)) => picker.catalog = Fetch::Failed(message),
                    Some(Overlay::Connect(flow)) => {
                        flow.on_result(&id, false, message);
                    }
                    _ => {}
                }
            }
            Event::Error { id, code, message } => {
                // BUSY means the sidecar is still running a turn, so the composer stays locked.
                if id.is_some() && id == self.pending && code != "BUSY" {
                    if code != "NO_PROVIDER" {
                        self.sent_prompt = None;
                    }
                    self.pending = None;
                    self.session.busy = false;
                    self.cancel_requested = false;
                    self.cancel_started = None;
                }
                if code == "NO_PROVIDER" {
                    // The sidecar refused a prompt that could only fail: the message says why, and the draft is not lost.
                    if let Some(sent) = self
                        .sent_prompt
                        .take_if(|sent| id.as_ref() == Some(&sent.id))
                    {
                        self.mark_unsent(&sent);
                        if self.composer.is_empty() {
                            self.composer.restore_draft(&sent.draft);
                        }
                    }
                    self.transcript.push(Entry::Notice(message));
                } else {
                    self.transcript
                        .push(Entry::Notice(format!("{code}: {message}")));
                }
            }
            Event::SlashResult {
                id,
                command,
                success,
                output,
                format,
                composer,
                clipboard,
                prompt,
            } => {
                if command == "diff" && self.handle_review_slash_result(&id, success, &output) {
                    return;
                }
                if let Some(text) = clipboard {
                    self.request_clipboard(text);
                }
                if command == "clear" && success {
                    self.sent_prompt = None;
                    self.transcript.clear();
                    self.scroll_back = 0;
                    self.selected = None;
                    self.anchor = None;
                    self.last_reviewable = None;
                }
                // A resume reads like the resume notice at startup (one style for the same event).
                if command == "resume" && success {
                    self.transcript.push(Entry::Info(output));
                    self.session_saved = true;
                } else if !output.is_empty() || !success {
                    let truncated = format.as_deref() == Some("diff_truncated");
                    let diff = truncated || format.as_deref() == Some("diff");
                    self.transcript.push(Entry::Output {
                        success,
                        text: output,
                        diff,
                        truncated,
                    });
                    if diff && success {
                        self.last_reviewable = Some(self.transcript.len() - 1);
                    }
                }
                if let Some(text) = composer {
                    self.composer.insert(&text);
                }
                match prompt {
                    // The command started a turn under its id; `turn.result` releases the composer.
                    Some(prompt) => self.transcript.push(Entry::User(prompt)),
                    None if self.pending.as_deref() == Some(id.as_str()) => self.pending = None,
                    None => {}
                }
            }
            Event::Notice { text, key, detail } => {
                if let Some(detail) = detail {
                    self.provider_cause = Some(detail);
                }
                match key {
                    Some(key) => self.put_status(key, text),
                    None => self.transcript.push(Entry::Info(text)),
                }
            }
            Event::History {
                session,
                total,
                messages,
            } => {
                if total > 0 || !messages.is_empty() {
                    self.session_saved = true;
                }
                let shown = messages
                    .iter()
                    .filter(|m| m.role != "tool" && m.role != "outcome")
                    .count();
                self.transcript.push(Entry::Info(if shown as u64 == total {
                    format!("Earlier conversation of session {session} ({total} messages)")
                } else {
                    format!("Earlier conversation of session {session} (the last {shown} of {total} messages)")
                }));
                for message in messages {
                    match (message.role.as_str(), message.turn) {
                        ("tool", _) => self.transcript.push(Entry::EarlierTool {
                            denied: message.status.as_deref() == Some("denied"),
                            subject: if message.tool.as_deref() == Some("run_command") {
                                message
                                    .display_title
                                    .unwrap_or_else(|| "Run shell command".into())
                            } else {
                                message.text
                            },
                            tool: message.tool.unwrap_or_default(),
                        }),
                        // The last turn's outcome, as it was reported when the turn ended.
                        ("outcome", Some(turn)) => self.transcript.push(Entry::Banner {
                            heading: message.heading.unwrap_or_default(),
                            line: message.text,
                            outcome: Box::new(outcome_for(&turn)),
                            tone: tone_for(&turn),
                            failure: turn["inferenceFailure"]["message"]
                                .as_str()
                                .map(str::to_string),
                            summary: None,
                            notes: None,
                        }),
                        ("outcome", None) => {}
                        _ => self.transcript.push(Entry::Earlier {
                            role: message.role,
                            text: message.text,
                        }),
                    }
                }
            }
            Event::ToolDetail {
                profile,
                outcome,
                effects_unknown,
                id,
                status,
                args,
                output,
                duration_ms,
                diff,
                diff_chars,
                diff_path,
            } => {
                if let Some(Overlay::Review(review)) = &mut self.overlay
                    && review.request == id
                {
                    review.content = match diff {
                        Some(text) => {
                            let shown = text.chars().count() as u64;
                            let limit = match (diff_chars, &diff_path) {
                                (Some(total), Some(path)) if total > shown => Some(format!(
                                    "Showing the first {shown} of {total} characters. The complete diff is in {path}"
                                )),
                                (Some(total), None) if total > shown => Some(format!(
                                    "Showing the first {shown} of {total} characters; the rest was not kept."
                                )),
                                _ => None,
                            };
                            Loaded::Ready(ReviewContent::operation(diff_view::parse(&text), limit))
                        }
                        None => Loaded::Failed("This call recorded no file change.".to_string()),
                    };
                    return;
                }
                if let Some(Overlay::Detail(detail)) = &mut self.overlay
                    && detail.request == id
                {
                    if detail.tool == "spawn_subagent"
                        && let Some(profile) = profile
                    {
                        detail.subject = profile;
                    }
                    let status = outcome.unwrap_or(status);
                    let output = if effects_unknown {
                        format!("Effects unknown · inspect changes\n{output}")
                    } else {
                        output
                    };
                    detail.record = Loaded::Ready(ToolRecord {
                        status,
                        args,
                        output,
                        duration_ms,
                        diff,
                    });
                }
            }
            Event::Receipt { id, sections } => {
                if let Some(Overlay::Receipt(panel)) = &mut self.overlay
                    && panel.request == id
                {
                    panel.sections = Loaded::Ready(sections);
                }
            }
            Event::ModelsCatalog {
                id,
                providers,
                models,
                current,
                recent,
            } => {
                self.on_catalog(
                    id,
                    Catalog {
                        providers,
                        models,
                        current,
                        recent,
                    },
                );
            }
            Event::ProviderAuth {
                id,
                url,
                user_code,
                instructions,
                ..
            } => {
                if let Some(Overlay::Connect(flow)) = &mut self.overlay
                    && let Step::Waiting { request, auth, .. } = &mut flow.step
                    && *request == id
                {
                    *auth = Some(AuthInfo {
                        url,
                        user_code,
                        instructions,
                    });
                }
            }
            Event::ProviderResult {
                id,
                provider,
                success,
                message,
            } => {
                self.on_provider_result(id, provider, success, message);
            }
            Event::ModelResult {
                success, message, ..
            } => {
                self.transcript.push(Entry::Output {
                    success,
                    text: message,
                    diff: false,
                    truncated: false,
                });
            }
            Event::Unknown => {}
        }
    }

    /// The sidecar stopped or broke protocol; nothing still running can finish.
    pub fn fail(&mut self, reason: String, code: Option<i32>, stderr: Vec<String>) {
        self.child_detail = None;
        self.waiver = None;
        self.gate = Gate::Pending;
        self.gate_request = None;
        self.submit_when_ready = false;
        self.close_approval();
        // No panel stays open on the stopped-sidecar screen: it would hide the draft the keys now edit.
        self.overlay = None;
        self.interrupt_running_tools();
        self.session.busy = false;
        self.cancel_requested = false;
        self.cancel_started = None;
        self.activity = None;
        self.turn_started = None;
        // Steering the sidecar never acknowledged as applied goes back to the operator instead of vanishing.
        let mut returned = Vec::new();
        for entry in &mut self.transcript {
            if let Entry::Steer {
                id, state, message, ..
            } = entry
                && state.open()
            {
                *state = SteerState::Lost;
                *message =
                    "The agent stopped before applying it; the text is back in the composer."
                        .into();
                if let Some(text) = self.steer_texts.remove(id) {
                    returned.push(text);
                }
            }
        }
        for text in returned {
            self.restore_draft(&text);
        }
        self.link = Link::Crashed {
            code,
            reason,
            stderr,
        };
    }

    pub fn restarted(&mut self) {
        self.child_detail = None;
        self.waiver = None;
        self.gate = Gate::Pending;
        self.gate_request = None;
        self.gate_supported = false;
        self.plan.clear();
        self.workspace.clear();
        self.close_approval();
        if matches!(
            self.overlay,
            Some(
                Overlay::Detail(_)
                    | Overlay::Receipt(_)
                    | Overlay::Models(_)
                    | Overlay::Connect(_)
                    | Overlay::Review(_)
            )
        ) {
            self.overlay = None;
        }
        // Evidence ids are numbered per sidecar process; the new one would answer for other calls.
        for entry in &mut self.transcript {
            match entry {
                Entry::Tool { evidence, diff, .. } => {
                    evidence.clear();
                    if let Some(card) = diff {
                        card.evidence.clear();
                    }
                }
                Entry::Diff { card, .. } => card.evidence.clear(),
                _ => {}
            }
        }
        // The new sidecar generates its own session id and has persisted nothing under it yet.
        self.session_saved = false;
        self.quit_asked = false;
        self.link = Link::Connecting;
        self.session_received = false;
        self.session = Session::default();
        self.session_files = None;
        self.commands.clear();
        self.pending = None;
        self.sent_prompt = None;
        self.submit_when_ready = false;
        self.outbox.clear();
        self.stall = None;
        self.cancel_requested = false;
        self.cancel_started = None;
        self.transcript.push(Entry::Notice(
            "Started a new agent sidecar. It does not remember the conversation above.".to_string(),
        ));
    }

    pub fn on_paste(&mut self, text: &str) {
        self.on_paste_at(text, Instant::now());
    }

    // An early Enter confirms only the draft as it stood then. Compare on every
    // edit, so undoing a change cannot silently re-arm the original Enter.
    // Cursor movement leaves the draft intact. No copy on the normal ready path.
    fn guard_queued_draft<T>(&mut self, change: impl FnOnce(&mut Self) -> T) -> T {
        if !std::mem::take(&mut self.submit_when_ready) {
            return change(self);
        }
        let before = self.composer.text().to_owned();
        let result = change(self);
        // An explicit submit during completion confirms the new draft itself.
        // A protocol failure cancels the queue even when the text is unchanged.
        if !matches!(self.link, Link::Crashed { .. }) {
            self.submit_when_ready |= self.composer.text() == before;
        }
        result
    }

    pub fn on_paste_at(&mut self, text: &str, now: Instant) {
        self.guard_queued_draft(|state| state.handle_paste(text, now));
    }

    fn handle_paste(&mut self, text: &str, now: Instant) {
        // A paste is input just like typing: an approval panel that appears right after it starts with its guard on.
        self.last_key = Some(now);
        self.quit_asked = false;
        if matches!(self.overlay, Some(Overlay::Paste { .. })) {
            return;
        }
        match &mut self.overlay {
            Some(Overlay::Connect(flow)) => return flow.on_paste(text),
            Some(Overlay::Models(picker)) => {
                picker.query.push_str(text.trim());
                picker.pick = 0;
                return;
            }
            // A paste never answers an approval: its text goes to the draft, as typing does, and the panel says so.
            Some(Overlay::Approval(approval)) => {
                approval.notice =
                    Some("text went to your draft — pasted or typed too fast to be an answer");
                approval.confirming = false;
                approval.bulk_input_at(now);
                if !text.is_empty() {
                    self.composer.paste(text);
                }
                return;
            }
            _ => {}
        }
        if self.overlay.is_none() {
            self.slash_pick = 0;
            self.slash_dismissed = false;
            self.composer.paste(text);
        }
    }

    /// Id of the approval waiting for a decision, if any.
    pub fn approval_id(&self) -> Option<&str> {
        match &self.overlay {
            Some(Overlay::Approval(approval)) => Some(approval.id.as_str()),
            _ => None,
        }
    }

    /// Tests that drive keys without drawing: the panel is shown and its change counts as read, as a frame that drew
    /// all of it would leave it.
    #[cfg(test)]
    pub fn note_approval_shown_and_read(&mut self, now: Instant) {
        self.note_approval_shown(now);
        if let Some(Overlay::Approval(approval)) = &mut self.overlay {
            approval.read_all = true;
        }
    }

    pub(super) fn note_typing_key(&mut self, key: KeyEvent, now: Instant) {
        if matches!(
            key.code,
            KeyCode::Char(_) | KeyCode::Enter | KeyCode::Tab | KeyCode::Backspace | KeyCode::Delete
        ) {
            self.last_key = Some(now);
        }
    }

    /// The approval panel is on screen now: its guard (when typing was in flight) counts from here, not from when the
    /// request arrived.
    pub fn note_approval_shown(&mut self, now: Instant) {
        let in_flight = self
            .last_key
            .is_some_and(|at| now.saturating_duration_since(at) < APPROVAL_IN_FLIGHT);
        if let Some(Overlay::Approval(approval)) = &mut self.overlay
            && !approval.shown
        {
            approval.shown = true;
            // A key held down when the panel opened (the Enter that sent the prompt) starts auto-repeating after a
            // delay (660 ms by default on X11, longer with some accessibility settings): decision keys stay inert until that key
            // has been quiet for `APPROVAL_REPEAT_QUIET` (1 s).
            let quiet = self.last_key.map_or(now, |at| at + APPROVAL_REPEAT_QUIET);
            approval.guard_until = in_flight.then(|| (now + APPROVAL_GUARD).max(quiet));
        }
    }

    /// Records what the frame measured and clamps scrolling to it.
    pub fn note_layout(&mut self, layout: LiveLayout) {
        // Shown only when the frame drew the panel with its change visible (not on a too-small screen).
        if layout.approval_drawn {
            self.note_approval_shown(Instant::now());
        } else if let Some(Overlay::Approval(approval)) = &mut self.overlay {
            // Not on screen this frame (too small a terminal): no decision until it is drawn again, timed afresh.
            approval.shown = false;
        }
        // Modal frames cover the transcript and often use a different width. Keep its scroll position
        // anchored to the last visible non-modal frame so closing a review restores the same viewport.
        if self.overlay.is_none() {
            if let Some(back) = layout.followed {
                self.scroll_back = back;
                self.follow = false;
            }
            if let Some(back) = layout.anchored {
                self.scroll_back = back;
            }
            self.scroll_back = self.scroll_back.min(layout.scroll_limit);
            self.anchor = if self.scroll_back > 0 {
                layout.top
            } else {
                None
            };
            if self.scroll_back == 0 {
                self.unseen = false;
            }
        }
        if let Some(Overlay::Review(review)) = &mut self.overlay {
            review.top = review.top.min(layout.overlay_limit);
            review.left = review.left.min(layout.overlay_hlimit);
        }
        if let Some(
            Overlay::Approval(Approval { scroll, .. })
            | Overlay::Help { scroll }
            | Overlay::Paste { scroll, .. }
            | Overlay::Detail(Detail { scroll, .. })
            | Overlay::Receipt(ReceiptPanel { scroll, .. }),
        ) = &mut self.overlay
        {
            *scroll = (*scroll).min(layout.overlay_limit);
        }
        if let Some(Overlay::Approval(approval)) = &mut self.overlay {
            // What counts as read is what a frame drew, from the top without a gap (see `seen_through`).
            if approval.seen_width != layout.approval_width {
                approval.seen_width = layout.approval_width;
                approval.seen_through = 0;
            }
            if layout.approval_drawn && layout.approval_top <= approval.seen_through {
                approval.seen_through = approval.seen_through.max(layout.approval_seen_to);
            }
            approval.read_all =
                layout.approval_drawn && approval.seen_through >= layout.approval_total;
            // The refusal told the operator to scroll to the end: once they have, it no longer applies.
            if approval.read_all && approval.notice == Some(APPROVAL_UNSEEN) {
                approval.notice = None;
            }
        }
        self.layout = layout;
    }

    /// Input typed before the approval panel could be seen was dropped (the event loop found it queued as the panel
    /// opened): the panel says so.
    pub fn note_approval_input_ignored(&mut self) {
        self.note_approval_input_ignored_at(Instant::now());
    }

    pub fn note_approval_input_ignored_at(&mut self, now: Instant) {
        // The discarded input was typing in flight: it arms the guards exactly as a typed key does (the panel's
        // opening guard reads `last_key` when it is first drawn; one already drawn is re-guarded here).
        self.last_key = Some(now);
        if let Some(Overlay::Approval(approval)) = &mut self.overlay {
            approval.notice = Some(APPROVAL_IGNORED);
            approval.bulk_input_at(now);
        }
    }

    /// Keys that reached the screen together, applied one at a time in the order they were typed. At an open approval
    /// more than one press at once is typing (or a paste without bracketed paste), so the decision keys are inert for
    /// the batch (the panel's guard, as for input typed before the panel appeared): `y`, `n`, `a` become text of the
    /// draft and Enter does nothing. Every other key (text, Backspace, arrows, Tab, Esc) acts exactly as it does alone.
    /// A batch of arrows alone does not count as typing, but a decision key in it is still inert.
    pub fn on_key_burst(&mut self, keys: Vec<KeyEvent>) -> Option<Action> {
        self.on_key_burst_at(keys, Instant::now())
    }

    pub fn on_key_burst_at(&mut self, keys: Vec<KeyEvent>, now: Instant) -> Option<Action> {
        if keys.len() > 1
            && let Some(Overlay::Approval(approval)) = &mut self.overlay
        {
            if keys.iter().any(|key| {
                matches!(
                    key.code,
                    KeyCode::Char(_) | KeyCode::Backspace | KeyCode::Enter | KeyCode::Tab
                )
            }) {
                approval.last_text = Some(now);
            }
            approval.rearm_guard(now);
        }
        let action = keys.into_iter().find_map(|key| self.on_key_at(key, now));
        self.release_hidden_child();
        action
    }

    /// A child stays subscribed only while its own panel is open, however that panel was closed or replaced.
    fn release_hidden_child(&mut self) {
        let shown = match (&self.child_detail, &self.overlay) {
            (Some(child), Some(Overlay::Detail(panel))) => panel.evidence == child.key.child,
            _ => false,
        };
        if !shown && let Some(child) = self.child_detail.take() {
            self.outbox
                .push(Action::Send(Command::ChildUnsubscribe { key: child.key }));
        }
    }

    fn close_approval(&mut self) {
        self.pending_approvals.clear();
        if matches!(self.overlay, Some(Overlay::Approval(_))) {
            self.overlay = None;
        }
    }

    /// An approval waiting behind a panel opens once no panel is open. It starts unshown: its grace and quiet
    /// periods begin when it is first drawn.
    fn promote_pending_approval(&mut self) {
        if self.overlay.is_none()
            && let Some(mut approval) = self.pending_approvals.pop_front()
        {
            approval.shown = false;
            self.overlay = Some(Overlay::Approval(approval));
        }
    }

    /// How many approvals wait behind the open one (or another panel).
    pub fn approvals_waiting(&self) -> usize {
        self.pending_approvals.len()
    }

    /// An approval is waiting behind the open panel.
    pub fn approval_waiting(&self) -> bool {
        !self.pending_approvals.is_empty()
    }

    fn page(rows: usize) -> usize {
        rows.saturating_sub(1).max(1)
    }

    /// The approval panel's keys. `y` approves, `n` denies, `a` asks to approve every later action (`a` or Enter
    /// again confirms), Enter takes the focused option, ←/→ and Tab/Shift+Tab move the focus, Esc denies. Other text
    /// goes to the draft (steering), so nothing typed is lost and the letters keep answering the panel.
    fn on_approval_key(&mut self, key: KeyEvent, now: Instant) -> Option<Action> {
        // Scrolling the change keeps the focus (and a pending confirmation).
        if matches!(
            key.code,
            KeyCode::Up
                | KeyCode::Down
                | KeyCode::PageUp
                | KeyCode::PageDown
                | KeyCode::Home
                | KeyCode::End
        ) && key.modifiers.is_empty()
        {
            self.scroll_overlay(key.code);
            return None;
        }
        let Some(Overlay::Approval(approval)) = &mut self.overlay else {
            return None;
        };
        approval.notice = None;
        // Esc denies (the safe direction), and is the way out on a terminal too small to draw the panel.
        if key.code == KeyCode::Esc {
            return self.decide(Verdict::Denied);
        }
        // Keys count only unmodified (letters may be shifted, Shift+Tab is a key of its own): chords are editing
        // commands, never answers.
        let bare = key.modifiers.is_empty();
        let letter = (key.modifiers - KeyModifiers::SHIFT).is_empty();
        let at = APPROVAL_OPTIONS
            .iter()
            .position(|option| *option == approval.focus)
            .unwrap_or(0);
        let last = APPROVAL_OPTIONS.len() - 1;
        let moved = match key.code {
            KeyCode::Left if bare => Some(at.saturating_sub(1)),
            KeyCode::Right if bare => Some((at + 1).min(last)),
            KeyCode::Tab if bare => Some((at + 1) % APPROVAL_OPTIONS.len()),
            KeyCode::BackTab if letter => Some((at + last) % APPROVAL_OPTIONS.len()),
            _ => None,
        };
        if let Some(to) = moved {
            approval.focus = APPROVAL_OPTIONS[to];
            approval.confirming = false;
            return None;
        }
        let verdict = match key.code {
            KeyCode::Enter if bare => approval.focus,
            KeyCode::Char('y' | 'Y') if letter => Verdict::Approved,
            KeyCode::Char('n' | 'N') if letter => Verdict::Denied,
            KeyCode::Char('a' | 'A') if letter => Verdict::ApprovedForSession,
            // Not an answer. Typed text goes to the draft, where it is kept for after the decision (or sent as
            // steering); it cancels a pending confirmation.
            KeyCode::Char(c) if letter => {
                approval.confirming = false;
                approval.last_text = Some(now);
                self.composer.insert(c.encode_utf8(&mut [0; 4]));
                return None;
            }
            KeyCode::Backspace if bare => {
                approval.confirming = false;
                approval.last_text = Some(now);
                self.composer.backspace();
                return None;
            }
            _ => return None,
        };
        // In a run of typing a `y`, `n` or `a` is a letter of the text (kept in the draft) and Enter is ignored: only
        // a key after a pause answers.
        if approval
            .last_text
            .is_some_and(|at| now.saturating_duration_since(at) < APPROVAL_TYPING_RUN)
        {
            approval.confirming = false;
            // An ignored key re-arms the run, and the wait for a full repeat window: a held key (auto-repeat arrives
            // as presses) stays inert until released.
            approval.last_text = Some(now);
            approval.rearm_guard(now);
            if let KeyCode::Char(c) = key.code {
                self.composer.insert(c.encode_utf8(&mut [0; 4]));
            }
            approval.notice = Some(APPROVAL_TYPING);
            return None;
        }
        // Not on screen (too small a terminal): nothing is decided that the operator cannot see.
        if !approval.shown {
            return None;
        }
        if approval.guard_until.is_some_and(|until| now < until) {
            approval.notice = Some(APPROVAL_IGNORED);
            // Re-armed for a full repeat window by every ignored key: a key pressed and held inside the wait is not
            // answered by its own first auto-repeat (up to about a second after the press); only a fresh press after
            // the key has been quiet that long answers.
            approval.rearm_guard(now);
            // The key was typing in flight: its letter is kept in the draft and starts the typing run, so the rest of
            // the word (an `a`, `n` and then `y` of "any") is text too.
            if let KeyCode::Char(c) = key.code {
                approval.last_text = Some(now);
                self.composer.insert(c.encode_utf8(&mut [0; 4]));
            }
            return None;
        }
        // A command that is cut off at the fold is never approved unseen.
        if verdict != Verdict::Denied && !approval.read_all {
            approval.notice = Some(APPROVAL_UNSEEN);
            approval.rearm_guard(now);
            return None;
        }
        // Dropping a requirement is its own decision: there is no "all later" answer for it.
        if verdict == Verdict::ApprovedForSession && approval.tool == "steering_conflict" {
            return None;
        }
        // Approving every later action is never one key: it asks once, then Enter or `a` confirms, no sooner than
        // `APPROVAL_CONFIRM_DELAY` after the question (a double tap or held key does not).
        if verdict == Verdict::ApprovedForSession {
            if !approval.confirming {
                approval.focus = Verdict::ApprovedForSession;
                approval.confirming = true;
                approval.confirm_asked_at = Some(now);
                return None;
            }
            if approval
                .confirm_asked_at
                .is_some_and(|at| now.saturating_duration_since(at) < APPROVAL_CONFIRM_DELAY)
            {
                approval.notice = Some(APPROVAL_CONFIRM_JUST_OPENED);
                approval.confirm_asked_at = Some(now);
                return None;
            }
        }
        self.decide(verdict)
    }

    /// Records the decision on the open approval and returns the command that answers it.
    fn decide(&mut self, verdict: Verdict) -> Option<Action> {
        let Some(Overlay::Approval(approval)) = self.overlay.take() else {
            return None;
        };
        let insert_idx = self.transcript.iter().rposition(|e| match e {
            Entry::Tool {
                tool,
                status: ToolStatus::Running,
                ..
            } => *tool == approval.tool,
            _ => false,
        });
        let decision_entry = Entry::Decision {
            tool: approval.tool,
            subject: approval.subject,
            verdict,
        };
        match insert_idx {
            Some(idx) => self.transcript.insert(idx, decision_entry),
            None => self.transcript.push(decision_entry),
        };
        Some(Action::Send(match verdict {
            Verdict::Denied => Command::Deny { id: approval.id },
            verdict => Command::Approve {
                id: approval.id,
                always: verdict == Verdict::ApprovedForSession,
            },
        }))
    }

    fn on_help_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Esc | KeyCode::Enter | KeyCode::Char('?' | 'q') => {
                self.overlay = None;
            }
            code => self.scroll_overlay(code),
        }
    }

    /// Scrolls the open overlay. The next frame clamps past-the-end values through `note_layout`.
    fn scroll_overlay(&mut self, code: KeyCode) {
        let page = Self::page(self.layout.overlay_rows);
        if let Some(
            Overlay::Approval(Approval { scroll, .. })
            | Overlay::Help { scroll }
            | Overlay::Paste { scroll, .. }
            | Overlay::Detail(Detail { scroll, .. })
            | Overlay::Receipt(ReceiptPanel { scroll, .. }),
        ) = &mut self.overlay
        {
            *scroll = match code {
                KeyCode::Up | KeyCode::Char('k') => scroll.saturating_sub(1),
                KeyCode::Down | KeyCode::Char('j') => scroll.saturating_add(1),
                KeyCode::PageUp => scroll.saturating_sub(page),
                KeyCode::PageDown => scroll.saturating_add(page),
                KeyCode::Home => 0,
                KeyCode::End => usize::MAX,
                _ => *scroll,
            };
        }
    }

    fn on_transcript_key(&mut self, key: KeyEvent) -> Option<Action> {
        let plain = !key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Char('[') if plain => self.select_tool(true),
            KeyCode::Char(']') if plain => self.select_tool(false),
            KeyCode::Char('v') if plain => return self.open_receipt(),
            KeyCode::Enter if self.selected.is_some() && key.modifiers.is_empty() => {
                return self.open_detail();
            }
            KeyCode::Up | KeyCode::Char('k') => {
                self.scroll_back = self.scroll_back.saturating_add(1)
            }
            KeyCode::Down | KeyCode::Char('j') => {
                self.scroll_back = self.scroll_back.saturating_sub(1)
            }
            KeyCode::Home | KeyCode::Char('g') => self.scroll_back = usize::MAX,
            KeyCode::End | KeyCode::Char('G') => self.scroll_back = 0,
            KeyCode::Enter => {
                self.focus = Focus::Composer;
                self.selected = None;
            }
            KeyCode::Char(_) if plain => {
                self.focus = Focus::Composer;
                self.selected = None;
                return self.on_composer_key(key);
            }
            _ => {}
        }
        None
    }

    pub fn on_key(&mut self, key: KeyEvent) -> Option<Action> {
        let action = self.on_key_at(key, Instant::now());
        self.release_hidden_child();
        action
    }

    /// Mouse input, reported only while capture is on. The wheel scrolls whatever has the screen (the transcript, or
    /// the open panel, an approval's change included) and a left click on a tool call selects it, then opens it, as
    /// `[`/`]` and enter do. Nothing here can answer an approval or any other question: clicks do nothing while a
    /// panel is open, and no mouse event is typing (it neither arms nor shortens the approval guards).
    pub fn on_mouse(&mut self, event: MouseEvent) -> Option<Action> {
        let before = self.scroll_back;
        let action = self.handle_mouse(event);
        if self.scroll_back != before {
            self.anchor = None;
        }
        action
    }

    fn handle_mouse(&mut self, event: MouseEvent) -> Option<Action> {
        if matches!(self.link, Link::Crashed { .. }) {
            return None;
        }
        let wheel_up = match event.kind {
            MouseEventKind::ScrollUp => Some(true),
            MouseEventKind::ScrollDown => Some(false),
            _ => None,
        };
        match &mut self.overlay {
            None => {}
            Some(Overlay::Review(review)) => {
                if let Some(up) = wheel_up {
                    review.top = if up {
                        review.top.saturating_sub(WHEEL_ROWS)
                    } else {
                        review.top.saturating_add(WHEEL_ROWS)
                    };
                }
                return None;
            }
            Some(
                Overlay::Approval(_)
                | Overlay::Help { .. }
                | Overlay::Paste { .. }
                | Overlay::Detail(_)
                | Overlay::Receipt(_),
            ) => {
                if let Some(up) = wheel_up {
                    for _ in 0..WHEEL_ROWS {
                        self.scroll_overlay(if up { KeyCode::Up } else { KeyCode::Down });
                    }
                }
                return None;
            }
            // Pickers and the checkpoint question are keyboard-only.
            Some(_) => return None,
        }
        if let Some(up) = wheel_up {
            self.scroll_back = if up {
                self.scroll_back.saturating_add(WHEEL_ROWS)
            } else {
                self.scroll_back.saturating_sub(WHEEL_ROWS)
            };
            return None;
        }
        if event.kind == MouseEventKind::Down(MouseButton::Left) {
            return self.click(event.column, event.row);
        }
        None
    }

    /// A click on a tool call (a row of its card in the last frame) selects it; on the selected one it opens its details.
    fn click(&mut self, column: u16, row: u16) -> Option<Action> {
        let area = self.layout.transcript_area;
        if column < area.x || column >= area.right() || row < area.y || row >= area.bottom() {
            return None;
        }
        // The scroll badge covers the last row while scrolled back, and the completion list covers the rows above the
        // composer: a click there is on neither card.
        if self.completion().is_some() || (self.scroll_back > 0 && row + 1 == area.bottom()) {
            return None;
        }
        let index = *self.layout.row_entries.get(usize::from(row - area.y))?;
        if !self.transcript.get(index).is_some_and(Self::selectable) {
            return None;
        }
        if self.focus == Focus::Transcript && self.selected == Some(index) {
            return self.open_detail();
        }
        self.focus = Focus::Transcript;
        self.selected = Some(index);
        None
    }

    /// Entries `[` and `]` stop at, and a click can select.
    fn selectable(entry: &Entry) -> bool {
        matches!(entry, Entry::Tool { .. } | Entry::Diff { .. }) || entry.reviewable()
    }

    pub fn on_key_at(&mut self, key: KeyEvent, now: Instant) -> Option<Action> {
        let before = self.scroll_back;
        let action = self.guard_queued_draft(|state| state.handle_key(key, now));
        // Typing keys (characters, Enter, Tab, Backspace, Delete), including the Enter that sent a prompt and the key that
        // answered an approval: an approval panel that appears right after them starts with its guard on.
        self.note_typing_key(key, now);
        self.promote_pending_approval();
        // The operator moved the window: the next frame keeps their position instead of the previous anchor.
        if self.scroll_back != before {
            self.anchor = None;
        }
        action
    }

    fn handle_key(&mut self, mut key: KeyEvent, now: Instant) -> Option<Action> {
        // Terminals with `stty erase ^H` send 0x08 for Backspace, which crossterm reports as ctrl+h.
        if key.code == KeyCode::Char('h') && key.modifiers.contains(KeyModifiers::CONTROL) {
            key.code = KeyCode::Backspace;
            key.modifiers.remove(KeyModifiers::CONTROL);
        }
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        if matches!(self.link, Link::Crashed { .. }) {
            // `r` and `q` are commands only while the draft is empty; once there is text they are text, and the same
            // actions are the chords ctrl+r and esc. Everything else edits the draft, which is kept and shown (and
            // survives a restart), but cannot be sent to a stopped agent.
            let plain = !ctrl && !key.modifiers.contains(KeyModifiers::ALT);
            let empty = self.composer.is_empty();
            // Esc with a draft only asks; a second Esc in a row quits and discards it. Any other key cancels the ask.
            let esc_asked = std::mem::take(&mut self.quit_asked);
            return match key.code {
                KeyCode::Esc if !empty && !esc_asked => {
                    self.quit_asked = true;
                    None
                }
                KeyCode::Char('r') if plain && empty => Some(Action::Restart),
                KeyCode::Char('q') if plain && empty => Some(Action::Quit),
                KeyCode::Char('r') if ctrl => Some(Action::Restart),
                KeyCode::Esc => Some(Action::Quit),
                KeyCode::Char('c') if ctrl => Some(Action::Quit),
                // No panel can open on this screen, and the focus stays on the draft.
                KeyCode::Char('o' | 'x' | 'd') if ctrl => None,
                _ => self.on_composer_key(key),
            };
        }
        if key.code == KeyCode::Char('c') && ctrl {
            return self.on_ctrl_c();
        }
        if let Some(detail) = &mut self.child_detail
            && matches!(&self.overlay, Some(Overlay::Detail(panel)) if panel.evidence == detail.key.child)
        {
            if let Some(input) = &mut detail.steer_input {
                match key.code {
                    KeyCode::Esc => detail.steer_input = None,
                    KeyCode::Enter if !input.trim().is_empty() => {
                        let text = input.clone();
                        self.panel_seq += 1;
                        let id = format!("cs{}", self.panel_seq);
                        detail.pending_steer = Some((id.clone(), text.clone()));
                        detail.steer_input = None;
                        return Some(Action::Send(Command::ChildSteer {
                            id,
                            child_id: detail.child_id.clone(),
                            key: Some(detail.key.clone()),
                            attachment_ids: Vec::new(),
                            text,
                        }));
                    }
                    KeyCode::Backspace => {
                        input.pop();
                    }
                    KeyCode::Char(c)
                        if !ctrl
                            && !key.modifiers.contains(KeyModifiers::ALT)
                            && input.chars().count() < 2000 =>
                    {
                        input.push(c)
                    }
                    _ => {}
                }
                return None;
            }
            if key.code == KeyCode::Char('s')
                && !ctrl
                && key.modifiers == KeyModifiers::NONE
                && detail.pending_steer.is_none()
                && detail.child_id.is_some()
            {
                detail.steer_input = Some(String::new());
                return None;
            }
        }
        match self.overlay {
            Some(Overlay::Approval(_)) => return self.on_approval_key(key, now),
            Some(Overlay::CheckpointChoice { .. }) => return self.on_checkpoint_choice_key(key),
            Some(Overlay::Review(_)) => return self.on_review_key(key),
            Some(Overlay::Models(_)) => return self.on_models_key(key),
            Some(Overlay::Connect(_)) => return self.on_connect_key(key),
            Some(
                Overlay::Help { .. }
                | Overlay::Detail(_)
                | Overlay::Receipt(_)
                | Overlay::Paste { .. },
            ) => {
                if matches!(self.overlay, Some(Overlay::Paste { .. }))
                    && key.code == KeyCode::Char('x')
                    && ctrl
                {
                    self.overlay = None;
                    self.composer.expand_paste_at_cursor();
                    return None;
                }
                self.on_help_key(key);
                return None;
            }
            None => {}
        }
        if let Some(action) = self.on_completion_key(key) {
            return action;
        }
        if key.code == KeyCode::Char('d') && ctrl {
            return self.open_review(None);
        }
        if key.code == KeyCode::End && ctrl {
            self.scroll_back = 0;
            self.follow = false;
            self.unseen = false;
            return None;
        }
        let page = self.layout.transcript_rows.max(1);
        match key.code {
            KeyCode::Tab => {
                self.focus = match self.focus {
                    Focus::Composer => Focus::Transcript,
                    Focus::Transcript => Focus::Composer,
                };
                self.selected = None;
                None
            }
            KeyCode::PageUp => {
                self.scroll_back = self.scroll_back.saturating_add(page);
                None
            }
            KeyCode::PageDown => {
                self.scroll_back = self.scroll_back.saturating_sub(page);
                None
            }
            KeyCode::Esc if self.focus == Focus::Transcript => {
                if self.selected.take().is_none() {
                    self.focus = Focus::Composer;
                }
                None
            }
            KeyCode::Esc if self.session.busy => {
                if self.cancel_requested {
                    None
                } else {
                    self.cancel_requested = true;
                    self.cancel_started = Some(self.now);
                    Some(Action::Send(Command::Cancel))
                }
            }
            KeyCode::Esc => None,
            KeyCode::Char('t') if ctrl => {
                self.verbose_tools = !self.verbose_tools;
                None
            }
            KeyCode::Char('o') if ctrl && self.composer.paste_at_cursor().is_none() => {
                self.verbose_tools = !self.verbose_tools;
                None
            }
            _ if self.focus == Focus::Transcript => self.on_transcript_key(key),
            KeyCode::Char('?') if !ctrl && self.composer.is_empty() => {
                self.overlay = Some(Overlay::Help { scroll: 0 });
                None
            }
            _ => self.on_composer_key(key),
        }
    }

    fn on_checkpoint_choice_key(&mut self, key: KeyEvent) -> Option<Action> {
        let Some(Overlay::CheckpointChoice {
            id,
            message,
            selected,
        }) = &mut self.overlay
        else {
            return None;
        };
        let is_checkpoint_failure = message.starts_with("Checkpoint failed: ");
        let choice = match key.code {
            KeyCode::Char('1') => {
                *selected = Some(0);
                return None;
            }
            KeyCode::Char('2') => {
                *selected = Some(1);
                return None;
            }
            KeyCode::Char('3') => {
                *selected = Some(2);
                return None;
            }
            KeyCode::Char('4') => {
                *selected = Some(3);
                return None;
            }
            KeyCode::Char('5') => {
                *selected = Some(4);
                return None;
            }
            KeyCode::Up | KeyCode::Left => {
                *selected = Some(selected.unwrap_or(0).saturating_sub(1));
                return None;
            }
            KeyCode::Down | KeyCode::Right => {
                *selected = Some(selected.unwrap_or(0).saturating_add(1).min(4));
                return None;
            }
            KeyCode::Enter => match *selected {
                Some(0) => Some("read_only"),
                Some(1) => Some("without_checkpoint"),
                Some(2) if is_checkpoint_failure => Some("retry"),
                Some(2) => Some("allow_sensitive"),
                Some(3) => Some("cancel"),
                Some(4) => Some("other"),
                _ => return None,
            },
            KeyCode::Esc => Some("cancel"),
            _ => return None,
        };
        let choice = choice?;
        let id = id.clone();
        self.overlay = None;
        Some(Action::Send(Command::CheckpointChoice {
            id,
            choice: choice.into(),
        }))
    }

    fn on_ctrl_c(&mut self) -> Option<Action> {
        match &self.overlay {
            Some(Overlay::Connect(Connect {
                step:
                    Step::Waiting {
                        request,
                        method,
                        auth,
                        ..
                    },
                ..
            })) if auth.is_some() || method == "local-endpoint" => {
                let id = request.clone();
                self.overlay = None;
                return Some(Action::Send(Command::ProviderCancel { id }));
            }
            Some(Overlay::Models(Picker {
                local_endpoint_setup_id: Some(id),
                ..
            })) => {
                let id = id.clone();
                self.overlay = None;
                return Some(Action::Send(Command::ProviderLocalCancel { id }));
            }
            Some(Overlay::Models(Picker {
                catalog: Fetch::Waiting,
                request,
                ..
            })) => {
                let id = request.clone();
                self.overlay = None;
                return Some(Action::Send(Command::ProviderCancel { id }));
            }
            Some(
                Overlay::Help { .. }
                | Overlay::Detail(_)
                | Overlay::Receipt(_)
                | Overlay::Models(_)
                | Overlay::Connect(_)
                | Overlay::Paste { .. }
                | Overlay::Review(_),
            ) => {
                self.overlay = None;
                return None;
            }
            Some(Overlay::CheckpointChoice { id, .. }) => {
                let id = id.clone();
                self.overlay = None;
                return Some(Action::Send(Command::CheckpointChoice {
                    id,
                    choice: "cancel".into(),
                }));
            }
            // Cancelling the turn settles the pending approval on the sidecar; the turn result reports it.
            Some(Overlay::Approval(_)) => self.overlay = None,
            None => {}
        }
        if self.session.busy && self.cancel_requested {
            Some(Action::Quit)
        } else if self.session.busy {
            self.cancel_requested = true;
            self.cancel_started = Some(self.now);
            Some(Action::Send(Command::Cancel))
        } else if !self.composer.is_empty() {
            self.composer.clear();
            None
        } else {
            Some(Action::Quit)
        }
    }

    /// Readline-style editing: ctrl+a/e/u/k/w/l, alt+b/f, arrows, home/end, word jumps and word delete.
    fn on_composer_key(&mut self, key: KeyEvent) -> Option<Action> {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);
        let shift = key.modifiers.contains(KeyModifiers::SHIFT);
        self.slash_pick = 0;
        // Up/Down walk lines or recalled prompts; a recalled `/diff` must not open the list and take the next Up.
        self.slash_dismissed = matches!(key.code, KeyCode::Up | KeyCode::Down);
        if key.code == KeyCode::Enter && !alt && !shift {
            return self.submit();
        }
        let composer = &mut self.composer;
        match key.code {
            KeyCode::Enter => composer.insert("\n"),
            // LF: a newline key every terminal can send, whether or not it reports Shift+Enter.
            KeyCode::Char('j') if ctrl && !alt => composer.insert("\n"),
            KeyCode::Backspace if ctrl || alt => composer.delete_word_back(),
            KeyCode::Backspace => composer.backspace(),
            KeyCode::Delete => composer.delete(),
            KeyCode::Left if ctrl || alt => composer.word_left(),
            KeyCode::Right if ctrl || alt => composer.word_right(),
            KeyCode::Left => composer.left(),
            KeyCode::Right => composer.right(),
            KeyCode::Home => composer.line_start(),
            KeyCode::End => composer.line_end(),
            KeyCode::Up => composer.up(),
            KeyCode::Down => composer.down(),
            KeyCode::Char('a') if ctrl => composer.line_start(),
            KeyCode::Char('e') if ctrl => composer.line_end(),
            KeyCode::Char('u') if ctrl => composer.kill_to_line_start(),
            KeyCode::Char('k') if ctrl => composer.kill_to_line_end(),
            KeyCode::Char('w') if ctrl => composer.delete_word_back(),
            KeyCode::Char('l') if ctrl => composer.clear(),
            KeyCode::Char('o') if ctrl => {
                if let Some(paste) = composer.paste_at_cursor() {
                    self.overlay = Some(Overlay::Paste {
                        number: paste.number,
                        scroll: 0,
                    });
                }
            }
            KeyCode::Char('x') if ctrl => {
                composer.expand_paste_at_cursor();
            }
            KeyCode::Char('b') if alt => composer.word_left(),
            KeyCode::Char('f') if alt => composer.word_right(),
            KeyCode::Char(c) if !ctrl && !alt => composer.insert(c.encode_utf8(&mut [0; 4])),
            _ => {}
        }
        None
    }

    fn submit(&mut self) -> Option<Action> {
        let expanded = self.composer.expand();
        if expanded.trim().is_empty() {
            return None;
        }
        if matches!(self.link, Link::Crashed { .. }) {
            return None;
        }
        // The agent is still starting (first launch or a restart): the message is sent as soon as it is ready,
        // instead of the Enter being silently dropped.
        if self.link != Link::Ready || self.connecting() {
            self.submit_when_ready = true;
            return None;
        }
        // A buffer cannot supply the command name. Check multiline eligibility
        // against the full text, including line breaks inside buffered arguments.
        let display = self.composer.display();
        let name_is_typed = self.composer.before_first_paste().is_none_or(|prefix| {
            let typed = prefix.trim_start();
            typed.starts_with('!')
                || (typed.starts_with('/') && typed.contains(char::is_whitespace))
        });
        let invocation = if name_is_typed {
            // Quit has no arguments. Never silently discard a buffered objective.
            slash::parse(&expanded).filter(|command| {
                !matches!(command, Invocation::Quit) || self.composer.before_first_paste().is_none()
            })
        } else {
            None
        };
        drop(expanded);
        if self.session.busy {
            return self.submit_while_busy(display, invocation);
        }
        let sent = self.composer.snapshot_draft();
        let text = self.composer.take();
        self.scroll_back = 0;
        self.focus = Focus::Composer;
        if let Some(invocation) = invocation {
            return self.invoke(display, invocation);
        }
        self.turn_seq += 1;
        let pasted = display != text;
        let entry = self.transcript.len();
        self.transcript.push(Entry::User(display));
        if pasted {
            self.transcript.push(Entry::Pasted(text.clone()));
        }
        self.waiver = None;
        self.gate = Gate::Pending;
        self.gate_request = None;
        self.session.busy = true;
        self.turn_started = Some(Instant::now());
        self.activity = None;
        let id = format!("t{}", self.turn_seq);
        self.pending = Some(id.clone());
        self.sent_prompt = Some(SentPrompt {
            id: id.clone(),
            draft: sent,
            entry,
            pasted,
        });
        Some(Action::Send(Command::PromptSubmit { id, text }))
    }

    /// Enter while the agent works: text becomes steering; read-only commands that are safe during a turn run;
    /// anything else stays in the draft with an explanation.
    fn submit_while_busy(
        &mut self,
        display: String,
        invocation: Option<Invocation>,
    ) -> Option<Action> {
        match invocation {
            None => {}
            Some(Invocation::Help) => {
                self.composer.take();
                self.overlay = Some(Overlay::Help { scroll: 0 });
                return None;
            }
            Some(Invocation::Receipt) => {
                self.composer.take();
                return self.open_receipt();
            }
            Some(Invocation::Details) => {
                self.composer.take();
                self.show_details();
                return None;
            }
            Some(Invocation::Quit) => return Some(Action::Quit),
            Some(Invocation::Remote { command, args })
                if command == "diff" && SessionScope::from_arg(&args).is_some() =>
            {
                self.composer.take();
                if let Some(scope) = SessionScope::from_arg(&args) {
                    return self.open_session_review(scope, false);
                }
                return None;
            }
            Some(Invocation::Remote { command, args })
                if command == "btw"
                    || (command == "doctor" && !args.split_whitespace().any(|a| a == "--fix")) =>
            {
                self.composer.take();
                self.slash_seq += 1;
                let id = format!("s{}", self.slash_seq);
                self.transcript.push(Entry::Command(display));
                return Some(Action::Send(Command::Slash { id, command, args }));
            }
            Some(_) => {
                self.transcript.push(Entry::Notice(
                    "Commands run when the agent is idle (esc cancels the turn). Text without a leading / is sent as steering.".into(),
                ));
                return None;
            }
        }
        let text = self.composer.take();
        self.scroll_back = 0;
        self.focus = Focus::Composer;
        self.steer_seq += 1;
        let id = format!("g{}{}", steer_prefix(), self.steer_seq);
        self.steer_texts.insert(id.clone(), text.clone());
        self.transcript.push(Entry::Steer {
            id: id.clone(),
            text: display,
            state: SteerState::Sending,
            message: String::new(),
        });
        Some(Action::Send(Command::Steer {
            id,
            attachment_ids: Vec::new(),
            text,
        }))
    }

    /// A status row for `key`: the one this turn already shows is updated in place, otherwise a new row starts.
    /// The search stops at the operator's prompt, so a later turn's wait never rewrites an earlier turn's row.
    fn put_status(&mut self, key: String, text: String) {
        for entry in self.transcript.iter_mut().rev() {
            match entry {
                Entry::Status { key: k, text: t } if *k == key => {
                    *t = text;
                    return;
                }
                Entry::User(_) | Entry::Unsent(_) | Entry::Banner { .. } => break,
                _ => {}
            }
        }
        self.transcript.push(Entry::Status { key, text });
    }

    fn show_details(&mut self) {
        let text = self
            .provider_cause
            .clone()
            .unwrap_or_else(|| "No provider error recorded in this session.".into());
        self.transcript.push(Entry::Output {
            success: true,
            text,
            diff: false,
            truncated: false,
        });
    }

    fn invoke(&mut self, typed: String, invocation: Invocation) -> Option<Action> {
        match invocation {
            Invocation::Quit => Some(Action::Quit),
            Invocation::Help => {
                self.overlay = Some(Overlay::Help { scroll: 0 });
                None
            }
            Invocation::Receipt => self.open_receipt(),
            Invocation::Details => {
                self.show_details();
                None
            }
            Invocation::Models => self.open_models(false, None),
            Invocation::Connect => self.open_models(true, None),
            Invocation::Remote { command, args } => {
                if command == "diff"
                    && let Some(scope) = SessionScope::from_arg(&args)
                {
                    return self.open_session_review(scope, false);
                }
                self.slash_seq += 1;
                let id = format!("s{}", self.slash_seq);
                self.transcript.push(Entry::Command(typed));
                self.waiver = None;
                self.gate = Gate::Pending;
                self.gate_request = None;
                self.session.busy = true;
                self.pending = Some(id.clone());
                Some(Action::Send(Command::Slash { id, command, args }))
            }
        }
    }

    /// Slash commands matching the draft while it is a bare `/word` with the cursor at its end, and the
    /// highlighted row. Hidden while the agent is busy, so Esc cancels the turn and Enter cannot run a pick.
    pub fn completion(&self) -> Option<(Vec<&SlashSpec>, usize)> {
        if self.slash_dismissed
            || self.link != Link::Ready
            || self.closing
            || self.session.busy
            || self.overlay.is_some()
            || self.focus != Focus::Composer
            || !self.composer.at_end()
        {
            return None;
        }
        let found = slash::matches(&self.commands, self.composer.text());
        if found.is_empty() {
            return None;
        }
        let pick = self.slash_pick.min(found.len() - 1);
        Some((found, pick))
    }

    /// Keys the completion list takes while it is shown. `None` lets the key through to the composer.
    fn on_completion_key(&mut self, key: KeyEvent) -> Option<Option<Action>> {
        let (count, pick, chosen) = {
            let (found, pick) = self.completion()?;
            (found.len(), pick, found[pick].clone())
        };
        match key.code {
            KeyCode::Up => self.slash_pick = (pick + count - 1) % count,
            KeyCode::Down => self.slash_pick = (pick + 1) % count,
            KeyCode::Esc => self.slash_dismissed = true,
            KeyCode::Tab => self.complete(&chosen.name),
            KeyCode::Enter if key.modifiers.is_empty() => {
                self.complete(&chosen.name);
                if slash::needs_args(&chosen.usage) {
                    return Some(None);
                }
                return Some(self.submit());
            }
            _ => return None,
        }
        Some(None)
    }

    fn complete(&mut self, name: &str) {
        self.composer.clear();
        self.composer.insert(&format!("/{name} "));
    }

    /// Moves the tool selection one call older or newer; the first press selects the newest call.
    fn select_tool(&mut self, older: bool) {
        let tools: Vec<usize> = self
            .transcript
            .iter()
            .enumerate()
            .filter(|(_, entry)| Self::selectable(entry))
            .map(|(index, _)| index)
            .collect();
        let Some(&newest) = tools.last() else {
            return;
        };
        self.selected = Some(match self.selected.filter(|index| tools.contains(index)) {
            None => newest,
            Some(current) if older => tools
                .iter()
                .rev()
                .copied()
                .find(|&index| index < current)
                .unwrap_or(current),
            Some(current) => tools
                .iter()
                .copied()
                .find(|&index| index > current)
                .unwrap_or(current),
        });
        self.follow = true;
    }

    /// The tool, subject and evidence id of the call at transcript `index`.
    fn call_record(&self, index: usize) -> Option<(String, String, String)> {
        match self.transcript.get(index) {
            Some(Entry::Tool {
                tool,
                subject,
                evidence,
                ..
            }) => Some((tool.clone(), subject.clone(), evidence.clone())),
            Some(Entry::Diff { card, .. }) => Some((
                "edit_file".to_string(),
                card.path.clone(),
                card.evidence.clone(),
            )),
            _ => None,
        }
    }

    /// Shows a file change on its call's tool row (or as its own entry when that row is not in the transcript).
    /// The same call reported again replaces its earlier card rather than adding another.
    fn attach_diff(&mut self, call_id: String, card: Box<DiffCard>) {
        let found = self.transcript.iter().rposition(|entry| match entry {
            Entry::Tool {
                call_id: id,
                status,
                ..
            } => *id == call_id && *status != ToolStatus::Failed,
            Entry::Diff { call_id: id, .. } => *id == call_id,
            _ => false,
        });
        match found.map(|index| (index, &mut self.transcript[index])) {
            Some((index, Entry::Tool { diff, .. })) => {
                *diff = Some(card);
                self.last_reviewable =
                    Some(self.last_reviewable.map_or(index, |last| last.max(index)));
            }
            Some((_, Entry::Diff { card: slot, .. })) => *slot = card,
            _ => {
                self.transcript.push(Entry::Diff { call_id, card });
                self.last_reviewable = Some(self.transcript.len() - 1);
            }
        }
    }

    /// Opens the diff review at transcript `index`; without one, at the selected reviewable entry, else the newest.
    fn open_review(&mut self, index: Option<usize>) -> Option<Action> {
        let selected = self.selected.filter(|&i| {
            self.focus == Focus::Transcript && self.transcript.get(i).is_some_and(Entry::reviewable)
        });
        let Some(index) = index
            .or(selected)
            .or(self.last_reviewable)
            .filter(|&i| self.transcript.get(i).is_some_and(Entry::reviewable))
        else {
            self.transcript.push(Entry::Info("No file changes to review yet. Diffs appear here as edits succeed; /diff shows the whole workspace.".into()));
            return None;
        };
        self.review_entry(index, false)
    }

    /// Opens the structured session-aware diff review panel (`Session`, `Turn`, `Working`, or `Base`).
    pub fn open_session_review(&mut self, scope: SessionScope, refresh: bool) -> Option<Action> {
        self.open_session_review_with_banner(scope, refresh, None)
    }

    pub(super) fn open_inspector_review(&mut self, path: String) -> Option<Action> {
        let action = self.open_session_review(SessionScope::Session, false);
        if let Some(Overlay::Review(review)) = &mut self.overlay
            && let Some(session) = &mut review.session
        {
            session.requested_path = Some(path);
        }
        action
    }

    fn open_session_review_with_banner(
        &mut self,
        scope: SessionScope,
        refresh: bool,
        banner: Option<(Tone, String)>,
    ) -> Option<Action> {
        let (wrap, view_mode, compact_context, show_sidebar) = match &self.overlay {
            Some(Overlay::Review(existing)) => (
                existing.wrap,
                existing.view_mode,
                existing.compact_context,
                existing.session.as_ref().is_none_or(|s| s.show_sidebar),
            ),
            _ => (false, DiffViewMode::Unified, false, true),
        };
        // Refresh replaces the request ID, but an unresolved inspector selection
        // still belongs to the session that supplied it, even after reconnect.
        let mut session_id = self.session.session_id.clone().unwrap_or_default();
        let mut requested_path = None;
        if refresh
            && scope == SessionScope::Session
            && let Some(Overlay::Review(review)) = &self.overlay
            && let Some(session) = &review.session
            && let Some(path) = &session.requested_path
        {
            requested_path = Some(path.clone());
            session_id.clone_from(&session.snapshot.session_id);
        }
        self.panel_seq += 1;
        let request = format!("d{}", self.panel_seq);
        let unavailable = self.link != Link::Ready;
        self.overlay = Some(Overlay::Review(DiffReview {
            request: request.clone(),
            scope: ReviewScope::Session { scope },
            content: if unavailable {
                Loaded::Failed(
                    "The sidecar is not ready; diff review is unavailable until connected.".into(),
                )
            } else {
                Loaded::Waiting
            },
            top: 0,
            left: 0,
            wrap,
            view_mode,
            compact_context,
            session: Some(Box::new(SessionReviewData {
                requested_path,
                refresh_path: None,
                snapshot: diff_view::SessionDiffSnapshot {
                    version: 1,
                    scope: scope.as_arg().into(),
                    session_id,
                    turn_id: None,
                    workspace: self.session.workspace_name.clone(),
                    freshness: if self.session.busy {
                        "live".into()
                    } else {
                        "final".into()
                    },
                    generated_at: String::new(),
                    summary: diff_view::ReviewSummary {
                        file_count: 0,
                        session_owned_count: 0,
                        external_count: 0,
                        reviewed_count: 0,
                        conflict_count: 0,
                        added: 0,
                        removed: 0,
                    },
                    files: Vec::new(),
                    requirements: Vec::new(),
                    validation: diff_view::ReviewValidationSummary {
                        verdict: "NONE".into(),
                        command: None,
                        receipt_id: None,
                        validated_at: None,
                        stale_after_edit: false,
                        detail: None,
                    },
                    errors: Vec::new(),
                    snapshot_path: None,
                    snapshot_truncated: false,
                },
                selected_file: 0,
                file_scroll: 0,
                focus: ReviewFocus::FileList,
                show_sidebar,
                stale: false,
                pending_revert: None,
                hunk: HunkReview::default(),
                action_request: None,
                banner,
            })),
        }));
        (!unavailable).then_some(Action::Send(Command::Slash {
            id: request,
            command: "diff".into(),
            args: format!(
                "--review-json {}{}",
                scope.as_arg(),
                if refresh { " --refresh" } else { "" }
            ),
        }))
    }

    fn handle_review_slash_result(&mut self, id: &str, success: bool, output: &str) -> bool {
        let Some(Overlay::Review(review)) = &mut self.overlay else {
            return false;
        };
        if review.request == id && matches!(review.scope, ReviewScope::Session { .. }) {
            let prev_path = review
                .session
                .as_ref()
                .and_then(|s| s.snapshot.files.get(s.selected_file))
                .map(|f| f.path.clone())
                .or_else(|| review.session.as_ref().and_then(|s| s.refresh_path.clone()));
            let prev_banner = review.session.as_ref().and_then(|s| s.banner.clone());
            let show_sidebar = review.session.as_ref().is_none_or(|s| s.show_sidebar);
            if !success && !output.trim_start().starts_with('{') {
                review.content = Loaded::Failed(output.to_string());
                return true;
            }
            match diff_view::parse_session_diff_snapshot(output) {
                Ok(snapshot) => {
                    let requested = review.session.as_ref().and_then(|s| {
                        s.requested_path
                            .as_ref()
                            .map(|path| (path, &s.snapshot.session_id))
                    });
                    let selected_file = if let Some((path, original)) = requested {
                        if snapshot.scope != "session"
                            || (!original.is_empty() && *original != snapshot.session_id)
                            || self
                                .session
                                .session_id
                                .as_ref()
                                .is_some_and(|id| *id != snapshot.session_id)
                        {
                            review.content = Loaded::Failed("Session changed. Reopen the inspector to review the current changes.".into());
                            return true;
                        }
                        // The sidecar projects session paths through capText at 512
                        // UTF-16 units. A prefix and length cannot identify a file.
                        if path
                            .rsplit_once("…[truncated ")
                            .is_some_and(|(prefix, suffix)| {
                                prefix.encode_utf16().count() == 512
                                    && suffix
                                        .strip_suffix(" chars]")
                                        .is_some_and(|n| n.parse::<usize>().is_ok())
                            })
                        {
                            review.content = Loaded::Failed(
                                "Inspector path was truncated. Open /diff to select the full path."
                                    .into(),
                            );
                            return true;
                        }
                        let mut matches = snapshot
                            .files
                            .iter()
                            .enumerate()
                            .filter(|(_, f)| f.path == *path);
                        let Some((index, _)) = matches.next() else {
                            review.content = Loaded::Failed(format!(
                                "File no longer listed in the session diff: {path}"
                            ));
                            return true;
                        };
                        if matches.next().is_some() {
                            review.content = Loaded::Failed(format!(
                                "More than one session change matches {path}. Open /diff to select one."
                            ));
                            return true;
                        }
                        index
                    } else {
                        prev_path
                            .as_deref()
                            .and_then(|p| snapshot.files.iter().position(|f| f.path == p))
                            .unwrap_or(0)
                    };
                    let content = if let Some(entry) = snapshot.files.get(selected_file) {
                        Loaded::Ready(ReviewContent::for_session_file(
                            entry,
                            review.compact_context,
                        ))
                    } else {
                        Loaded::Ready(ReviewContent::new(Patch::default(), None))
                    };
                    let focus = if snapshot.files.len() <= 1 || !show_sidebar {
                        ReviewFocus::DiffPane
                    } else {
                        ReviewFocus::FileList
                    };
                    review.content = content;
                    review.top = 0;
                    review.left = 0;
                    let hunk = serde_json::from_str::<serde_json::Value>(output)
                        .ok()
                        .and_then(|v| serde_json::from_value(v.get("hunkFeedback")?.clone()).ok())
                        .unwrap_or_default();
                    review.session = Some(Box::new(SessionReviewData {
                        requested_path: None,
                        refresh_path: None,
                        snapshot,
                        selected_file,
                        file_scroll: 0,
                        focus,
                        show_sidebar,
                        stale: false,
                        pending_revert: None,
                        hunk,
                        action_request: None,
                        banner: prev_banner,
                    }));
                }
                Err(err) => {
                    review.content = Loaded::Failed(err);
                }
            }
            return true;
        }
        if let Some(session) = &mut review.session
            && let Some((req_id, mutation)) = session.action_request.clone()
            && req_id == id
        {
            session.action_request = None;
            match mutation {
                ReviewMutation::ToggleReviewed(target_path) => {
                    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(output) {
                        let ok = parsed
                            .get("ok")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(success);
                        if ok {
                            let next = parsed
                                .get("reviewed")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(true);
                            if let Some(file) = session
                                .snapshot
                                .files
                                .iter_mut()
                                .find(|f| f.path == target_path)
                            {
                                file.reviewed = next;
                                file.stale_review = false;
                            }
                            session.snapshot.summary.reviewed_count =
                                session.snapshot.files.iter().filter(|f| f.reviewed).count();
                            session.banner = Some((
                                Tone::Good,
                                format!(
                                    "{}: {}",
                                    if next {
                                        "Marked reviewed"
                                    } else {
                                        "Marked unreviewed"
                                    },
                                    target_path
                                ),
                            ));
                        } else {
                            let err = parsed
                                .get("error")
                                .and_then(|v| v.as_str())
                                .unwrap_or(output);
                            session.banner = Some((Tone::Caution, err.to_string()));
                        }
                    } else {
                        session.banner = Some((
                            if success { Tone::Good } else { Tone::Caution },
                            output.to_string(),
                        ));
                    }
                }
                ReviewMutation::Hunk(intent) => {
                    let parsed = serde_json::from_str::<serde_json::Value>(output).ok();
                    if success && intent == "preview" {
                        if let Some(value) = parsed.as_ref()
                            && let Some(token) = value["confirmationId"].as_str()
                            && let Some(patch) = value["patch"].as_str()
                        {
                            // The selection may have moved while the preview was prepared: show the previewed file.
                            let path = value["path"].as_str().unwrap_or_default();
                            let Some(index) =
                                session.snapshot.files.iter().position(|f| f.path == path)
                            else {
                                session.banner = Some((
                                    Tone::Caution,
                                    "The previewed file is no longer listed. Refresh with [r]."
                                        .into(),
                                ));
                                return true;
                            };
                            session.selected_file = index;
                            session.focus = ReviewFocus::DiffPane;
                            session.hunk.cursor = None;
                            session.hunk.confirmation = Some(token.to_string());
                            session.banner = Some((
                                Tone::Caution,
                                "Inverse patch preview. [y] apply [n] cancel".into(),
                            ));
                            review.content = Loaded::Ready(ReviewContent::operation(
                                diff_view::parse(patch),
                                None,
                            ));
                            review.top = 0;
                            review.left = 0;
                        }
                    } else if success && (intent == "apply" || intent == "undo") {
                        let path = session
                            .snapshot
                            .files
                            .get(session.selected_file)
                            .map(|f| f.path.clone());
                        let banner = Some((
                            Tone::Good,
                            "Hunk updated. Fresh verification required.".into(),
                        ));
                        if let Some(action) = self.open_session_review_with_banner(
                            SessionScope::Session,
                            true,
                            banner,
                        ) {
                            if let Some(Overlay::Review(r)) = &mut self.overlay
                                && let Some(s) = &mut r.session
                            {
                                s.refresh_path = path;
                            }
                            self.outbox.push(action);
                        }
                    } else {
                        if success
                            && (intent == "comment" || intent == "reject")
                            && let Some(value) = parsed
                        {
                            session.hunk.feedback.push(value);
                        }
                        session.banner = Some((
                            if success { Tone::Good } else { Tone::Bad },
                            if success {
                                format!("Hunk {intent} recorded.")
                            } else {
                                output.to_string()
                            },
                        ));
                    }
                }
                ReviewMutation::RevertFile(_target_path) => {
                    let (ok, message) =
                        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(output) {
                            (
                                parsed
                                    .get("success")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(success),
                                parsed
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or(output)
                                    .to_string(),
                            )
                        } else {
                            (success, output.to_string())
                        };
                    let banner = Some((if ok { Tone::Good } else { Tone::Bad }, message));
                    session.banner = banner.clone();
                    if ok
                        && let ReviewScope::Session { scope } = review.scope
                        && let Some(action) =
                            self.open_session_review_with_banner(scope, true, banner)
                    {
                        self.outbox.push(action);
                    }
                }
            }
            return true;
        }
        false
    }

    fn select_session_file(review: &mut DiffReview, next: usize) {
        let Some(session) = &mut review.session else {
            return;
        };
        if session.snapshot.files.is_empty() {
            return;
        }
        let clamped = next.min(session.snapshot.files.len() - 1);
        session.selected_file = clamped;
        session.pending_revert = None;
        session.hunk.cursor = None;
        let entry = &session.snapshot.files[clamped];
        review.content = Loaded::Ready(ReviewContent::for_session_file(
            entry,
            review.compact_context,
        ));
        review.top = 0;
        review.left = 0;
    }

    fn review_entry(&mut self, index: usize, wrap: bool) -> Option<Action> {
        let (view_mode, compact_context) = match &self.overlay {
            Some(Overlay::Review(existing)) => (existing.view_mode, existing.compact_context),
            _ => (DiffViewMode::Unified, false),
        };
        match &self.transcript[index] {
            Entry::Output {
                text, truncated, ..
            } => {
                let patch = diff_view::parse(text);
                let limit = truncated.then(|| {
                    "Output limit reached: this is the beginning of the diff. Inspect the workspace for the rest.".to_string()
                });
                let mut content = ReviewContent::new(patch, limit);
                if compact_context {
                    content.rebuild_rows(true, false);
                }
                self.overlay = Some(Overlay::Review(DiffReview {
                    request: String::new(),
                    scope: ReviewScope::Workspace { entry: index },
                    content: Loaded::Ready(content),
                    top: 0,
                    left: 0,
                    wrap,
                    view_mode,
                    compact_context,
                    session: None,
                }));
                None
            }
            entry => {
                let card = entry.card()?;
                let (path, evidence) = (card.path.clone(), card.evidence.clone());
                self.panel_seq += 1;
                let request = format!("d{}", self.panel_seq);
                let unavailable = evidence.is_empty() || self.link != Link::Ready;
                self.overlay = Some(Overlay::Review(DiffReview {
                    request: request.clone(),
                    scope: ReviewScope::Operation { entry: index, path },
                    content: if unavailable {
                        Loaded::Failed("This edit's record belongs to an earlier agent process; the preview in the transcript is what remains.".into())
                    } else {
                        Loaded::Waiting
                    },
                    top: 0,
                    left: 0,
                    wrap,
                    view_mode,
                    compact_context,
                    session: None,
                }));
                (!unavailable).then_some(Action::Send(Command::ToolDetail {
                    id: request,
                    evidence,
                }))
            }
        }
    }

    fn on_review_key(&mut self, key: KeyEvent) -> Option<Action> {
        let page = Self::page(self.layout.overlay_rows);
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);

        // Hunk actions carry only the opaque ID. The sidecar reconstructs the change.
        if let Some(Overlay::Review(review)) = &mut self.overlay
            && let Some(session) = &mut review.session
        {
            if let Some((id, text)) = &mut session.hunk.comment {
                match key.code {
                    KeyCode::Esc => session.hunk.comment = None,
                    KeyCode::Backspace => {
                        text.pop();
                    }
                    KeyCode::Char(c) if !ctrl && text.len() < 2000 => text.push(c),
                    KeyCode::Enter if !text.trim().is_empty() => {
                        let args = format!("hunk comment {id} {text}");
                        session.hunk.comment = None;
                        self.panel_seq += 1;
                        let req = format!("d{}", self.panel_seq);
                        session.action_request =
                            Some((req.clone(), ReviewMutation::Hunk("comment".into())));
                        return Some(Action::Send(Command::Slash {
                            id: req,
                            command: "diff".into(),
                            args,
                        }));
                    }
                    _ => {}
                }
                return None;
            }
            if let Some(token) = session.hunk.confirmation.clone() {
                match key.code {
                    KeyCode::Char('y' | 'Y') => {
                        if self.session.busy {
                            return None;
                        }
                        session.hunk.confirmation = None;
                        self.panel_seq += 1;
                        let req = format!("d{}", self.panel_seq);
                        session.action_request =
                            Some((req.clone(), ReviewMutation::Hunk("apply".into())));
                        return Some(Action::Send(Command::Slash {
                            id: req,
                            command: "diff".into(),
                            args: format!("hunk apply {token}"),
                        }));
                    }
                    KeyCode::Char('n' | 'N') | KeyCode::Esc => {
                        session.hunk.confirmation = None;
                        if let Some(file) = session.snapshot.files.get(session.selected_file) {
                            review.content = Loaded::Ready(ReviewContent::for_session_file(
                                file,
                                review.compact_context,
                            ));
                        }
                        review.top = 0;
                    }
                    // A long or wide inverse patch has to be readable before it is approved.
                    code => match code {
                        KeyCode::Up | KeyCode::Char('k') => {
                            review.top = review.top.saturating_sub(1);
                        }
                        KeyCode::Down | KeyCode::Char('j') => {
                            review.top = review.top.saturating_add(1);
                        }
                        KeyCode::PageUp => review.top = review.top.saturating_sub(page),
                        KeyCode::PageDown | KeyCode::Char(' ') => {
                            review.top = review.top.saturating_add(page);
                        }
                        KeyCode::Home | KeyCode::Char('g') => review.top = 0,
                        KeyCode::End | KeyCode::Char('G') => review.top = usize::MAX,
                        KeyCode::Left | KeyCode::Char('h') if !review.wrap => {
                            review.left = review.left.saturating_sub(8);
                        }
                        KeyCode::Right | KeyCode::Char('l') if !review.wrap => {
                            review.left = review.left.saturating_add(8);
                        }
                        KeyCode::Char('0') => review.left = 0,
                        KeyCode::Char('w') => {
                            review.wrap = !review.wrap;
                            review.left = 0;
                        }
                        _ => {}
                    },
                }
                return None;
            }
            if !ctrl
                && key.code == KeyCode::Char('U')
                && !self.session.busy
                && session.action_request.is_none()
            {
                let token = session
                    .hunk
                    .edits
                    .iter()
                    .rev()
                    .find(|e| e["state"] == "applied")?["id"]
                    .as_str()?
                    .to_string();
                self.panel_seq += 1;
                let req = format!("d{}", self.panel_seq);
                session.action_request = Some((req.clone(), ReviewMutation::Hunk("undo".into())));
                return Some(Action::Send(Command::Slash {
                    id: req,
                    command: "diff".into(),
                    args: format!("hunk undo {token}"),
                }));
            }
            if !ctrl && matches!(key.code, KeyCode::Char('C' | 'R' | 'P')) {
                if self.session.busy || session.action_request.is_some() {
                    return None;
                }
                let file = session
                    .snapshot
                    .files
                    .get(session.selected_file)?
                    .path
                    .clone();
                let index = match &review.content {
                    Loaded::Ready(content) => {
                        let gaps: Vec<(usize, usize)> = if review.view_mode == DiffViewMode::Split
                            && (self.layout.overlay_diff_width == 0
                                || self.layout.overlay_diff_width >= diff_view::MIN_SPLIT_WIDTH)
                        {
                            content
                                .split_rows
                                .iter()
                                .enumerate()
                                .filter_map(|(i, r)| match r {
                                    diff_view::SplitRow::Gap(_, h) => Some((i, *h)),
                                    _ => None,
                                })
                                .collect()
                        } else {
                            content
                                .rows
                                .iter()
                                .enumerate()
                                .filter_map(|(i, r)| match r {
                                    diff_view::Row::Gap(_, h) => Some((i, *h)),
                                    _ => None,
                                })
                                .collect()
                        };
                        let chosen = session.hunk.cursor.unwrap_or(review.top);
                        gaps.iter()
                            .rev()
                            .find(|(i, _)| *i <= chosen)
                            .or(gaps.first())
                            .map(|(_, h)| *h)?
                    }
                    _ => return None,
                };
                let anchor = session
                    .hunk
                    .anchors
                    .iter()
                    .find(|a| a.path == file && a.index == index)?
                    .id
                    .clone();
                if key.code == KeyCode::Char('C') {
                    session.hunk.comment = Some((anchor, String::new()));
                    return None;
                }
                let (intent, target) = if key.code == KeyCode::Char('R') {
                    ("reject", anchor)
                } else {
                    ("preview", anchor)
                };
                self.panel_seq += 1;
                let req = format!("d{}", self.panel_seq);
                session.action_request = Some((req.clone(), ReviewMutation::Hunk(intent.into())));
                return Some(Action::Send(Command::Slash {
                    id: req,
                    command: "diff".into(),
                    args: format!("hunk {intent} {target}"),
                }));
            }
        }

        // Handle inline safe-revert confirmation first (`y` confirms, `n`/`Esc` cancels without closing overlay).
        if let Some(Overlay::Review(review)) = &mut self.overlay
            && let Some(session) = &mut review.session
            && let Some(target_path) = session.pending_revert.clone()
        {
            match key.code {
                KeyCode::Char('y') | KeyCode::Char('Y') => {
                    session.pending_revert = None;
                    if self.session.busy {
                        session.banner = Some((
                            Tone::Caution,
                            "Cannot revert while a turn is active.".into(),
                        ));
                        return None;
                    }
                    self.panel_seq += 1;
                    let req = format!("d{}", self.panel_seq);
                    session.action_request =
                        Some((req.clone(), ReviewMutation::RevertFile(target_path.clone())));
                    session.banner = Some((Tone::Caution, format!("Reverting {target_path}…")));
                    let encoded_path =
                        serde_json::to_string(&target_path).unwrap_or_else(|_| target_path.clone());
                    return Some(Action::Send(Command::Slash {
                        id: req,
                        command: "diff".into(),
                        args: format!("revert {encoded_path} --json"),
                    }));
                }
                KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => {
                    session.pending_revert = None;
                    session.banner = Some((Tone::Good, "Revert cancelled.".into()));
                    return None;
                }
                _ => return None,
            }
        }

        // Handle keys that need &mut self (scope switching, receipt open, mutations) before borrowing self.overlay mutably.
        let is_session = matches!(
            &self.overlay,
            Some(Overlay::Review(DiffReview {
                scope: ReviewScope::Session { .. },
                ..
            }))
        );
        match key.code {
            KeyCode::Char('s') if !ctrl => {
                let next = match &self.overlay {
                    Some(Overlay::Review(DiffReview {
                        scope: ReviewScope::Session { scope },
                        ..
                    })) => scope.next(),
                    _ => SessionScope::Session,
                };
                return self.open_session_review(next, false);
            }
            KeyCode::Char('1') if !ctrl => {
                return self.open_session_review(SessionScope::Session, false);
            }
            KeyCode::Char('2') if !ctrl => {
                return self.open_session_review(SessionScope::Turn, false);
            }
            KeyCode::Char('3') if !ctrl => {
                return self.open_session_review(SessionScope::Working, false);
            }
            KeyCode::Char('4') if !ctrl => {
                return self.open_session_review(SessionScope::Base, false);
            }
            KeyCode::Char('r') if !ctrl && is_session => {
                if let Some(Overlay::Review(DiffReview {
                    scope: ReviewScope::Session { scope },
                    ..
                })) = &self.overlay
                {
                    let scope = *scope;
                    return self.open_session_review(scope, true);
                }
            }
            KeyCode::Char('e') if !ctrl => {
                return self.open_receipt();
            }
            KeyCode::Char('m') if !ctrl && is_session => {
                let target = if let Some(Overlay::Review(review)) = &self.overlay
                    && let Some(session) = &review.session
                    && let Some(file) = session.snapshot.files.get(session.selected_file)
                {
                    Some((file.path.clone(), file.ownership.clone(), file.reviewed))
                } else {
                    None
                };
                if let Some((path, ownership, reviewed)) = target {
                    if ownership == "external" {
                        if let Some(Overlay::Review(review)) = &mut self.overlay
                            && let Some(session) = &mut review.session
                        {
                            session.banner = Some((
                                Tone::Caution,
                                format!(
                                    "'{path}' is external/user-owned; only session-owned changes track reviewed state."
                                ),
                            ));
                        }
                        return None;
                    }
                    self.panel_seq += 1;
                    let req = format!("d{}", self.panel_seq);
                    if let Some(Overlay::Review(review)) = &mut self.overlay
                        && let Some(session) = &mut review.session
                    {
                        session.action_request =
                            Some((req.clone(), ReviewMutation::ToggleReviewed(path.clone())));
                    }
                    let encoded_path =
                        serde_json::to_string(&path).unwrap_or_else(|_| path.clone());
                    return Some(Action::Send(Command::Slash {
                        id: req,
                        command: "diff".into(),
                        args: format!(
                            "review {} {} --json",
                            encoded_path,
                            if reviewed { "todo" } else { "done" }
                        ),
                    }));
                }
                return None;
            }
            KeyCode::Char('u') if !ctrl && is_session => {
                let busy = self.session.busy;
                let read_only = self.session.mode == "read-only";
                if let Some(Overlay::Review(review)) = &mut self.overlay
                    && let Some(session) = &mut review.session
                    && let Some(file) = session.snapshot.files.get(session.selected_file)
                {
                    if busy {
                        session.banner = Some((
                            Tone::Caution,
                            "Cannot revert while a turn is active.".into(),
                        ));
                    } else if read_only {
                        session.banner = Some((
                            Tone::Caution,
                            "Revert refused: session is in read-only mode.".into(),
                        ));
                    } else if !file.revertible {
                        session.banner = Some((
                            Tone::Caution,
                            file.revert_reason.clone().unwrap_or_else(|| {
                                format!("Cannot safely revert '{}'.", file.path)
                            }),
                        ));
                    } else {
                        session.pending_revert = Some(file.path.clone());
                    }
                }
                return None;
            }
            _ => {}
        }

        let Some(Overlay::Review(review)) = &mut self.overlay else {
            return None;
        };

        // Session review focus & sidebar controls
        if let Some(session) = &mut review.session {
            match key.code {
                KeyCode::Tab => {
                    if session.show_sidebar && !session.snapshot.files.is_empty() {
                        session.focus = match session.focus {
                            ReviewFocus::FileList => ReviewFocus::DiffPane,
                            ReviewFocus::DiffPane => ReviewFocus::FileList,
                        };
                    }
                    return None;
                }
                KeyCode::Char('f') if !ctrl => {
                    session.show_sidebar = !session.show_sidebar;
                    if !session.show_sidebar {
                        session.focus = ReviewFocus::DiffPane;
                    }
                    return None;
                }
                KeyCode::Enter if session.focus == ReviewFocus::FileList => {
                    session.focus = ReviewFocus::DiffPane;
                    return None;
                }
                KeyCode::Up | KeyCode::Char('k') if session.focus == ReviewFocus::FileList => {
                    let prev = session.selected_file.saturating_sub(1);
                    Self::select_session_file(review, prev);
                    return None;
                }
                KeyCode::Down | KeyCode::Char('j') if session.focus == ReviewFocus::FileList => {
                    let next = session.selected_file.saturating_add(1);
                    Self::select_session_file(review, next);
                    return None;
                }
                _ => {}
            }
        }

        let use_split = review.view_mode == DiffViewMode::Split
            && (self.layout.overlay_diff_width == 0
                || self.layout.overlay_diff_width >= diff_view::MIN_SPLIT_WIDTH);
        let hunk_starts = match &review.content {
            Loaded::Ready(content) => {
                if use_split {
                    content
                        .split_rows
                        .iter()
                        .enumerate()
                        .filter(|(_, row)| matches!(row, diff_view::SplitRow::Gap(..)))
                        .map(|(i, _)| i)
                        .collect::<Vec<_>>()
                } else {
                    content
                        .rows
                        .iter()
                        .enumerate()
                        .filter(|(_, row)| matches!(row, diff_view::Row::Gap(..)))
                        .map(|(i, _)| i)
                        .collect::<Vec<_>>()
                }
            }
            _ => Vec::new(),
        };
        let file_starts = match &review.content {
            Loaded::Ready(content) => {
                if use_split {
                    content
                        .split_rows
                        .iter()
                        .enumerate()
                        .filter(|(_, row)| matches!(row, diff_view::SplitRow::File(_)))
                        .map(|(i, _)| i)
                        .collect::<Vec<_>>()
                } else {
                    content
                        .rows
                        .iter()
                        .enumerate()
                        .filter(|(_, row)| matches!(row, diff_view::Row::File(_)))
                        .map(|(i, _)| i)
                        .collect::<Vec<_>>()
                }
            }
            _ => Vec::new(),
        };

        let chosen = review
            .session
            .as_mut()
            .and_then(|session| session.hunk.cursor.take())
            .unwrap_or(review.top);
        match key.code {
            KeyCode::Esc | KeyCode::Char('q') => self.overlay = None,
            KeyCode::Char('d') if ctrl => self.overlay = None,
            KeyCode::Up | KeyCode::Char('k') => review.top = review.top.saturating_sub(1),
            KeyCode::Down | KeyCode::Char('j') => review.top = review.top.saturating_add(1),
            KeyCode::PageUp => review.top = review.top.saturating_sub(page),
            KeyCode::PageDown | KeyCode::Char(' ') => review.top = review.top.saturating_add(page),
            KeyCode::Home | KeyCode::Char('g') => review.top = 0,
            KeyCode::End | KeyCode::Char('G') => review.top = usize::MAX,
            KeyCode::Left | KeyCode::Char('h') if !review.wrap => {
                review.left = review.left.saturating_sub(8)
            }
            KeyCode::Right | KeyCode::Char('l') if !review.wrap => {
                review.left = review.left.saturating_add(8)
            }
            KeyCode::Char('0') => review.left = 0,
            KeyCode::Char('w') => {
                review.wrap = !review.wrap;
                review.left = 0;
            }
            KeyCode::Char('v') if !ctrl => {
                review.view_mode = match review.view_mode {
                    DiffViewMode::Unified => DiffViewMode::Split,
                    DiffViewMode::Split => DiffViewMode::Unified,
                };
                review.top = 0;
                review.left = 0;
            }
            KeyCode::Char('c') if !ctrl => {
                review.compact_context = !review.compact_context;
                let omit_heading = !matches!(review.scope, ReviewScope::Workspace { .. });
                if let Loaded::Ready(content) = &mut review.content {
                    content.rebuild_rows(review.compact_context, omit_heading);
                }
                review.top = 0;
            }
            KeyCode::Char('n' | 'p') => {
                let next = if key.code == KeyCode::Char('n') {
                    hunk_starts.iter().copied().find(|&i| i > chosen)
                } else {
                    hunk_starts.iter().rev().copied().find(|&i| i < chosen)
                };
                if let Some(next) = next {
                    review.top = next;
                }
                if let Some(session) = &mut review.session {
                    session.hunk.cursor = Some(next.unwrap_or(chosen));
                }
            }
            KeyCode::Char(c @ ('[' | ']')) => match review.scope {
                ReviewScope::Session { .. } => {
                    let current = review.session.as_ref().map_or(0, |s| s.selected_file);
                    let next = if c == ']' {
                        current.saturating_add(1)
                    } else {
                        current.saturating_sub(1)
                    };
                    Self::select_session_file(review, next);
                }
                ReviewScope::Workspace { .. } => {
                    let next = if c == ']' {
                        file_starts.iter().copied().find(|&i| i > review.top)
                    } else {
                        file_starts.iter().rev().copied().find(|&i| i < review.top)
                    };
                    if let Some(next) = next {
                        review.top = next;
                    }
                }
                ReviewScope::Operation { entry, .. } => {
                    let wrap = review.wrap;
                    let next = if c == ']' {
                        (entry + 1..self.transcript.len())
                            .find(|&i| self.transcript[i].card().is_some())
                    } else {
                        (0..entry)
                            .rev()
                            .find(|&i| self.transcript[i].card().is_some())
                    };
                    if let Some(next) = next {
                        return self.review_entry(next, wrap);
                    }
                }
            },
            KeyCode::Char('i') => {
                if let ReviewScope::Operation { entry, .. } = review.scope
                    && let Some((tool, subject, evidence)) = self.call_record(entry)
                    && !evidence.is_empty()
                {
                    self.panel_seq += 1;
                    let request = format!("d{}", self.panel_seq);
                    self.overlay = Some(Overlay::Detail(Detail {
                        evidence: evidence.clone(),
                        request: request.clone(),
                        tool,
                        subject,
                        record: Loaded::Waiting,
                        scroll: 0,
                    }));
                    return Some(Action::Send(Command::ToolDetail {
                        id: request,
                        evidence,
                    }));
                }
            }
            _ => {}
        }
        None
    }

    pub(super) fn open_inspector_child(&mut self, key: &ChildKey) -> Option<Action> {
        if self.session.session_id.as_deref() != Some(key.session.as_str()) {
            return None;
        }
        let index = self.transcript.iter().rposition(|entry| {
            matches!(entry,
            Entry::Tool { call_id, evidence, tool, .. }
                if call_id == &key.parent && evidence == &key.child && tool == "spawn_subagent")
        })?;
        self.selected = Some(index);
        self.focus = Focus::Transcript;
        self.open_detail()
    }

    fn open_detail(&mut self) -> Option<Action> {
        if self.link != Link::Ready {
            return None;
        }
        if let Some(index) = self.selected
            && self.transcript.get(index).is_some_and(Entry::reviewable)
        {
            return self.open_review(Some(index));
        }
        let found = self.selected.and_then(|index| self.call_record(index));
        let Some((tool, subject, evidence)) = found else {
            self.selected = None;
            return None;
        };
        if evidence.is_empty() {
            self.transcript.push(Entry::Info(
                "This tool call has no recorded details.".into(),
            ));
            return None;
        }
        self.panel_seq += 1;
        let request = format!("d{}", self.panel_seq);
        self.overlay = Some(Overlay::Detail(Detail {
            evidence: evidence.clone(),
            request: request.clone(),
            tool,
            subject,
            record: Loaded::Waiting,
            scroll: 0,
        }));
        if self.child_stream_supported
            && matches!(&self.overlay, Some(Overlay::Detail(d)) if d.tool == "spawn_subagent")
            && let Some(Entry::Tool {
                call_id, status, ..
            }) = self.selected.and_then(|i| self.transcript.get(i))
            && let Some(session) = self.session.session_id.clone()
            && [session.as_str(), call_id.as_str(), evidence.as_str()]
                .iter()
                .all(|v| !v.is_empty() && v.len() <= 160)
        {
            let key = ChildKey {
                session,
                parent: call_id.clone(),
                child: evidence.clone(),
            };
            let mut detail = ChildDetail::new(key.clone());
            detail.child_id = self
                .children
                .iter()
                .find(|child| child.key == key)
                .and_then(|child| child.child_id.clone());
            // The stream carries decisions and tool events only: a settled delegate's report is in its record.
            if *status != ToolStatus::Running {
                self.outbox.push(Action::Send(Command::ToolDetail {
                    id: request,
                    evidence,
                }));
            }
            if let Some(previous) = self.child_detail.replace(detail)
                && previous.key != key
            {
                self.outbox.push(Action::Send(Command::ChildUnsubscribe {
                    key: previous.key,
                }));
            }
            return Some(Action::Send(Command::ChildSubscribe { key }));
        }
        Some(Action::Send(Command::ToolDetail {
            id: request,
            evidence,
        }))
    }

    fn open_receipt(&mut self) -> Option<Action> {
        if self.link != Link::Ready {
            return None;
        }
        self.panel_seq += 1;
        let request = format!("r{}", self.panel_seq);
        self.overlay = Some(Overlay::Receipt(ReceiptPanel {
            request: request.clone(),
            sections: Loaded::Waiting,
            scroll: 0,
        }));
        Some(Action::Send(Command::Receipt { id: request }))
    }

    /// Whether `id` names a detail or receipt request this client sent, open or not.
    fn issued_panel(&self, id: &str) -> bool {
        id.strip_prefix(['d', 'r', 'm', 'c', 'x'])
            .and_then(|n| n.parse::<u64>().ok())
            .is_some_and(|n| (1..=self.panel_seq).contains(&n))
    }

    /// Request id of the open detail or receipt panel while it waits for its answer.
    fn waiting_panel(&self) -> Option<&str> {
        match &self.overlay {
            Some(Overlay::Detail(Detail {
                request,
                record: Loaded::Waiting,
                ..
            }))
            | Some(Overlay::Review(DiffReview {
                request,
                content: Loaded::Waiting,
                ..
            }))
            | Some(Overlay::Receipt(ReceiptPanel {
                request,
                sections: Loaded::Waiting,
                ..
            }))
            | Some(Overlay::Models(Picker {
                request,
                catalog: Fetch::Waiting,
                ..
            })) => Some(request.as_str()),
            Some(Overlay::Connect(Connect {
                step: Step::Waiting { request, .. },
                ..
            })) => Some(request.as_str()),
            _ => None,
        }
    }

    fn interrupt_running_tools(&mut self) {
        for entry in &mut self.transcript {
            if let Entry::Tool { status, .. } = entry
                && *status == ToolStatus::Running
            {
                *status = ToolStatus::Interrupted;
            }
        }
    }
}

/// Prefix that makes steering ids unique across TUI processes: a resumed session keeps the ids it already applied,
/// so a new `g1` must not look like a resend of an old one. Tests use bare ids.
fn steer_prefix() -> String {
    if cfg!(test) {
        return String::new();
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    static PREFIX: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    PREFIX
        .get_or_init(|| format!("{:x}{:x}-", std::process::id(), nanos % 0xffff_ffff))
        .clone()
}

/// Why a turn that ends unverified is unverified, from what this turn itself did (D-04): a verifier that ran only before
/// the change, or that a later edit made stale, is said to have run, and a turn that changed nothing does not claim that
/// files changed. Only VERIFICATION_NOT_RUN is about verifier runs; every other reason, and a result without evidence
/// (an older sidecar), keeps the previous wording. The REPL line (cli/src/core/turn.ts evidenceTail) reports the same
/// facts under the same conditions, in shorter phrasing.
fn unverified_cause(reason: &str, evidence: &Value) -> String {
    const PLAIN: &str = "Files changed, but no verifier ran before the agent finished.";
    if reason != "VERIFICATION_NOT_RUN" || !evidence.is_object() {
        return PLAIN.into();
    }
    if evidence["workspaceChanged"] == "no" && evidence["carriedChanges"] == Value::Bool(true) {
        let denied = evidence["denied"].as_u64().unwrap_or(0);
        let denial = if denied > 0 {
            format!(
                " ({denied} action{} denied)",
                if denied == 1 { "" } else { "s" }
            )
        } else {
            String::new()
        };
        return format!(
            "No files changed this turn{denial}; changes from an earlier turn are still unverified."
        );
    }
    let changed = if evidence["workspaceChanged"] == "unknown" {
        "Files may have changed"
    } else {
        "Files changed"
    };
    let last = evidence["verifierRuns"]
        .as_array()
        .and_then(|runs| runs.last());
    let command = last
        .and_then(|run| run["command"].as_str())
        .map(short_command);
    match (last.and_then(|run| run["phase"].as_str()), command) {
        (Some("before_change"), Some(c)) => {
            format!("{changed}. {c} ran before the change; nothing checked the change itself.")
        }
        (Some("completion"), Some(c)) => {
            format!("{changed}. {c} ran, but the change was edited after it.")
        }
        _ => format!("{changed}, but no verifier ran before the agent finished."),
    }
}

/// A verifier command shortened for a one-line cause.
fn short_command(command: &str) -> String {
    if command.chars().count() > 60 {
        format!("{}…", command.chars().take(59).collect::<String>())
    } else {
        command.to_string()
    }
}

/// The outcome in words, from the reported execution, outcome and reason only. Raw fields stay in the receipt.
pub fn outcome_for(turn: &Value) -> Outcome {
    let execution = turn["execution"].as_str().unwrap_or("");
    let outcome = turn["outcome"].as_str().unwrap_or("");
    let reason = turn["reason"].as_str().unwrap_or("");
    let detail = turn["detail"]
        .as_str()
        .filter(|d| !d.is_empty())
        .map(str::to_string);
    let verifier = turn["verification"]["command"].as_str().map(str::to_string);
    let text = |s: &str| Some(s.to_string()).filter(|s| !s.is_empty());
    let mut items = Vec::new();
    let objective = &turn["objective"];
    let open_objective = objective["status"]
        .as_str()
        .is_some_and(|status| status != "completed")
        && objective["remaining"]
            .as_array()
            .is_some_and(|remaining| !remaining.is_empty());
    let inference_failed = turn["inferenceFailure"].is_object();
    let reason = if reason.is_empty() && open_objective && execution == "COMPLETED" {
        "REQUIREMENTS_INCOMPLETE"
    } else if reason.is_empty() && inference_failed {
        "INFERENCE_FAILED"
    } else {
        reason
    };
    let (title, cause, next) = match (execution, outcome, reason) {
        ("COMPLETED", "VERIFIED", _) => match turn["contextNotRetained"].as_u64() {
            // The verifier passed, but the work may rest on output the model no longer had (CTX-03).
            Some(n) if n > 0 => (
                "Done · verified (some context lost)".to_string(),
                Some(format!(
                    "{} passed; {n} tool output{} the work may rest on left context and {} not read again.",
                    verifier.clone().unwrap_or_else(|| "The verifier".into()),
                    if n == 1 { "" } else { "s" },
                    if n == 1 { "was" } else { "were" }
                )),
                text("check the result against the source yourself (v shows the receipt)"),
            ),
            _ => (
                "Done · verified".to_string(),
                verifier.map(|c| format!("{c} passed")),
                None,
            ),
        },
        // The suite passed but nothing shows it tested the change: nothing else broke, the change itself is unproven.
        // The tests cover the change, but only tests Nexus wrote (or that passed before it too) check it.
        ("COMPLETED", "REGRESSION_FREE", _)
            if turn["verification"]["independent"] == Value::Bool(false) =>
        {
            (
                "Done · tests pass (own tests only)".to_string(),
                Some(format!(
                    "{} passed, but {}.",
                    verifier.unwrap_or_else(|| "The test command".into()),
                    turn["verification"]["independenceDetail"]
                        .as_str()
                        .unwrap_or("nothing independent of Nexus shows the change")
                )),
                text(
                    "check the change against what you asked for (/diff), or configure a verifier you trust",
                ),
            )
        }
        ("COMPLETED", "REGRESSION_FREE", _) => (
            "Done · tests passed, change not covered".to_string(),
            Some(format!(
                "{} passed, but none of the tests it ran covers the changed files.",
                verifier.unwrap_or_else(|| "The test command".into())
            )),
            text(
                "add a test for the change (or run one that names it), or check it yourself with /diff",
            ),
        ),
        ("COMPLETED", "NOT_REQUIRED", _) => {
            let denied = turn["turnEvidence"]["denied"].as_u64().unwrap_or(0);
            let cause = if denied > 0 {
                format!(
                    "No files changed: you denied {denied} action{}.",
                    if denied == 1 { "" } else { "s" }
                )
            } else {
                "No files changed, so there was nothing to verify.".to_string()
            };
            ("Done".to_string(), Some(cause), None)
        }
        ("COMPLETED", "UNVERIFIED", "NO_APPLICABLE_VERIFIER") => (
            "Done · not verified".to_string(),
            text("Files changed; no test command is available."),
            text("check the changes yourself (/diff), or run /test <command>"),
        ),
        ("COMPLETED", "UNVERIFIED", _) => (
            "Done · not verified".to_string(),
            text(&unverified_cause(reason, &turn["turnEvidence"])),
            text("run /test, or ask Nexus to verify the change"),
        ),
        ("COMPLETED", "NOT_ESTABLISHED", "VERIFIER_FAILED") => (
            "Verification failed".to_string(),
            Some(format!(
                "{} failed",
                detail
                    .clone()
                    .or(verifier)
                    .unwrap_or_else(|| "the verifier".into())
            )),
            text("v shows the failing check; ask Nexus to fix it"),
        ),
        ("COMPLETED", "NOT_ESTABLISHED", "VERIFIER_TIMED_OUT") => (
            "Verification timed out".to_string(),
            detail.clone(),
            text("raise NEXUS_VERIFIER_TIMEOUT_SECS, or run the tests yourself"),
        ),
        ("COMPLETED", "NOT_ESTABLISHED", "REQUIREMENTS_INCOMPLETE") => {
            if let Some(remaining) = turn["objective"]["remaining"].as_array() {
                items = remaining
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
            }
            let open = items.len();
            let mut cause = format!(
                "The agent finished with {open} requirement{} not done.",
                if open == 1 { "" } else { "s" }
            );
            if let Some(check) = objective["failedCheck"].as_str() {
                cause.push_str(&format!(" Failed check: {check}."));
            }
            (
                "Requirements still open".to_string(),
                Some(cause),
                objective["nextAction"]
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| text("reply to continue, or /requirements to review or accept a reduced scope")),
            )
        }
        ("COMPLETED", _, _) => (
            "Done · result not established".to_string(),
            detail.clone().or_else(|| text(reason)),
            text("v shows the receipt"),
        ),
        ("INTERRUPTED", _, _) => {
            // The controller's phase names are internal; say when it was in the operator's words.
            let when = match turn["interruption"]["phase"].as_str().unwrap_or("work") {
                "inference" => "while the model was answering".to_string(),
                "provider_wait" => "while waiting for the provider".to_string(),
                "tool_dispatch" => "as tools were being started".to_string(),
                "tool_settling" => "while a tool was finishing".to_string(),
                "confirmation" => "while waiting for your approval".to_string(),
                "between_steps" => "between steps".to_string(),
                other => format!("during {}", other.replace('_', " ")),
            };
            let skipped = turn["interruption"]["undispatchedToolCalls"]
                .as_u64()
                .unwrap_or(0);
            let mut cause = format!("You stopped the turn {when}.");
            if skipped > 0 {
                cause.push_str(&format!(
                    " {skipped} planned tool call{} did not run.",
                    if skipped == 1 { "" } else { "s" }
                ));
            }
            ("Cancelled".to_string(), Some(cause), None)
        }
        ("FAILED", _, "INFERENCE_FAILED") => (
            "Model request failed".to_string(),
            if inference_failed {
                None
            } else {
                detail.clone()
            },
            text("send again, or choose another model with /model"),
        ),
        ("FAILED", _, _) => (
            "Turn failed".to_string(),
            detail.clone().or_else(|| text(reason)),
            text("v shows the receipt"),
        ),
        ("BLOCKED", _, "CONTEXT_CAPACITY_EXCEEDED") => (
            "Context is full".to_string(),
            detail
                .clone()
                .map(|d| format!("The request would exceed the model's context ({d} tokens).")),
            text("/compact, then send again"),
        ),
        ("BLOCKED", _, _) => (
            "Blocked".to_string(),
            detail.clone().or_else(|| text(reason)),
            text("v shows the receipt"),
        ),
        ("LIMIT_REACHED", _, _) => {
            let what = match reason {
                "STEP_BUDGET_EXHAUSTED" | "STEP_LIMIT_REACHED" => "the step budget",
                "TIME_BUDGET_EXHAUSTED" => "the time budget",
                "STAGNATION_DETECTED" => "too many steps without progress",
                _ => "a limit",
            };
            (
                format!("Stopped at {what}"),
                detail.clone(),
                text("reply to continue from here, or raise the budget"),
            )
        }
        _ => (
            "Turn ended".to_string(),
            detail.clone().or_else(|| text(reason)),
            text("v shows the receipt"),
        ),
    };
    Outcome {
        title,
        cause,
        next,
        items,
    }
}

/// Same projection as `TerminalUI.turnSummary` in `cli/src/ui.ts`: a failing or timed-out verifier is a failure;
/// an operator's cancel or a budget stop is not.
pub fn tone_for(turn: &Value) -> Tone {
    match (
        turn["execution"].as_str(),
        turn["outcome"].as_str(),
        turn["reason"].as_str(),
    ) {
        (Some("COMPLETED"), Some("VERIFIED"), _)
            if turn["contextNotRetained"].as_u64().unwrap_or(0) > 0 =>
        {
            Tone::Caution
        }
        (Some("COMPLETED"), Some("VERIFIED" | "NOT_REQUIRED"), _) => Tone::Good,
        (Some("COMPLETED"), _, Some("VERIFIER_FAILED" | "VERIFIER_TIMED_OUT")) => Tone::Bad,
        (Some("COMPLETED"), _, _) => Tone::Caution,
        (Some("INTERRUPTED" | "LIMIT_REACHED"), _, _) => Tone::Caution,
        _ => Tone::Bad,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Review;

    #[test]
    fn a_verified_result_that_lost_context_says_so_and_is_not_shown_as_plainly_good() {
        let turn: Value = serde_json::from_str(r#"{"execution":"COMPLETED","outcome":"VERIFIED","verification":{"status":"PASSED","command":"node review_verifier.mjs"},"contextNotRetained":3}"#).unwrap();
        let outcome = outcome_for(&turn);
        assert_eq!(outcome.title, "Done · verified (some context lost)");
        assert_eq!(
            outcome.cause.as_deref(),
            Some(
                "node review_verifier.mjs passed; 3 tool outputs the work may rest on left context and were not read again."
            )
        );
        assert!(matches!(tone_for(&turn), Tone::Caution));
        let plain: Value = serde_json::from_str(r#"{"execution":"COMPLETED","outcome":"VERIFIED","verification":{"status":"PASSED","command":"npm test"}}"#).unwrap();
        assert_eq!(outcome_for(&plain).title, "Done · verified");
        assert!(matches!(tone_for(&plain), Tone::Good));
    }

    #[test]
    fn a_change_checked_only_by_its_own_tests_says_so() {
        let turn: Value = serde_json::from_str(r#"{"execution":"COMPLETED","outcome":"REGRESSION_FREE","reason":"REGRESSION_FREE","verification":{"status":"PASSED","command":"npm test","independent":false,"independenceDetail":"the existing tests passed before the change too; the new behaviour is checked only by tests Nexus wrote"}}"#).unwrap();
        let outcome = outcome_for(&turn);
        assert_eq!(outcome.title, "Done · tests pass (own tests only)");
        assert_eq!(
            outcome.cause.as_deref(),
            Some(
                "npm test passed, but the existing tests passed before the change too; the new behaviour is checked only by tests Nexus wrote."
            )
        );
    }

    #[test]
    fn a_suite_that_did_not_cover_the_change_reads_as_unproven_not_verified() {
        let turn: Value = serde_json::from_str(r#"{"execution":"COMPLETED","outcome":"REGRESSION_FREE","reason":"REGRESSION_FREE","verification":{"status":"PASSED","command":"npm test"}}"#).unwrap();
        let outcome = outcome_for(&turn);
        assert_eq!(outcome.title, "Done · tests passed, change not covered");
        assert_eq!(
            outcome.cause.as_deref(),
            Some("npm test passed, but none of the tests it ran covers the changed files.")
        );
        assert!(matches!(tone_for(&turn), Tone::Caution));
    }
    #[test]
    fn the_verdict_describes_this_turns_own_evidence() {
        let cause = |json: &str| outcome_for(&serde_json::from_str::<Value>(json).unwrap()).cause;
        // An approved baseline run is a run, not "no verifier ran" (D-04 case 1).
        assert_eq!(
            cause(r#"{"execution":"COMPLETED","outcome":"UNVERIFIED","reason":"VERIFICATION_NOT_RUN","turnEvidence":{"workspaceChanged":"yes","carriedChanges":false,"denied":0,"verifierRuns":[{"command":"npm test","phase":"before_change","passed":true}]}}"#).as_deref(),
            Some("Files changed. npm test ran before the change; nothing checked the change itself.")
        );
        // Nothing changed this turn; the earlier change is still unproven (case 2, after an earlier edit).
        assert_eq!(
            cause(r#"{"execution":"COMPLETED","outcome":"UNVERIFIED","reason":"VERIFICATION_NOT_RUN","turnEvidence":{"workspaceChanged":"no","carriedChanges":true,"denied":1,"verifierRuns":[]}}"#).as_deref(),
            Some("No files changed this turn (1 action denied); changes from an earlier turn are still unverified.")
        );
        // A denial with nothing changed ends plainly (case 2, fresh session).
        assert_eq!(
            cause(r#"{"execution":"COMPLETED","outcome":"NOT_REQUIRED","turnEvidence":{"workspaceChanged":"no","carriedChanges":false,"denied":2,"verifierRuns":[]}}"#).as_deref(),
            Some("No files changed: you denied 2 actions.")
        );
        // A turn without evidence (an older sidecar) keeps the previous wording.
        assert_eq!(
            cause(r#"{"execution":"COMPLETED","outcome":"UNVERIFIED","reason":"VERIFICATION_NOT_RUN"}"#).as_deref(),
            Some("Files changed, but no verifier ran before the agent finished.")
        );
        assert_eq!(
            cause(r#"{"execution":"COMPLETED","outcome":"NOT_REQUIRED"}"#).as_deref(),
            Some("No files changed, so there was nothing to verify.")
        );
    }

    #[test]
    fn the_unverified_cause_stays_true_when_the_verifier_ran_stale_or_the_state_is_unknown() {
        let cause = |json: &str| {
            outcome_for(&serde_json::from_str::<Value>(json).unwrap())
                .cause
                .unwrap()
        };
        // A completion run followed by a later edit is a run, not "no verifier ran" (review of #473).
        assert_eq!(
            cause(
                r#"{"execution":"COMPLETED","outcome":"UNVERIFIED","reason":"VERIFICATION_NOT_RUN","turnEvidence":{"workspaceChanged":"yes","carriedChanges":false,"denied":0,"verifierRuns":[{"command":"npm test","phase":"before_change","passed":true},{"command":"npm test","phase":"completion","passed":true}]}}"#
            ),
            "Files changed. npm test ran, but the change was edited after it."
        );
        // The workspace comparison failed: do not claim files changed.
        assert_eq!(
            cause(
                r#"{"execution":"COMPLETED","outcome":"UNVERIFIED","reason":"VERIFICATION_NOT_RUN","turnEvidence":{"workspaceChanged":"unknown","carriedChanges":false,"denied":0,"verifierRuns":[]}}"#
            ),
            "Files may have changed, but no verifier ran before the agent finished."
        );
        // Other unverified reasons keep their own wording; the carried-change text is for VERIFICATION_NOT_RUN only.
        assert_eq!(
            cause(
                r#"{"execution":"COMPLETED","outcome":"UNVERIFIED","reason":"NO_TESTS_EXECUTED","turnEvidence":{"workspaceChanged":"no","carriedChanges":true,"denied":0,"verifierRuns":[]}}"#
            ),
            "Files changed, but no verifier ran before the agent finished."
        );
        // A long verifier command does not push the cause past a screenful.
        let long = "x".repeat(400);
        let cause_long = cause(&format!(
            r#"{{"execution":"COMPLETED","outcome":"UNVERIFIED","reason":"VERIFICATION_NOT_RUN","turnEvidence":{{"workspaceChanged":"yes","carriedChanges":false,"denied":0,"verifierRuns":[{{"command":"{long}","phase":"before_change","passed":true}}]}}}}"#
        ));
        assert!(
            cause_long.chars().count() < 140,
            "{} chars",
            cause_long.chars().count()
        );
        assert!(
            cause_long.contains('…') && cause_long.ends_with("nothing checked the change itself."),
            "{cause_long}"
        );
    }

    use crate::protocol::parse_event;
    use crate::review::{LineKind, review_lines};

    #[test]
    fn goal_progress_rejects_stale_and_foreign_snapshots() {
        let mut state = LiveState::new();
        state.goal_supported = true;
        let event = |session: &str, generation: u64, sequence: u64| {
            ev(&serde_json::json!({
                "v":1, "type":"session.state", "workspace":"/w", "workspace_name":"w",
                "model":"m", "mode":"auto", "git":null, "busy":false, "session":"session-fixture",
                "goal":{"session":session,"goal":"goal-fixture","generation":generation,"sequence":sequence,
                    "phase":"CHECK","status":"ACTIVE","stop":null,"turns":2,"turn_limit":5,
                    "checks_passed":1,"checks_total":2,"checks":"PENDING","review":"NOT_STARTED",
                    "tokens_used":1200,"tokens_reserved":0,"token_limit":5000,"deadline_ms":null,"gate":"pending"}
            }).to_string())
        };
        state.apply(event("session-fixture", 2, 10));
        state.apply(event("session-fixture", 2, 9));
        state.apply(event("other-session", 3, 11));
        assert_eq!(state.goal.as_ref().unwrap().sequence, 10);
        state.apply(event("session-fixture", 3, 1));
        assert_eq!(state.goal.as_ref().unwrap().generation, 3);
    }

    #[test]
    fn rules_and_memory_summaries_need_negotiation_and_ignore_late_or_foreign_snapshots() {
        let state_event = |session: &str, number: u64, known: bool| {
            let slot = serde_json::json!({"used_tokens":number,"limit_tokens":2000,"omitted":0});
            let rules = serde_json::json!({"session":session,"sequence":number,"generation":"g","stage":"dev",
                "active":number,"estimated_tokens":920,"warnings":1,"omitted":0,"budget":"ok"});
            let memory = serde_json::json!({"session_id":session,"revision":number,"estimated":true,"prefix":slot,
                "recall":slot,"working":slot,"subagent":null,"total_tokens":number,"limit_tokens":6000,
                "total_bytes":number,"warnings":0});
            ev(&serde_json::json!({
                "v":1, "type":"session.state", "workspace":"/w", "workspace_name":"w",
                "model":"m", "mode":"auto", "git":null, "busy":false, "session":"session-fixture",
                "rules": if known { rules } else { serde_json::Value::Null },
                "memory": if known { memory } else { serde_json::Value::Null }
            })
            .to_string())
        };
        let hello = || {
            ev(
                r#"{"v":1,"type":"hello","protocol":1,"version":"x","workspace":"/w","session":"s","commands":[],"capabilities":["memory_v1","rules.summary"]}"#,
            )
        };
        let mut state = LiveState::new();
        state.apply(state_event("session-fixture", 7, true));
        assert!(
            state.rules.is_none() && state.memory.is_none(),
            "not negotiated"
        );

        state.apply(hello());
        state.apply(ev(
            r#"{"v":1,"type":"initialized","id":"tui-goal-initialize","protocol":1,"capabilities":["memory_v1","rules.summary"],"experimental":[]}"#,
        ));
        assert!(!state.goal_supported);
        state.apply(state_event("session-fixture", 7, true));
        state.apply(state_event("session-fixture", 6, true));
        state.apply(state_event("other-session", 9, true));
        assert_eq!(state.rules.as_ref().unwrap().active, 7);
        assert_eq!(state.memory.as_ref().unwrap().total_tokens, 7);
        state.apply(state_event("session-fixture", 8, false));
        assert!(
            state.rules.is_none() && state.memory.is_none(),
            "a sidecar that no longer knows leaves nothing on screen"
        );
        state.apply(state_event("session-fixture", 9, true));
        state.apply(hello());
        assert!(
            state.rules.is_none() && state.memory.is_none(),
            "cleared on a new connection"
        );
    }

    fn ev(json: &str) -> Event {
        parse_event(json).unwrap()
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn ctrl(c: char) -> KeyEvent {
        KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL)
    }

    fn ready() -> LiveState {
        let mut state = LiveState::new();
        state.apply(ev(r#"{"v":1,"type":"hello","protocol":1,"pid":1}"#));
        state.apply(ev(r#"{"v":1,"type":"session.state","workspace":"/w/app","workspace_name":"app","model":"m","mode":"auto","git":{"branch":"main","dirty":0},"busy":false}"#));
        state
    }

    #[test]
    fn rh_child_steer_preserves_composer_and_restores_rejected_text() {
        let mut state = ready();
        state.session.session_id = Some("s".into());
        state.child_stream_supported = true;
        type_text(&mut state, "draft");
        state.apply(ev(r#"{"v":1,"type":"tool.start","turn_id":"t","call_id":"p","tool":"spawn_subagent","subject":"reviewer","evidence":"e1"}"#));
        state.apply(ev(r#"{"v":1,"type":"child.status","key":{"session":"s","parent":"p","child":"e1"},"child_id":"stable-e1","profile":"reviewer","status":"running"}"#));
        state.focus = Focus::Transcript;
        state.selected = Some(0);
        state.scroll_back = 17;
        state.on_key(key(KeyCode::Enter));
        state.on_key(key(KeyCode::Char('s')));
        for c in "check this".chars() {
            state.on_key(key(KeyCode::Char(c)));
        }
        let Some(Action::Send(Command::ChildSteer {
            id,
            child_id: Some(child_id),
            ..
        })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!("expected child steer")
        };
        assert_eq!(child_id, "stable-e1");
        state.apply(ev(&serde_json::json!({"v":1,"type":"steer.ack","id":id,"status":"rejected","message":"closed","text":"check this"}).to_string()));
        assert_eq!(
            state.child_detail.as_ref().unwrap().steer_input.as_deref(),
            Some("check this")
        );
        // A request refused with an error returns the text the same way.
        let Some(Action::Send(Command::ChildSteer { id, .. })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!("expected child steer")
        };
        state.apply(Event::Error {
            id: Some(id),
            code: "BAD_REQUEST".into(),
            message: "refused".into(),
        });
        let detail = state.child_detail.as_mut().unwrap();
        assert_eq!(detail.steer_input.as_deref(), Some("check this"));
        assert!(detail.pending_steer.is_none());
        // Without a stable identity the sidecar cannot address the delegate, so no input opens.
        detail.steer_input = None;
        let child_id = detail.child_id.take();
        state.on_key(key(KeyCode::Char('s')));
        let detail = state.child_detail.as_mut().unwrap();
        assert!(detail.steer_input.is_none());
        detail.child_id = child_id;
        state.on_key(key(KeyCode::Char('s')));
        assert!(state.child_detail.as_ref().unwrap().steer_input.is_some());
        state.on_key(key(KeyCode::Esc));
        state.on_key(key(KeyCode::Esc));
        assert_eq!(state.focus, Focus::Transcript);
        assert_eq!(state.scroll_back, 17);
        assert!(state.composer.text().contains("draft"));
    }

    #[test]
    fn rh_child_status_is_parent_scoped() {
        let mut state = ready();
        state.session.session_id = Some("s".into());
        state.apply(ev(r#"{"v":1,"type":"child.status","key":{"session":"other","parent":"p","child":"c"},"profile":"reviewer","status":"running"}"#));
        state.apply(ev(r#"{"v":1,"type":"child.status","key":{"session":"s","parent":"p","child":"c"},"profile":"reviewer","status":"private text"}"#));
        assert!(state.children.is_empty());
        state.apply(ev(r#"{"v":1,"type":"child.status","key":{"session":"s","parent":"p","child":"c"},"profile":"reviewer","status":"needs_input"}"#));
        assert_eq!(state.children.len(), 1);
        assert_eq!(state.children[0].status, "needs_input");
    }

    #[test]
    fn dx3_delegate_subscription_restores_focus_and_draft() {
        let mut state = ready();
        state.session.session_id = Some("s".into());
        state.child_stream_supported = true;
        type_text(&mut state, "draft");
        state.apply(ev(r#"{"v":1,"type":"tool.start","turn_id":"t","call_id":"p","tool":"spawn_subagent","subject":"reviewer","evidence":"e1"}"#));
        state.focus = Focus::Transcript;
        state.selected = Some(0);
        state.scroll_back = 17;
        let key = ChildKey {
            session: "s".into(),
            parent: "p".into(),
            child: "e1".into(),
        };
        assert_eq!(
            state.on_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)),
            Some(Action::Send(Command::ChildSubscribe { key: key.clone() }))
        );
        state.apply(ev(r#"{"v":1,"type":"child.snapshot","snapshot":{"session":"s","parent":"p","child":"e1","seq":1,"lost":true,"events":[],"decisions":{"gate":"blocked"}}}"#));
        state.apply(ev(r#"{"v":1,"type":"child.detail","event":{"session":"s","parent":"other","child":"e1","seq":2,"kind":"tool","text":"private"}}"#));
        assert_eq!(state.child_detail.as_ref().unwrap().seq, 1);
        state.apply(ev(r#"{"v":1,"type":"child.detail","event":{"session":"s","parent":"p","child":"e1","seq":3,"kind":"tool","text":"read"}}"#));
        assert_eq!(
            state.take_outbox(),
            vec![Action::Send(Command::ChildSubscribe { key: key.clone() })]
        );
        state.on_key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));
        assert_eq!(
            state.take_outbox(),
            vec![Action::Send(Command::ChildUnsubscribe { key })]
        );
        assert_eq!(state.focus, Focus::Transcript);
        assert_eq!(state.selected, Some(0));
        assert_eq!(state.scroll_back, 17);
        state.focus = Focus::Composer;
        assert!(state.composer.text().contains("draft"));
    }

    fn delegate_panel(settled: bool) -> (LiveState, Vec<Action>) {
        let mut state = ready();
        state.session.session_id = Some("s".into());
        state.child_stream_supported = true;
        state.apply(ev(r#"{"v":1,"type":"tool.start","turn_id":"t","call_id":"p","tool":"spawn_subagent","subject":"reviewer","evidence":"e1"}"#));
        if settled {
            state.apply(ev(r#"{"v":1,"type":"tool.end","turn_id":"t","call_id":"p","tool":"spawn_subagent","success":true,"summary":"done","lines":1,"evidence":"e1"}"#));
        }
        state.take_outbox();
        state.focus = Focus::Transcript;
        state.selected = Some(0);
        assert!(matches!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::ChildSubscribe { .. }))
        ));
        let sent = state.take_outbox();
        (state, sent)
    }

    #[test]
    fn dx3_a_settled_delegate_also_requests_its_recorded_report() {
        let is_report = |action: &Action| matches!(action, Action::Send(Command::ToolDetail { evidence, .. }) if evidence == "e1");
        let (_, sent) = delegate_panel(true);
        assert!(sent.iter().any(is_report));
        let (mut state, sent) = delegate_panel(false);
        assert!(!sent.iter().any(is_report));
        state.apply(ev(r#"{"v":1,"type":"tool.end","turn_id":"t","call_id":"p","tool":"spawn_subagent","success":true,"summary":"done","lines":1,"evidence":"e1"}"#));
        assert!(state.take_outbox().iter().any(is_report));
    }

    #[test]
    fn dx3_a_panel_closed_by_ctrl_c_ends_its_subscription() {
        let (mut state, _) = delegate_panel(false);
        state.on_key(ctrl('c'));
        assert!(state.overlay.is_none());
        assert!(state.child_detail.is_none());
        assert!(
            state
                .take_outbox()
                .iter()
                .any(|action| matches!(action, Action::Send(Command::ChildUnsubscribe { .. })))
        );
    }

    #[test]
    fn dx3_an_approval_leaves_the_open_delegate_panel_subscribed() {
        let (mut state, _) = delegate_panel(false);
        state.apply(ev(r#"{"v":1,"type":"approval.request","id":"a1","turn_id":"t","tool":"write_file","subject":"x","preview":"{}"}"#));
        assert!(state.child_detail.is_some());
    }

    fn type_text(state: &mut LiveState, text: &str) {
        for c in text.chars() {
            assert_eq!(state.on_key(key(KeyCode::Char(c))), None);
        }
    }

    #[test]
    fn session_saved_is_false_initially_and_set_on_turn_result_or_history() {
        let mut state = LiveState::new();
        state.apply(ev(r#"{"v":1,"type":"session.state","workspace":"/w/app","workspace_name":"app","model":"m","mode":"auto","git":null,"busy":false,"session":"sess-1"}"#));
        assert_eq!(state.session.session_id.as_deref(), Some("sess-1"));
        assert!(
            !state.session_saved,
            "fresh session is not yet saved to disk"
        );

        // When a turn completes:
        state.apply(ev(r#"{"v":1,"type":"turn.result","id":"t1","heading":"Done","line":"Finished task","turn":{}}"#));
        assert!(
            state.session_saved,
            "turn result confirms session was saved"
        );

        // When resuming with history:
        let mut resumed = LiveState::new();
        resumed.apply(ev(r#"{"v":1,"type":"history","session":"sess-old","total":3,"messages":[{"role":"user","text":"hi"}]}"#));
        assert!(
            resumed.session_saved,
            "history confirms non-empty saved session"
        );

        // When resume slash command succeeds:
        let mut cmd_state = LiveState::new();
        cmd_state.apply(ev(r#"{"v":1,"type":"slash.result","id":"s1","command":"resume","success":true,"output":"Resumed session sess-old."}"#));
        assert!(
            cmd_state.session_saved,
            "successful resume command confirms saved session"
        );
    }

    fn with(code: KeyCode, modifiers: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, modifiers)
    }

    fn busy() -> LiveState {
        let mut state = ready();
        type_text(&mut state, "long task");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.apply(ev(r#"{"v":1,"type":"session.state","workspace":"/w/app","workspace_name":"app","model":"m","mode":"auto","git":null,"busy":true}"#));
        state
    }

    fn steer_state(state: &LiveState, wanted: &str) -> Option<SteerState> {
        state.transcript.iter().find_map(|e| match e {
            Entry::Steer { id, state, .. } if id == wanted => Some(*state),
            _ => None,
        })
    }

    #[test]
    fn steering_is_sent_while_busy_and_follows_its_acknowledgements() {
        let mut state = busy();
        type_text(&mut state, "use tabs");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Steer {
                id: "g1".into(),
                attachment_ids: Vec::new(),
                text: "use tabs".into()
            }))
        );
        assert_eq!(steer_state(&state, "g1"), Some(SteerState::Sending));
        state.apply(ev(
            r#"{"v":1,"type":"steer.ack","id":"g1","status":"queued","message":"Steering queued"}"#,
        ));
        assert_eq!(steer_state(&state, "g1"), Some(SteerState::Queued));
        state.apply(ev(r#"{"v":1,"type":"steer.ack","id":"g1","status":"applied","message":"Applied at step 4."}"#));
        assert_eq!(steer_state(&state, "g1"), Some(SteerState::Applied));
        assert!(
            state.composer.is_empty(),
            "applied steering is not given back"
        );
    }

    #[test]
    fn cancelled_or_rejected_steering_returns_to_the_composer() {
        let mut state = busy();
        type_text(&mut state, "stop and summarise");
        state.on_key(key(KeyCode::Enter));
        state.apply(ev(r#"{"v":1,"type":"steer.ack","id":"g1","status":"cancelled","message":"Not applied","text":"stop and summarise"}"#));
        assert_eq!(steer_state(&state, "g1"), Some(SteerState::Cancelled));
        assert_eq!(state.composer.expand(), "stop and summarise");
        state.composer.clear();
        state.on_paste("line one\nline two");
        state.on_key(key(KeyCode::Enter));
        state.apply(ev(r#"{"v":1,"type":"steer.ack","id":"g2","status":"rejected","message":"/test is running"}"#));
        assert_eq!(
            state.composer.expand(),
            "line one\nline two",
            "text kept by the client when the ack carries none"
        );
    }

    #[test]
    fn terminal_steering_restores_only_the_local_message_once() {
        for len in [63_997, 64_000, 65_003] {
            let mut state = busy();
            let original = format!("{}END", "x".repeat(len - 3));
            state.on_paste(&original);
            state.on_key(key(KeyCode::Enter));
            let echo = if len > 64_000 {
                format!("{}…[truncated 1003 chars]", &original[..64_000])
            } else {
                original.clone()
            };
            let cancelled = serde_json::json!({
                "v":1, "type":"steer.ack", "id":"g1", "status":"cancelled",
                "message":"Not applied", "text":echo
            })
            .to_string();
            for _ in 0..2 {
                state.apply(ev(&cancelled));
            }
            state.apply(ev(
                r#"{"v":1,"type":"steer.ack","id":"g1","status":"queued","message":"late"}"#,
            ));
            assert_eq!(steer_state(&state, "g1"), Some(SteerState::Cancelled));
            assert_eq!(state.composer.expand(), original);
            assert!(state.steer_texts.is_empty());
            assert!(
                state
                    .transcript
                    .iter()
                    .any(|entry| matches!(entry, Entry::Steer {text,..} if text.len() < 100))
            );
        }
    }

    #[test]
    fn duplicate_resend_does_not_settle_the_original_or_reopen_an_applied_message() {
        let mut state = busy();
        type_text(&mut state, "original");
        state.on_key(key(KeyCode::Enter));
        for status in ["queued", "duplicate", "applied", "cancelled", "deferred"] {
            state.apply(ev(&serde_json::json!({
                "v":1, "type":"steer.ack", "id":"g1", "status":status,
                "message":"result", "text":"stale"
            })
            .to_string()));
        }
        state.apply(ev(r#"{"v":1,"type":"steer.ack","id":"other","status":"rejected","message":"unknown","text":"foreign"}"#));
        assert_eq!(steer_state(&state, "g1"), Some(SteerState::Applied));
        assert!(state.composer.is_empty());
        assert!(state.steer_texts.is_empty());
    }

    #[test]
    fn two_returned_messages_are_never_joined_silently() {
        // D-18: two steering messages typed during a wait came back on Esc as one draft, and Enter then sent them as
        // one prompt without a word about it.
        let mut state = busy();
        type_text(&mut state, "SC:e500 go");
        state.on_key(key(KeyCode::Enter));
        type_text(&mut state, "SC:reset go");
        state.on_key(key(KeyCode::Enter));
        state.apply(ev(r#"{"v":1,"type":"steer.ack","id":"g1","status":"cancelled","message":"Not applied","text":"SC:e500 go"}"#));
        let notices = |state: &LiveState| {
            state
                .transcript
                .iter()
                .filter(|e| matches!(e, Entry::Notice(t) if t.contains("one message")))
                .count()
        };
        assert_eq!(
            notices(&state),
            0,
            "the first returned message lands in an empty draft: nothing is joined yet"
        );
        state.apply(ev(r#"{"v":1,"type":"steer.ack","id":"g2","status":"cancelled","message":"Not applied","text":"SC:reset go"}"#));
        assert_eq!(
            state.composer.expand(),
            "SC:e500 go\nSC:reset go",
            "both are kept, one per line"
        );
        assert_eq!(
            notices(&state),
            1,
            "the join is announced: {:?}",
            state.transcript
        );
        let Some(Entry::Notice(text)) = state
            .transcript
            .iter()
            .rev()
            .find(|e| matches!(e, Entry::Notice(t) if t.contains("one message")))
        else {
            panic!()
        };
        assert!(
            text.contains("one message") && text.contains("edit"),
            "{text}"
        );
        // A message typed by hand and then a returned one is the same join.
        let mut typed = busy();
        typed.composer = "draft already here".into();
        typed.restore_draft("returned text");
        assert_eq!(notices(&typed), 1);
    }

    #[test]
    fn steering_the_sidecar_never_acknowledged_returns_when_it_crashes() {
        let mut state = busy();
        type_text(&mut state, "add tests too");
        state.on_key(key(KeyCode::Enter));
        state.fail(
            "The agent sidecar exited unexpectedly.".into(),
            Some(1),
            Vec::new(),
        );
        assert_eq!(steer_state(&state, "g1"), Some(SteerState::Lost));
        assert_eq!(state.composer.text(), "add tests too");
        assert!(state.steer_texts.is_empty());
        state.restarted();
        state.apply(ev(r#"{"v":1,"type":"steer.ack","id":"g1","status":"applied","message":"late","text":"stale"}"#));
        assert_eq!(steer_state(&state, "g1"), Some(SteerState::Lost));
        assert_eq!(state.composer.text(), "add tests too");
    }

    #[test]
    fn read_only_doctor_runs_while_busy_but_doctor_fix_waits() {
        let mut state = busy();
        type_text(&mut state, "/doctor");
        assert!(
            matches!(state.on_key(key(KeyCode::Enter)), Some(Action::Send(Command::Slash { ref command, .. })) if command == "doctor")
        );
        type_text(&mut state, "/doctor --fix");
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert_eq!(state.composer, "/doctor --fix");
    }

    #[test]
    fn side_question_runs_while_busy_without_steering_or_replacing_the_pending_turn() {
        let mut state = busy();
        state.pending = Some("t1".into());
        type_text(&mut state, "/btw remind me what this does");
        assert!(matches!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Slash { ref command, ref args, .. }))
                if command == "btw" && args == "remind me what this does"
        ));
        assert_eq!(state.pending.as_deref(), Some("t1"));
        assert!(state.session.busy);
        assert!(state.steer_texts.is_empty());
    }

    #[test]
    fn segmented_multiline_objectives_do_not_dispatch_commands() {
        for (prefix, body) in [
            ("/exit ", "one\ntwo"),
            ("/help ", "one\ntwo"),
            ("!echo ", "one\ntwo"),
            ("/ex", "it\n"),
            ("", "/commit title\nbody"),
        ] {
            let mut state = ready();
            type_text(&mut state, prefix);
            state.on_paste(body);
            assert_eq!(
                state.on_key(key(KeyCode::Enter)),
                Some(Action::Send(Command::PromptSubmit {
                    id: "t1".into(),
                    text: format!("{prefix}{body}"),
                }))
            );
            assert!(state.composer.is_empty());
        }
        let mut state = busy();
        type_text(&mut state, "/exit ");
        state.on_paste("one\ntwo");
        assert!(
            matches!(state.on_key(key(KeyCode::Enter)), Some(Action::Send(Command::Steer { text, .. })) if text == "/exit one\ntwo")
        );
    }

    #[test]
    fn a_typed_text_body_command_accepts_buffered_arguments() {
        let mut state = ready();
        type_text(&mut state, "/commit ");
        state.on_paste("title\nbody");
        assert!(
            matches!(state.on_key(key(KeyCode::Enter)), Some(Action::Send(Command::Slash { command, args, .. })) if command == "commit" && args == "title\nbody")
        );
    }

    #[test]
    fn a_buffered_single_line_after_quit_is_prompt_data() {
        for prefix in ["/exit ", "/q ", "/quit "] {
            let mut state = ready();
            type_text(&mut state, prefix);
            let body = "x".repeat(4096);
            state.on_paste(&body);
            assert!(state.composer.before_first_paste().is_some());
            assert!(matches!(
                state.on_key(key(KeyCode::Enter)),
                Some(Action::Send(Command::PromptSubmit { text, .. }))
                    if text == format!("{prefix}{body}")
            ));
        }
    }

    #[test]
    fn a_pasted_slash_command_is_data_not_a_command() {
        let mut state = ready();
        state.on_paste("/exit\nand then fix the bug");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::PromptSubmit {
                id: "t1".into(),
                text: "/exit\nand then fix the bug".into()
            }))
        );
        // The prompt line keeps the paste label; the text that was sent follows it, bounded in the view.
        let n = state.transcript.len();
        assert_eq!(
            state.transcript[n - 2],
            Entry::User("[Pasted text #1: 2 lines]".into())
        );
        assert_eq!(
            state.transcript[n - 1],
            Entry::Pasted("/exit\nand then fix the bug".into())
        );
    }

    #[test]
    fn ctrl_o_opens_the_paste_and_ctrl_x_there_makes_it_editable() {
        let mut state = ready();
        state.on_paste("a\nb");
        assert_eq!(state.on_key(ctrl('o')), None);
        assert_eq!(
            state.overlay,
            Some(Overlay::Paste {
                number: 1,
                scroll: 0
            })
        );
        assert_eq!(state.on_key(ctrl('x')), None);
        assert_eq!(state.overlay, None);
        assert_eq!(state.composer, "a\nb");
    }

    #[test]
    fn activity_tracks_phases_and_clears_on_result_or_idle() {
        let mut state = busy();
        assert!(state.turn_started.is_some() && state.animating());
        state.apply(ev(r#"{"v":1,"type":"activity","turn_id":"t1","phase":"tool","step":31,"segment":2,"tool":"run_command","subject":"make test"}"#));
        let first = state.activity.clone().unwrap();
        assert_eq!(
            (first.step, first.segment, first.tool.as_deref()),
            (31, 2, Some("run_command"))
        );
        state.apply(ev(r#"{"v":1,"type":"activity","turn_id":"t1","phase":"tool","step":31,"segment":2,"tool":"run_command","subject":"make test"}"#));
        state.apply(ev(r#"{"v":1,"type":"turn.result","turn_id":"t1","heading":"H","line":"L","turn":{"execution":"COMPLETED","outcome":"VERIFIED"},"model_summary":null}"#));
        assert!(state.activity.is_none());
        state.apply(ev(r#"{"v":1,"type":"session.state","workspace":"/w/app","workspace_name":"app","model":"m","mode":"auto","git":null,"busy":false}"#));
        assert!(state.turn_started.is_none() && !state.animating());
    }

    #[test]
    fn a_file_diff_lands_in_the_transcript_and_is_selectable_for_its_full_record() {
        let mut state = busy();
        state.apply(ev(r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"c1","tool":"edit_file","subject":"a.ts","evidence":"e1"}"#));
        state.apply(ev(r#"{"v":1,"type":"file.diff","turn_id":"t1","call_id":"c1","evidence":"e1","path":"a.ts","kind":"modified","added":1,"removed":1,"preview":"--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b","truncated":true,"total_lines":90}"#));
        // The change is shown on the call's own tool row, not as a second entry.
        let tools: Vec<&Entry> = state
            .transcript
            .iter()
            .filter(|e| matches!(e, Entry::Tool { .. } | Entry::Diff { .. }))
            .collect();
        assert_eq!(tools.len(), 1);
        let card = tools[0].card().expect("the edit row carries its diff");
        assert_eq!((card.added, card.removed, card.truncated), (1, 1, true));
        state.on_key(key(KeyCode::Tab));
        state.on_key(key(KeyCode::Char('[')));
        assert!(
            matches!(state.on_key(key(KeyCode::Enter)), Some(Action::Send(Command::ToolDetail { ref evidence, .. })) if evidence == "e1")
        );
        assert!(
            matches!(state.overlay, Some(Overlay::Review(_))),
            "enter on an edit opens its complete diff"
        );
    }

    #[test]
    fn open_requirements_from_the_turn_are_reported_under_the_banner() {
        let mut state = busy();
        state.apply(ev(r#"{"v":1,"type":"turn.result","turn_id":"t1","heading":"TURN ENDED - REQUIREMENTS OPEN","line":"L","turn":{"execution":"COMPLETED","outcome":"NOT_ESTABLISHED","objective":{"status":"incomplete","remaining":["R2 [open] Reject negatives"],"failedCheck":"not ok 3","nextAction":"Fix R2"}},"model_summary":null}"#));
        let Some(Entry::Banner { outcome, .. }) = state.transcript.last() else {
            panic!("{:?}", state.transcript)
        };
        assert_eq!(outcome.title, "Requirements still open");
        assert_eq!(
            outcome.items,
            vec!["R2 [open] Reject negatives".to_string()]
        );
        assert_eq!(
            outcome.cause.as_deref(),
            Some("The agent finished with 1 requirement not done. Failed check: not ok 3.")
        );
        assert_eq!(outcome.next.as_deref(), Some("Fix R2"));
        assert!(
            !state.transcript.iter().any(|e| matches!(e, Entry::Info(_))),
            "the requirements are reported once, in the outcome"
        );
    }

    #[test]
    fn editing_keys_edit_at_the_cursor() {
        let mut state = ready();
        type_text(&mut state, "fix bug");
        for _ in 0..3 {
            assert_eq!(state.on_key(key(KeyCode::Left)), None);
        }
        type_text(&mut state, "the ");
        assert_eq!(state.composer, "fix the bug");
        assert_eq!(state.on_key(ctrl('e')), None);
        assert_eq!(state.on_key(ctrl('w')), None);
        assert_eq!(state.composer, "fix the ");
        assert_eq!(
            state.on_key(with(KeyCode::Left, KeyModifiers::CONTROL)),
            None
        );
        assert_eq!(state.on_key(ctrl('k')), None);
        assert_eq!(state.composer, "fix ");
        assert_eq!(
            state.on_key(with(KeyCode::Backspace, KeyModifiers::ALT)),
            None
        );
        assert_eq!(state.composer, "");
    }

    #[test]
    fn ctrl_h_from_a_terminal_whose_backspace_sends_bs_deletes_like_backspace() {
        let mut state = ready();
        type_text(&mut state, "fix the bug 👍🏽");
        assert_eq!(state.on_key(ctrl('h')), None);
        assert_eq!(state.composer, "fix the bug ");
        state.on_key(key(KeyCode::Left));
        state.on_key(ctrl('h'));
        assert_eq!(state.composer, "fix the bu ");
        state.on_key(with(
            KeyCode::Char('h'),
            KeyModifiers::CONTROL | KeyModifiers::ALT,
        ));
        assert_eq!(state.composer, "fix the  ");
        state.composer.clear();
        state.apply(hello_with(&[("diff", "/diff")]));
        type_text(&mut state, "/di");
        assert!(state.completion().is_some());
        state.on_key(ctrl('h'));
        assert_eq!(state.composer, "/d");
    }

    #[test]
    fn up_recalls_the_previous_prompt_after_a_turn() {
        let mut state = ready();
        type_text(&mut state, "first");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.apply(ev(r#"{"v":1,"type":"session.state","workspace":"/w/app","workspace_name":"app","model":"m","mode":"auto","git":null,"busy":false}"#));
        assert_eq!(state.on_key(key(KeyCode::Up)), None);
        assert_eq!(state.composer, "first");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::PromptSubmit {
                id: "t2".into(),
                text: "first".into()
            }))
        );
    }

    #[test]
    fn paste_inserts_at_the_cursor_and_typing_while_busy_keeps_a_draft() {
        let mut state = ready();
        type_text(&mut state, "ab");
        assert_eq!(state.on_key(key(KeyCode::Left)), None);
        state.on_paste("X\r\nY");
        // A multi-line paste is one buffer in the draft; its exact content is what gets submitted.
        assert_eq!(state.composer.expand(), "aX\nYb");
        assert_eq!(state.composer.display(), "a[Pasted text #1: 2 lines]b");
        state.session.busy = true;
        type_text(&mut state, "!");
        assert_eq!(state.composer.expand(), "aX\nY!b");
        // Enter while the agent works sends the draft as steering (exactly as typed and pasted).
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Steer {
                id: "g1".into(),
                attachment_ids: Vec::new(),
                text: "aX\nY!b".into()
            }))
        );
        assert!(state.composer.is_empty());
    }

    #[test]
    fn session_state_fills_the_status_strip() {
        let state = ready();
        assert_eq!(state.link, Link::Ready);
        assert_eq!(
            state.session,
            Session {
                settled_turns: None,
                workspace_name: "app".into(),
                model: "m".into(),
                mode: "auto".into(),
                branch: Some("main".into()),
                dirty: 0,
                busy: false,
                session_id: None,
                posture: None,
                read_only: None,
                context_tokens: None,
                context_limit: None,
                endpoint_kind: None,
                role_routes: Vec::new(),
            }
        );
    }

    #[test]
    fn enter_submits_the_composer_with_increasing_turn_ids() {
        let mut state = ready();
        type_text(&mut state, "fix it");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::PromptSubmit {
                id: "t1".into(),
                text: "fix it".into()
            }))
        );
        assert_eq!(state.composer, "");
        assert_eq!(state.transcript, vec![Entry::User("fix it".into())]);
        assert!(state.session.busy);
        state.apply(ev(r#"{"v":1,"type":"session.state","workspace":"/w/app","workspace_name":"app","model":"m","mode":"auto","git":null,"busy":false}"#));
        assert_eq!(state.session.branch, None);
        type_text(&mut state, "again");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::PromptSubmit {
                id: "t2".into(),
                text: "again".into()
            }))
        );
    }

    #[test]
    fn clearing_or_editing_a_queued_draft_requires_another_enter() {
        for edit in [
            ctrl('c'),
            ctrl('l'),
            key(KeyCode::Backspace),
            key(KeyCode::Char('y')),
        ] {
            let mut state = LiveState::new();
            type_text(&mut state, "x");
            assert_eq!(state.on_key(key(KeyCode::Enter)), None);
            assert!(state.submit_when_ready);
            assert_eq!(state.on_key(edit), None);
            assert!(!state.submit_when_ready);
            type_text(&mut state, "unsent");
            let draft = state.composer.text().to_owned();
            state.apply(ev(r#"{"v":1,"type":"hello","protocol":1,"pid":1}"#));
            state.apply(ev(IDLE_STATE));
            assert_eq!(state.composer.text(), draft);
            assert!(state.take_outbox().is_empty());
        }
    }

    #[test]
    fn incompatible_hello_cancels_confirmation_across_restart() {
        let mut state = LiveState::new();
        type_text(&mut state, "x");
        state.on_key(key(KeyCode::Enter));
        assert!(state.submit_when_ready);
        state.apply(ev(r#"{"v":1,"type":"hello","protocol":2,"pid":1}"#));
        assert!(matches!(state.link, Link::Crashed { .. }));
        assert!(!state.submit_when_ready);
        state.restarted();
        state.apply(hello_with(&[]));
        state.apply(ev(IDLE_STATE));
        assert_eq!(state.composer, "x");
        assert!(state.take_outbox().is_empty());
    }

    #[test]
    fn enter_reconfirms_completed_slash_command_before_session_state() {
        let mut state = LiveState::new();
        type_text(&mut state, "/diff");
        state.on_key(key(KeyCode::Enter));
        state.apply(hello_with(&[("diff", "/diff")]));
        assert!(state.submit_when_ready);
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert_eq!(state.composer, "/diff ");
        assert!(state.submit_when_ready);
        assert!(state.take_outbox().is_empty());
        state.apply(ev(IDLE_STATE));
        state.apply(ev(IDLE_STATE));
        assert!(matches!(
            state.take_outbox().as_slice(),
            [Action::Send(Command::Slash { command, args, .. })]
                if command == "diff" && args.is_empty()
        ));
    }

    #[test]
    fn paste_disarms_startup_enter_and_reconfirmation_sends_once() {
        let mut state = LiveState::new();
        type_text(&mut state, "x");
        state.on_key(key(KeyCode::Enter));
        state.on_paste("yz");
        assert!(!state.submit_when_ready);
        state.on_key(key(KeyCode::Enter));
        state.on_key(key(KeyCode::Left));
        assert!(state.submit_when_ready);
        state.apply(ev(r#"{"v":1,"type":"hello","protocol":1,"pid":1}"#));
        state.apply(ev(IDLE_STATE));
        state.apply(ev(IDLE_STATE));
        let actions = state.take_outbox();
        assert!(
            matches!(actions.as_slice(), [Action::Send(Command::PromptSubmit { text, .. })] if text == "xyz")
        );
    }

    #[test]
    fn enter_does_nothing_while_connecting_or_empty_and_steers_while_busy() {
        let mut connecting = LiveState::new();
        type_text(&mut connecting, "x");
        assert_eq!(connecting.on_key(key(KeyCode::Enter)), None);
        let mut state = ready();
        type_text(&mut state, "   ");
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        state.composer = "work".into();
        state.session.busy = true;
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Steer {
                id: "g1".into(),
                attachment_ids: Vec::new(),
                text: "work".into()
            }))
        );
        // A command other than a read-only one stays in the draft while busy, with an explanation.
        state.composer = "/undo".into();
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert_eq!(state.composer, "/undo");
        assert!(
            matches!(state.transcript.last(), Some(Entry::Notice(text)) if text.contains("sent as steering"))
        );
    }

    #[test]
    fn enter_does_nothing_between_hello_and_the_first_session_state() {
        let mut state = LiveState::new();
        state.apply(ev(r#"{"v":1,"type":"hello","protocol":1,"pid":1}"#));
        assert!(state.connecting());
        type_text(&mut state, "early");
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert_eq!(state.composer, "early");
        assert!(state.transcript.is_empty());
        assert!(!ready().connecting());
    }

    #[test]
    fn a_busy_rejection_of_the_pending_prompt_keeps_the_composer_locked() {
        let mut state = ready();
        type_text(&mut state, "fix it");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.apply(ev(r#"{"v":1,"type":"error","id":"t1","code":"BUSY","message":"A turn is already running; cancel it or wait for its result."}"#));
        assert!(state.session.busy, "the sidecar is still running a turn");
        assert_eq!(
            state.transcript.last(),
            Some(&Entry::Notice(
                "BUSY: A turn is already running; cancel it or wait for its result.".into()
            ))
        );
        // The composer stays usable: the next Enter is steering for the running turn, not a second prompt.
        type_text(&mut state, "again");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Steer {
                id: "g1".into(),
                attachment_ids: Vec::new(),
                text: "again".into()
            }))
        );
    }

    #[test]
    fn pasted_blocks_and_alt_enter_keep_newlines_in_one_prompt() {
        let mut state = ready();
        state.on_paste("line one\r\nline two");
        assert_eq!(
            state.on_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT)),
            None
        );
        type_text(&mut state, "three");
        assert_eq!(state.on_key(key(KeyCode::Backspace)), None);
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::PromptSubmit {
                id: "t1".into(),
                text: "line one\nline two\nthre".into()
            }))
        );
    }

    #[test]
    fn ctrl_c_cancels_when_busy_clears_a_draft_and_quits_when_idle() {
        let mut state = ready();
        state.session.busy = true;
        assert_eq!(state.on_key(ctrl('c')), Some(Action::Send(Command::Cancel)));
        assert_eq!(state.on_key(key(KeyCode::Esc)), None);
        state.session.busy = false;
        assert_eq!(state.on_key(key(KeyCode::Esc)), None);
        type_text(&mut state, "draft");
        assert_eq!(state.on_key(ctrl('l')), None);
        assert_eq!(state.composer, "");
        type_text(&mut state, "draft");
        assert_eq!(state.on_key(ctrl('c')), None);
        assert_eq!(state.composer, "");
        assert_eq!(state.on_key(ctrl('c')), Some(Action::Quit));
    }

    #[test]
    fn a_second_ctrl_c_while_busy_force_quits_but_esc_only_cancels() {
        let mut state = ready();
        type_text(&mut state, "fix it");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        assert_eq!(
            state.on_key(key(KeyCode::Esc)),
            Some(Action::Send(Command::Cancel))
        );
        assert!(state.cancel_requested());
        assert_eq!(state.on_key(key(KeyCode::Esc)), None);
        assert_eq!(state.on_key(ctrl('c')), Some(Action::Quit));
    }

    #[test]
    fn the_force_quit_arms_again_only_after_the_turn_ends() {
        let busy = r#"{"v":1,"type":"session.state","workspace":"/w/app","workspace_name":"app","model":"m","mode":"auto","git":null,"busy":true}"#;
        let idle = r#"{"v":1,"type":"session.state","workspace":"/w/app","workspace_name":"app","model":"m","mode":"auto","git":null,"busy":false}"#;
        let mut state = ready();
        state.apply(ev(busy));
        assert_eq!(state.on_key(ctrl('c')), Some(Action::Send(Command::Cancel)));
        state.apply(ev(r#"{"v":1,"type":"turn.result","turn_id":"t1","heading":"TURN INTERRUPTED","line":"Stopped by operator","turn":{"execution":"INTERRUPTED","outcome":"NOT_ESTABLISHED"},"model_summary":null}"#));
        assert!(!state.cancel_requested());
        assert_eq!(state.on_key(ctrl('c')), Some(Action::Send(Command::Cancel)));
        state.apply(ev(idle));
        assert!(!state.cancel_requested());
        state.apply(ev(busy));
        assert_eq!(state.on_key(ctrl('c')), Some(Action::Send(Command::Cancel)));
        state.fail("gone".into(), None, Vec::new());
        assert!(!state.cancel_requested());
        state.restarted();
        state.apply(ev(busy));
        assert_eq!(state.on_key(ctrl('c')), Some(Action::Send(Command::Cancel)));
    }

    #[test]
    fn streamed_text_groups_by_turn_and_tools_pair_by_call_id() {
        let mut state = ready();
        for line in [
            r#"{"v":1,"type":"assistant.delta","turn_id":"t1","text":"Let me "}"#,
            r#"{"v":1,"type":"assistant.delta","turn_id":"t1","text":"look."}"#,
            r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"a","tool":"read_file","subject":"a.ts"}"#,
            r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"b","tool":"read_file","subject":"b.ts"}"#,
            r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"b","tool":"read_file","success":false,"summary":"No such file","lines":1}"#,
            r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"a","tool":"read_file","success":true,"summary":"const a = 1;","lines":1}"#,
            r#"{"v":1,"type":"assistant.delta","turn_id":"t1","text":"Done."}"#,
        ] {
            state.apply(ev(line));
        }
        assert_eq!(
            state.transcript,
            vec![
                Entry::Assistant {
                    turn_id: "t1".into(),
                    text: "Let me look.".into()
                },
                Entry::Tool {
                    call_id: "a".into(),
                    tool: "read_file".into(),
                    subject: "a.ts".into(),
                    status: ToolStatus::Succeeded,
                    summary: "const a = 1;".into(),
                    evidence: String::new(),
                    diff: None,
                    run: Box::default(),
                },
                Entry::Tool {
                    call_id: "b".into(),
                    tool: "read_file".into(),
                    subject: "b.ts".into(),
                    status: ToolStatus::Failed,
                    summary: "No such file".into(),
                    evidence: String::new(),
                    diff: None,
                    run: Box::default(),
                },
                Entry::Assistant {
                    turn_id: "t1".into(),
                    text: "Done.".into()
                },
            ]
        );
    }

    #[test]
    fn a_reused_call_id_does_not_rewrite_a_finished_tool() {
        let mut state = ready();
        for line in [
            r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"call_0","tool":"run_command","subject":"npm test"}"#,
            r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"call_0","tool":"run_command","success":false,"summary":"1 test failed","lines":1}"#,
            r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"call_0","tool":"task_completed","subject":""}"#,
            r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"call_0","tool":"task_completed","success":true,"summary":"Completed","lines":0}"#,
        ] {
            state.apply(ev(line));
        }
        assert_eq!(
            state.transcript,
            vec![Entry::Tool {
                call_id: "call_0".into(),
                tool: "run_command".into(),
                subject: "Run shell command".into(),
                status: ToolStatus::Failed,
                summary: "1 test failed".into(),
                evidence: String::new(),
                diff: None,
                run: Box::default(),
            }]
        );
    }

    #[test]
    fn a_hidden_tool_end_does_not_close_a_running_tool_with_the_same_call_id() {
        let mut state = ready();
        state.apply(ev(r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"call_0","tool":"run_command","subject":"npm test"}"#));
        state.apply(ev(r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"call_0","tool":"task_completed","success":true,"summary":"Completed","lines":0}"#));
        assert_eq!(
            state.transcript,
            vec![Entry::Tool {
                call_id: "call_0".into(),
                tool: "run_command".into(),
                subject: "Run shell command".into(),
                status: ToolStatus::Running,
                summary: String::new(),
                evidence: String::new(),
                diff: None,
                run: Box::default(),
            }]
        );
    }

    #[test]
    fn task_completed_is_left_to_the_banner() {
        let mut state = ready();
        state.apply(ev(r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"z","tool":"task_completed","subject":""}"#));
        state.apply(ev(r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"z","tool":"task_completed","success":true,"summary":"Completed","lines":0}"#));
        assert!(state.transcript.is_empty());
    }

    #[test]
    fn turn_result_projects_the_reported_outcome_and_closes_open_tools() {
        let mut state = ready();
        state.apply(ev(r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"a","tool":"run_command","subject":"npm test"}"#));
        state.apply(ev(r#"{"v":1,"type":"turn.result","turn_id":"t1","heading":"TURN INTERRUPTED","line":"Stopped by operator","turn":{"execution":"INTERRUPTED","outcome":"NOT_ESTABLISHED"},"model_summary":null}"#));
        assert!(matches!(
            &state.transcript[0],
            Entry::Tool {
                status: ToolStatus::Interrupted,
                ..
            }
        ));
        assert_eq!(
            state.transcript[1],
            Entry::Banner {
                heading: "TURN INTERRUPTED".into(),
                line: "Stopped by operator".into(),
                outcome: Box::new(Outcome {
                    title: "Cancelled".into(),
                    cause: Some("You stopped the turn during work.".into()),
                    next: None,
                    items: vec![]
                }),
                tone: Tone::Caution,
                failure: None,
                summary: None,
                notes: None,
            }
        );
        state.apply(ev(r#"{"v":1,"type":"turn.result","turn_id":"t2","heading":"TURN COMPLETE - VERIFIED","line":"cargo test passed","turn":{"execution":"COMPLETED","outcome":"VERIFIED"},"model_summary":{"summary":"Fixed the parser."}}"#));
        assert_eq!(
            state.transcript[2],
            Entry::Banner {
                heading: "TURN COMPLETE - VERIFIED".into(),
                line: "cargo test passed".into(),
                outcome: Box::new(Outcome {
                    title: "Done · verified".into(),
                    cause: None,
                    next: None,
                    items: vec![]
                }),
                tone: Tone::Good,
                failure: None,
                summary: Some("Fixed the parser.".into()),
                notes: None,
            }
        );
        for (execution, outcome, tone) in [
            ("COMPLETED", "VERIFIED", Tone::Good),
            ("COMPLETED", "NOT_REQUIRED", Tone::Good),
            ("COMPLETED", "UNVERIFIED", Tone::Caution),
            ("COMPLETED", "NOT_ESTABLISHED", Tone::Caution),
            ("FAILED", "NOT_ESTABLISHED", Tone::Bad),
            ("BLOCKED", "NOT_ESTABLISHED", Tone::Bad),
            ("LIMIT_REACHED", "UNVERIFIED", Tone::Caution),
            ("INTERRUPTED", "NOT_ESTABLISHED", Tone::Caution),
        ] {
            assert_eq!(
                tone_for(&serde_json::json!({"execution": execution, "outcome": outcome})),
                tone,
                "{execution}/{outcome}"
            );
        }
    }

    #[test]
    fn turn_result_carries_the_inference_failure_message() {
        let mut state = ready();
        state.apply(ev(r#"{"v":1,"type":"turn.result","turn_id":"t1","heading":"TURN FAILED","line":"Inference failed","turn":{"execution":"FAILED","outcome":"NOT_ESTABLISHED","inferenceFailure":{"kind":"timeout","origin":"gateway","message":"upstream timed out after 60s"}},"model_summary":null}"#));
        state.apply(ev(r#"{"v":1,"type":"turn.result","turn_id":"t2","heading":"TURN FAILED","line":"Stopped","turn":{"execution":"FAILED","outcome":"NOT_ESTABLISHED","inferenceFailure":null},"model_summary":null}"#));
        assert_eq!(
            state.transcript,
            vec![
                Entry::Banner {
                    heading: "TURN FAILED".into(),
                    line: "Inference failed".into(),
                    outcome: Box::new(Outcome {
                        title: "Model request failed".into(),
                        cause: None,
                        next: Some("send again, or choose another model with /model".into()),
                        items: vec![]
                    }),
                    tone: Tone::Bad,
                    failure: Some("upstream timed out after 60s".into()),
                    summary: None,
                    notes: None,
                },
                Entry::Banner {
                    heading: "TURN FAILED".into(),
                    line: "Stopped".into(),
                    outcome: Box::new(Outcome {
                        title: "Turn failed".into(),
                        cause: None,
                        next: Some("v shows the receipt".into()),
                        items: vec![]
                    }),
                    tone: Tone::Bad,
                    failure: None,
                    summary: None,
                    notes: None,
                },
            ]
        );
    }

    #[test]
    fn a_rejected_submit_unlocks_the_composer() {
        let mut state = ready();
        type_text(&mut state, "fix it");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::PromptSubmit {
                id: "t1".into(),
                text: "fix it".into()
            }))
        );
        state.apply(ev(r#"{"v":1,"type":"error","id":"approval-1","code":"NO_PENDING_APPROVAL","message":"No pending approval with id approval-1."}"#));
        state.apply(ev(
            r#"{"v":1,"type":"error","code":"BAD_REQUEST","message":"not JSON"}"#,
        ));
        assert!(
            state.session.busy,
            "an error for another request must not unlock a running turn"
        );
        state.apply(ev(r#"{"v":1,"type":"error","id":"t1","code":"BAD_REQUEST","message":"prompt.submit needs text"}"#));
        assert!(!state.session.busy);
        assert_eq!(
            state.transcript.last(),
            Some(&Entry::Notice(
                "BAD_REQUEST: prompt.submit needs text".into()
            ))
        );
        state.apply(ev(
            r#"{"v":1,"type":"error","id":"t1","code":"BUSY","message":"late"}"#,
        ));
        type_text(&mut state, "again");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::PromptSubmit {
                id: "t2".into(),
                text: "again".into()
            }))
        );
        state.apply(ev(
            r#"{"v":1,"type":"error","id":"t1","code":"BUSY","message":"stale"}"#,
        ));
        assert!(
            state.session.busy,
            "an error for an earlier prompt must not unlock the current turn"
        );
    }

    #[test]
    fn errors_become_notices_and_approval_requests_open_the_review() {
        let mut state = ready();
        state.apply(ev(r#"{"v":1,"type":"error","id":"t9","code":"BUSY","message":"A turn is already running"}"#));
        state.apply(ev(r#"{"v":1,"type":"approval.request","id":"approval-1","turn_id":"t1","tool":"write_file","subject":"x.txt","preview":"{}"}"#));
        assert_eq!(
            state.transcript,
            vec![Entry::Notice("BUSY: A turn is already running".into())]
        );
        opened_at(&mut state);
        assert_eq!(
            state.overlay,
            Some(Overlay::Approval(Approval {
                id: "approval-1".into(),
                tool: "write_file".into(),
                subject: "x.txt".into(),
                lines: review_lines(&Review::Unknown),
                patch: None,
                focus: Verdict::Approved,
                scroll: 0,
                shown: true,
                // Shown a while after the last key: no guard.
                guard_until: None,
                confirming: false,
                confirm_asked_at: None,
                read_all: true,
                seen_through: 0,
                seen_width: 0,
                last_text: None,
                notice: None,
            }))
        );
    }

    #[test]
    fn checkpoint_choice_requires_explicit_selection() {
        let mut state = ready();
        state.apply(ev(r#"{"v":1,"type":"checkpoint.choice.request","id":"choice-1","turn_id":"t1","message":"Sensitive content prevents checkpointing."}"#));
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert_eq!(state.on_key(key(KeyCode::Char('4'))), None);
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::CheckpointChoice {
                id: "choice-1".into(),
                choice: "cancel".into(),
            }))
        );
        state.apply(ev(r#"{"v":1,"type":"checkpoint.choice.request","id":"choice-2","turn_id":"t1","message":"Sensitive content prevents checkpointing."}"#));
        assert_eq!(state.on_key(key(KeyCode::Char('5'))), None);
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::CheckpointChoice {
                id: "choice-2".into(),
                choice: "other".into(),
            }))
        );
        state.apply(ev(r#"{"v":1,"type":"checkpoint.choice.request","id":"choice-3","turn_id":"t1","message":"Checkpoint failed: protected Git state could not be verified. Choose 1 read-only, 2 continue without a rollback checkpoint, 3 retry checkpoint normally, 4 cancel this turn, or 5 re-enter the instruction."}"#));
        assert_eq!(state.on_key(key(KeyCode::Char('3'))), None);
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::CheckpointChoice {
                id: "choice-3".into(),
                choice: "retry".into(),
            }))
        );
    }

    const APPROVAL: &str = r#"{"v":1,"type":"approval.request","id":"approval-1","turn_id":"t1","tool":"write_file","subject":"x.txt","preview":"{}","review":{"kind":"change","path":"x.txt","before":null,"after":"hi\n","created":true,"truncated":false}}"#;

    fn busy_with_approval() -> LiveState {
        let mut state = ready();
        type_text(&mut state, "make x");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.apply(ev(APPROVAL));
        state
    }

    /// The approval panel's display time (the panel is marked shown, as the first frame would).
    /// Shows the panel as it usually appears: a while after the operator's last key (no typing in flight).
    fn opened_at(state: &mut LiveState) -> Instant {
        let now = Instant::now() + APPROVAL_IN_FLIGHT;
        state.note_approval_shown_and_read(now);
        assert!(
            matches!(&state.overlay, Some(Overlay::Approval(_))),
            "expected the approval modal"
        );
        now
    }

    /// A key pressed as soon as the panel is shown.
    fn once_shown(state: &mut LiveState, code: KeyCode) -> Option<Action> {
        let now = opened_at(state);
        state.on_key_at(key(code), now)
    }

    #[test]
    fn a_decision_key_in_flight_as_the_modal_opens_is_ignored() {
        let mut state = ready();
        type_text(&mut state, "make x");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        type_text(&mut state, "dra");
        state.apply(ev(APPROVAL));
        // Drawn right after the last typed key: that typing is in flight.
        let opened = Instant::now();
        state.note_approval_shown_and_read(opened);
        let transcript = state.transcript.clone();
        let almost = opened + APPROVAL_GUARD - Duration::from_millis(1);
        for (code, now) in [
            (KeyCode::Char('y'), opened),
            (KeyCode::Enter, opened),
            (KeyCode::Char('n'), opened),
            (KeyCode::Char('a'), opened),
            (KeyCode::Char('y'), almost),
        ] {
            assert_eq!(state.on_key_at(key(code), now), None, "{code:?}");
            assert!(
                matches!(&state.overlay, Some(Overlay::Approval(a)) if a.notice.is_some_and(|n| n.contains("ignored"))),
                "{code:?} is reported"
            );
        }
        assert_eq!(state.transcript, transcript, "no decision is recorded");
        assert!(
            matches!(&state.overlay, Some(Overlay::Approval(a)) if a.focus == Verdict::Approved && !a.confirming),
            "the focus is kept"
        );
        assert_eq!(
            state.composer, "draynay",
            "ignored letters are kept in the draft"
        );
        // Once the guard has passed, the same key answers.
        assert_eq!(
            state.on_key_at(
                key(KeyCode::Char('y')),
                opened + APPROVAL_REPEAT_QUIET + APPROVAL_TYPING_RUN
            ),
            Some(Action::Send(Command::Approve {
                id: "approval-1".into(),
                always: false
            }))
        );
    }

    #[test]
    fn a_decision_key_once_shown_approves() {
        let mut state = busy_with_approval();
        assert_eq!(
            once_shown(&mut state, KeyCode::Char('y')),
            Some(Action::Send(Command::Approve {
                id: "approval-1".into(),
                always: false
            }))
        );
        assert_eq!(state.overlay, None);
        assert!(matches!(
            state.transcript.last(),
            Some(Entry::Decision {
                verdict: Verdict::Approved,
                ..
            })
        ));
    }

    #[test]
    fn approving_all_later_actions_asks_once_and_typing_cancels_the_question() {
        let mut state = busy_with_approval();
        let opened = opened_at(&mut state);
        let transcript = state.transcript.clone();
        assert_eq!(
            state.on_key_at(key(KeyCode::Char('a')), opened),
            None,
            "`a` asks first"
        );
        assert!(
            matches!(&state.overlay, Some(Overlay::Approval(a)) if a.confirming && a.focus == Verdict::ApprovedForSession)
        );
        assert_eq!(state.transcript, transcript);
        // A key that is not an answer goes to the draft and cancels the question; the focus stays on the option.
        assert_eq!(state.on_key_at(key(KeyCode::Char('x')), opened), None);
        assert_eq!(state.composer, "x");
        assert!(
            matches!(&state.overlay, Some(Overlay::Approval(a)) if !a.confirming && a.focus == Verdict::ApprovedForSession)
        );
        // Enter on it asks again; `a` confirms.
        let later = opened + Duration::from_secs(1);
        assert_eq!(state.on_key_at(key(KeyCode::Enter), later), None);
        assert_eq!(
            state.on_key_at(key(KeyCode::Char('a')), later + Duration::from_millis(1100)),
            Some(Action::Send(Command::Approve {
                id: "approval-1".into(),
                always: true
            }))
        );
    }

    #[test]
    fn a_steering_conflict_prompt_has_no_approve_all_later_answer() {
        let mut state = ready();
        type_text(&mut state, "make x");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.apply(ev(&APPROVAL.replace("write_file", "steering_conflict")));
        let opened = opened_at(&mut state);
        assert_eq!(state.on_key_at(key(KeyCode::Char('a')), opened), None);
        assert!(matches!(&state.overlay, Some(Overlay::Approval(a)) if !a.confirming));
        assert_eq!(
            state.on_key_at(key(KeyCode::Char('y')), opened + Duration::from_secs(2)),
            Some(Action::Send(Command::Approve {
                id: "approval-1".into(),
                always: false
            }))
        );
    }

    #[test]
    fn ctrl_c_right_after_the_modal_opens_still_cancels() {
        let mut state = busy_with_approval();
        let opened = opened_at(&mut state);
        assert_eq!(
            state.on_key_at(ctrl('c'), opened),
            Some(Action::Send(Command::Cancel))
        );
        assert_eq!(state.overlay, None);
        assert!(state.cancel_requested());
    }

    #[test]
    fn a_paste_never_answers_an_approval_and_under_other_overlays_leaves_the_draft_alone() {
        let mut state = ready();
        type_text(&mut state, "make x");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        type_text(&mut state, "dra");
        state.apply(ev(APPROVAL));
        opened_at(&mut state);
        // A paste over the approval panel is kept in the draft (it is text, not an answer), and the panel says so.
        state.on_paste("y");
        assert_eq!(state.composer, "dray");
        assert!(
            matches!(&state.overlay, Some(Overlay::Approval(a)) if a.notice.is_some_and(|n| n.contains("went to your draft")))
        );
        state.composer = "dra".into();
        state.overlay = Some(Overlay::Help { scroll: 0 });
        state.on_paste("ft");
        assert_eq!(state.composer, "dra");
        state.overlay = None;
        state.on_paste("ft");
        assert_eq!(state.composer, "draft");
    }

    #[test]
    fn the_approval_modal_takes_keys_and_records_the_decision() {
        let mut state = busy_with_approval();
        let Some(Overlay::Approval(approval)) = &state.overlay else {
            panic!("expected the approval modal");
        };
        assert!(
            approval
                .lines
                .iter()
                .any(|line| line.kind == LineKind::Added && line.text == "+hi")
        );
        let opened = opened_at(&mut state);
        assert_eq!(
            state.on_key_at(key(KeyCode::Char('x')), opened + Duration::from_millis(100)),
            None
        );
        assert_eq!(
            state.composer, "x",
            "a key that is not an answer goes to the draft"
        );
        assert_eq!(
            state.on_key_at(key(KeyCode::Backspace), opened + Duration::from_millis(200)),
            None
        );
        assert_eq!(state.composer, "", "and so does Backspace");
        assert_eq!(
            state.on_key_at(key(KeyCode::Char('y')), opened + Duration::from_millis(700)),
            Some(Action::Send(Command::Approve {
                id: "approval-1".into(),
                always: false
            }))
        );
        assert_eq!(state.overlay, None);
        assert_eq!(
            state.transcript.last(),
            Some(&Entry::Decision {
                tool: "write_file".into(),
                subject: "x.txt".into(),
                verdict: Verdict::Approved
            })
        );
        state.apply(ev(APPROVAL));
        let base = opened + Duration::from_secs(10);
        state.note_approval_shown_and_read(base);
        assert_eq!(
            state.on_key_at(key(KeyCode::Char('a')), base),
            None,
            "`a` asks before approving every later action"
        );
        assert_eq!(
            state.on_key_at(key(KeyCode::Enter), base + Duration::from_millis(1100)),
            Some(Action::Send(Command::Approve {
                id: "approval-1".into(),
                always: true
            }))
        );
        state.apply(ev(APPROVAL));
        state.note_approval_shown_and_read(base + Duration::from_secs(1));
        assert_eq!(
            state.on_key_at(key(KeyCode::Esc), base + Duration::from_secs(1)),
            Some(Action::Send(Command::Deny {
                id: "approval-1".into()
            }))
        );
        assert!(matches!(
            state.transcript.last(),
            Some(Entry::Decision {
                verdict: Verdict::Denied,
                ..
            })
        ));
    }

    #[test]
    fn ctrl_c_and_the_turn_result_close_a_pending_approval() {
        let mut state = busy_with_approval();
        assert_eq!(state.on_key(ctrl('c')), Some(Action::Send(Command::Cancel)));
        assert_eq!(state.overlay, None);
        state.apply(ev(APPROVAL));
        state.apply(ev(r#"{"v":1,"type":"turn.result","turn_id":"t1","heading":"TURN INTERRUPTED","line":"Stopped","turn":{"execution":"INTERRUPTED","outcome":"NOT_ESTABLISHED"},"model_summary":null}"#));
        assert_eq!(state.overlay, None);
        state.apply(ev(APPROVAL));
        state.fail("gone".into(), None, Vec::new());
        assert_eq!(state.overlay, None);
    }

    #[test]
    fn approval_scrolling_is_clamped_by_the_last_frame() {
        let mut state = busy_with_approval();
        state.note_layout(LiveLayout {
            transcript_rows: 10,
            scroll_limit: 0,
            overlay_rows: 4,
            overlay_limit: 6,
            ..LiveLayout::default()
        });
        for code in [KeyCode::Down, KeyCode::Down, KeyCode::PageDown] {
            assert_eq!(state.on_key(key(code)), None);
        }
        assert!(matches!(
            &state.overlay,
            Some(Overlay::Approval(Approval { scroll: 5, .. }))
        ));
        assert_eq!(state.on_key(key(KeyCode::End)), None);
        state.note_layout(LiveLayout {
            transcript_rows: 10,
            scroll_limit: 0,
            overlay_rows: 4,
            overlay_limit: 6,
            ..LiveLayout::default()
        });
        assert!(matches!(
            &state.overlay,
            Some(Overlay::Approval(Approval { scroll: 6, .. }))
        ));
    }

    #[test]
    fn question_mark_opens_help_only_on_an_empty_composer() {
        let mut state = ready();
        assert_eq!(state.on_key(key(KeyCode::Char('?'))), None);
        assert_eq!(state.overlay, Some(Overlay::Help { scroll: 0 }));
        assert_eq!(state.on_key(key(KeyCode::Char('x'))), None);
        assert_eq!(state.composer, "");
        assert_eq!(state.on_key(key(KeyCode::Esc)), None);
        assert_eq!(state.overlay, None);
        type_text(&mut state, "why?");
        assert_eq!(state.composer, "why?");
        assert_eq!(state.overlay, None);
        state.overlay = Some(Overlay::Help { scroll: 0 });
        state.apply(ev(APPROVAL));
        assert!(
            matches!(state.overlay, Some(Overlay::Help { .. })) && state.approval_waiting(),
            "an approval waits behind help instead of replacing it"
        );
        // The key meant for help (Enter closes it) does not answer the approval; the approval then opens.
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert!(matches!(state.overlay, Some(Overlay::Approval(_))));
    }

    #[test]
    fn tab_switches_focus_and_the_transcript_scrolls() {
        let mut state = ready();
        let layout = LiveLayout {
            transcript_rows: 10,
            scroll_limit: 50,
            overlay_rows: 0,
            overlay_limit: 0,
            ..LiveLayout::default()
        };
        state.note_layout(layout.clone());
        assert_eq!(state.on_key(key(KeyCode::PageUp)), None);
        assert_eq!(
            state.scroll_back, 10,
            "pgup advances a full viewport from the composer too"
        );
        assert_eq!(state.on_key(key(KeyCode::Tab)), None);
        assert_eq!(state.focus, Focus::Transcript);
        assert_eq!(state.on_key(key(KeyCode::Up)), None);
        assert_eq!(state.on_key(key(KeyCode::Char('k'))), None);
        assert_eq!(state.scroll_back, 12);
        assert_eq!(state.on_key(key(KeyCode::Down)), None);
        assert_eq!(state.scroll_back, 11);
        assert_eq!(state.on_key(key(KeyCode::Home)), None);
        state.note_layout(layout.clone());
        assert_eq!(state.scroll_back, 50);
        assert_eq!(state.on_key(key(KeyCode::Char('G'))), None);
        assert_eq!(state.scroll_back, 0);
        assert_eq!(state.on_key(key(KeyCode::Esc)), None);
        assert_eq!(state.focus, Focus::Composer);
        assert_eq!(state.on_key(key(KeyCode::Tab)), None);
        type_text(&mut state, "x");
        assert_eq!(
            state.focus,
            Focus::Composer,
            "typing returns to the composer"
        );
        assert_eq!(state.composer, "x");
    }

    #[test]
    fn submitting_returns_to_the_newest_line() {
        let mut state = ready();
        state.scroll_back = 7;
        state.focus = Focus::Transcript;
        assert_eq!(state.on_key(key(KeyCode::Char('h'))), None);
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        assert_eq!(state.scroll_back, 0);
    }

    #[test]
    fn model_notes_ride_along_with_the_summary() {
        let mut state = ready();
        state.apply(ev(r#"{"v":1,"type":"turn.result","turn_id":"t1","heading":"H","line":"L","turn":{"execution":"COMPLETED","outcome":"VERIFIED"},"model_summary":{"summary":"Done.","notes":"Watch the cache."}}"#));
        assert!(matches!(
            state.transcript.last(),
            Some(Entry::Banner { summary: Some(summary), notes: Some(notes), .. })
                if summary == "Done." && notes == "Watch the cache."
        ));
    }

    #[test]
    fn a_failed_sidecar_offers_restart_and_quit_only() {
        let mut state = ready();
        state.apply(ev(r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"a","tool":"run_command","subject":"make"}"#));
        state.session.busy = true;
        state.fail(
            "The agent sidecar exited unexpectedly.".into(),
            Some(1),
            vec!["boom".into()],
        );
        assert!(!state.session.busy);
        assert!(matches!(
            &state.transcript[0],
            Entry::Tool {
                status: ToolStatus::Interrupted,
                ..
            }
        ));
        assert_eq!(
            state.link,
            Link::Crashed {
                code: Some(1),
                reason: "The agent sidecar exited unexpectedly.".into(),
                stderr: vec!["boom".into()]
            }
        );
        state.apply(ev(r#"{"v":1,"type":"session.state","workspace":"/w/app","workspace_name":"app","model":"m","mode":"auto","git":null,"busy":false}"#));
        assert!(
            matches!(state.link, Link::Crashed { .. }),
            "a late event must not revive a crashed link"
        );
        assert_eq!(state.on_key(key(KeyCode::Char('r'))), Some(Action::Restart));
        assert_eq!(state.on_key(key(KeyCode::Char('q'))), Some(Action::Quit));
        assert_eq!(state.on_key(ctrl('c')), Some(Action::Quit));
        state.restarted();
        assert_eq!(state.link, Link::Connecting);
        assert!(
            matches!(state.transcript.last(), Some(Entry::Notice(text)) if text.contains("does not remember"))
        );
    }

    #[test]
    fn on_the_stopped_sidecar_screen_typing_fills_the_draft_and_r_q_act_only_on_an_empty_draft() {
        let mut state = ready();
        state.fail(
            "The agent sidecar exited unexpectedly.".into(),
            Some(1),
            Vec::new(),
        );
        // A character other than r or q starts a draft that is kept and shown; once there is text, r and q are text.
        assert_eq!(state.on_key(key(KeyCode::Char('h'))), None);
        for c in "ello r and q".chars() {
            assert_eq!(
                state.on_key(key(KeyCode::Char(c))),
                None,
                "{c:?} typed into a draft is text, never a command"
            );
        }
        assert_eq!(state.composer.text(), "hello r and q");
        state.on_paste(" pasted");
        assert_eq!(
            state.composer.text(),
            "hello r and q pasted",
            "a paste lands in the draft too"
        );
        assert_eq!(state.on_key(key(KeyCode::Backspace)), None);
        assert_eq!(state.composer.text(), "hello r and q paste");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            None,
            "Enter does not send to a stopped agent"
        );
        assert_eq!(state.composer.text(), "hello r and q paste");
        // With text in the draft the restart and quit keys are chords that cannot be typed by accident.
        assert_eq!(state.on_key(ctrl('r')), Some(Action::Restart));
        assert_eq!(
            state.on_key(ctrl('c')),
            Some(Action::Quit),
            "ctrl+c quits at once"
        );
        assert_eq!(
            state.on_key(key(KeyCode::Esc)),
            None,
            "the first Esc over a draft only asks"
        );
        assert!(state.quit_asked);
        assert_eq!(
            state.on_key(key(KeyCode::Char('x'))),
            None,
            "another key cancels the ask"
        );
        assert!(!state.quit_asked);
        assert_eq!(state.on_key(key(KeyCode::Esc)), None);
        assert_eq!(
            state.on_key(key(KeyCode::Esc)),
            Some(Action::Quit),
            "the second Esc in a row quits"
        );
        assert_eq!(
            state.composer.text(),
            "hello r and q pastex",
            "nothing was cleared by asking"
        );
        assert_eq!(state.on_key(key(KeyCode::Esc)), None);
        state.on_paste("!");
        assert!(
            !state.quit_asked,
            "a paste cancels the ask like any other input"
        );
        state.composer.clear();
        state.composer.insert("hello r and q paste");
        // The draft survives the restart.
        state.restarted();
        assert_eq!(state.composer.text(), "hello r and q paste");
        // An empty draft: r and q are the commands again.
        let mut empty = ready();
        empty.fail("x".into(), None, Vec::new());
        assert_eq!(empty.on_key(key(KeyCode::Char('q'))), Some(Action::Quit));
        assert_eq!(empty.on_key(key(KeyCode::Char('r'))), Some(Action::Restart));
        assert_eq!(empty.composer.text(), "");
    }

    #[test]
    fn a_copy_result_queues_the_clipboard_text_once_and_the_switch_and_size_limit_refuse_it() {
        let result = |clipboard: &str| {
            ev(&format!(
                r#"{{"v":1,"type":"slash.result","id":"s1","command":"copy","success":true,"output":"asked the terminal","clipboard":"{clipboard}"}}"#
            ))
        };
        let mut state = ready();
        state.apply(result("hello\\u001b[2J"));
        assert_eq!(state.take_clipboard().as_deref(), Some("hello\u{1b}[2J"));
        assert_eq!(state.take_clipboard(), None, "written once");
        state.osc52 = false;
        state.apply(result("hello"));
        assert_eq!(state.take_clipboard(), None);
        assert!(
            state
                .transcript
                .iter()
                .any(|e| matches!(e, Entry::Notice(text) if text.contains("NEXUS_OSC52=off")))
        );
        state.osc52 = true;
        state.apply(result(""));
        assert_eq!(
            state.take_clipboard(),
            None,
            "an empty text would clear the clipboard"
        );
        state.apply(result(&"x".repeat(crate::live::OSC52_MAX_BYTES + 1)));
        assert_eq!(state.take_clipboard(), None);
        assert!(
            state
                .transcript
                .iter()
                .any(|e| matches!(e, Entry::Notice(text) if text.contains("over the")))
        );
    }

    #[test]
    fn a_stopped_sidecar_closes_open_panels_so_the_draft_is_visible_and_r_still_restarts() {
        let mut state = ready();
        state.overlay = Some(Overlay::Help { scroll: 0 });
        state.fail("x".into(), None, Vec::new());
        assert!(state.overlay.is_none());
        assert_eq!(state.on_key(key(KeyCode::Char('r'))), Some(Action::Restart));
    }

    #[test]
    fn a_protocol_mismatch_fails_the_link() {
        let mut state = LiveState::new();
        state.apply(Event::Hello {
            protocol: 2,
            commands: Vec::new(),
            protocol_min: None,
            protocol_max: None,
            capabilities: Vec::new(),
            experimental: Vec::new(),
        });
        assert!(
            matches!(&state.link, Link::Crashed { reason, .. } if reason.contains("protocol 2"))
        );
    }

    #[test]
    fn an_older_sidecar_without_a_range_is_matched_exactly_as_before() {
        let mut state = LiveState::new();
        state.apply(ev(r#"{"v":1,"type":"hello","protocol":1,"pid":1}"#));
        assert!(matches!(state.link, Link::Ready));
        let mut state = LiveState::new();
        state.apply(ev(r#"{"v":1,"type":"hello","protocol":2,"pid":1}"#));
        assert!(matches!(
            &state.link,
            Link::Crashed { reason, .. }
                if reason == "The agent sidecar speaks protocol 2; this view needs protocol 1."
        ));
    }

    #[test]
    fn a_sidecar_range_that_includes_this_client_is_accepted_and_one_that_excludes_it_fails() {
        let mut state = LiveState::new();
        state.apply(ev(
            r#"{"v":1,"type":"hello","protocol":1,"pid":1,"commands":[{"name":"diff","usage":"/diff","summary":"s"}],"protocol_min":1,"protocol_max":2,"capabilities":["steer"],"experimental":[]}"#,
        ));
        assert!(matches!(state.link, Link::Ready));
        assert_eq!(state.commands.len(), 1);
        let mut state = LiveState::new();
        state.apply(ev(
            r#"{"v":1,"type":"hello","protocol":2,"pid":1,"protocol_min":2,"protocol_max":3,"capabilities":[],"experimental":[]}"#,
        ));
        assert!(matches!(
            &state.link,
            Link::Crashed { reason, .. }
                if reason == "The agent sidecar speaks protocol 2 to 3; this view needs protocol 1 to 1."
        ));
    }

    #[test]
    fn an_initialized_event_this_view_never_asked_for_changes_nothing() {
        let mut state = ready();
        let before = state.transcript.clone();
        state.apply(ev(
            r#"{"v":1,"type":"initialized","id":"i1","protocol":1,"capabilities":["steer"],"experimental":[]}"#,
        ));
        assert!(matches!(state.link, Link::Ready));
        assert_eq!(state.transcript, before);
    }

    const IDLE_STATE: &str = r#"{"v":1,"type":"session.state","workspace":"/w/app","workspace_name":"app","model":"m","mode":"auto","git":null,"busy":false}"#;

    fn hello_with(commands: &[(&str, &str)]) -> Event {
        Event::Hello {
            protocol: 1,
            commands: commands
                .iter()
                .map(|(name, usage)| SlashSpec {
                    name: (*name).into(),
                    usage: (*usage).into(),
                    summary: format!("{name} summary"),
                })
                .collect(),
            protocol_min: None,
            protocol_max: None,
            capabilities: Vec::new(),
            experimental: Vec::new(),
        }
    }

    #[test]
    fn slash_commands_go_to_the_sidecar_and_results_land_in_the_transcript() {
        let mut state = ready();
        type_text(&mut state, "/diff");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Slash {
                id: "s1".into(),
                command: "diff".into(),
                args: String::new()
            }))
        );
        assert_eq!(state.transcript, vec![Entry::Command("/diff".into())]);
        assert!(state.session.busy);
        state.apply(ev(r#"{"v":1,"type":"slash.result","id":"s1","command":"diff","success":true,"output":"-a\n+b","format":"diff"}"#));
        assert_eq!(
            state.transcript.last(),
            Some(&Entry::Output {
                success: true,
                text: "-a\n+b".into(),
                diff: true,
                truncated: false
            })
        );
        assert_eq!(state.pending, None);
        state.apply(ev(IDLE_STATE));
        type_text(&mut state, "!ls -la");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Slash {
                id: "s2".into(),
                command: "!".into(),
                args: "ls -la".into()
            }))
        );
    }

    #[test]
    fn local_commands_never_reach_the_sidecar() {
        let mut state = ready();
        type_text(&mut state, "/help");
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert_eq!(state.overlay, Some(Overlay::Help { scroll: 0 }));
        state.on_key(key(KeyCode::Esc));
        type_text(&mut state, "/receipt");
        assert!(matches!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Receipt { .. }))
        ));
        state.on_key(key(KeyCode::Esc));
        assert!(!state.session.busy);
        type_text(&mut state, "/etc/hosts is wrong");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::PromptSubmit {
                id: "t1".into(),
                text: "/etc/hosts is wrong".into()
            }))
        );
        state.apply(ev(IDLE_STATE));
        type_text(&mut state, "/quit");
        assert_eq!(state.on_key(key(KeyCode::Enter)), Some(Action::Quit));
    }

    #[test]
    fn a_command_that_starts_a_turn_stays_pending_until_the_turn_result() {
        let mut state = ready();
        type_text(&mut state, "/history run 1");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Slash {
                id: "s1".into(),
                command: "history".into(),
                args: "run 1".into()
            }))
        );
        state.apply(ev(r#"{"v":1,"type":"slash.result","id":"s1","command":"history","success":true,"output":"","prompt":"fix it"}"#));
        assert_eq!(state.pending.as_deref(), Some("s1"));
        assert_eq!(
            state.transcript,
            vec![
                Entry::Command("/history run 1".into()),
                Entry::User("fix it".into())
            ]
        );
        state.apply(ev(
            r#"{"v":1,"type":"assistant.delta","turn_id":"s1","text":"On it."}"#,
        ));
        state.apply(ev(r#"{"v":1,"type":"turn.result","turn_id":"s1","heading":"TURN ENDED - NO CHANGES TO VERIFY","line":"No files changed","turn":{"execution":"COMPLETED","outcome":"NOT_REQUIRED"},"model_summary":null}"#));
        assert_eq!(state.pending, None);
        assert!(matches!(
            state.transcript.last(),
            Some(Entry::Banner { .. })
        ));
        state.apply(ev(IDLE_STATE));
        type_text(&mut state, "/status");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.apply(ev(
            r#"{"v":1,"type":"error","id":"s2","code":"INTERNAL","message":"boom"}"#,
        ));
        assert!(
            !state.session.busy,
            "an error for the pending command unlocks the composer"
        );
    }

    #[test]
    fn clear_paste_and_notices_change_the_view() {
        let mut state = ready();
        state.transcript.push(Entry::User("old".into()));
        type_text(&mut state, "/clear");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.apply(ev(r#"{"v":1,"type":"slash.result","id":"s1","command":"clear","success":true,"output":"Conversation context reset."}"#));
        assert_eq!(
            state.transcript,
            vec![Entry::Output {
                success: true,
                text: "Conversation context reset.".into(),
                diff: false,
                truncated: false
            }]
        );
        state.apply(ev(IDLE_STATE));
        type_text(&mut state, "/paste");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.apply(ev(r#"{"v":1,"type":"slash.result","id":"s2","command":"paste","success":true,"output":"Pasted 11 characters into the composer.","composer":"pasted text"}"#));
        assert_eq!(state.composer, "pasted text");
        state.apply(ev(
            r#"{"v":1,"type":"notice","text":"Resumed session a (4 messages)."}"#,
        ));
        assert_eq!(
            state.transcript.last(),
            Some(&Entry::Info("Resumed session a (4 messages).".into()))
        );
    }

    #[test]
    fn the_list_hides_while_busy_or_crashed_and_esc_still_cancels() {
        let mut state = ready();
        state.apply(hello_with(&[("clear", "/clear"), ("diff", "/diff")]));
        type_text(&mut state, "/c");
        assert!(state.completion().is_some());
        state.session.busy = true;
        assert!(state.completion().is_none());
        assert_eq!(
            state.on_key(key(KeyCode::Esc)),
            Some(Action::Send(Command::Cancel))
        );
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert_eq!(state.composer, "/c");
        state.session.busy = false;
        state.closing = true;
        assert!(state.completion().is_none());
        state.closing = false;
        state.fail("gone".into(), None, Vec::new());
        assert!(state.completion().is_none());
    }

    #[test]
    fn completion_lists_matches_and_tab_or_enter_completes() {
        let mut state = ready();
        state.apply(hello_with(&[
            ("diff", "/diff"),
            ("help", "/help"),
            ("history", "/history [query|run <n>]"),
            ("tdd", "/tdd <issue>"),
        ]));
        let shown = |state: &LiveState| {
            state.completion().map(|(found, pick)| {
                (
                    found
                        .iter()
                        .map(|spec| spec.name.clone())
                        .collect::<Vec<_>>(),
                    pick,
                )
            })
        };
        type_text(&mut state, "/h");
        assert_eq!(
            shown(&state),
            Some((vec!["help".to_string(), "history".to_string()], 0))
        );
        state.on_key(key(KeyCode::Down));
        assert_eq!(shown(&state).unwrap().1, 1);
        state.on_key(key(KeyCode::Up));
        assert_eq!(shown(&state).unwrap().1, 0);
        assert_eq!(state.on_key(key(KeyCode::Tab)), None);
        assert_eq!(state.composer, "/help ");
        assert_eq!(shown(&state), None);
        assert_eq!(
            state.focus,
            Focus::Composer,
            "tab completed instead of switching focus"
        );
        state.on_key(ctrl('l'));
        type_text(&mut state, "/hi");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Slash {
                id: "s1".into(),
                command: "history".into(),
                args: String::new()
            }))
        );
        state.apply(ev(IDLE_STATE));
        type_text(&mut state, "/td");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            None,
            "a command with a required argument waits for it"
        );
        assert_eq!(state.composer, "/tdd ");
        state.on_key(ctrl('l'));
        type_text(&mut state, "/d");
        state.on_key(key(KeyCode::Esc));
        assert_eq!(shown(&state), None);
        state.on_key(key(KeyCode::Backspace));
        assert_eq!(shown(&state).map(|(found, _)| found.len()), Some(4));
    }

    #[test]
    fn history_recall_walks_past_a_recalled_slash_command() {
        let mut state = ready();
        type_text(&mut state, "fix it");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.apply(ev(IDLE_STATE));
        type_text(&mut state, "/diff");
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.apply(ev(IDLE_STATE));
        state.apply(hello_with(&[("diff", "/diff"), ("help", "/help")]));
        assert_eq!(state.on_key(key(KeyCode::Up)), None);
        assert_eq!(state.composer, "/diff");
        assert!(
            state.completion().is_none(),
            "a recalled command does not open the list"
        );
        assert_eq!(state.on_key(key(KeyCode::Up)), None);
        assert_eq!(state.composer, "fix it");
        assert_eq!(state.on_key(key(KeyCode::Down)), None);
        assert_eq!(state.on_key(key(KeyCode::Backspace)), None);
        assert!(state.completion().is_some(), "editing shows the list again");
    }

    fn tool_call(state: &mut LiveState, call: &str, evidence: &str) {
        state.apply(ev(&format!(
            r#"{{"v":1,"type":"tool.start","turn_id":"t1","call_id":"{call}","tool":"read_file","subject":"{call}.ts","evidence":"{evidence}"}}"#
        )));
        state.apply(ev(&format!(
            r#"{{"v":1,"type":"tool.end","turn_id":"t1","call_id":"{call}","tool":"read_file","success":true,"summary":"ok","lines":1,"evidence":"{evidence}"}}"#
        )));
    }

    #[test]
    fn brackets_select_tool_calls_newest_first() {
        let mut state = ready();
        tool_call(&mut state, "a", "e1");
        state.transcript.push(Entry::Info("between".into()));
        tool_call(&mut state, "b", "e2");
        state.on_key(key(KeyCode::Tab));
        assert_eq!(state.selected, None);
        state.on_key(key(KeyCode::Char('[')));
        assert_eq!(state.selected, Some(2));
        assert!(state.follow);
        state.on_key(key(KeyCode::Char('[')));
        assert_eq!(state.selected, Some(0));
        state.on_key(key(KeyCode::Char('[')));
        assert_eq!(state.selected, Some(0), "the oldest call stays selected");
        state.on_key(key(KeyCode::Char(']')));
        assert_eq!(state.selected, Some(2));
        state.on_key(key(KeyCode::Esc));
        assert_eq!((state.selected, state.focus), (None, Focus::Transcript));
        state.on_key(key(KeyCode::Esc));
        assert_eq!(state.focus, Focus::Composer);
        state.on_key(key(KeyCode::Tab));
        state.on_key(key(KeyCode::Char(']')));
        assert_eq!(state.selected, Some(2));
        state.on_key(key(KeyCode::Tab));
        assert_eq!((state.selected, state.focus), (None, Focus::Composer));
    }

    #[test]
    fn enter_on_a_selected_tool_requests_its_detail_and_the_answer_fills_the_panel() {
        let mut state = ready();
        tool_call(&mut state, "a", "e7");
        state.on_key(key(KeyCode::Tab));
        state.on_key(key(KeyCode::Char('[')));
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::ToolDetail {
                id: "d1".into(),
                evidence: "e7".into()
            }))
        );
        assert!(matches!(
            &state.overlay,
            Some(Overlay::Detail(Detail { request, tool, subject, record: Loaded::Waiting, .. }))
                if request == "d1" && tool == "read_file" && subject == "a.ts"
        ));
        state.apply(ev(r#"{"v":1,"type":"tool.detail","id":"d0","evidence":"e7","tool":"read_file","subject":"a.ts","status":"succeeded","args":"{}","output":"stale","duration_ms":1}"#));
        assert!(matches!(
            &state.overlay,
            Some(Overlay::Detail(Detail {
                record: Loaded::Waiting,
                ..
            }))
        ));
        state.apply(ev(r#"{"v":1,"type":"tool.detail","id":"d1","evidence":"e7","tool":"read_file","subject":"a.ts","status":"succeeded","args":"{\n  \"path\": \"a.ts\"\n}","output":"const a = 1;","duration_ms":12}"#));
        assert!(matches!(
            &state.overlay,
            Some(Overlay::Detail(Detail { record: Loaded::Ready(record), .. }))
                if record.output == "const a = 1;" && record.duration_ms == Some(12) && record.status == "succeeded"
        ));
        state.on_key(key(KeyCode::Esc));
        assert_eq!(state.overlay, None);
        assert_eq!(state.focus, Focus::Transcript);
    }

    #[test]
    fn a_tool_without_a_record_says_so_and_failed_requests_stay_in_the_panel() {
        let mut state = ready();
        tool_call(&mut state, "a", "");
        state.on_key(key(KeyCode::Tab));
        state.on_key(key(KeyCode::Char('[')));
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert_eq!(
            state.transcript.last(),
            Some(&Entry::Info(
                "This tool call has no recorded details.".into()
            ))
        );
        tool_call(&mut state, "b", "e9");
        state.on_key(key(KeyCode::Char(']')));
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        let before = state.transcript.len();
        state.apply(ev(r#"{"v":1,"type":"error","id":"d1","code":"NOT_FOUND","message":"No record of tool call e9."}"#));
        assert!(matches!(
            &state.overlay,
            Some(Overlay::Detail(Detail { record: Loaded::Failed(message), .. }))
                if message == "NOT_FOUND: No record of tool call e9."
        ));
        assert_eq!(state.transcript.len(), before);
    }

    #[test]
    fn v_and_slash_receipt_open_the_receipt_panel() {
        let mut state = ready();
        state.on_key(key(KeyCode::Tab));
        assert_eq!(
            state.on_key(key(KeyCode::Char('v'))),
            Some(Action::Send(Command::Receipt { id: "r1".into() }))
        );
        state.apply(ev(r#"{"v":1,"type":"receipt","id":"r1","sections":[{"title":"Last turn","rows":[["outcome","VERIFIED"]]},{"title":"Validation receipt","rows":[],"note":"No validation receipt is active."}]}"#));
        assert!(matches!(
            &state.overlay,
            Some(Overlay::Receipt(ReceiptPanel { sections: Loaded::Ready(sections), .. }))
                if sections.len() == 2 && sections[0].rows == vec![("outcome".to_string(), "VERIFIED".to_string())]
        ));
        state.on_key(key(KeyCode::Esc));
        state.on_key(key(KeyCode::Esc));
        assert_eq!(state.focus, Focus::Composer);
        type_text(&mut state, "/receipt");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::Receipt { id: "r2".into() }))
        );
        assert!(!state.session.busy);
        assert!(state.transcript.is_empty());
    }

    #[test]
    fn ctrl_c_closes_a_panel_and_approvals_take_its_place() {
        let mut state = ready();
        state.on_key(key(KeyCode::Tab));
        assert!(state.on_key(key(KeyCode::Char('v'))).is_some());
        assert_eq!(state.on_key(ctrl('c')), None);
        assert_eq!(state.overlay, None);
        assert!(state.on_key(key(KeyCode::Char('v'))).is_some());
        state.apply(ev(r#"{"v":1,"type":"approval.request","id":"approval-1","turn_id":"t1","tool":"write_file","subject":"x.txt","preview":"{}"}"#));
        // The receipt panel stays; the approval waits behind it and opens when it closes.
        assert!(matches!(state.overlay, Some(Overlay::Receipt(_))) && state.approval_waiting());
        assert_eq!(state.on_key(key(KeyCode::Esc)), None);
        assert!(matches!(state.overlay, Some(Overlay::Approval(_))) && !state.approval_waiting());
    }

    #[test]
    fn readiness_depends_on_session_state_even_at_filesystem_root() {
        for json in [
            IDLE_STATE.to_owned(),
            IDLE_STATE.replace("/w/app", "/").replace("app", ""),
        ] {
            let mut state = LiveState::new();
            state.apply(ev(r#"{"v":1,"type":"hello","protocol":1,"pid":1}"#));
            assert!(state.connecting());
            type_text(&mut state, "draft");
            assert_eq!(state.on_key(key(KeyCode::Enter)), None);
            assert!(state.take_outbox().is_empty());
            state.apply(ev(&json));
            assert!(!state.connecting());
            assert!(matches!(state.take_outbox().as_slice(),
                [Action::Send(Command::PromptSubmit {text, ..})] if text == "draft"));
            state.apply(ev(&json));
            assert!(state.take_outbox().is_empty());
        }
    }

    #[test]
    fn restart_waits_for_the_new_session_before_routing_the_draft() {
        for busy in [false, true] {
            let mut state = ready();
            type_text(&mut state, "old");
            assert!(state.on_key(key(KeyCode::Enter)).is_some());
            assert!(state.pending.is_some());
            type_text(&mut state, "new");
            state.fail("exit".into(), Some(4), vec![]);
            state.restarted();
            assert!(state.pending.is_none() && state.sent_prompt.is_none());
            assert_eq!(state.composer.text(), "new");
            assert_eq!(state.on_key(key(KeyCode::Enter)), None);
            state.apply(ev(r#"{"v":1,"type":"hello","protocol":1,"pid":2}"#));
            assert!(state.connecting());
            assert!(state.take_outbox().is_empty());
            state.apply(ev(&IDLE_STATE.replace("false", &busy.to_string())));
            let actions = state.take_outbox();
            match actions.as_slice() {
                [Action::Send(Command::Steer { text, .. })] if busy => assert_eq!(text, "new"),
                [Action::Send(Command::PromptSubmit { text, id })] if !busy => {
                    assert_eq!(text, "new");
                    assert_ne!(id, "t1");
                }
                _ => panic!("unexpected actions {actions:?}"),
            }
        }
    }

    #[test]
    fn a_restarted_sidecar_is_never_asked_for_the_old_sidecars_records() {
        let mut state = ready();
        tool_call(&mut state, "a", "e3");
        state.on_key(key(KeyCode::Tab));
        state.on_key(key(KeyCode::Char('[')));
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.fail("exited".into(), Some(1), Vec::new());
        state.restarted();
        assert_eq!(state.overlay, None, "the old sidecar will never answer");
        assert_eq!(state.focus, Focus::Transcript);
        state.on_key(key(KeyCode::Char('[')));
        let before = state.transcript.len();
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            None,
            "nothing is sent before the new sidecar says hello"
        );
        assert_eq!(
            (state.overlay.is_none(), state.transcript.len()),
            (true, before)
        );
        state.apply(ev(r#"{"v":1,"type":"hello","protocol":1,"pid":2}"#));
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert_eq!(
            state.transcript.last(),
            Some(&Entry::Info(
                "This tool call has no recorded details.".into()
            ))
        );
        tool_call(&mut state, "b", "e1");
        state.on_key(key(KeyCode::Char(']')));
        assert!(matches!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::ToolDetail { evidence, .. })) if evidence == "e1"
        ));
    }

    #[test]
    fn a_late_error_for_a_closed_panel_stays_out_of_the_transcript() {
        let mut state = ready();
        tool_call(&mut state, "a", "e1");
        state.on_key(key(KeyCode::Tab));
        state.on_key(key(KeyCode::Char('[')));
        assert!(state.on_key(key(KeyCode::Enter)).is_some());
        state.on_key(key(KeyCode::Esc));
        let before = state.transcript.len();
        state.apply(ev(r#"{"v":1,"type":"error","id":"d1","code":"NOT_FOUND","message":"No record of tool call e1."}"#));
        assert_eq!(state.transcript.len(), before);
        state.apply(ev(
            r#"{"v":1,"type":"error","id":"d9","code":"NOT_FOUND","message":"never asked"}"#,
        ));
        assert_eq!(state.transcript.len(), before + 1);
    }

    #[test]
    fn panel_keys_ignore_ctrl_and_alt_and_typing_drops_the_selection() {
        let mut state = ready();
        tool_call(&mut state, "a", "e1");
        state.on_key(key(KeyCode::Tab));
        assert_eq!(state.on_key(ctrl('v')), None);
        assert_eq!(
            state.on_key(with(KeyCode::Char('['), KeyModifiers::ALT)),
            None
        );
        assert_eq!((state.overlay.is_none(), state.selected), (true, None));
        state.on_key(key(KeyCode::Char('[')));
        assert_eq!(state.on_key(with(KeyCode::Enter, KeyModifiers::ALT)), None);
        assert_eq!(state.overlay, None);
        assert_eq!(state.focus, Focus::Composer);
        state.on_key(key(KeyCode::Tab));
        state.on_key(key(KeyCode::Char('[')));
        type_text(&mut state, "x");
        assert_eq!((state.focus, state.selected), (Focus::Composer, None));
    }

    #[test]
    fn the_frame_moves_the_window_to_the_selection_once() {
        let mut state = ready();
        state.follow = true;
        state.note_layout(LiveLayout {
            transcript_rows: 10,
            scroll_limit: 40,
            followed: Some(12),
            ..LiveLayout::default()
        });
        assert_eq!((state.scroll_back, state.follow), (12, false));
        state.note_layout(LiveLayout {
            transcript_rows: 10,
            scroll_limit: 40,
            ..LiveLayout::default()
        });
        assert_eq!(state.scroll_back, 12);
    }

    #[test]
    fn overlay_frames_do_not_replace_the_transcript_scroll_anchor() {
        let mut state = ready();
        state.scroll_back = 7;
        state.anchor = Some((2, 1, 0));
        state.overlay = Some(Overlay::Help { scroll: 0 });

        state.note_layout(LiveLayout {
            transcript_rows: 20,
            scroll_limit: 0,
            top: None,
            ..LiveLayout::default()
        });

        assert_eq!(state.scroll_back, 7);
        assert_eq!(state.anchor, Some((2, 1, 0)));
    }

    const CATALOG: &str = r#"{"v":1,"type":"models.catalog","id":"ID","providers":[{"id":"appliance","label":"Appliance (10.0.8.5:8443)","disclosure":"local","connected":true,"methods":[],"status":"ok"},{"id":"chatgpt","label":"ChatGPT plan","disclosure":"cloud","connected":true,"source":"Codex CLI","external":true,"methods":[{"id":"chatgpt-oauth","label":"Sign in with ChatGPT (unofficial)","kind":"browser","unofficial":true}],"status":"ok"},{"id":"anthropic","label":"Anthropic","disclosure":"cloud","connected":false,"methods":[{"id":"api-key","label":"API key","kind":"key"}],"status":"disconnected"}],"models":[{"provider":"appliance","id":"engineering/b0"},{"provider":"chatgpt","id":"gpt-5-codex"}],"current":{"provider":"appliance","model":"engineering/b0"},"recent":[]}"#;

    fn catalog(id: &str) -> Event {
        ev(&CATALOG.replace("\"ID\"", &format!("\"{id}\"")))
    }

    #[test]
    fn model_slash_opens_the_picker_and_selecting_switches_through_the_sidecar() {
        let mut state = ready();
        type_text(&mut state, "/model");
        let Some(Action::Send(Command::ModelsList { id })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!("expected models.list");
        };
        assert!(matches!(state.overlay, Some(Overlay::Models(_))));
        assert!(!state.session.busy, "the picker does not lock the composer");
        state.apply(catalog(&id));
        type_text(&mut state, "codex");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::ModelSelect {
                id: "x2".into(),
                provider: "chatgpt".into(),
                model: "gpt-5-codex".into()
            }))
        );
        assert!(state.overlay.is_none());
        state.apply(ev(r#"{"v":1,"type":"model.result","id":"x2","success":true,"message":"Model: gpt-5-codex via ChatGPT plan"}"#));
        assert!(matches!(
            state.transcript.last(),
            Some(Entry::Output { success: true, .. })
        ));
    }

    #[test]
    fn ctrl_p_connects_a_provider_with_a_key_then_shows_its_models() {
        let mut state = ready();
        type_text(&mut state, "/model");
        let Some(Action::Send(Command::ModelsList { id })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        state.apply(catalog(&id));
        assert_eq!(state.on_key(ctrl('p')), None);
        assert!(matches!(state.overlay, Some(Overlay::Connect(_))));
        state.on_key(key(KeyCode::Down)); // appliance -> chatgpt
        state.on_key(key(KeyCode::Down)); // chatgpt -> anthropic
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            None,
            "a single key method opens the key field"
        );
        state.on_paste("sk-ant-SECRET-1\n");
        let Some(Action::Send(Command::ProviderConnect {
            id: request,
            provider,
            method,
            key: Some(secret),
            ..
        })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!("expected provider.connect");
        };
        assert_eq!(
            (provider.as_str(), method.as_str(), secret.0.as_str()),
            ("anthropic", "api-key", "sk-ant-SECRET-1")
        );
        assert!(
            !format!(
                "{:?}",
                Command::ProviderConnect {
                    id: request.clone(),
                    provider: "a".into(),
                    method: "m".into(),
                    key: Some(secret),
                    endpoint: None
                }
            )
            .contains("SECRET")
        );
        state.apply(ev(&format!(r#"{{"v":1,"type":"provider.result","id":"{request}","provider":"anthropic","success":true,"message":"Anthropic connected (3 models available)."}}"#)));
        let outbox = state.take_outbox();
        assert!(
            matches!(
                outbox.as_slice(),
                [Action::Send(Command::ModelsList { .. })]
            ),
            "reopens the picker for the provider"
        );
        assert!(
            matches!(&state.overlay, Some(Overlay::Models(p)) if p.only.as_deref() == Some("anthropic"))
        );
    }

    #[test]
    fn closing_the_picker_while_models_are_still_being_listed_cancels_the_fetch() {
        // D-11: the listing is bounded and cancellable; Esc on "Listing models" stops the sidecar's request.
        let mut state = ready();
        type_text(&mut state, "/model");
        let Some(Action::Send(Command::ModelsList { id })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        assert_eq!(
            state.on_key(key(KeyCode::Esc)),
            Some(Action::Send(Command::ProviderCancel { id }))
        );
        assert!(!matches!(state.overlay, Some(Overlay::Models(_))));
        // Once the list has arrived there is nothing to cancel.
        type_text(&mut state, "/model");
        let Some(Action::Send(Command::ModelsList { id })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        state.apply(catalog(&id));
        assert_eq!(state.on_key(key(KeyCode::Esc)), None);
        // Ctrl+C closes a picker that is still listing the same way.
        type_text(&mut state, "/model");
        let Some(Action::Send(Command::ModelsList { id })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        assert_eq!(
            state.on_key(ctrl('c')),
            Some(Action::Send(Command::ProviderCancel { id }))
        );
    }

    #[test]
    fn a_sign_in_shows_where_to_go_and_esc_cancels_it() {
        let mut state = ready();
        type_text(&mut state, "/connect");
        let Some(Action::Send(Command::ModelsList { id })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        state.apply(catalog(&id));
        assert!(
            matches!(state.overlay, Some(Overlay::Connect(_))),
            "/connect opens the connect panel once providers are known"
        );
        state.on_key(key(KeyCode::Down)); // local endpoint -> ChatGPT
        let Some(Action::Send(Command::ProviderConnect {
            id: request,
            key: None,
            ..
        })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!("chatgpt's only method is a sign-in");
        };
        state.apply(ev(&format!(r#"{{"v":1,"type":"provider.auth","id":"{request}","provider":"chatgpt","url":"https://auth.example/x","instructions":"Sign in"}}"#)));
        assert!(
            matches!(&state.overlay, Some(Overlay::Connect(c)) if matches!(&c.step, crate::models::Step::Waiting { auth: Some(_), .. }))
        );
        assert_eq!(
            state.on_key(key(KeyCode::Esc)),
            Some(Action::Send(Command::ProviderCancel { id: request }))
        );
    }

    #[test]
    fn connect_panel_configures_local_endpoint_then_opens_its_model_picker() {
        let mut state = ready();
        type_text(&mut state, "/connect");
        let Some(Action::Send(Command::ModelsList { id })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        state.apply(catalog(&id));
        assert!(matches!(state.overlay, Some(Overlay::Connect(_))));
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            None,
            "appliance opens local endpoint setup"
        );
        state.on_paste("http://127.0.0.1:1234/v1");
        state.on_key(key(KeyCode::Enter));
        state.on_paste("local-secret");
        assert!(!format!("{:?}", state.overlay).contains("local-secret"));
        let Some(Action::Send(Command::ProviderConnect {
            id: request,
            provider,
            method,
            key: Some(secret),
            endpoint: Some(endpoint),
        })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!("expected local provider.connect with endpoint and protected key");
        };
        assert_eq!(
            (
                provider.as_str(),
                method.as_str(),
                endpoint.as_str(),
                secret.0.as_str()
            ),
            (
                "appliance",
                "local-endpoint",
                "http://127.0.0.1:1234/v1",
                "local-secret"
            )
        );
        assert!(
            !format!(
                "{:?}",
                Command::ProviderConnect {
                    id: request.clone(),
                    provider,
                    method,
                    key: Some(secret),
                    endpoint: Some(endpoint)
                }
            )
            .contains("local-secret")
        );
        state.apply(ev(&format!(r#"{{"v":1,"type":"provider.result","id":"{request}","provider":"appliance","success":true,"message":"Local endpoint ready (127.0.0.1; 2 models found). Choose a model to finish setup."}}"#)));
        assert!(
            matches!(&state.overlay, Some(Overlay::Models(p)) if p.only.as_deref() == Some("appliance"))
        );
        assert!(matches!(
            state.take_outbox().as_slice(),
            [Action::Send(Command::ModelsList { .. })]
        ));
    }

    #[test]
    fn escaping_pending_local_endpoint_discovery_sends_matching_cancel_and_ignores_late_success() {
        let mut state = ready();
        type_text(&mut state, "/connect");
        let Some(Action::Send(Command::ModelsList { id })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        state.apply(catalog(&id));
        state.on_key(key(KeyCode::Enter));
        state.on_paste("http://127.0.0.1:1234/v1");
        state.on_key(key(KeyCode::Enter));
        state.on_paste("pending-secret");
        let Some(Action::Send(Command::ProviderConnect { id: request, .. })) =
            state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };

        assert_eq!(
            state.on_key(key(KeyCode::Esc)),
            Some(Action::Send(Command::ProviderCancel {
                id: request.clone()
            }))
        );
        state.apply(ev(&format!(r#"{{"v":1,"type":"provider.result","id":"{request}","provider":"appliance","success":true,"message":"late success"}}"#)));
        assert!(
            matches!(state.overlay, Some(Overlay::Connect(_))),
            "late success must not open the model picker after Escape"
        );
        assert!(!matches!(state.overlay, Some(Overlay::Models(_))));
    }

    #[test]
    fn closing_local_endpoint_model_picker_cancels_uncommitted_setup() {
        let mut state = ready();
        type_text(&mut state, "/connect");
        let Some(Action::Send(Command::ModelsList { id })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        state.apply(catalog(&id));
        state.on_key(key(KeyCode::Enter)); // local appliance option
        state.on_paste("http://127.0.0.1:1234/v1");
        state.on_key(key(KeyCode::Enter));
        state.on_paste("pending-secret");
        let Some(Action::Send(Command::ProviderConnect { id: request, .. })) =
            state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        state.apply(ev(&format!(r#"{{"v":1,"type":"provider.result","id":"{request}","provider":"appliance","success":true,"message":"verified"}}"#)));
        let outbox = state.take_outbox();
        let [
            Action::Send(Command::ModelsList {
                id: catalog_request,
            }),
        ] = outbox.as_slice()
        else {
            panic!("expected model discovery after verification")
        };
        let catalog_request = catalog_request.clone();
        state.apply(catalog(&catalog_request));
        assert!(
            matches!(&state.overlay, Some(Overlay::Models(picker)) if picker.local_endpoint_setup_id.as_deref() == Some(request.as_str()))
        );
        assert_eq!(
            state.on_key(key(KeyCode::Esc)),
            Some(Action::Send(Command::ProviderLocalCancel { id: request }))
        );
    }

    #[test]
    fn connecting_from_local_picker_cancels_its_setup() {
        let mut state = ready();
        type_text(&mut state, "/connect");
        let Some(Action::Send(Command::ModelsList { id })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        state.apply(catalog(&id));
        state.on_key(key(KeyCode::Enter)); // local appliance option
        state.on_paste("http://127.0.0.1:1234/v1");
        state.on_key(key(KeyCode::Enter));
        state.on_paste("pending-secret");
        let Some(Action::Send(Command::ProviderConnect { id: request, .. })) =
            state.on_key(key(KeyCode::Enter))
        else {
            panic!()
        };
        state.apply(ev(&format!(r#"{{"v":1,"type":"provider.result","id":"{request}","provider":"appliance","success":true,"message":"verified"}}"#)));
        let outbox = state.take_outbox();
        let [
            Action::Send(Command::ModelsList {
                id: catalog_request,
            }),
        ] = outbox.as_slice()
        else {
            panic!("expected model discovery after verification")
        };
        let catalog_request = catalog_request.clone();
        state.apply(catalog(&catalog_request));
        assert!(
            matches!(&state.overlay, Some(Overlay::Models(picker)) if picker.local_endpoint_setup_id.as_deref() == Some(request.as_str()))
        );
        state.on_key(KeyEvent::new(KeyCode::Char('p'), KeyModifiers::CONTROL));
        assert_eq!(
            state.take_outbox(),
            vec![Action::Send(Command::ProviderLocalCancel { id: request })]
        );
        assert!(matches!(state.overlay, Some(Overlay::Connect(_))));
    }

    #[test]
    fn selecting_from_local_picker_uses_the_setup_request() {
        let mut state = ready();
        let Some(Action::Send(Command::ModelsList { id })) =
            state.open_models(false, Some("appliance".into()))
        else {
            panic!("expected models.list")
        };
        state.apply(catalog(&id));
        let Some(Overlay::Models(picker)) = &mut state.overlay else {
            panic!()
        };
        picker.local_endpoint_setup_id = Some("local-setup-identity".into());
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::ModelSelect {
                id: "local-setup-identity".into(),
                provider: "appliance".into(),
                model: "engineering/b0".into(),
            }))
        );
    }

    /// WP-1317 D-01: approval keys answer a visible, focused choice at once; one short guard against keys already in
    /// flight from the composer when the panel appears.
    mod approval_keys {
        use super::*;

        fn at(t0: Instant, ms: u64) -> Instant {
            t0 + Duration::from_millis(ms)
        }

        fn approve(id: &str, always: bool) -> Option<Action> {
            Some(Action::Send(Command::Approve {
                id: id.into(),
                always,
            }))
        }

        fn deny(id: &str) -> Option<Action> {
            Some(Action::Send(Command::Deny { id: id.into() }))
        }

        /// The prompt "make x" is typed from 0 ms and sent with Enter at 600 ms; the request arrives and its panel is
        /// first drawn at `shown` ms.
        fn panel(shown: u64) -> (LiveState, Instant) {
            let t0 = Instant::now();
            let mut state = ready();
            for (i, c) in "make x".chars().enumerate() {
                assert_eq!(
                    state.on_key_at(key(KeyCode::Char(c)), at(t0, i as u64 * 100)),
                    None
                );
            }
            assert!(state.on_key_at(key(KeyCode::Enter), at(t0, 600)).is_some());
            state.apply(ev(APPROVAL));
            state.note_approval_shown_and_read(at(t0, shown));
            (state, t0)
        }

        /// The frame as drawn now (the panel was already marked shown, so drawing does not re-time it).
        fn screen(state: &mut LiveState) -> String {
            let mut terminal =
                ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
            let mut layout = LiveLayout::default();
            terminal
                .draw(|frame| layout = crate::live_view::render_live(frame, state))
                .unwrap();
            state.note_layout(layout);
            terminal.backend().to_string()
        }

        #[test]
        fn y_answers_at_once_when_idle_and_a_fast_model_waits_out_the_held_enter() {
            // A fast model: the panel appears 400 ms after the prompt was sent. The Enter may still be held, so a `y`
            // within a second of it is ignored; one after that answers.
            let (mut state, t0) = panel(1000);
            assert_eq!(state.on_key_at(key(KeyCode::Char('y')), at(t0, 1300)), None);
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 2700)),
                approve("approval-1", false)
            );
            assert_eq!(state.overlay, None);
            // A slow model: `y` 100 ms after the panel appears answers it too (nothing was in flight).
            let (mut state, t0) = panel(5000);
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 5100)),
                approve("approval-1", false)
            );
        }

        #[test]
        fn burst_keys_apply_in_order_and_never_answer() {
            let t = |c| key(KeyCode::Char(c));
            // x, Backspace, z in one batch leaves `z` in the draft.
            let (mut state, t0) = panel(5000);
            assert_eq!(
                state.on_key_burst_at(vec![t('x'), key(KeyCode::Backspace), t('z')], at(t0, 6000)),
                None
            );
            assert_eq!(state.composer.text(), "z");
            assert!(state.approval_id().is_some());
            // A `y` inside a batch does not approve (it is text); neither do n, a or Enter.
            for decision in [t('y'), t('n'), t('a'), key(KeyCode::Enter)] {
                let (mut state, t0) = panel(5000);
                assert_eq!(
                    state.on_key_burst_at(vec![t('q'), decision], at(t0, 6000)),
                    None
                );
                assert!(
                    state.approval_id().is_some(),
                    "{decision:?} in a batch must not answer"
                );
            }
            let (mut state, t0) = panel(5000);
            assert_eq!(
                state.on_key_burst_at(vec![t('y'), t('e'), t('s')], at(t0, 6000)),
                None
            );
            assert_eq!(state.composer.text(), "yes", "a leading y is text too");
            // Arrows still navigate inside a batch; a lone y after the guard has expired approves.
            assert_eq!(
                state.on_key_burst_at(vec![key(KeyCode::Left), key(KeyCode::Right)], at(t0, 6050)),
                None
            );
            assert_eq!(
                state.on_key_at(t('y'), at(t0, 6100)),
                None,
                "still inside the guard"
            );
            assert_eq!(
                state.on_key_at(t('y'), at(t0, 8000)),
                approve("approval-1", false)
            );
            // Navigation in a batch with a decision key: the key is inert and the focus moved.
            let (mut state, t0) = panel(5000);
            assert_eq!(
                state.on_key_burst_at(vec![key(KeyCode::Left), t('y')], at(t0, 6000)),
                None
            );
            assert!(state.approval_id().is_some());
            // A single key is not a burst.
            let (mut state, t0) = panel(5000);
            assert_eq!(
                state.on_key_burst_at(vec![t('y')], at(t0, 6000)),
                approve("approval-1", false)
            );
            // Esc inside a batch still denies.
            let (mut state, t0) = panel(5000);
            assert_eq!(
                state.on_key_burst_at(vec![t('x'), key(KeyCode::Esc)], at(t0, 6000)),
                deny("approval-1")
            );
        }

        #[test]
        fn n_denies_at_once() {
            let (mut state, t0) = panel(1000);
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('n')), at(t0, 2700)),
                deny("approval-1")
            );
            assert!(matches!(
                state.transcript.last(),
                Some(Entry::Decision {
                    verdict: Verdict::Denied,
                    ..
                })
            ));
        }

        #[test]
        fn enter_takes_the_focused_option_which_is_shown_focused() {
            let (mut state, t0) = panel(5000);
            assert!(
                screen(&mut state).contains("▸y Approve"),
                "Approve is focused when the panel opens"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 5100)),
                approve("approval-1", false)
            );
        }

        #[test]
        fn arrows_and_tab_reach_every_drawn_option() {
            let (mut state, t0) = panel(5000);
            assert_eq!(state.on_key_at(key(KeyCode::Right), at(t0, 5100)), None);
            assert!(
                screen(&mut state).contains("▸a Approve all later actions"),
                "→ reaches the middle option"
            );
            assert_eq!(state.on_key_at(key(KeyCode::Right), at(t0, 5200)), None);
            assert!(
                screen(&mut state).contains("▸n Deny"),
                "→ again reaches Deny"
            );
            assert_eq!(state.on_key_at(key(KeyCode::Left), at(t0, 5300)), None);
            assert_eq!(state.on_key_at(key(KeyCode::Left), at(t0, 5400)), None);
            assert!(
                screen(&mut state).contains("▸y Approve"),
                "← ← back to Approve"
            );
            // Tab and Shift+Tab cycle through all three.
            for (code, focused) in [
                (KeyCode::Tab, "▸a Approve all later actions"),
                (KeyCode::Tab, "▸n Deny"),
                (KeyCode::Tab, "▸y Approve"),
                (KeyCode::BackTab, "▸n Deny"),
            ] {
                assert_eq!(state.on_key_at(key(code), at(t0, 5500)), None);
                assert!(
                    screen(&mut state).contains(focused),
                    "{code:?} focuses {focused}"
                );
            }
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 5600)),
                deny("approval-1")
            );
            // "Approve all later actions" from the keyboard: → then Enter asks to confirm, Enter again confirms.
            let (mut state, t0) = panel(5000);
            assert_eq!(state.on_key_at(key(KeyCode::Right), at(t0, 5100)), None);
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 5200)),
                None,
                "the first Enter asks to confirm"
            );
            assert!(
                screen(&mut state).contains("every later action"),
                "the confirmation says what it approves"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 6300)),
                approve("approval-1", true)
            );
            // `a` asks the same confirmation; `a` again confirms.
            let (mut state, t0) = panel(5000);
            assert_eq!(state.on_key_at(key(KeyCode::Char('a')), at(t0, 5100)), None);
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('a')), at(t0, 6200)),
                approve("approval-1", true)
            );
        }

        #[test]
        fn a_key_in_flight_when_the_panel_opens_is_ignored_and_the_panel_says_so() {
            // The panel appears 100 ms after the Enter that sent the prompt; a second Enter and a `y` follow at once.
            let (mut state, t0) = panel(700);
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 720)),
                None,
                "the stray Enter does not approve"
            );
            assert_eq!(state.on_key_at(key(KeyCode::Char('y')), at(t0, 760)), None);
            let shown = screen(&mut state);
            assert!(
                shown.contains("ignored") && shown.contains("panel just opened"),
                "{shown}"
            );
            assert!(
                shown.contains("▸y Approve"),
                "the focus is not reset: {shown}"
            );
            assert_eq!(
                state.composer, "y",
                "the ignored `y` is kept as typing in the draft; the Enter is not"
            );
            // A moment later the same key answers.
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 2000)),
                approve("approval-1", false)
            );
        }

        #[test]
        fn back_to_back_approvals_wait_out_the_previous_answers_repeat_window() {
            let t0 = Instant::now();
            let mut state = ready();
            state.apply(ev(APPROVAL));
            state.apply(ev(&APPROVAL.replace("approval-1", "approval-2")));
            state.note_approval_shown_and_read(at(t0, 0));
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 3000)),
                approve("approval-1", false)
            );
            // The next request opens on the next frame. The `y` that answered the first may still be held, so a `y`
            // 400 ms later (inside the repeat window) is ignored; one after the key has been quiet answers.
            state.note_approval_shown_and_read(at(t0, 3016));
            assert_eq!(state.on_key_at(key(KeyCode::Char('y')), at(t0, 3416)), None);
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 4500)),
                approve("approval-2", false)
            );
        }

        #[test]
        fn text_typed_before_the_panel_does_not_disable_letters_and_typing_goes_to_the_draft() {
            let t0 = Instant::now();
            let mut state = ready();
            type_text(&mut state, "make x");
            assert!(state.on_key_at(key(KeyCode::Enter), at(t0, 0)).is_some());
            // Steering being typed while the agent works, right up to the moment the panel appears.
            for (i, c) in "use te".chars().enumerate() {
                assert_eq!(
                    state.on_key_at(key(KeyCode::Char(c)), at(t0, 1000 + i as u64 * 100)),
                    None
                );
            }
            state.apply(ev(APPROVAL));
            state.note_approval_shown_and_read(at(t0, 1600));
            // Text that is not an approval key keeps going to the draft while the panel is open.
            assert_eq!(state.on_key_at(key(KeyCode::Char('s')), at(t0, 2000)), None);
            assert_eq!(state.on_key_at(key(KeyCode::Char('t')), at(t0, 2100)), None);
            assert_eq!(state.composer, "use test");
            assert!(matches!(state.overlay, Some(Overlay::Approval(_))));
            // And the letters still answer the panel.
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 2500)),
                approve("approval-1", false)
            );
            assert_eq!(
                state.composer, "use test",
                "the draft is kept for after the decision"
            );
        }

        #[test]
        fn answer_letters_and_enter_inside_a_run_of_typing_are_text_not_answers() {
            // "try it" + Enter at ~120 ms per key while the panel is open: the `y`, and the Enter, do not answer.
            let (mut state, t0) = panel(1000);
            let mut now = 5000;
            for c in "try it".chars() {
                assert_eq!(
                    state.on_key_at(key(KeyCode::Char(c)), at(t0, now)),
                    None,
                    "{c:?}"
                );
                now += 120;
            }
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, now)),
                None,
                "the Enter ending the sentence does not approve"
            );
            assert_eq!(
                state.composer, "try it",
                "every letter, the `y` included, is in the draft"
            );
            assert!(
                matches!(&state.overlay, Some(Overlay::Approval(a)) if a.notice.is_some_and(|n| n.contains("you were typing")))
            );
            assert!(
                state
                    .transcript
                    .iter()
                    .all(|e| !matches!(e, Entry::Decision { .. }))
            );
            // The same with `n` and `a` inside words, and `a` does not even ask for the confirmation.
            for c in "an".chars() {
                now += 120;
                assert_eq!(state.on_key_at(key(KeyCode::Char(c)), at(t0, now)), None);
            }
            assert_eq!(state.composer, "try itan");
            assert!(matches!(&state.overlay, Some(Overlay::Approval(a)) if !a.confirming));
            // After a pause the same key answers.
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('n')), at(t0, now + 1000)),
                deny("approval-1")
            );
        }

        #[test]
        fn typing_a_word_across_the_panels_opening_never_answers_on_a_letter_of_it() {
            // "any" at 120 ms per key, the panel drawn after the first key: `a`, `n` and the `y` are all text.
            let t0 = Instant::now();
            let mut state = ready();
            type_text(&mut state, "go");
            assert!(state.on_key_at(key(KeyCode::Enter), at(t0, 0)).is_some());
            assert_eq!(state.on_key_at(key(KeyCode::Char('x')), at(t0, 900)), None);
            state.apply(ev(APPROVAL));
            state.note_approval_shown_and_read(at(t0, 950));
            for (i, c) in "any".chars().enumerate() {
                assert_eq!(
                    state.on_key_at(key(KeyCode::Char(c)), at(t0, 1000 + i as u64 * 120)),
                    None,
                    "{c:?}"
                );
            }
            assert_eq!(state.composer, "xany", "every letter is text");
            assert!(matches!(state.overlay, Some(Overlay::Approval(_))));
            assert!(
                state
                    .transcript
                    .iter()
                    .all(|e| !matches!(e, Entry::Decision { .. }))
            );
        }

        #[test]
        fn a_double_tapped_a_does_not_confirm_approve_all_and_a_deliberate_second_press_does() {
            let (mut state, t0) = panel(5000);
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('a')), at(t0, 5000)),
                None,
                "`a` asks"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('a')), at(t0, 5030)),
                None,
                "a double tap does not confirm"
            );
            assert!(
                matches!(&state.overlay, Some(Overlay::Approval(a)) if a.confirming && a.notice.is_some_and(|n| n.contains("confirm question just opened")))
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('a')), at(t0, 6130)),
                approve("approval-1", true),
                "1.1 s after the last press it confirms"
            );
        }

        #[test]
        fn a_held_enter_on_all_later_never_confirms_and_stays_inert_until_released() {
            let (mut state, t0) = panel(5000);
            assert_eq!(state.on_key_at(key(KeyCode::Right), at(t0, 5000)), None);
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 5100)),
                None,
                "asks"
            );
            // Auto-repeat arrives as presses every 30 ms for a second.
            for i in 1..=33u64 {
                assert_eq!(
                    state.on_key_at(key(KeyCode::Enter), at(t0, 5100 + i * 30)),
                    None,
                    "repeat {i}"
                );
            }
            assert!(
                state
                    .transcript
                    .iter()
                    .all(|e| !matches!(e, Entry::Decision { .. }))
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 5100 + 33 * 30 + 1100)),
                approve("approval-1", true),
                "a fresh press after a pause confirms"
            );
        }

        #[test]
        fn esc_denies_at_any_time_including_inside_the_confirm_delay() {
            let (mut state, t0) = panel(5000);
            assert_eq!(state.on_key_at(key(KeyCode::Char('a')), at(t0, 5000)), None);
            assert_eq!(
                state.on_key_at(key(KeyCode::Esc), at(t0, 5010)),
                deny("approval-1")
            );
        }

        #[test]
        fn a_held_enter_that_sent_the_prompt_stays_inert_after_the_guard_expires() {
            let t0 = Instant::now();
            let mut state = ready();
            type_text(&mut state, "go");
            assert!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 0)).is_some(),
                "Enter sends the prompt"
            );
            state.apply(ev(APPROVAL));
            state.note_approval_shown_and_read(at(t0, 100));
            // The key is still held: repeats every 30 ms from 130 ms to 700 ms, well past the 250 ms minimum guard.
            for i in 0..20u64 {
                assert_eq!(
                    state.on_key_at(key(KeyCode::Enter), at(t0, 130 + i * 30)),
                    None,
                    "repeat {i}"
                );
            }
            assert!(
                state
                    .transcript
                    .iter()
                    .all(|e| !matches!(e, Entry::Decision { .. })),
                "nothing was approved"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 130 + 19 * 30 + 1000)),
                approve("approval-1", false),
                "a fresh press answers"
            );
        }

        #[test]
        fn a_held_enter_whose_first_repeat_comes_after_the_slow_initial_delay_does_not_approve() {
            let t0 = Instant::now();
            let mut state = ready();
            type_text(&mut state, "go");
            assert!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 0)).is_some(),
                "Enter sends the prompt and stays held"
            );
            state.apply(ev(APPROVAL));
            state.note_approval_shown_and_read(at(t0, 100));
            // The first auto-repeat of a held key arrives after the typical 500 ms initial delay.
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 500)),
                None,
                "the repeat does not approve"
            );
            assert_eq!(state.on_key_at(key(KeyCode::Enter), at(t0, 530)), None);
            // A fresh press once the key has been quiet answers.
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 1700)),
                approve("approval-1", false)
            );
        }

        #[test]
        fn a_held_enter_repeating_at_the_x11_default_delay_does_not_approve() {
            let t0 = Instant::now();
            let mut state = ready();
            type_text(&mut state, "go");
            assert!(state.on_key_at(key(KeyCode::Enter), at(t0, 0)).is_some());
            state.apply(ev(APPROVAL));
            state.note_approval_shown_and_read(at(t0, 100));
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 620)),
                None,
                "repeat after 620 ms"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 660)),
                None,
                "repeat after 660 ms (X11 default)"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 1800)),
                approve("approval-1", false),
                "a fresh press after the key was quiet"
            );
        }

        #[test]
        fn a_tab_or_a_paste_just_before_the_panel_counts_as_a_prior_key() {
            for paste in [false, true] {
                let t0 = Instant::now();
                let mut state = ready();
                type_text(&mut state, "go");
                assert!(state.on_key_at(key(KeyCode::Enter), at(t0, 0)).is_some());
                // Idle for a long while, then a Tab or a paste, then the panel and an Enter 50 ms after it.
                if paste {
                    state.on_paste_at("x", at(t0, 50_000));
                } else {
                    state.on_key_at(key(KeyCode::Tab), at(t0, 50_000));
                }
                state.apply(ev(APPROVAL));
                state.note_approval_shown_and_read(at(t0, 50_100));
                assert_eq!(
                    state.on_key_at(key(KeyCode::Enter), at(t0, 50_150)),
                    None,
                    "paste={paste}: Enter 50 ms after the panel"
                );
                assert_eq!(
                    state.on_key_at(key(KeyCode::Enter), at(t0, 52_000)),
                    approve("approval-1", false),
                    "paste={paste}: a later press answers"
                );
            }
        }

        #[test]
        fn a_held_a_asks_and_its_first_repeat_does_not_confirm_approve_all() {
            let (mut state, t0) = panel(5000);
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('a')), at(t0, 5000)),
                None,
                "asks"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('a')), at(t0, 5660)),
                None,
                "first repeat at the X11 default delay"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('a')), at(t0, 5700)),
                None,
                "repeats"
            );
            assert!(
                state
                    .transcript
                    .iter()
                    .all(|e| !matches!(e, Entry::Decision { .. }))
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('a')), at(t0, 5700 + 1100)),
                approve("approval-1", true),
                "a fresh press 1.1 s after the last key confirms"
            );
        }

        #[test]
        fn input_discarded_as_the_panel_opens_arms_the_guards() {
            let t0 = Instant::now();
            let mut state = ready();
            type_text(&mut state, "go");
            assert!(state.on_key_at(key(KeyCode::Enter), at(t0, 0)).is_some());
            // Idle for 5 s; the `m` of "my" arrives as the approval opens and is discarded; the panel is drawn.
            state.apply(ev(APPROVAL));
            state.note_approval_input_ignored_at(at(t0, 5000));
            state.note_approval_shown_and_read(at(t0, 5010));
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 5130)),
                None,
                "the `y` of \"my\" 120 ms later is text"
            );
            assert!(
                state
                    .transcript
                    .iter()
                    .all(|e| !matches!(e, Entry::Decision { .. }))
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 7000)),
                approve("approval-1", false),
                "a later deliberate `y` answers"
            );
        }

        #[test]
        fn a_paste_starts_the_typing_run_at_its_own_time() {
            let (mut state, t0) = panel(5000);
            state.on_paste_at("x", at(t0, 20_000));
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 20_100)),
                None,
                "100 ms after the paste"
            );
            assert!(
                matches!(&state.overlay, Some(Overlay::Approval(a)) if a.last_text == Some(at(t0, 20_100)))
            );
            let (mut state, t0) = panel(5000);
            state.on_paste_at("x", at(t0, 20_000));
            assert!(
                matches!(&state.overlay, Some(Overlay::Approval(a)) if a.last_text == Some(at(t0, 20_000))),
                "stamped with the injected time"
            );
        }

        #[test]
        fn an_ignored_tap_does_not_shorten_the_wait_a_held_keys_first_repeat_must_still_meet() {
            let t0 = Instant::now();
            let mut state = ready();
            type_text(&mut state, "go");
            assert!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 0)).is_some(),
                "Enter sends the prompt and stays held"
            );
            state.apply(ev(APPROVAL));
            state.note_approval_shown_and_read(at(t0, 100));
            assert_eq!(state.on_key_at(key(KeyCode::Tab), at(t0, 300)), None);
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('n')), at(t0, 320)),
                None,
                "a tap inside the wait is ignored"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 660)),
                None,
                "the held key's first repeat is still inside the wait"
            );
        }

        /// Enter submits the prompt at 0, the panel is drawn at 100.
        fn after_a_submit() -> (LiveState, Instant) {
            let t0 = Instant::now();
            let mut state = ready();
            type_text(&mut state, "go");
            assert!(state.on_key_at(key(KeyCode::Enter), at(t0, 0)).is_some());
            state.apply(ev(APPROVAL));
            state.note_approval_shown_and_read(at(t0, 100));
            (state, t0)
        }

        #[test]
        fn an_enter_pressed_and_held_inside_the_wait_stays_inert_through_its_first_repeats() {
            let (mut state, t0) = after_a_submit();
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 900)),
                None,
                "ignored: inside the 1 s wait"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 1560)),
                None,
                "first repeat at 660 ms"
            );
            assert_eq!(state.on_key_at(key(KeyCode::Enter), at(t0, 1590)), None);
            assert!(
                state
                    .transcript
                    .iter()
                    .all(|e| !matches!(e, Entry::Decision { .. }))
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 1590 + 1000)),
                approve("approval-1", false),
                "a fresh press 1 s after the last ignored key"
            );
        }

        #[test]
        fn a_y_pressed_and_held_inside_the_wait_stays_inert_through_its_first_repeats() {
            let (mut state, t0) = after_a_submit();
            assert_eq!(state.on_key_at(key(KeyCode::Char('y')), at(t0, 900)), None);
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 1560)),
                None,
                "first repeat at 660 ms"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 2200)),
                None,
                "and the next one"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 2200 + 1000)),
                approve("approval-1", false)
            );
        }

        #[test]
        fn an_a_held_inside_the_wait_never_reaches_a_confirmed_approve_all() {
            let (mut state, t0) = after_a_submit();
            let mut approved = false;
            // `a` held from 900 ms: auto-repeat after 660 ms, then every 30 ms for 3 s.
            let mut times = vec![900, 900 + 660];
            while *times.last().unwrap() < 900 + 3000 {
                let next = times.last().unwrap() + 30;
                times.push(next);
            }
            for t in times {
                approved |= state
                    .on_key_at(key(KeyCode::Char('a')), at(t0, t))
                    .is_some();
            }
            assert!(!approved, "a held `a` approved all later actions");
        }

        /// Whatever arrives in bulk while the panel is open (a paste, or a queued burst of keys) can end in a key that
        /// is still held: its auto-repeat must stay inert for the full repeat window, however late the burst comes.
        #[test]
        fn a_burst_or_paste_with_a_decision_key_held_at_its_end_is_never_answered_by_the_repeat() {
            for text in ["xy", "y", "xxxxn", "ya", "x\n"] {
                for burst_at in [5000u64, 5400, 6500, 9000] {
                    for code in [
                        KeyCode::Char('y'),
                        KeyCode::Char('a'),
                        KeyCode::Char('n'),
                        KeyCode::Enter,
                    ] {
                        let (mut state, t0) = panel(5000);
                        state.on_paste_at(text, at(t0, burst_at));
                        // The last key of the burst is held: first repeat after 660 ms, then every 30 ms.
                        let mut answered = None;
                        let mut t = burst_at + 660;
                        while t < burst_at + 660 + 900 {
                            if state.on_key_at(key(code), at(t0, t)).is_some() {
                                answered = Some(t - burst_at);
                                break;
                            }
                            t += 30;
                        }
                        assert_eq!(
                            answered, None,
                            "{text:?} at {burst_at}: a repeat of {code:?} answered {answered:?} ms after the burst"
                        );
                    }
                }
            }
        }

        #[test]
        fn a_typing_run_ignores_a_held_enter_and_its_repeats_too() {
            let (mut state, t0) = panel(5000);
            assert_eq!(state.on_key_at(key(KeyCode::Char('x')), at(t0, 5000)), None);
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 5100)),
                None,
                "inside the typing run"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Enter), at(t0, 5100 + 660)),
                None,
                "first repeat of that Enter"
            );
        }

        #[test]
        fn no_held_key_starting_anywhere_in_the_wait_is_approved_by_a_repeat_inside_a_second_of_the_last_ignored_key()
         {
            for code in [KeyCode::Enter, KeyCode::Char('y'), KeyCode::Char('a')] {
                for delay in [500u64, 660, 800] {
                    for offset in (0..2000u64).step_by(50) {
                        let (mut state, t0) = after_a_submit();
                        let start = 100 + offset;
                        // The key is pressed, then repeats after `delay` ms, then every 30 ms for 1.5 s.
                        let mut times = vec![start];
                        let mut at_ms = start + delay;
                        while at_ms < start + delay + 1500 {
                            times.push(at_ms);
                            at_ms += 30;
                        }
                        let mut last_key = 0u64;
                        for t in times {
                            let action = state.on_key_at(key(code), at(t0, t));
                            if matches!(action, Some(Action::Send(Command::Approve { .. }))) {
                                // Only a press that follows a second of quiet may answer (a fresh press, not a repeat).
                                assert!(
                                    t - last_key >= 1000,
                                    "{code:?} held from {start} (repeat delay {delay}) approved at {t}, only {} ms after the previous key",
                                    t - last_key
                                );
                                break;
                            }
                            last_key = t;
                        }
                    }
                }
            }
        }

        /// A frame of the approval panel as the view reports it: 6 rows at 60 columns, two of them in the window.
        fn frame(top: usize) -> LiveLayout {
            LiveLayout {
                overlay_rows: 2,
                overlay_limit: 4,
                approval_drawn: true,
                approval_total: 6,
                approval_top: top,
                approval_seen_to: top + 2,
                approval_width: 60,
                ..LiveLayout::default()
            }
        }

        fn a_six_row_command() -> (LiveState, Instant) {
            let t0 = Instant::now();
            let mut state = ready();
            state.apply(ev(r#"{"v":1,"type":"approval.request","id":"a1","turn_id":"t1","tool":"run_command","subject":"x","preview":"","review":{"kind":"command","command":"a\nb\nc\nd\ne\nf"}}"#));
            state.note_approval_shown(at(t0, 0));
            (state, t0)
        }

        #[test]
        fn only_rows_that_were_drawn_count_and_a_jump_to_the_end_counts_none_of_the_rows_it_skipped()
         {
            let (mut state, t0) = a_six_row_command();
            state.note_layout(frame(0));
            assert_eq!(state.on_key_at(key(KeyCode::Char('y')), at(t0, 5000)), None);
            assert!(
                matches!(&state.overlay, Some(Overlay::Approval(a)) if a.notice.is_some_and(|n| n.contains("read every row")))
            );
            // End: the next frame draws rows 4..6, but rows 2..4 were never drawn.
            state.on_key_at(key(KeyCode::End), at(t0, 5100));
            state.note_layout(frame(4));
            assert!(
                matches!(&state.overlay, Some(Overlay::Approval(a)) if !a.read_all && a.seen_through == 2),
                "the skipped rows are unread"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 8000)),
                None,
                "a jump never approves rows it did not draw"
            );
        }

        #[test]
        fn scrolling_through_every_row_approves_and_clears_the_refusal() {
            let (mut state, t0) = a_six_row_command();
            state.note_layout(frame(0));
            assert_eq!(state.on_key_at(key(KeyCode::Char('y')), at(t0, 5000)), None);
            for top in 1..4 {
                state.on_key_at(key(KeyCode::Down), at(t0, 5000 + 100 * top as u64));
                state.note_layout(frame(top));
                assert!(matches!(&state.overlay, Some(Overlay::Approval(a)) if !a.read_all));
            }
            state.on_key_at(key(KeyCode::Down), at(t0, 5500));
            state.note_layout(frame(4));
            assert!(
                matches!(&state.overlay, Some(Overlay::Approval(a)) if a.read_all && a.notice.is_none()),
                "the stale refusal is gone"
            );
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('y')), at(t0, 7000)),
                approve("a1", false)
            );
        }

        #[test]
        fn a_frame_that_did_not_draw_the_panel_and_a_new_width_both_unread_the_change() {
            let (mut state, _) = a_six_row_command();
            for top in [0, 2, 4] {
                state.note_layout(frame(top));
            }
            assert!(matches!(&state.overlay, Some(Overlay::Approval(a)) if a.read_all));
            // Wrapping changed: the rows seen at the old width are not the rows of the new one.
            state.note_layout(LiveLayout {
                approval_width: 50,
                approval_total: 7,
                ..frame(0)
            });
            assert!(
                matches!(&state.overlay, Some(Overlay::Approval(a)) if !a.read_all && a.seen_through == 2)
            );
            state.note_layout(LiveLayout {
                approval_drawn: false,
                ..frame(5)
            });
            assert!(matches!(&state.overlay, Some(Overlay::Approval(a)) if !a.read_all));
        }

        #[test]
        fn a_paste_or_burst_cancels_the_approve_all_question() {
            let (mut state, t0) = panel(5000);
            assert_eq!(state.on_key_at(key(KeyCode::Char('a')), at(t0, 5100)), None);
            assert!(matches!(&state.overlay, Some(Overlay::Approval(a)) if a.confirming));
            state.on_paste("some text");
            assert!(
                matches!(&state.overlay, Some(Overlay::Approval(a)) if !a.confirming),
                "the question is gone"
            );
            assert!(!state.composer.text().is_empty());
        }

        #[test]
        fn chords_and_modified_keys_never_answer() {
            let (mut state, t0) = panel(5000);
            for key in [
                KeyEvent::new(KeyCode::Char('y'), KeyModifiers::CONTROL),
                KeyEvent::new(KeyCode::Char('y'), KeyModifiers::ALT),
                KeyEvent::new(KeyCode::Char('a'), KeyModifiers::CONTROL),
                KeyEvent::new(KeyCode::Enter, KeyModifiers::SHIFT),
                KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT),
            ] {
                assert_eq!(state.on_key_at(key, at(t0, 5100)), None, "{key:?}");
            }
            assert!(matches!(state.overlay, Some(Overlay::Approval(_))));
            assert_eq!(
                state.on_key_at(key(KeyCode::Char('Y')), at(t0, 5200)),
                approve("approval-1", false),
                "Shift+y is y"
            );
        }
    }

    // D-06 / D-07: provider status rows, raw cause, and the refused first-run prompt.
    fn wait_notice(n: u32) -> String {
        format!(
            r#"{{"v":1,"type":"notice","key":"provider.recovery","detail":"condition RATE_LIMITED, HTTP 429 (attempt {n})","text":"Waiting for the model provider: the provider is rate limiting requests. Retry {n}, next attempt in 2s."}}"#
        )
    }

    fn statuses(state: &LiveState) -> Vec<&str> {
        state
            .transcript
            .iter()
            .filter_map(|e| match e {
                Entry::Status { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn identical_provider_waits_collapse_into_one_row_with_a_counter() {
        let mut state = ready();
        for n in 1..=12 {
            state.apply(ev(&wait_notice(n)));
        }
        let rows = statuses(&state);
        assert_eq!(rows.len(), 1, "one row, not one per attempt: {rows:?}");
        assert!(rows[0].contains("Retry 12"), "{rows:?}");
        assert_eq!(state.transcript.len(), 1);
    }

    #[test]
    fn a_new_turn_gets_its_own_status_row_and_other_notices_do_not_merge() {
        let mut state = ready();
        state.apply(ev(&wait_notice(1)));
        state.apply(ev(r#"{"v":1,"type":"notice","text":"Resumed session a."}"#));
        state.apply(ev(&wait_notice(2)));
        assert_eq!(
            statuses(&state).len(),
            1,
            "same turn: the row is updated even after another notice"
        );
        type_text(&mut state, "again");
        state.on_key(key(KeyCode::Enter));
        state.apply(ev(&wait_notice(1)));
        assert_eq!(statuses(&state).len(), 2, "a later prompt starts a new row");
    }

    #[test]
    fn details_shows_the_raw_cause_while_the_turn_waits() {
        let mut state = ready();
        type_text(&mut state, "go");
        state.on_key(key(KeyCode::Enter));
        state.apply(ev(&wait_notice(3)));
        type_text(&mut state, "/details");
        assert_eq!(
            state.on_key(key(KeyCode::Enter)),
            None,
            "answered locally, nothing is sent"
        );
        assert!(
            matches!(state.transcript.last(), Some(Entry::Output { text, success: true, .. }) if text.contains("HTTP 429 (attempt 3)")),
            "{:?}",
            state.transcript.last()
        );
    }

    #[test]
    fn details_without_a_provider_error_says_so() {
        let mut state = ready();
        type_text(&mut state, "/details");
        assert_eq!(state.on_key(key(KeyCode::Enter)), None);
        assert!(
            matches!(state.transcript.last(), Some(Entry::Output { text, .. }) if text.contains("No provider error"))
        );
    }

    #[test]
    fn a_prompt_refused_for_want_of_a_provider_goes_back_to_the_composer_with_the_reason() {
        let mut state = ready();
        type_text(&mut state, "fix the bug");
        assert!(matches!(
            state.on_key(key(KeyCode::Enter)),
            Some(Action::Send(Command::PromptSubmit { .. }))
        ));
        state.apply(ev(r#"{"v":1,"type":"error","id":"t1","code":"NO_PROVIDER","message":"No model is connected: nothing answers at http://localhost:1234/v1. Next: type /connect."}"#));
        assert!(!state.session.busy, "the composer is unlocked");
        assert_eq!(
            state.composer.text(),
            "fix the bug",
            "the draft is not lost"
        );
        assert!(
            matches!(state.transcript.last(), Some(Entry::Notice(t)) if t.starts_with("No model is connected") && !t.contains("NO_PROVIDER")),
            "{:?}",
            state.transcript.last()
        );
    }

    #[test]
    fn a_refused_prompt_with_a_paste_comes_back_as_the_paste_label_not_its_expansion() {
        let mut state = ready();
        type_text(&mut state, "see ");
        state.on_paste("line one\nline two");
        state.on_key(key(KeyCode::Enter));
        state.apply(ev(
            r#"{"v":1,"type":"error","id":"other","code":"NO_PROVIDER","message":"unrelated"}"#,
        ));
        assert!(state.composer.is_empty());
        assert_eq!(state.pending.as_deref(), Some("t1"));
        state.apply(ev(r#"{"v":1,"type":"error","id":"t1","code":"NO_PROVIDER","message":"No model is connected."}"#));
        assert_eq!(state.composer.display(), "see [Pasted text #1: 2 lines]");
        assert_eq!(state.composer.expand(), "see line one\nline two");
    }

    #[test]
    fn a_refused_prompt_keeps_the_recall_history_made_in_the_meantime() {
        let mut state = ready();
        type_text(&mut state, "first");
        state.on_key(key(KeyCode::Enter));
        state.apply(ev(r#"{"v":1,"type":"error","id":"t1","code":"NO_PROVIDER","message":"No model is connected."}"#));
        assert_eq!(state.composer.text(), "first");
        state.composer.take();
        type_text(&mut state, "second");
        state.on_key(key(KeyCode::Enter));
        state.composer.insert("typed after the second send");
        state.composer.take();
        state.apply(ev(r#"{"v":1,"type":"error","id":"t2","code":"NO_PROVIDER","message":"No model is connected."}"#));
        assert_eq!(state.composer.text(), "second");
        state.composer.take();
        state.composer.up();
        state.composer.up();
        assert_eq!(
            state.composer.text(),
            "typed after the second send",
            "history made after the send survives the restore"
        );
    }

    #[test]
    fn a_refused_prompt_does_not_overwrite_what_was_typed_meanwhile() {
        let mut state = ready();
        type_text(&mut state, "first");
        state.on_key(key(KeyCode::Enter));
        type_text(&mut state, "second");
        state.apply(ev(r#"{"v":1,"type":"error","id":"t1","code":"NO_PROVIDER","message":"No model is connected."}"#));
        assert_eq!(state.composer.text(), "second");
    }

    #[test]
    fn a_refused_prompt_stays_in_the_transcript_marked_not_sent_and_is_not_also_a_sent_prompt() {
        let mut state = ready();
        type_text(&mut state, "see ");
        state.on_paste("line one\nline two");
        state.on_key(key(KeyCode::Enter));
        let sent_at = state.transcript.len() - 2;
        assert!(
            matches!(state.transcript[sent_at], Entry::User(_))
                && matches!(state.transcript[sent_at + 1], Entry::Pasted(_))
        );
        state.apply(ev(r#"{"v":1,"type":"error","id":"t1","code":"NO_PROVIDER","message":"No model is connected."}"#));
        assert!(
            !state
                .transcript
                .iter()
                .any(|e| matches!(e, Entry::User(_) | Entry::Pasted(_))),
            "no entry still claims the prompt was sent: {:?}",
            state.transcript
        );
        assert_eq!(
            state.transcript[sent_at],
            Entry::Unsent("see [Pasted text #1: 2 lines]".into())
        );
        assert_eq!(
            state.transcript[sent_at + 1],
            Entry::Unsent(String::new()),
            "the paste block that went with it is gone too"
        );
        assert_eq!(
            state.transcript.len(),
            sent_at + 3,
            "marked in place, nothing removed (indices stay valid)"
        );
        assert_eq!(state.composer.display(), "see [Pasted text #1: 2 lines]");
    }

    #[test]
    fn a_turn_event_before_the_prompt_is_answered_drops_the_draft_copy_whatever_its_turn_id() {
        // Pins the current behaviour the comment in `apply_event` explains: the first turn event ends the gate.
        let mut state = ready();
        type_text(&mut state, "first");
        state.on_key(key(KeyCode::Enter));
        state.apply(ev(
            r#"{"v":1,"type":"assistant.delta","turn_id":"other","text":"x"}"#,
        ));
        assert!(state.sent_prompt.is_none());
    }

    #[test]
    fn the_copy_of_the_draft_is_dropped_once_the_turn_is_accepted_and_again_when_it_ends() {
        let mut state = ready();
        type_text(&mut state, "first");
        state.on_paste("secret\nbuffer");
        state.on_key(key(KeyCode::Enter));
        assert!(
            state.sent_prompt.is_some(),
            "kept while the sidecar may still refuse it"
        );
        state.apply(ev(
            r#"{"v":1,"type":"activity","turn_id":"t1","phase":"inference","step":1,"segment":1}"#,
        ));
        assert!(
            state.sent_prompt.is_none(),
            "accepted: the paste buffers are not kept"
        );
        // A refusal that arrives after acceptance (a stale id) changes nothing.
        state.apply(ev(r#"{"v":1,"type":"error","id":"t1","code":"NO_PROVIDER","message":"No model is connected."}"#));
        assert!(matches!(
            state
                .transcript
                .iter()
                .find(|e| matches!(e, Entry::User(_) | Entry::Unsent(_))),
            Some(Entry::User(_))
        ));
        state.apply(ev(
            r#"{"v":1,"type":"turn.result","heading":"h","line":"l","turn":{},"saved":false}"#,
        ));
        assert!(state.sent_prompt.is_none());
        // A turn that ends before any activity event (an error for the prompt) drops it too.
        state.composer.take();
        type_text(&mut state, "second");
        state.on_key(key(KeyCode::Enter));
        state.apply(ev(
            r#"{"v":1,"type":"error","id":"t2","code":"INTERNAL","message":"boom"}"#,
        ));
        assert!(state.sent_prompt.is_none());
    }

    #[test]
    fn refreshing_an_unanswered_inspector_request_preserves_its_original_session() {
        let mut state = ready();
        state.session.session_id = Some("s1".into());
        let Some(Action::Send(Command::Slash { id: first, .. })) =
            state.open_inspector_review("wanted.ts".into())
        else {
            panic!("missing inspector request");
        };
        state.session.session_id = Some("s2".into());
        let Some(Action::Send(Command::Slash { id, args, .. })) =
            state.on_key(key(KeyCode::Char('r')))
        else {
            panic!("missing refresh");
        };
        assert_ne!(first, id);
        assert_eq!(args, "--review-json session --refresh");
        let Some(Overlay::Review(review)) = &state.overlay else {
            panic!("review closed");
        };
        let session = review.session.as_ref().unwrap();
        assert_eq!(session.requested_path.as_deref(), Some("wanted.ts"));
        assert_eq!(session.snapshot.session_id, "s1");
        state.open_session_review(SessionScope::Working, false);
        let Some(Overlay::Review(review)) = &state.overlay else {
            panic!("review closed");
        };
        assert!(review.session.as_ref().unwrap().requested_path.is_none());
    }

    #[test]
    fn inspector_review_never_substitutes_another_file() {
        let long_path = format!("{}a", "x".repeat(512));
        for (paths, scope, session, reason) in [
            (
                vec![long_path.as_str()],
                "session",
                "s1",
                "path was truncated",
            ),
            (vec!["other"], "session", "s1", "no longer listed"),
            (vec!["a", "a"], "session", "s1", "More than one"),
            (vec!["a"], "working", "s1", "Session changed"),
            (vec!["a"], "session", "s2", "Session changed"),
        ] {
            let mut state = ready();
            state.session.session_id = Some("s1".into());
            let Some(Action::Send(Command::Slash { id, .. })) =
                state.open_inspector_review(if reason == "path was truncated" {
                    format!("{}…[truncated 1 chars]", "x".repeat(512))
                } else {
                    "a".into()
                })
            else {
                panic!("missing session request");
            };
            let files: Vec<_> = paths
                .iter()
                .map(|path| {
                    serde_json::json!({
                        "path":path,"status":"modified","ownership":"session","added":1,"removed":1,
                        "hunks":1,"reviewed":false,"revertible":true,"diff":""
                    })
                })
                .collect();
            let output = serde_json::json!({
                "version":1,"scope":scope,"sessionId":session,"workspace":"/w","freshness":"final",
                "summary":{"fileCount":files.len(),"sessionOwnedCount":files.len(),"externalCount":0,
                    "reviewedCount":0,"conflictCount":0,"added":files.len(),"removed":files.len()},
                "files":files,"validation":{"verdict":"UNVERIFIED","staleAfterEdit":false}
            }).to_string();
            assert!(state.handle_review_slash_result(&id, true, &output));
            let Some(Overlay::Review(review)) = &state.overlay else {
                panic!("review closed")
            };
            assert!(
                matches!(&review.content, Loaded::Failed(message) if message.contains(reason)),
                "{:?}",
                review.content
            );
            assert!(review.session.as_ref().unwrap().snapshot.files.is_empty());
        }
    }

    fn open_single_file_session_review(state: &mut LiveState, path: &str, diff: &str) {
        let Some(Action::Send(Command::Slash { id, .. })) =
            state.open_session_review(SessionScope::Session, false)
        else {
            panic!("expected open_session_review to send slash diff");
        };
        let payload = serde_json::json!({
            "version": 1,
            "scope": "session",
            "sessionId": "session_test",
            "workspace": "/workspace",
            "freshness": "final",
            "summary": {
                "fileCount": 1,
                "sessionOwnedCount": 1,
                "externalCount": 0,
                "reviewedCount": 0,
                "conflictCount": 0,
                "added": 1,
                "removed": 1
            },
            "files": [{
                "path": path,
                "status": "modified",
                "ownership": "session",
                "added": 1,
                "removed": 1,
                "hunks": 1,
                "reviewed": false,
                "revertible": true,
                "diff": diff
            }],
            "requirements": [],
            "validation": { "verdict": "UNVERIFIED", "staleAfterEdit": false },
            "errors": []
        });
        state.apply(Event::SlashResult {
            id,
            command: "diff".into(),
            success: true,
            output: payload.to_string(),
            format: None,
            clipboard: None,
            composer: None,
            prompt: None,
        });
    }

    #[test]
    fn diff_review_hunk_intents_use_opaque_ids_and_confirm_preview() {
        let mut state = ready();
        open_single_file_session_review(
            &mut state,
            "src/app.ts",
            "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n",
        );
        let Some(Overlay::Review(review)) = &mut state.overlay else {
            panic!("review")
        };
        let session = review.session.as_mut().unwrap();
        let id = "a".repeat(64);
        session.hunk.anchors.push(HunkAnchor {
            id: id.clone(),
            path: "src/app.ts".into(),
            index: 0,
        });
        assert!(state.on_key(key(KeyCode::Char('C'))).is_none());
        state.on_key(key(KeyCode::Char('x')));
        let Some(Action::Send(Command::Slash {
            id: request, args, ..
        })) = state.on_key(key(KeyCode::Enter))
        else {
            panic!("comment")
        };
        assert_eq!(args, format!("hunk comment {id} x"));
        state.apply(Event::SlashResult {
            id: request,
            command: "diff".into(),
            success: true,
            output: r#"{"kind":"comment","state":"resolved"}"#.into(),
            format: None,
            clipboard: None,
            composer: None,
            prompt: None,
        });
        let Some(Action::Send(Command::Slash {
            id: request, args, ..
        })) = state.on_key(key(KeyCode::Char('R')))
        else {
            panic!("reject")
        };
        assert_eq!(args, format!("hunk reject {id}"));
        state.apply(Event::SlashResult {
            id: request,
            command: "diff".into(),
            success: true,
            output: r#"{"kind":"reject","state":"open"}"#.into(),
            format: None,
            clipboard: None,
            composer: None,
            prompt: None,
        });
        let Some(Action::Send(Command::Slash {
            id: request, args, ..
        })) = state.on_key(key(KeyCode::Char('P')))
        else {
            panic!("preview")
        };
        assert_eq!(args, format!("hunk preview {id}"));
        state.apply(Event::SlashResult { id: request, command: "diff".into(), success: true,
            output: r#"{"confirmationId":"preview-token","path":"src/app.ts","patch":"--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-new\n+old\n"}"#.into(),
            format: None, clipboard: None, composer: None, prompt: None });
        let Some(Action::Send(Command::Slash { args, .. })) = state.on_key(key(KeyCode::Char('y')))
        else {
            panic!("confirm")
        };
        assert_eq!(args, "hunk apply preview-token");
    }

    #[test]
    fn diff_review_refuses_revert_while_busy_and_surfaces_action_request_errors() {
        let mut state = ready();
        open_single_file_session_review(
            &mut state,
            "src/app.ts",
            "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n",
        );

        // 1. Pressing `u` while a turn is active shows a caution banner and never opens confirmation.
        state.session.busy = true;
        assert!(state.on_key(key(KeyCode::Char('u'))).is_none());
        let Some(Overlay::Review(review)) = &state.overlay else {
            panic!("expected review overlay");
        };
        let session = review.session.as_ref().expect("session review data");
        assert!(session.pending_revert.is_none());
        assert_eq!(
            session.banner.as_ref().map(|(t, m)| (*t, m.as_str())),
            Some((Tone::Caution, "Cannot revert while a turn is active."))
        );

        // 2. Event::Error matching an in-flight action_request clears it and updates the banner.
        state.session.busy = false;
        assert!(state.on_key(key(KeyCode::Char('u'))).is_none());
        let Some(Action::Send(Command::Slash { id: revert_id, .. })) =
            state.on_key(key(KeyCode::Char('y')))
        else {
            panic!("expected revert slash command");
        };
        state.apply(Event::Error {
            id: Some(revert_id),
            code: "BUSY".into(),
            message: "Another turn is active".into(),
        });
        let Some(Overlay::Review(review)) = &state.overlay else {
            panic!("expected review overlay");
        };
        let session = review.session.as_ref().expect("session review data");
        assert!(
            session.action_request.is_none(),
            "action_request must clear on Event::Error"
        );
        assert_eq!(
            session.banner.as_ref().map(|(t, m)| (*t, m.as_str())),
            Some((Tone::Bad, "BUSY: Another turn is active"))
        );
    }

    #[test]
    fn diff_review_preserves_revert_success_banner_across_refresh() {
        let mut state = ready();
        open_single_file_session_review(
            &mut state,
            "src/app.ts",
            "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n",
        );

        state.on_key(key(KeyCode::Char('u')));
        let Some(Action::Send(Command::Slash { id: revert_id, .. })) =
            state.on_key(key(KeyCode::Char('y')))
        else {
            panic!("expected revert slash command");
        };

        state.apply(Event::SlashResult {
            id: revert_id,
            command: "diff".into(),
            success: true,
            output:
                r#"{"success":true,"message":"Reverted 'src/app.ts' to its pre-session baseline."}"#
                    .into(),
            format: None,
            clipboard: None,
            composer: None,
            prompt: None,
        });

        // Banner is preserved immediately while the refresh request is in flight.
        let Some(Overlay::Review(review)) = &state.overlay else {
            panic!("expected review overlay");
        };
        let refresh_id = review.request.clone();
        assert_eq!(
            review
                .session
                .as_ref()
                .and_then(|s| s.banner.as_ref())
                .map(|(t, m)| (*t, m.as_str())),
            Some((
                Tone::Good,
                "Reverted 'src/app.ts' to its pre-session baseline."
            ))
        );

        // And remains visible after the refresh snapshot arrives.
        state.apply(Event::SlashResult {
            id: refresh_id,
            command: "diff".into(),
            success: true,
            output: serde_json::json!({
                "version": 1,
                "scope": "session",
                "sessionId": "session_test",
                "workspace": "/workspace",
                "freshness": "refreshed",
                "summary": {
                    "fileCount": 0,
                    "sessionOwnedCount": 0,
                    "externalCount": 0,
                    "reviewedCount": 0,
                    "conflictCount": 0,
                    "added": 0,
                    "removed": 0
                },
                "files": [],
                "requirements": [],
                "validation": { "verdict": "NONE", "staleAfterEdit": false },
                "errors": []
            })
            .to_string(),
            format: None,
            clipboard: None,
            composer: None,
            prompt: None,
        });
        let Some(Overlay::Review(review)) = &state.overlay else {
            panic!("expected review overlay");
        };
        assert_eq!(
            review
                .session
                .as_ref()
                .and_then(|s| s.banner.as_ref())
                .map(|(t, m)| (*t, m.as_str())),
            Some((
                Tone::Good,
                "Reverted 'src/app.ts' to its pre-session baseline."
            ))
        );
    }

    #[test]
    fn diff_review_quotes_paths_with_spaces_for_review_and_revert() {
        let mut state = ready();
        open_single_file_session_review(
            &mut state,
            "docs/my  file.md",
            "--- a/docs/my  file.md\n+++ b/docs/my  file.md\n@@ -1 +1 @@\n-old\n+new\n",
        );

        let Some(Action::Send(Command::Slash {
            args: review_args, ..
        })) = state.on_key(key(KeyCode::Char('m')))
        else {
            panic!("expected review slash command");
        };
        assert_eq!(review_args, r#"review "docs/my  file.md" done --json"#);

        state.on_key(key(KeyCode::Char('u')));
        let Some(Action::Send(Command::Slash {
            args: revert_args, ..
        })) = state.on_key(key(KeyCode::Char('y')))
        else {
            panic!("expected revert slash command");
        };
        assert_eq!(revert_args, r#"revert "docs/my  file.md" --json"#);
    }

    #[test]
    fn diff_review_narrow_split_fallback_uses_unified_rows_for_hunk_navigation() {
        let mut state = ready();
        let diff = concat!(
            "--- a/src/a.ts\n",
            "+++ b/src/a.ts\n",
            "@@ -1,3 +1,5 @@\n",
            " ctx1\n",
            "-old1\n",
            "+new1\n",
            "+new2\n",
            "+new3\n",
            " ctx2\n",
            "@@ -20,2 +22,2 @@\n",
            "-old2\n",
            "+new4\n",
            " ctx3\n",
        );
        open_single_file_session_review(&mut state, "src/a.ts", diff);

        // Toggle to split view, then simulate a narrow diff pane (< MIN_SPLIT_WIDTH).
        state.on_key(key(KeyCode::Char('v')));
        state.layout.overlay_diff_width = diff_view::MIN_SPLIT_WIDTH - 4;

        let expected_unified_gap = match &state.overlay {
            Some(Overlay::Review(r)) => match &r.content {
                Loaded::Ready(c) => {
                    let unified_gaps: Vec<usize> = c
                        .rows
                        .iter()
                        .enumerate()
                        .filter(|(_, row)| matches!(row, diff_view::Row::Gap(..)))
                        .map(|(i, _)| i)
                        .collect();
                    let split_gaps: Vec<usize> = c
                        .split_rows
                        .iter()
                        .enumerate()
                        .filter(|(_, row)| matches!(row, diff_view::SplitRow::Gap(..)))
                        .map(|(i, _)| i)
                        .collect();
                    assert_ne!(
                        unified_gaps, split_gaps,
                        "test diff must have distinct unified vs split hunk offsets"
                    );
                    unified_gaps[1]
                }
                _ => panic!("expected ready review content"),
            },
            _ => panic!("expected review overlay"),
        };

        state.on_key(key(KeyCode::Char('n')));
        let Some(Overlay::Review(review)) = &state.overlay else {
            panic!("expected review overlay");
        };
        assert_eq!(
            review.top, expected_unified_gap,
            "narrow split fallback must jump to unified hunk row index"
        );
    }

    #[test]
    fn sdk_scenario_sandbox_denial_parity() {
        let mut state = ready();
        let fixture =
            include_str!("../../../../cli/test/fixtures/sdk_scenario_sandbox_denial.jsonl");
        let lines: Vec<&str> = fixture.lines().filter(|l| !l.trim().is_empty()).collect();
        assert_eq!(
            lines.len(),
            3,
            "shared fixture has tool.start, tool.end, turn.result"
        );
        for line in lines {
            let event = crate::protocol::parse_event(line).expect("fixture event must parse");
            state.apply(event);
        }
        assert!(
            state.overlay.is_none(),
            "sandbox denial must not open an approval overlay"
        );
        assert!(
            !state
                .outbox
                .iter()
                .any(|action| matches!(action, Action::Send(Command::Approve { .. }))),
            "sandbox denial must never emit an approve command"
        );
        assert!(
            state.transcript.iter().any(|entry| matches!(
                entry,
                Entry::Tool {
                    call_id,
                    status: ToolStatus::Failed,
                    summary,
                    run,
                    ..
                } if call_id == "c1" && summary == DENIED_BY_YOU && run.duration_ms.is_none()
            )),
            "tool.end denied:true must mark tool Failed with DENIED_BY_YOU and no duration"
        );
        assert!(
            state.transcript.iter().any(|entry| matches!(
                entry,
                Entry::Banner { heading, line, outcome, .. }
                    if heading == "Blocked"
                    && line == "Sandbox denied command"
                    && outcome.title == "Done"
                    && outcome.cause.as_deref() == Some("No files changed: you denied 1 action.")
            )),
            "turn.result must preserve the shared fixture denial outcome"
        );
    }

    #[test]
    fn read_file_distinct_ranges_stay_separate_while_identical_repeats_collapse_and_clear_stale_output()
     {
        let mut state = ready();
        for ev_str in [
            r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"r1","tool":"read_file","subject":"src/main.rs","evidence":"e1"}"#,
            r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"r1","tool":"read_file","success":true,"summary":"1: fn main() {","lines":40,"evidence":"e1","duration_ms":10}"#,
            r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"r2","tool":"read_file","subject":"src/main.rs","evidence":"e2"}"#,
            r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"r2","tool":"read_file","success":true,"summary":"41: fn helper() {","lines":40,"evidence":"e2","duration_ms":20}"#,
            r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"r3","tool":"read_file","subject":"src/main.rs","evidence":"e3"}"#,
            r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"r3","tool":"read_file","success":true,"summary":"41: fn helper() {","lines":40,"evidence":"e3","duration_ms":40}"#,
        ] {
            state.apply(crate::protocol::parse_event(ev_str).unwrap());
        }
        let tools: Vec<_> = state
            .transcript
            .iter()
            .filter_map(|e| match e {
                Entry::Tool {
                    call_id,
                    summary,
                    run,
                    ..
                } => Some((
                    call_id.as_str(),
                    summary.as_str(),
                    run.repeat_count,
                    run.duration_ms,
                )),
                _ => None,
            })
            .collect();
        assert_eq!(
            tools,
            vec![
                ("r1", "1: fn main() {", 1, Some(10)),
                ("r3", "41: fn helper() {", 2, Some(30)),
            ],
            "different read_file ranges must stay distinct while identical consecutive slices collapse"
        );

        // Verify a repeated command that fails without preview clears the previous call's output.
        for ev_str in [
            r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"c1","tool":"run_command","subject":"cargo test","display_title":"Tests","evidence":"e4"}"#,
            r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"c1","tool":"run_command","success":true,"summary":"exit 0 · 2 lines","lines":2,"preview":"ok 1\nok 2","exit_code":0,"evidence":"e4","duration_ms":50}"#,
            r#"{"v":1,"type":"tool.start","turn_id":"t1","call_id":"c2","tool":"run_command","subject":"cargo test","display_title":"Tests","evidence":"e5"}"#,
            r#"{"v":1,"type":"tool.end","turn_id":"t1","call_id":"c2","tool":"run_command","success":false,"summary":"worker disconnected","lines":1,"evidence":"e5","duration_ms":10}"#,
        ] {
            state.apply(crate::protocol::parse_event(ev_str).unwrap());
        }
        let Some(Entry::Tool {
            call_id,
            status,
            run,
            ..
        }) = state.transcript.last()
        else {
            panic!("expected collapsed command row");
        };
        assert_eq!(call_id, "c2");
        assert_eq!(*status, ToolStatus::Failed);
        assert!(
            run.output.is_none(),
            "failed repeat without preview must not retain stale output"
        );
    }
}
