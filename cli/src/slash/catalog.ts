/**
 * Slash commands the live TUI runs through the sidecar. The list mirrors the readline REPL (`cli/src/repl.ts`);
 * the TUI builds completion and help from `usage` and `summary`, so both are operator-facing text.
 */
import type { ConfirmHandler } from "../agent.js";
import type { CheckpointManager } from "../checkpoint.js";
import type { ApplicationCore } from "../core/app.js";
import type { ReceiptSection } from "../evidence.js";
import type { ApprovalMode } from "../types.js";

export interface SlashSpec {
  name: string;
  usage: string;
  summary: string;
  aliases?: string[];
  /** Cancel stops it. Commands that resolve to a turn become cancellable when the turn starts. */
  cancellable?: boolean;
}

/** What the sidecar lets a command read and change. */
export interface SlashHost {
  onGoalProgress?: (record: import("../goal_reducer.js").GoalRecord) => void;
  onDelegate?: import("../core/operation_runner.js").OperationRunnerOptions["onDelegate"];
  readonly app: ApplicationCore;
  mode(): ApprovalMode;
  setMode(mode: ApprovalMode): boolean | void;
  sessionId(): string;
  setSessionId(id: string): void;
  checkpoints(): CheckpointManager;
  setWorkspace(dir: string): void;
  saveSession(title?: string): boolean | void;
  resumeSession(id?: string): { ok: boolean; message: string };
  /** Earlier prompts, oldest first: the REPL history file, then this session's prompts. */
  history(): string[];
  /** Approval callback for agent runs a command starts; undefined in auto mode. */
  confirm(signal: AbortSignal): ConfirmHandler | undefined;
  /** Direct deliberate approval request for gated actions (such as in-place upgrades). */
  requestApproval?(tool: string, args: Record<string, any>, signal: AbortSignal): Promise<boolean>;
  /** Receipt sections for the last turn and the active validation receipt. */
  receipt(): ReceiptSection[];
  /** Whether a turn is currently active (for live freshness tagging in /diff review). */
  isBusy?(): boolean;
}

export interface SlashContext {
  host: SlashHost;
  args: string;
  signal: AbortSignal;
}

export interface SlashReply {
  kind: "reply";
  command: string;
  success: boolean;
  output: string;
  /** "diff" asks the client to colour unified-diff lines. */
  format?: "diff";
  /** Text for the client to put into the composer. */
  composer?: string;
  /** Text for the client to put on the terminal's clipboard with an OSC 52 request (no clipboard tool was found). */
  clipboard?: string;
}

/** The command resolved to a prompt: the sidecar checkpoints, then runs it as a turn under the command's id. */
export interface SlashTurn {
  kind: "turn";
  command: string;
  prompt: string | any[];
  label: string;
  /** The saved session's title when it should not be the label (default: the label). */
  title?: string;
  checkpoint: string;
  /** Run one model/tool cycle of the unfinished objective and pause (`/step`): the prompt is empty. */
  step?: boolean;
}

export type SlashOutcome = SlashReply | SlashTurn;
export type SlashHandler = (ctx: SlashContext) => SlashOutcome | Promise<SlashOutcome>;

export const NOT_A_REPO = "This workspace is not inside a git repository.";

export function reply(command: string, output: string, success = true, extra: Pick<SlashReply, "format" | "composer" | "clipboard"> = {}): SlashReply {
  return { kind: "reply", command, success, output, ...extra };
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** `!command` and `!<n>`; kept out of the completion catalogue because it is not typed after a slash. */
export const BANG: SlashSpec = { name: "!", usage: "!<command>", summary: "Run a shell command directly; !<n> runs prompt n again" };

export const SLASH_COMMANDS: SlashSpec[] = [
  { name: "help", usage: "/help", summary: "List the slash commands", aliases: ["?"] },
  { name: "status", usage: "/status", summary: "Workspace, model, mode, endpoint and session" },
  { name: "doctor", usage: "/doctor [--deep] [--fix [--yes]]", summary: "Diagnose this session's configuration, endpoint, engine, shell and state; --fix repairs (runs while busy without --fix)" },
  { name: "clear", usage: "/clear", summary: "Reset the conversation context", aliases: ["reset"] },
  { name: "compact", usage: "/compact [--llm]", summary: "Condense earlier messages to free context" },
  { name: "mode", usage: "/mode [auto|review]", summary: "Run edits and commands freely, or ask first" },
  { name: "model", usage: "/model [provider] [model]", summary: "Choose a model from any connected provider (ctrl+p connects one)" },
  { name: "shell", usage: "/shell [bash|zsh|sh]", summary: "Show or switch the command shell" },
  { name: "cd", usage: "/cd [path]", summary: "Show or change the workspace directory" },
  { name: "tokens", usage: "/tokens", summary: "Context window use and session token totals", aliases: ["cost"] },
  { name: "context", usage: "/context inspect [--json] [--record] [--budget-ms <1..30000>] [--max-items <1..500>] | maturity [--json] [--budget-ms <1..30000>] [--max-items <1..500>] | discover <query> [--json] [--max-tokens <n>] | map [--json] | refresh [--json]", summary: "Inspect context provenance/maturity or run repository-grounded context discovery and evidence maps" },
  { name: "diff", usage: "/diff [session|turn|working|base|review <path>|revert <path>|hunk <comment|reject|withdraw|preview|apply|undo> <id> [reason]|--json]", summary: "Diff review (session, turn, working, base), mark reviewed, or revert session edits", cancellable: true },
  { name: "review", usage: "/review [session|turn|working|base|files <path...>|status|show <finding-id>|mark <finding-id> <addressed|accepted_as_risk|unresolved> [reason]] [--model <m>] [--required] [--force] [--json]", summary: "Run or inspect a bounded, read-only independent engineering review", cancellable: true },
  { name: "git", usage: "/git", summary: "Short git status" },
  { name: "stage", usage: "/stage [reset]", summary: "Unstaged hunks, or unstage everything" },
  { name: "commit", usage: "/commit [message]", summary: "Commit; without a message, suggests one" },
  { name: "checkpoint", usage: "/checkpoint [name|diff <id> [base]|prune [n]]", summary: "Save, compare or prune workspace snapshots" },
  { name: "checkpoints", usage: "/checkpoints", summary: "List workspace snapshots" },
  { name: "undo", usage: "/undo", summary: "Roll the workspace back to the last snapshot" },
  // Cancellable for `merge --ai-message`, the only form that awaits (the model request); every other form is synchronous and finishes before a cancel can be read.
  { name: "worktree", usage: "/worktree [status|discard|list|path <branch>|switch [-c] <branch>|remove <branch>|copy-ignored|prune|merge [<target>|<flags>]]", summary: "Manage the speculative git worktree and named worktrees (a bare merge is the speculative one; merge ^ merges this named worktree into the default branch)", cancellable: true },
  { name: "audit", usage: "/audit [count]", summary: "Recent tool executions" },
  { name: "receipt", usage: "/receipt", summary: "Turn outcome, verifier evidence and validation receipt" },
  // The terminal view answers this itself (it holds the raw cause of the last provider problem); listed so completion and help offer it.
  { name: "details", usage: "/details", summary: "Raw cause of the last model provider problem" },
  { name: "test", usage: "/test [pattern]", summary: "Run the project's test suite", cancellable: true },
  { name: "copy", usage: "/copy [diff|code|last]", summary: "Copy the diff, code blocks or the last reply" },
  { name: "paste", usage: "/paste", summary: "Put the clipboard into the composer" },
  { name: "sessions", usage: "/sessions", summary: "Saved sessions" },
  { name: "save", usage: "/save [name]", summary: "Save this session" },
  { name: "resume", usage: "/resume [id]", summary: "Load a saved session (the latest by default)" },
  { name: "fork", usage: "/fork [message-count]", summary: "Continue in a copy of this session (optionally only its first N messages); the original stays as it is" },
  { name: "history", usage: "/history [query|run <n>]", summary: "Search earlier prompts or run one again", cancellable: true },
  { name: "export", usage: "/export [md|json]", summary: "Write the session transcript into the workspace" },
  { name: "init", usage: "/init [--preview | --rules]", summary: "Preview or create project rule files" },
  { name: "rules", usage: "/rules [list [--json] | show <id> | explain <path> [--stage dev|test|release] [--json]]", summary: "Inspect Markdown rules, scope matching, check obligations and budget" },
  { name: "memory", usage: "/memory [list [global|project|session] [--json] | show <id> | add <category> \"<statement>\" [--global] [--path <glob>]... [--supersedes <id>] [--pinned] [--confirm <digest>] [--dry-run] [--json] | pin <id> [--confirm <digest>] [--dry-run] [--json] | unpin <id> [--confirm <digest>] [--dry-run] [--json] | delete <id> [--confirm <digest>] [--dry-run] [--json] | prune [global|project] [--confirm <digest>] [--dry-run] [--json]]", summary: "Inspect and control bounded durable memory facts, pins, working state and budgets" },
  { name: "onboard", usage: "/onboard", summary: "Scan the workspace and write a tailored AGENTS.md" },
  { name: "plan", usage: "/plan [add <phase>|start <n>|done <n>|clear]", summary: "Show or edit the active plan" },
  { name: "requirements", usage: "/requirements [status [--json]|accept <id>...|check <list|add|run|poll|cancel|recover>|decision <add|resolve>|review <require|approve|changes>|clear|obligate <attempt> <test>|minimise|retire|reference]", summary: "Task acceptance contract, completion handoff status, bound checks, decisions, review and scope changes" },
  { name: "knowledge", usage: "/knowledge [set <key> <rule>|delete <key>|suggest <session-id|operation:id>|audit operation:<id>|suggestions|show-suggestion <id>|show-source <ref>|review <id>|promote <id>|reject <id>|delete-suggestion <id>|reconcile-suggestions]", summary: "Persistent knowledge and evidence-linked suggestions", cancellable: true },
  { name: "skills", usage: "/skills", summary: "Discovered agent skills" },
  { name: "skill", usage: "/skill <name> | init <name>", summary: "Show a skill or scaffold a new one" },
  { name: "mcp", usage: "/mcp [add|resources|resource <uri>|prompts|prompt <name>]", summary: "MCP servers, tools, resources and prompts" },
  { name: "plugins", usage: "/plugins", summary: "Loaded plugins" },
  { name: "browse", usage: "/browse <url>", summary: "Open a URL in the headless browser" },
  { name: "image", usage: "/image <path> [prompt]", summary: "Send an image to the vision model", cancellable: true },
  { name: "tdd", usage: "/tdd <issue>", summary: "[experimental] Run a RED → GREEN → REFACTOR cycle", cancellable: true },
  { name: "team", usage: "/team <role|full> [--independent-review] <objective>", summary: "Run a role or the full team as a durable operation (researcher, architect, implementer, tester, reviewer)" },
  { name: "batch", usage: "/batch <spec-file> | run|validate <spec-file> | status|list|pause|resume|cancel|results [id] | plan <objective>", summary: "Propose plans and manage durable work batches", cancellable: true },
  { name: "goal", usage: "/goal <objective> | status|list|show|pause|resume|cancel|requirements|evidence", summary: "Run and track a durable objective through verified team work", cancellable: true },
  { name: "loop", usage: "/loop [--until <condition>] [--max-iterations <n>] [--max-duration <duration>] <objective> | status|list|pause|resume|stop [id] | reconcile <id> --confirm-no-effect", summary: "Run a bounded, durable iteration loop with deterministic verification", cancellable: true },
  { name: "advisor", usage: "/advisor [--independent] task <text> | failure <text> | diff <file> | plan <draft-id>", summary: "Get a focused second opinion on selected evidence", cancellable: true },
  { name: "simplify", usage: "/simplify <completed-operation-id>", summary: "Propose simplifications to a verified change", cancellable: true },
  { name: "btw", usage: "/btw <question>", summary: "Ask a side question outside the task conversation", cancellable: true },
  { name: "poll", usage: "/poll start operation:<id> --interval <duration> --timeout <duration> --max-calls <n> | status|resume|cancel <poll-id> | list", summary: "Monitor a local operation on a bounded schedule", cancellable: true },
  { name: "harness", usage: "/harness init|run|status|show|report|apply-preview|cancel|library ...", summary: "Evidence-gated harness improvement runs (no live mutation)", cancellable: true },
  { name: "theme", usage: "/theme [name]", summary: "Show or save the colour theme" },
  { name: "recover", usage: "/recover [task-id]", summary: "Recover durable task state" },
  { name: "step", usage: "/step", summary: "Advance the active task by one single model/tool cycle and pause", cancellable: true },
  { name: "upgrade", usage: "/upgrade [--check] [--version <v>] [--yes] [--force]", summary: "Check for updates or safely upgrade Nexus to the latest stable or pinned release" },
  { name: "exit", usage: "/exit", summary: "Quit Nexus", aliases: ["quit", "q"] },
];

export function secondaryWorkflowReadOnlyAllowed(name: string, args: string): boolean {
  if (name === "advisor" || name === "simplify" || name === "btw") return true;
  if (name === "batch") return /^(?:status|list|validate|results|plan\s+show)(?:\s|$)/i.test(args.trim());
  return name === "poll" && /^(?:list|status(?:\s+\S+)?)$/i.test(args.trim());
}

/** The catalogue as announced in `hello`. */
export function slashCatalog(): Array<Pick<SlashSpec, "name" | "usage" | "summary">> {
  return SLASH_COMMANDS.map(({ name, usage, summary }) => ({ name, usage, summary }));
}

export function findSlash(command: string): SlashSpec | undefined {
  const name = command.trim().replace(/^\//, "").toLowerCase();
  if (name === BANG.name) return BANG;
  return SLASH_COMMANDS.find((spec) => spec.name === name || spec.aliases?.includes(name));
}
