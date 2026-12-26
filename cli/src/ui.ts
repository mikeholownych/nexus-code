import fs from "node:fs";
import pc from "picocolors";
import ora, { Ora } from "ora";
import { TurnResult, summarizeTurn } from "./core/turn.js";
import { highlightDiff, highlightCode } from "./syntax.js";
import { InformationFlowBoundary } from "./core/egress.js";
import { visibleControls } from "./file_diff.js";
import { isNexusDirPermissive } from "./core/durable_file.js";
import { redactDiagnosticForOutput } from "./core/persistence_protection.js";

export function redactSecrets(text: string): string {
  if (!text) return text;
  let result = text;
  try {
    const boundary = InformationFlowBoundary.getGlobalInstance();
    const redacted = boundary.redactForTelemetry(text);
    if (typeof redacted === "string") {
      result = redacted;
    }
  } catch {}
  return redactSecretPatterns(result);
}

interface RedactionRule { name: string; scope: "all" | "multiline"; pattern: string; flags: string; replacement: string }

let redactionRules: Array<{ regex: RegExp; replacement: string }> | undefined;

/** The shared pattern table (redaction_patterns.json), compiled once: the single source for these literal patterns, also mirrored in Rust. */
function rules(): Array<{ regex: RegExp; replacement: string }> {
  if (!redactionRules) {
    const table = JSON.parse(fs.readFileSync(new URL("./redaction_patterns.json", import.meta.url), "utf8")) as { rules: RedactionRule[] };
    redactionRules = table.rules.map((r) => ({ regex: new RegExp(r.pattern, `${r.flags}g`), replacement: r.replacement }));
  }
  return redactionRules;
}

/** The literal-pattern half of redactSecrets (no classifier call): for text the classifier has already been run over. */
export function redactSecretPatterns(result: string): string {
  let out = result;
  for (const { regex, replacement } of rules()) out = out.replace(regex, replacement);
  return out;
}

/** Text safe to write to a terminal: secrets redacted, then every terminal control/bidi character made visible. */
export function safeTerminal(text: string): string {
  return visibleControls(redactSecrets(text));
}

/** The one operator-facing diagnostic formatter: an Error or any value, redacted (fail-closed) and made terminal-safe. */
export function formatDiagnosticForOutput(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return safeTerminal(redactDiagnosticForOutput(message));
}

export class TerminalUI {
  private spinner: Ora | null = null;

  constructor(private surface: string = "headless") {}

  setSurface(surface: string): void {
    this.surface = surface;
  }

  banner(): void {
    console.log(`\n${pc.bold(pc.black(pc.bgCyan(" NEXUS ")))} ${pc.dim("local engineering agent")}`);
    console.log(pc.dim("Understand the work. Inspect the evidence. Keep the decision yours.\n"));
    if (isNexusDirPermissive()) {
      console.log(pc.yellow("your Nexus state is readable by other users; run `nexus doctor --fix`\n"));
    }
  }

  stepHeader(step: number, maxSteps: number): void {
    if (process.env.NEXUS_DEBUG === "1") console.log(pc.dim(`\nwork step ${step}${Number.isFinite(maxSteps) ? `/${maxSteps}` : ""}`));
  }

  startSpinner(text: string): void {
    const animate = Boolean(process.stdout.isTTY && (process.stdout.columns ?? 0) > 0);
    this.spinner = ora({
      text: pc.cyan(safeTerminal(this.humanActivity(text))),
      spinner: "dots",
      // ora's default stdin discarding puts stdin in raw mode and leaves readline paused afterwards,
      // which kills the REPL prompt after the first agent turn.
      discardStdin: false,
      // A TTY that reports no width makes ora compute an unbounded number of lines to clear and spin forever.
      isEnabled: animate,
      // Not animated, ora prints a start and an end line for every step; the tool lines already say what happened.
      isSilent: !animate,
    }).start();
  }

  updateSpinner(text: string): void {
    if (this.spinner) {
      this.spinner.text = pc.cyan(safeTerminal(this.humanActivity(text)));
    }
  }

  stopSpinner(success: boolean = true, message?: string): void {
    if (this.spinner) {
      if (this.spinner.isSilent) {
        // The spinner prints nothing here, but a message is a reason (an inference error, a notice) and must not be lost.
        if (message) console.error(success ? pc.green(`✔ ${safeTerminal(message)}`) : pc.red(`✖ ${safeTerminal(message)}`));
        this.spinner.stop();
      } else if (success) {
        this.spinner.succeed(message ? pc.green(safeTerminal(message)) : undefined);
      } else {
        this.spinner.fail(message ? pc.red(safeTerminal(message)) : undefined);
      }
      this.spinner = null;
    }
  }

  renderPlan(phases: Array<{ name: string; status: string; detail?: string }>): void {
    if (!phases || phases.length === 0) return;
    console.log(pc.bold(pc.cyan("\n📋 Active Execution Plan:")));
    phases.forEach((p, idx) => {
      let icon = pc.gray("[ ]");
      const safeName = safeTerminal(p.name);
      let nameStr = pc.white(safeName);
      if (p.status === "completed") {
        icon = pc.green("[✔]");
        nameStr = pc.strikethrough(pc.gray(safeName));
      } else if (p.status === "in_progress") {
        icon = pc.yellow("[►]");
        nameStr = pc.bold(pc.yellow(safeName));
      }
      const detailStr = p.detail ? pc.dim(` - ${safeTerminal(p.detail)}`) : "";
      console.log(`  ${icon} ${idx + 1}. ${nameStr}${detailStr}`);
    });
    console.log();
  }

  printThought(thought: string): void {
    if (process.env.NEXUS_DEBUG !== "1" || !thought || !thought.trim()) return;
    console.log(pc.bold(pc.magenta("\nModel rationale (unverified):")));
    const sanitized = safeTerminal(thought.trim());
    const lines = sanitized.split("\n");
    for (const line of lines) {
      console.log(pc.gray("  │ ") + line);
    }
    console.log();
  }

  printToolCall(name: string, args: Record<string, any>): void {
    const subject = args.path ?? args.file_path ?? args.command ?? args.url ?? args.query ?? args.name ?? "";
    console.log(pc.cyan("  · ") + pc.white(safeTerminal(this.humanTool(name))) + (subject ? pc.dim(`  ${safeTerminal(String(subject)).replace(/\s+/g, " ").slice(0, 100)}`) : ""));
  }

  printToolResult(toolName: string, success: boolean, output: string, error?: string): void {
    if (success) {
      const compact = safeTerminal(output).trim();
      const first = this.resultLine(compact);
      const count = compact ? `${compact.split(/\r?\n/).length} lines` : "no output";
      const material = /^(write|edit|patch|delete|move|commit|stage)/i.test(toolName) ? pc.cyan("change") : pc.green("done");
      console.log(`  ${material} ${pc.dim(count)}${first ? `  ${first.replace(/\s+/g, " ").slice(0, 150)}` : ""}`);
      // `/tui` is a REPL command: a one-shot run has nowhere to type it.
      if (this.surface === "repl" && (compact.length > 180 || compact.split(/\r?\n/).length > 2)) console.log(pc.dim("    Full output retained in session evidence; use /tui and open this activity."));
    } else {
      console.log(pc.bold(pc.red("✖ Tool Error:")));
      console.log(pc.red(`  ${safeTerminal(error || output)}`));
    }
    console.log();
  }

  renderDiff(diffText: string): void {
    const sanitized = safeTerminal(diffText);
    const highlighted = highlightDiff(sanitized);
    console.log(highlighted);
  }

  renderCode(code: string, lang?: string, showLineNumbers: boolean = true): void {
    const sanitized = safeTerminal(code);
    console.log(highlightCode(sanitized, lang, { showLineNumbers }));
  }

  /** One line that says what a result holds: its first line of text, or for a command record its exit code. */
  private resultLine(compact: string): string {
    if (compact.startsWith("{")) {
      try {
        const code = JSON.parse(compact).exit_code;
        if (typeof code === "number") return `exit ${code}`;
      } catch { /* not a JSON record: text that starts with a brace */ }
    }
    const first = compact.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "Completed";
    return first === "{" ? "" : first; // the opening line of an indented record says nothing
  }

  private humanActivity(text: string): string {
    if (/Thinking and analyzing/i.test(text)) return "Nexus is considering the next step";
    return text.replace(/^Executing /, "Working: ").replace(/\.\.\.$/, "");
  }

  private humanTool(name: string): string {
    const labels = new Map<string, string>([
      ["read_file", "Reading file"], ["batch_read", "Reading files"], ["list_dir", "Exploring workspace"],
      ["run_command", "Running command"], ["run_tests", "Validating"], ["write_file", "Writing file"],
      ["edit_file", "Updating file"], ["patch_file", "Applying change"], ["search_files", "Searching workspace"],
      ["git_status", "Checking changes"], ["git_diff", "Reviewing diff"],
    ]);
    return labels.get(name) ?? name.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  }

  /** Terminal projection of a TurnResult. Reads the structured result; adds no semantics of its own. */
  turnSummary(result: TurnResult, modelSummary?: { summary: string; notes?: string }): void {
    const { heading, line } = summarizeTurn(result);
    const verified = result.execution === "COMPLETED" && (result.outcome === "VERIFIED" || result.outcome === "NOT_REQUIRED");
    // A failing or timed-out verifier is a failure; an operator's cancel or a budget stop is not (same as the live TUI).
    const verifierFailed = result.execution === "COMPLETED" && (result.reason === "VERIFIER_FAILED" || result.reason === "VERIFIER_TIMED_OUT");
    const caution = !verifierFailed && (result.execution === "COMPLETED" || result.execution === "INTERRUPTED" || result.execution === "LIMIT_REACHED");
    const paint = verified ? pc.green : caution ? pc.yellow : pc.red;
    console.log(`\n${paint(pc.bold(safeTerminal(`${verified ? "✓" : caution ? "!" : "×"} ${heading}`)))}  ${pc.dim(safeTerminal(line))}`);
    if (result.inferenceFailure) {
      const f = result.inferenceFailure;
      console.log(pc.red(`Inference ${f.kind} (origin: ${safeTerminal(f.origin)}${f.httpStatus ? `, HTTP ${f.httpStatus}` : ""}): ${safeTerminal(f.message).slice(0, 300)}`));
    }
    if (modelSummary && result.execution === "COMPLETED") {
      console.log(pc.bold(pc.white("\nModel-reported summary (not independently verified):")));
      console.log(safeTerminal(modelSummary.summary));
      if (modelSummary.notes && modelSummary.notes.trim()) {
        console.log(pc.bold(pc.yellow("\nNotes:")));
        console.log(safeTerminal(modelSummary.notes));
      }
    }
    console.log();
  }
}
