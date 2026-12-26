import { addHunkFeedback, previewHunkRejection, applyHunkEdit, withdrawHunkRejection } from "../core/hunk_feedback.js";
import { createHash } from "node:crypto";
import { knowledgeSuggestionAudit } from "../knowledge_suggestions.js";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SANITIZATION_FAILED, formatSafeSidecarText } from "../safe_text.js";
import { copyWithFallback, readFromClipboard } from "../clipboard.js";
import { commitChanges, generateConventionalCommit, getGitInfo, trustedGitArgs, workspaceStatus } from "../git.js";
import { HunkStager } from "../stager.js";
import { runTestSuiteWithExecutor, discoverVerifier, describeVerifier, verifierTimeoutSecs } from "../tester.js";
import { isWorkspaceTrusted } from "../workspace_trust.js";
import { PolicyContext } from "../core/approval_policy.js";
import { isLegacyWorktreeArgs, relocationAfter, runWorktreeCommandAsync, tokenizeWorktreeArgs } from "../worktrunk/command.js";
import { providerCompleter } from "../worktrunk/provider.js";
import { assessContextMaturity, buildContextInventory, compareWorkspaceState, inventorySourcesFromMessagesBounded, isContextInventorySnapshot, renderContextInventoryText, renderContextMaturityText, type BoundedContextSourceItems, type ContextSourceItemInput, type ContextSourceStatus, type ContextSourceOutcome } from "../core/context_inventory.js";
import { formatContextEvidenceMap } from "../core/context_discovery.js";
import { NOT_A_REPO, SlashContext, SlashHandler, SlashOutcome, errorText, reply } from "./catalog.js";
import { parsePruneKeepArgs } from "../checkpoint.js";
import { MAX_PASTE, MAX_SLASH_OUTPUT } from "../protocol.js";
import { formatSessionDiffText, type DiffReviewScope } from "../core/session_diff.js";
import {
  formatFindingInDiffView,
  formatReviewReportText,
  type ReviewFindingDispositionStatus,
} from "../core/engineering_review.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", [...trustedGitArgs(cwd), ...args], { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
}

function workspace(ctx: SlashContext): string {
  return ctx.host.app.getConfig().workspace;
}

const REVIEW_MODE_TOKENS = new Set(["done", "true", "reviewed", "todo", "false", "clear", "unreviewed"]);

function extractQuotedPathPrefix(rest: string): { path: string; tail: string } | null {
  const trimmed = rest.trimStart();
  if (!trimmed.startsWith('"') && !trimmed.startsWith("'")) return null;
  const quote = trimmed[0];
  let escaped = false;
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === quote) {
      const literal = trimmed.slice(0, i + 1);
      const tail = trimmed.slice(i + 1).trim();
      if (quote === '"') {
        try {
          const parsed = JSON.parse(literal);
          if (typeof parsed === "string") return { path: parsed, tail };
        } catch {
          return { path: trimmed.slice(1, i), tail };
        }
      }
      return { path: trimmed.slice(1, i), tail };
    }
  }
  return null;
}

function stripJsonFlagFromRest(rest: string): { text: string; jsonOut: boolean } {
  let text = rest.trim();
  let jsonOut = false;
  if (text === "--json") return { text: "", jsonOut: true };
  if (/^--json\s+/.test(text)) {
    jsonOut = true;
    text = text.replace(/^--json\s+/, "");
  }
  if (/\s+--json$/.test(text)) {
    jsonOut = true;
    text = text.replace(/\s+--json$/, "");
  }
  return { text, jsonOut };
}

function parseDiffScope(token: string | undefined): DiffReviewScope | undefined {
  const lower = token?.toLowerCase();
  if (lower === "session") return "session";
  if (lower === "turn") return "turn";
  if (lower === "working" || lower === "workspace") return "working";
  if (lower === "base") return "base";
  return undefined;
}

async function diff(ctx: SlashContext): Promise<SlashOutcome> {
  const cwd = workspace(ctx);
  const rawArgs = ctx.args.trim();

  // Bare `/diff` keeps exact git-working-tree behavior for existing CLI/TUI workflows.
  if (!rawArgs) {
    { const info = getGitInfo(cwd); if (!info.isRepo) return reply("diff", info.refusal ?? NOT_A_REPO, false); }
    try {
      const out = git(cwd, ["diff", "--no-color"]);
      if (out.trim()) return reply("diff", out.trimEnd(), true, { format: "diff" });
      // `git diff` shows unstaged edits to tracked files only; say what else is uncommitted rather than calling it clean.
      const lines = workspaceStatus(cwd, "--porcelain").split("\n").filter(Boolean);
      const untracked = lines.filter((l) => l.startsWith("??")).length;
      const staged = lines.filter((l) => l[0] !== " " && l[0] !== "?").length;
      if (!untracked && !staged) return reply("diff", "Working tree clean: no uncommitted changes.");
      const parts = [untracked ? `${untracked} untracked` : "", staged ? `${staged} staged` : ""].filter(Boolean).join(", ");
      return reply("diff", `No unstaged changes to tracked files; ${parts} (see /git).`);
    } catch (err) {
      return reply("diff", `git diff failed: ${errorText(err)}`, false);
    }
  }

  const agent = ctx.host.app.getAgent();
  const tracker = agent.getSessionDiffTracker();
  const headMatch = rawArgs.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const head = headMatch?.[1]?.toLowerCase();
  const afterHead = headMatch?.[2] ?? "";

  if (head === "hunk") {
    const match = /^(comment|reject|withdraw|preview|apply|undo)\s+([a-f0-9-]{32,64})(?:\s+([\s\S]*))?$/.exec(afterHead);
    if (!match) return reply("diff", "Usage: /diff hunk <comment|reject|withdraw|preview|apply|undo> <id> [comment]", false);
    const [, intent, id, message = ""] = match;
    try {
      if (intent === "comment" || intent === "reject") {
        if (ctx.host.isBusy?.()) throw new Error("Hunk review is unavailable while a turn is active");
        const result = addHunkFeedback(cwd, tracker, id, intent, message);
        return reply("diff", JSON.stringify(result));
      }
      if (intent === "withdraw") {
        if (ctx.host.isBusy?.()) throw new Error("Hunk review is unavailable while a turn is active");
        return reply("diff", JSON.stringify(withdrawHunkRejection(cwd, tracker, id, message)));
      }
      if (intent === "preview") return reply("diff", JSON.stringify(previewHunkRejection(cwd, tracker, id)));
      if (ctx.host.isBusy?.()) throw new Error("Hunk edits are unavailable while a turn is active");
      if (agent.getApprovalMode() === "read-only" || ctx.host.app.getConfig().readOnly) throw new Error("Read-only session");
      const approved = await ctx.host.requestApproval?.("edit_file", { detail: `Confirm hunk ${intent} ${id}` }, ctx.signal);
      if (!approved || ctx.signal.aborted) throw new Error("Hunk edit was not approved");
      await applyHunkEdit(cwd, tracker, id, intent === "undo", async (rel, before, after) => {
        const protection = agent.getSecurityManager().isPathProtected(path.resolve(cwd, rel));
        if (protection.protected) throw new Error(protection.reason || "Protected path");
        const expected_sha256 = createHash("sha256").update(before).digest("hex");
        const approval = { operator: true, approved: { path: rel } };
        // edit_file converts new text to a CRLF file's line endings; apply and undo need exactly the approved bytes.
        const result = before && !before.includes("\r\n")
          ? await agent.getBridge().executeTool("edit_file", { path: rel, old_content: before, new_content: after, expected_sha256 }, approval)
          : await agent.getBridge().executeTool("write_file", { path: rel, content: after, overwrite: true, expected_sha256 }, approval);
        return result.success;
      }, () => agent.noteHunkMutation());
      return reply("diff", JSON.stringify({ ok: true, reverify: true }));
    } catch (err) {
      return reply("diff", JSON.stringify({ ok: false, error: errorText(err) }), false);
    }
  }

  // `/diff review <path> [done|todo|clear]` — durable per-file reviewed toggle
  if (head === "review") {
    const stripped = stripJsonFlagFromRest(afterHead);
    let jsonOut = stripped.jsonOut;
    let target = "";
    let modeToken: string | undefined;
    const quoted = extractQuotedPathPrefix(stripped.text);
    if (quoted) {
      target = quoted.path;
      const tailTokens = quoted.tail ? quoted.tail.split(/\s+/).filter(Boolean) : [];
      if (tailTokens.includes("--json")) jsonOut = true;
      modeToken = tailTokens.find((t) => t !== "--json")?.toLowerCase();
    } else {
      const modeMatch = stripped.text.match(/^(.*)\s+(\S+)$/);
      if (modeMatch && REVIEW_MODE_TOKENS.has(modeMatch[2].toLowerCase())) {
        target = modeMatch[1];
        modeToken = modeMatch[2].toLowerCase();
      } else {
        target = stripped.text;
      }
    }
    if (!target) {
      return reply("diff", "Usage: /diff review <path> [done|todo]", false);
    }
    const explicit = modeToken === "done" || modeToken === "true" || modeToken === "reviewed"
      ? true
      : modeToken === "todo" || modeToken === "false" || modeToken === "clear" || modeToken === "unreviewed"
        ? false
        : undefined;
    const res = tracker.setReviewed(target, explicit);
    if (jsonOut) {
      return reply("diff", JSON.stringify(res), res.ok);
    }
    if (!res.ok) return reply("diff", res.error || "Could not update reviewed state.", false);
    return reply("diff", `${res.reviewed ? "[✓] Marked reviewed" : "[ ] Marked unreviewed"}: ${res.path}`);
  }

  // `/diff revert <path>` — conflict-checked, read-only-refused, workspace-confined per-file revert
  if (head === "revert") {
    const stripped = stripJsonFlagFromRest(afterHead);
    let jsonOut = stripped.jsonOut;
    let target = "";
    const quoted = extractQuotedPathPrefix(stripped.text);
    if (quoted) {
      target = quoted.path;
      if (quoted.tail.split(/\s+/).includes("--json")) jsonOut = true;
    } else {
      target = stripped.text;
    }
    if (!target) {
      return reply("diff", "Usage: /diff revert <path>", false);
    }
    const readOnly = agent.getApprovalMode() === "read-only" || Boolean(ctx.host.app.getConfig().readOnly);
    const sec = agent.getSecurityManager();
    const res = tracker.revertFile(target, {
      readOnly,
      isPathProtected: (p) => sec.isPathProtected(p),
    });
    if (jsonOut) {
      return reply("diff", JSON.stringify(res), res.success);
    }
    return reply("diff", res.message, res.success);
  }

  // Scoped review / structured JSON output: `/diff [session|turn|working|base] [--json|--review-json] [--refresh]`
  const tokens = rawArgs.split(/\s+/).filter(Boolean);
  const wantsReviewJson = tokens.includes("--review-json");
  const wantsJson = wantsReviewJson || tokens.includes("--json");
  const refreshed = tokens.includes("--refresh");
  const positional = tokens.filter((t) => !t.startsWith("--"));
  const requestedScope = positional.length > 0 ? parseDiffScope(positional[0]) : "session";
  if (!requestedScope) {
    return reply(
      "diff",
      `Unknown /diff subcommand '${positional[0]}'. Usage: /diff [session|turn|working|base|review <path> [done|todo]|revert <path>|--json]`,
      false,
    );
  }

  const snapshot = agent.buildAnnotatedDiffSnapshot(requestedScope, {
    busy: ctx.host.isBusy?.() ?? false,
    refreshed,
    writeArtifact: wantsReviewJson,
  });

  if (wantsJson) {
    const full = JSON.stringify(snapshot);
    if (wantsReviewJson && full.length > MAX_SLASH_OUTPUT - 1024 && snapshot.snapshotPath) {
      // Oversized structured review: send compact envelope pointing at the private snapshot file.
      const envelope = {
        ...snapshot,
        files: [],
        snapshot_truncated: true,
      };
      return reply("diff", JSON.stringify(envelope), true);
    }
    return reply("diff", wantsReviewJson ? full : JSON.stringify(snapshot, null, 2), snapshot.errors.length === 0 || wantsReviewJson);
  }

  const formatted = formatSessionDiffText(snapshot);
  const ok = snapshot.errors.length === 0;
  return reply("diff", formatted, ok, ok && snapshot.files.length > 0 ? { format: "diff" } : {});
}

function gitStatus(ctx: SlashContext): SlashOutcome {
  const cwd = workspace(ctx);
  { const info = getGitInfo(cwd); if (!info.isRepo) return reply("git", info.refusal ?? NOT_A_REPO, false); }
  try {
    return reply("git", workspaceStatus(cwd, "--short").trimEnd() || "Working tree clean.");
  } catch (err) {
    return reply("git", `git status failed: ${errorText(err)}`, false);
  }
}

function stage(ctx: SlashContext): SlashOutcome {
  const cwd = workspace(ctx);
  { const info = getGitInfo(cwd); if (!info.isRepo) return reply("stage", info.refusal ?? NOT_A_REPO, false); }
  const stager = new HunkStager(cwd);
  if (ctx.args.trim() === "reset") {
    stager.unstage();
    return reply("stage", "Unstaged all changes.");
  }
  const summary = stager.getStatusSummary();
  if (!summary.files.length) return reply("stage", "No unstaged hunks in the working tree.");
  const lines = [`${summary.files.length} modified files, ${summary.unstagedHunkCount} hunks`];
  for (const file of summary.files) {
    lines.push("", `${file.newPath} (${file.hunks.length} hunks)`);
    file.hunks.forEach((hunk, index) => {
      lines.push(`  [hunk ${index + 1}] ${hunk.header}`);
      lines.push(...hunk.lines.slice(0, 5).map((line) => `    ${line}`));
      if (hunk.lines.length > 5) lines.push(`    … ${hunk.lines.length - 5} more lines`);
    });
  }
  lines.push("", "Unstage with /stage reset, or commit with /commit.");
  return reply("stage", lines.join("\n"));
}

function commit(ctx: SlashContext): SlashOutcome {
  const cwd = workspace(ctx);
  const info = getGitInfo(cwd);
  if (!info.isRepo) return reply("commit", info.refusal ?? NOT_A_REPO, false);
  if (info.dirtyCount === 0) return reply("commit", "Working tree clean: nothing to commit.");
  const raw = ctx.args.trim();
  const explicitAll = raw === "--all" || raw.startsWith("--all ");
  const message = explicitAll ? raw.slice("--all".length).trim() : raw;

  const tracker = ctx.host.app.getAgent().getSessionDiffTracker();
  const hasSessionEdits = tracker.hasSessionEdits();

  if (!message) {
    const suggestion = generateConventionalCommit(cwd);
    const scopeHint = hasSessionEdits
      ? " (commits verified Nexus session files only; use /commit --all <message> to include external changes)"
      : "";
    return reply(
      "commit",
      `${suggestion.files.length} changed files${scopeHint}. Suggested message:\n  ${suggestion.message}\n\nThe composer now holds /commit with this message: edit it and press enter to commit.`,
      true,
      { composer: `/commit ${explicitAll ? "--all " : ""}${suggestion.message}` },
    );
  }

  // V132-12: Never silently stage/commit unowned user/external changes when committing Nexus session work.
  if (hasSessionEdits && !explicitAll) {
    const result = commitChanges(cwd, message, { sessionTracker: tracker });
    return result.success
      ? reply("commit", `Committed ${result.hash ?? ""} (${result.committedPaths?.length} session-owned file(s)): ${message}`)
      : reply("commit", `Commit failed: ${result.error}`, false);
  }

  const result = commitChanges(cwd, message);
  return result.success ? reply("commit", `Committed ${result.hash ?? ""}: ${message}`) : reply("commit", `Commit failed: ${result.error}`, false);
}

function checkpoint(ctx: SlashContext): SlashOutcome {
  const manager = ctx.host.checkpoints();
  const [sub, ...rest] = ctx.args.trim().split(/\s+/).filter(Boolean);
  if (sub?.toLowerCase() === "diff") {
    const [id, base] = rest;
    if (!id) return reply("checkpoint", "Usage: /checkpoint diff <id> [base-id]", false);
    const result = manager.getDiff(id, base);
    if (!result.success) return reply("checkpoint", `Diff failed: ${result.error}`, false);
    return result.diff.trim()
      ? reply("checkpoint", result.diff.trimEnd(), true, { format: "diff" })
      : reply("checkpoint", `No changes between ${id} and ${base ?? "the working tree"}.`);
  }
  if (sub?.toLowerCase() === "prune") {
    const parsed = parsePruneKeepArgs(rest);
    if (!parsed.ok) return reply("checkpoint", parsed.error, false);
    const result = manager.pruneCheckpoints(parsed.keep);
    return reply("checkpoint", result.message, result.failedIds.length === 0);
  }
  const created = manager.createCheckpoint(ctx.args.trim() || undefined);
  return reply("checkpoint", `Checkpoint saved: ${created.name} (${created.id})`);
}

function checkpoints(ctx: SlashContext): SlashOutcome {
  const list = ctx.host.checkpoints().listCheckpoints();
  if (!list.length) return reply("checkpoints", "No saved checkpoints.");
  const rows = list.map((cp, index) => `${index + 1}. ${cp.id}  ${cp.name}  (${cp.timestamp})`);
  return reply("checkpoints", [...rows, "", "Compare with /checkpoint diff <id>, roll back with /undo."].join("\n"));
}

function undo(ctx: SlashContext): SlashOutcome {
  const result = ctx.host.checkpoints().rollbackLast();
  return reply("undo", result.message, result.success);
}

async function worktree(ctx: SlashContext): Promise<SlashOutcome> {
  const agent = ctx.host.app.getAgent();
  const active = agent.getActiveWorktree();
  const sub = ctx.args.trim().toLowerCase();
  // Legacy forms act on the speculative worktree of this run; everything else is the named-worktree command set.
  if (!isLegacyWorktreeArgs(sub)) {
    const cwd = workspace(ctx);
    const result = await runWorktreeCommandAsync(tokenizeWorktreeArgs(ctx.args), { cwd, readOnly: ctx.host.mode() === "read-only" }, {
      completer: providerCompleter(ctx.host.app.getConfig()),
      signal: ctx.signal,
    });
    // A merge removes the worktree this session may be standing in: move it to the branch it was merged into.
    const moveTo = relocationAfter(result, cwd);
    if (moveTo) ctx.host.setWorkspace(moveTo);
    return reply("worktree", moveTo ? `${result.output}\nWorkspace changed to ${moveTo}` : result.output, result.success);
  }
  const advance = sub.split(/\s+/).join(" ") === "merge --advance";
  if (sub === "merge" || advance || sub === "discard") {
    if (!active) return reply("worktree", `No active speculative worktree to ${advance ? "merge" : sub}.`, false);
    if (sub === "merge" || advance) {
      // Typed by the operator only: the decision to merge onto a moved or unrecorded destination.
      const result = advance ? agent.mergeActiveWorktree(undefined, undefined, { allowDestinationAdvance: true }) : agent.mergeActiveWorktree();
      return result.success
        ? reply("worktree", result.commitsMerged === 0 && !result.cleanup
          ? `Already merged: finished removing the worktree for ${result.branch}.`
          : `Merged ${result.commitsMerged} speculative commit(s) from ${result.branch}.${result.cleanup && result.error ? ` ${result.error}` : ""}`)
        : reply("worktree", `Merge failed: ${result.error}`, false);
    }
    const result = agent.discardActiveWorktree();
    return result.success ? reply("worktree", "Discarded the active speculative worktree.") : reply("worktree", `Discard failed: ${result.error}`, false);
  }
  const lines: string[] = [];
  if (active) lines.push(`* active: ${active.branch} at ${active.worktreePath}`);
  lines.push(...agent.getWorktreeManager().listWorktrees().map((wt) => `• ${wt.taskId}  ${wt.branch}  ${wt.path}`));
  return reply("worktree", lines.length ? lines.join("\n") : "No speculative worktrees. Start Nexus with --worktree to isolate changes.");
}

function audit(ctx: SlashContext): SlashOutcome {
  const file = path.join(os.homedir(), ".nexus", "audit.log");
  if (!fs.existsSync(file)) return reply("audit", "No audit records yet.");
  const limit = Number.parseInt(ctx.args.trim(), 10) || 15;
  const records = fs
    .readFileSync(file, "utf-8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .slice(-limit)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  const rows = records.map((r) => {
    const verdict = r.status === "DENIED" ? "DENIED" : r.success ? "PASS" : "FAIL";
    const target = typeof r.targetPath === "string" && r.targetPath ? `  ${r.targetPath}` : "";
    const reason = typeof r.denialReason === "string" && r.denialReason ? ` (${r.denialReason})` : "";
    const row = `${String(r.timestamp ?? "").slice(11, 19)}  ${verdict}  ${String(r.tool ?? "").padEnd(16)} ${String(r.duration_ms ?? 0).padStart(6)}ms${target}${reason}`;
    return r.error ? `${row}\n    error: ${r.error}` : row;
  });
  return reply("audit", rows.join("\n") || "No audit records yet.");
}

async function test(ctx: SlashContext): Promise<SlashOutcome> {
  const ws = workspace(ctx);
  const filter = ctx.args.trim() || undefined;
  const discovered = discoverVerifier(ws, filter);
  if (!discovered) {
    return reply("test", "no verifier: no verification command is configured or discovered in this workspace.", false);
  }
  const description = describeVerifier(ws, discovered.command);
  const testCommand = description?.command || discovered.command;
  const agent = ctx.host.app.getAgent();
  const bridge = agent.getBridge();
  const config = ctx.host.app.getConfig();
  const policyContext: PolicyContext = {
    mode: ctx.host.mode(),
    trusted: isWorkspaceTrusted(ws, Boolean(config.readOnly)),
    sandbox: config.sandbox,
    fullAccess: Boolean(config.fullAccess),
  };
  if (agent.getApprovalPolicy().requiresDecision("exec", policyContext)) {
    const approved = ctx.host.requestApproval
      ? await ctx.host.requestApproval("verifier", {
          command: testCommand,
          script: description?.script,
          detail: description?.evidence ?? discovered.evidence,
          digest: description?.digest,
        }, ctx.signal)
      : false;
    if (!approved) return reply("test", "Test run aborted by user.", false);
  }
  const timeoutSecs = verifierTimeoutSecs(ctx.host.app.getConfig().verifierTimeoutSecs);
  bridge.setTurnSignal(ctx.signal);
  let result;
  try {
    result = await runTestSuiteWithExecutor(
      ws,
      (command) => bridge.executeTool("run_command", { command, timeout_secs: timeoutSecs }),
      testCommand,
    );
  } finally {
    bridge.setTurnSignal(undefined);
  }
  const lines = [`$ ${result.command}`, result.success ? "Test suite passed." : "Test suite failed."];
  if (!result.success && result.failures.length) lines.push("", "Failing tests:", ...result.failures.slice(0, 10).map((f) => `  • ${f}`));
  if (!result.success && result.diagnostics.length) {
    lines.push("", "Diagnostics:", ...result.diagnostics.slice(0, 5).map((d) => `  • [${d.severity.toUpperCase()}] ${d.file || "unknown"}:${d.line || "?"} ${d.message}`));
  }
  return reply("test", lines.join("\n"), result.success);
}

function lastAssistant(ctx: SlashContext): string {
  const messages = ctx.host.app.getAgent().getMessages();
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i].content;
    if (messages[i].role === "assistant" && content) return typeof content === "string" ? content : JSON.stringify(content);
  }
  return "";
}

/** The sanitised form of a copy, or nothing when the sanitiser failed (it returns a placeholder then). */
export function sanitizeForTerminal(text: string): string {
  const safe = formatSafeSidecarText(text);
  return safe === SANITIZATION_FAILED ? "" : safe;
}

function copy(ctx: SlashContext): SlashOutcome {
  const what = ctx.args.trim().toLowerCase() || "last";
  let text: string;
  let label: string;
  if (what === "diff") {
    const cwd = workspace(ctx);
    { const info = getGitInfo(cwd); if (!info.isRepo) return reply("copy", info.refusal ?? NOT_A_REPO, false); }
    text = git(cwd, ["diff"]);
    if (!text.trim()) return reply("copy", "No uncommitted changes to copy.", false);
    label = `the git diff (${text.split("\n").length} lines)`;
  } else {
    const last = lastAssistant(ctx);
    if (!last) return reply("copy", "No assistant reply to copy yet.", false);
    const blocks = what === "code" ? [...last.matchAll(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g)].map((m) => m[1].trimEnd()) : [];
    text = blocks.length ? blocks.join("\n\n// ────────────────────────────\n\n") : last;
    label = blocks.length ? `${blocks.length} code block(s)` : `the last reply (${last.length} chars)`;
  }
  const result = copyWithFallback(text, process.env, sanitizeForTerminal);
  if (!result.success) return reply("copy", `Clipboard error: ${result.error}`, false);
  if (result.osc52 !== undefined) {
    return reply(
      "copy",
      `No clipboard tool was found, so Nexus asked your terminal to copy ${label} (OSC 52, ${Buffer.byteLength(result.osc52, "utf8")} bytes). ` +
        "Nexus cannot confirm it: if nothing arrived, the terminal ignores OSC 52 (tmux needs `set -g set-clipboard on`; GNU screen is not supported). " +
        "Credential-looking text and control characters in it are replaced, as in /paste. NEXUS_OSC52=off turns this fallback off.",
      true,
      { clipboard: result.osc52 },
    );
  }
  return reply("copy", `Copied ${label} to the clipboard.`);
}

function paste(): SlashOutcome {
  const result = readFromClipboard();
  if (!result.success || !result.text) return reply("paste", `Clipboard error: ${result.error || "the clipboard is empty"}`, false);
  if (result.text.length > MAX_PASTE) return reply("paste", `The clipboard holds ${result.text.length} characters; /paste takes at most ${MAX_PASTE}.`, false);
  return reply("paste", `Pasted ${result.text.length} characters into the composer.`, true, { composer: result.text });
}

const DEFAULT_CONTEXT_BUDGET_MS = 2_000;
const MAX_CONTEXT_BUDGET_MS = 30_000;
const MAX_CONTEXT_ITEMS = 500;

class ContextSourceReadFailure extends Error {
  constructor(readonly safeDetail: string) { super(safeDetail); }
}

function fingerprintUnavailableDetail(reason: string | undefined): string {
  switch (reason) {
    case "program_settings_present": return "repository Git configuration contains program settings; fingerprinting was refused and freshness is unknown";
    case "configuration_unrecognized": return "repository Git configuration could not be safely interpreted; fingerprinting was refused and freshness is unknown";
    case "configuration_unavailable": return "repository Git configuration could not be inspected safely; fingerprinting was refused and freshness is unknown";
    case "fingerprint_failed": return "workspace fingerprint computation failed; freshness is unknown";
    default: return "workspace fingerprint API is unavailable; freshness is unknown";
  }
}

async function context({ host, args, signal }: SlashContext): Promise<SlashOutcome> {
  const [view, ...tokens] = args.trim().split(/\s+/).filter(Boolean);
  const usage = "Usage: /context inspect [--json] [--record] [--budget-ms <1..30000>] [--max-items <1..500>] | /context maturity [--json] [--budget-ms <1..30000>] [--max-items <1..500>] | /context discover <query> [--json] [--max-tokens <400..32000>] | /context map [--json] | /context refresh [--json]";
  if (!view || !["inspect", "maturity", "discover", "map", "refresh"].includes(view)) return reply("context", usage, false);

  if (view === "discover" || view === "map" || view === "refresh") {
    if (signal.aborted) return reply("context", "Context discovery was cancelled.", false);
    const agent = host.app.getAgent();
    let wantsJson = false;
    let maxTokens: number | undefined;
    const queryParts: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === "--json") { wantsJson = true; continue; }
      if (tok === "--max-tokens" && view === "discover") {
        const val = tokens[++i];
        if (!val || !/^[1-9]\d*$/.test(val) || Number(val) < 400 || Number(val) > 32_000) {
          return reply("context", `Invalid --max-tokens value. ${usage}`, false);
        }
        maxTokens = Number(val);
        continue;
      }
      queryParts.push(tok);
    }

    if (view === "map") {
      const map = agent.getContextEvidenceMap(true);
      if (!map) return reply("context", "No repository context evidence has been discovered for the active task yet. Run /context discover <query>.", false);
      return reply("context", wantsJson ? JSON.stringify(map, null, 2) : formatContextEvidenceMap(map));
    }

    if (view === "refresh") {
      const existingQuery = agent.getObjective()?.context?.query || agent.getObjective()?.objective;
      if (!existingQuery) return reply("context", "No active task or prior discovery query to refresh. Run /context discover <query>.", false);
      const { map } = await agent.discoverContext(existingQuery, { maxTokens });
      try { host.saveSession(); } catch {}
      return reply("context", wantsJson ? JSON.stringify(map, null, 2) : formatContextEvidenceMap(map));
    }

    const query = queryParts.join(" ").trim() || agent.getObjective()?.objective;
    if (!query) return reply("context", `Provide a task query for /context discover. ${usage}`, false);
    const { map } = await agent.discoverContext(query, { maxTokens });
    try { host.saveSession(); } catch {}
    return reply("context", wantsJson ? JSON.stringify(map, null, 2) : formatContextEvidenceMap(map));
  }
  let json = false;
  let record = false;
  let budgetMs = DEFAULT_CONTEXT_BUDGET_MS;
  let maxItems = MAX_CONTEXT_ITEMS;
  const seen = new Set<string>();
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (seen.has(token)) return reply("context", `Duplicate option: ${token}. ${usage}`, false);
    seen.add(token);
    if (token === "--json") { json = true; continue; }
    if (token === "--record" && view === "inspect") { record = true; continue; }
    if (token === "--budget-ms" || token === "--max-items") {
      const value = tokens[++index];
      if (!value || !/^[1-9]\d*$/.test(value)) return reply("context", `Invalid value for ${token}. ${usage}`, false);
      const parsed = Number(value);
      const upper = token === "--budget-ms" ? MAX_CONTEXT_BUDGET_MS : MAX_CONTEXT_ITEMS;
      if (!Number.isSafeInteger(parsed) || parsed > upper) return reply("context", `Value for ${token} must be between 1 and ${upper}.`, false);
      if (token === "--budget-ms") budgetMs = parsed;
      else maxItems = parsed;
      continue;
    }
    return reply("context", `Invalid option: ${token}. ${usage}`, false);
  }
  if (signal.aborted) return reply("context", "Context inspection was cancelled.", false);

  const agent = host.app.getAgent();
  const config = host.app.getConfig();
  const sessionManager = host.app.getSessionManager();
  const assemblyStarted = performance.now();
  const savedSession = sessionManager.loadSession(host.sessionId());
  const previousInventory = isContextInventorySnapshot(savedSession?.contextInventory) ? savedSession.contextInventory : undefined;
  const sources: Array<{ name: string; status: ContextSourceStatus; outcome?: ContextSourceOutcome; durationMs: number; items: ContextSourceItemInput[]; omittedItemCount?: number; detail?: string }> = [];
  const gaps: string[] = [];
  if (typeof agent.getInferenceContextManifests !== "function") gaps.push("This agent instance does not expose persisted per-inference request manifests.");
  type SourceReadResult = ContextSourceItemInput[] | BoundedContextSourceItems;
  const remainingItemBudget = () => Math.max(0, maxItems - sources.reduce((sum, source) => sum + source.items.length + (source.omittedItemCount ?? 0), 0));
  const recordSourceItems = (name: string, status: ContextSourceStatus, durationMs: number, result: SourceReadResult, detail?: string) => {
    const collection = Array.isArray(result) ? { items: result, omittedItemCount: 0 } : result;
    const itemBudget = remainingItemBudget();
    const items = collection.items.slice(0, itemBudget);
    const omittedItemCount = collection.omittedItemCount + Math.max(0, collection.items.length - items.length);
    sources.push({ name, status, durationMs, items, ...(omittedItemCount ? { omittedItemCount } : {}), ...(detail ? { detail } : {}) });
  };
  const measure = async (name: string, read: (itemBudget: number) => SourceReadResult | Promise<SourceReadResult>, status: "ok" | "partial" = "ok", detail?: string): Promise<void> => {
    const remainingMs = Math.max(0, budgetMs - (performance.now() - assemblyStarted));
    if (signal.aborted || remainingMs <= 0) {
      const timedOut = !signal.aborted;
      const outcome: ContextSourceOutcome = timedOut ? "timed_out" : "cancelled";
      const reason = timedOut ? "inspection budget exhausted before source lookup" : "inspection cancelled before source lookup";
      sources.push({ name, status: "failed", outcome, durationMs: 0, items: [], detail: reason });
      gaps.push(`${name} ${reason}`);
      return;
    }
    const started = performance.now();
    let timeout: NodeJS.Timeout | undefined;
    let abortListener: (() => void) | undefined;
    try {
      const result = read(remainingItemBudget());
      if (result && typeof (result as Promise<ContextSourceItemInput[]>).then === "function") {
        const interrupted = new Promise<{ kind: "timeout" } | { kind: "cancelled" }>((resolve) => {
          timeout = setTimeout(() => resolve({ kind: "timeout" }), remainingMs);
          abortListener = () => resolve({ kind: "cancelled" });
          signal.addEventListener("abort", abortListener, { once: true });
        });
        const completed = Promise.resolve(result).then(
          (items) => ({ kind: "ok" as const, items }),
          () => ({ kind: "failed" as const }),
        );
        const outcome = await Promise.race([completed, interrupted]);
        if (outcome.kind === "timeout" || outcome.kind === "cancelled") {
          const sourceOutcome: ContextSourceOutcome = outcome.kind === "timeout" ? "timed_out" : "cancelled";
          const reason = outcome.kind === "timeout"
            ? `source did not return within the remaining ${remainingMs}ms inspection budget; late results are discarded`
            : "inspection cancelled while the source was pending; late results are discarded";
          sources.push({ name, status: "failed", outcome: sourceOutcome, durationMs: performance.now() - started, items: [], detail: reason });
          gaps.push(`${name} ${reason}`);
          return;
        }
        if (outcome.kind === "failed") throw new Error("source rejected");
        recordSourceItems(name, status, performance.now() - started, outcome.items, detail);
      } else {
        const durationMs = performance.now() - started;
        if (durationMs > remainingMs) {
          const reason = `synchronous source exceeded the remaining ${remainingMs}ms inspection budget by ${Math.round(durationMs - remainingMs)}ms; result discarded because synchronous reads cannot be preempted`;
          sources.push({ name, status: "failed", outcome: "timed_out", durationMs, items: [], detail: reason });
          gaps.push(`${name} ${reason}`);
          return;
        }
        recordSourceItems(name, status, durationMs, result as SourceReadResult, detail);
      }
    } catch (error) {
      const detail = error instanceof ContextSourceReadFailure ? error.safeDetail : "source lookup failed; no source content was recorded";
      sources.push({ name, status: "failed", durationMs: performance.now() - started, items: [], detail });
      gaps.push(`${name} ${detail}`);
    } finally {
      if (timeout) clearTimeout(timeout);
      if (abortListener) signal.removeEventListener("abort", abortListener);
    }
  };

  let promptComponentsAvailable = false;
  await measure("system_prompt_components", () => {
    if (typeof agent.getSystemPromptContextSources !== "function") throw new Error("system prompt source API unavailable");
    const components = agent.getSystemPromptContextSources();
    if (!components?.length) throw new Error("active system prompt source references are unavailable or stale");
    promptComponentsAvailable = true;
    return components;
  }, "partial", "content is sliced from the active prompt in memory for token estimation; only metadata and source references are retained");
  if (!promptComponentsAvailable) gaps.push("active system prompt sections could not be linked to the current message; the transcript fallback is retained as one opaque item");
  await measure("session_messages", (itemBudget) => {
    const messages: any = agent.getMessages();
    const collect = (value: any[]) => inventorySourcesFromMessagesBounded(
      promptComponentsAvailable ? value.filter((message: any, index: number) => !(index === 0 && message?.role === "system")) : value,
      { maxItems: itemBudget },
    );
    return messages && typeof messages.then === "function" ? messages.then(collect) : collect(messages);
  });
  let workspaceFingerprint: string | undefined;
  await measure("workspace_state_fingerprint", () => {
    if (typeof agent.getWorkspaceContextFingerprintResult === "function") {
      const result = agent.getWorkspaceContextFingerprintResult();
      workspaceFingerprint = result.fingerprint;
      if (!workspaceFingerprint) throw new ContextSourceReadFailure(fingerprintUnavailableDetail(result.unavailableReason));
    } else if (typeof agent.getWorkspaceContextFingerprint === "function") {
      workspaceFingerprint = agent.getWorkspaceContextFingerprint();
      if (!workspaceFingerprint) throw new ContextSourceReadFailure(fingerprintUnavailableDetail(undefined));
    } else {
      throw new ContextSourceReadFailure(fingerprintUnavailableDetail(undefined));
    }
    return [{
      sourceType: "workspace_state_fingerprint",
      sourceLocation: "repository:candidate-identity",
      scope: "repository",
      content: "bounded composite candidate identity",
      trust: "tool_output_unverified",
      retention: "session_context_inventory",
      inclusionReason: "supports equality comparison with the previous recorded workspace state; it is not evidence that repository content is correct",
      retrievalMethod: "candidate_identity",
      freshness: "current",
      freshnessRule: "computed at capture from current candidate identity; any workspace candidate change invalidates this observation",
    }];
  });
  if (typeof agent.getInferenceContextManifests === "function") {
    await measure("inference_request_manifests", () => agent.getInferenceContextManifests().map((manifest: any) => ({
        sourceType: "inference_request_manifest",
        sourceLocation: `task:inference-request:${manifest.id}`,
        scope: "task" as const,
        content: JSON.stringify({ sequence: manifest.sequence, capturedAt: manifest.capturedAt, status: manifest.status, coverage: manifest.coverage, messageCount: manifest.messages.length, toolCount: manifest.tools.count, requestEstimateTokens: manifest.budget.requestEstimateTokens }),
        trust: "persisted_unverified" as const,
        retention: "bounded_latest_24_session_records",
        inclusionReason: "client-side record of message and tool-schema arrays handed to the adapter; dispatch status does not prove provider processing",
        retrievalMethod: "agent_submit_wrapper",
        observationState: manifest.status,
        observationSequence: manifest.sequence,
        sourceRefs: manifest.messages.slice(0, 100).map((item: any) => item.sourceRef),
      })));
  } else {
    await measure("inference_request_manifests", () => [], "partial", "request manifest history is unavailable from this agent instance");
  }
  await measure("task_ledger", () => {
    const objective = agent.getObjective();
    if (!objective) return [];
    return [{ sourceType: "objective_ledger", sourceLocation: "task:objective-ledger", scope: "task", content: JSON.stringify(objective), trust: "persisted_unverified", retention: "task", inclusionReason: "pinned objective and acceptance state", retrievalMethod: "durable_task_state", freshness: "current", freshnessRule: "read from the live task ledger at inspection time", sourceRefs: objective.requirements?.map((requirement) => `requirement:${requirement.id}`) }];
  });
  await measure("plan", () => {
    const plan = agent.getActivePlan();
    return plan.length ? [{ sourceType: "active_plan", sourceLocation: "task:active-plan", scope: "task", content: JSON.stringify(plan), trust: "persisted_unverified", retention: "task", inclusionReason: "current task plan", retrievalMethod: "durable_task_state", freshness: "current", freshnessRule: "read from the live task plan at inspection time" }] : [];
  });
  await measure("durable_session_state", () => {
    if (!savedSession) return [];
    const items: ContextSourceItemInput[] = [];
    savedSession.durableNotes?.forEach((note, index) => items.push({
      sourceType: "durable_note",
      sourceLocation: `task:durable-note:${index}`,
      scope: "task",
      content: note,
      trust: "persisted_unverified",
      retention: "task",
      inclusionReason: "durable task note retained in session state",
      retrievalMethod: "session_store",
    }));
    if (savedSession.compactionProvenance) items.push({
      sourceType: "compaction_provenance",
      sourceLocation: `session:compaction:${savedSession.compactionProvenance.recordId}`,
      scope: "session",
      content: savedSession.compactionProvenance.summaryContent ?? "compaction summary; content reference only",
      trust: "persisted_unverified",
      retention: "session_archive",
      inclusionReason: "compaction record links the summary to archived predecessor messages",
      retrievalMethod: "session_store",
      sourceRefs: [savedSession.compactionProvenance.recordId, ...savedSession.compactionProvenance.predecessorIds],
    });
    return items;
  }, "partial", "saved durable notes and compaction links only; full session messages are inventoried separately");
  let changedKnowledgeCount = 0;
  await measure("project_knowledge", () => agent.getKnowledgeGraph().list().map((entry, index) => {
    const sourceLocation = `repository:knowledge:${entry.id || index + 1}`;
    const validationStatus = entry.validationStatus === "operator_reviewed_unverified" ? entry.validationStatus : "legacy_unverified";
    const updatedAt = typeof entry.updatedAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(entry.updatedAt) ? entry.updatedAt : null;
    const sourceVersion = JSON.stringify([updatedAt, validationStatus]);
    const previous = previousInventory?.items.find((item) => item.sourceType === "durable_knowledge" && item.sourceLocation === sourceLocation);
    const recordChanged = Boolean(previous?.sourceVersion !== undefined && previous.sourceVersion !== sourceVersion);
    if (recordChanged) changedKnowledgeCount++;
    return {
      sourceType: "durable_knowledge",
      sourceLocation,
      scope: "repository" as const,
      content: `${entry.category}\n${entry.key}\n${entry.value}`,
      trust: "persisted_unverified" as const,
      retention: entry.retention?.policy === "expires_at" ? `expires_at:${entry.retention.expiresAt}` : "until_deleted",
      freshness: entry.suggestionId ? "current" as const : "unknown" as const,
      freshnessRule: entry.suggestionId
        ? "accepted worktree candidate identity and source revisions were revalidated"
        : "record version and validation metadata are compared with the prior capture; underlying memory sources are not fingerprinted or revalidated, so claim freshness remains unknown",
      inclusionReason: `persistent project memory is available to the prompt builder; validation=${validationStatus}; source freshness is ${entry.suggestionId ? "current" : "unknown"}${recordChanged ? "; the prior captured record changed and is invalidated" : ""}`,
      retrievalMethod: "knowledge_graph",
      sourceVersion,
      sourceRefs: [`knowledge:${entry.id}`, ...(entry.provenance?.sourceRefs ?? [])],
    };
  }));
  await measure("knowledge_suggestions", () => knowledgeSuggestionAudit(config.workspace).map((item) => ({
    sourceType: "knowledge_suggestion",
    sourceLocation: `repository:knowledge-suggestion:${item.id}`,
    scope: "repository" as const,
    content: item.contentDigest,
    trust: "model_generated_unverified" as const,
    retention: `expires_at:${item.expiresAt}`,
    freshness: item.freshness,
    freshnessRule: "candidate identity and source record revisions are checked at inspection",
    inclusionReason: `operator review history; lifecycle state=${item.state}`,
    retrievalMethod: "knowledge_suggestion_store",
    sourceRefs: item.evidence?.map(({ ref }) => ref),
  })));
  if (changedKnowledgeCount) gaps.push(`${changedKnowledgeCount} project knowledge record changed since the previous capture; the prior memory context is invalidated and the current claim remains unverified`);
  await measure("skills", () => agent.getSkillManager().listSkills().map((skill) => ({
    sourceType: "skill_catalog_entry",
    sourceLocation: skill.isWorkspaceSkill ? `repository:skill:${path.relative(config.workspace, skill.path)}` : `profile:skill:${skill.name}`,
    scope: skill.isWorkspaceSkill ? "repository" as const : "profile" as const,
    content: `${skill.name}\n${skill.description}`,
    trust: "persisted_unverified" as const,
    retention: "skill_source_policy",
    inclusionReason: `skill catalog is eligible for prompt discovery; activation is separate${skill.trusted === false ? "; source is not trusted" : "; source trust is recorded by SkillManager"}`,
    retrievalMethod: "skill_manager",
    freshness: "unknown" as const,
    freshnessRule: skill.isWorkspaceSkill
      ? "workspace skill file content is not revalidated here; repository candidate changes invalidate this prior item"
      : "profile skill file content is not revalidated here; freshness remains unknown",
    ...(skill.isWorkspaceSkill ? { sourceRefs: [path.relative(config.workspace, skill.path)] } : {}),
  })), "partial");
  await measure("tool_schemas", () => agent.getEffectiveTools().map((tool, index) => ({
    sourceType: "tool_schema",
    sourceLocation: `request:tool:${String(tool.function?.name ?? index + 1).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80)}`,
    scope: "turn" as const,
    content: JSON.stringify(tool),
    trust: "persisted_unverified" as const,
    retention: "request_only",
    inclusionReason: "effective tools are serialized with the inference request",
    retrievalMethod: "tool_registry",
    freshness: "current" as const,
    freshnessRule: "effective runtime tool schema as observed at inspection time; invalidate after tool registry or policy changes",
  })));
  await measure("repository_state", () => {
    const info = getGitInfo(config.workspace);
    return [{ sourceType: "repository_state", sourceLocation: "repository:git-status", scope: "repository", content: JSON.stringify({ isRepo: info.isRepo, branch: info.branch, dirtyCount: info.dirtyCount }), trust: "tool_output_unverified", retention: "capture_only", inclusionReason: "current workspace state snapshot", retrievalMethod: "git_status", freshness: "current", freshnessRule: "live git status at observedAt; invalidate after any workspace or repository mutation" }];
  });

  const caps = agent.getProviderCapabilities();
  const last = agent.getLastRequestCount();
  let contextLimit: number | undefined;
  try { contextLimit = agent.getContextBudget().contextLimit; } catch { gaps.push("context budget could not be read"); }
  const snapshot = buildContextInventory({
    sessionId: host.sessionId(), taskId: agent.getTaskId(), workspace: config.workspace,
    workspaceState: compareWorkspaceState(previousInventory, workspaceFingerprint),
    sources,
    coverageGaps: gaps,
    assemblyDurationMs: performance.now() - assemblyStarted,
    maxItems,
    contextLimit,
    contextLimitSource: caps?.contextSource ?? (config.contextLimit ? "operator" : "client_default_or_unknown"),
    settledTurns: agent.getSettledTurns(),
    ...(last ? { lastRequestTokens: last.promptTokens, lastRequestTokenSource: last.source } : {}),
  });
  snapshot.metrics.assemblyDurationMs = Math.round((performance.now() - assemblyStarted) * 100) / 100;

  if (record) {
    if (!savedSession) return reply("context", "No saved session exists to attach this inventory to. Run /save first, then /context inspect --record.", false);
    sessionManager.saveSession({ ...savedSession, contextInventory: snapshot });
  }

  if (view === "inspect") {
    return json
      ? reply("context", JSON.stringify(snapshot, null, 2))
      : reply("context", `${renderContextInventoryText(snapshot)}${record ? "\n\nInventory recorded in the current session." : ""}`);
  }

  const assessment = assessContextMaturity(snapshot, {
    hasDurableKnowledge: Boolean(sources.find((source) => source.name === "project_knowledge")?.items.length),
    hasActiveSkills: Boolean(sources.find((source) => source.name === "skills")?.items.length),
  });
  return json
    ? reply("context", JSON.stringify(assessment, null, 2))
    : reply("context", renderContextMaturityText(assessment));
}

async function review(ctx: SlashContext): Promise<SlashOutcome> {
  const agent = ctx.host.app.getAgent();
  const store = agent.getEngineeringReviewStore();
  const tokens = ctx.args.trim().split(/\s+/).filter(Boolean);
  const wantsJson = tokens.includes("--json");
  const required = tokens.includes("--required");
  const force = tokens.includes("--force");

  let modelOverride: string | undefined;
  let endpointOverride: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--json" || t === "--required" || t === "--force") continue;
    if (t === "--model" && i + 1 < tokens.length) { modelOverride = tokens[++i]; continue; }
    if (t.startsWith("--model=")) { modelOverride = t.slice("--model=".length); continue; }
    if (t === "--endpoint" && i + 1 < tokens.length) { endpointOverride = tokens[++i]; continue; }
    if (t.startsWith("--endpoint=")) { endpointOverride = t.slice("--endpoint=".length); continue; }
    positional.push(t);
  }

  const head = positional[0]?.toLowerCase();

  if (head === "status") {
    const liveScope = parseDiffScope(positional[1]) ?? "session";
    const snapshot = agent.buildAnnotatedDiffSnapshot(liveScope);
    const latest = store.getLatestReport(snapshot);
    if (!latest) {
      return reply("review", wantsJson ? JSON.stringify({ present: false }) : "No engineering review has been recorded for this session yet.");
    }
    return reply("review", wantsJson ? JSON.stringify(latest, null, 2) : formatReviewReportText(latest));
  }

  if (head === "show") {
    const findingId = positional[1];
    if (!findingId) return reply("review", "Usage: /review show <finding-id> [session|turn|working|base]", false);
    const liveScope = parseDiffScope(positional[2]) ?? "session";
    const snapshot = agent.buildAnnotatedDiffSnapshot(liveScope);
    const latest = store.getLatestReport(snapshot);
    if (!latest) return reply("review", "No engineering review has been recorded for this session yet.", false);
    const formatted = formatFindingInDiffView(latest, findingId, snapshot);
    if (wantsJson) {
      const finding = latest.findings.find((f) => f.id === findingId);
      return reply("review", JSON.stringify(finding ?? { error: formatted.output }, null, 2), formatted.ok);
    }
    return reply("review", formatted.output, formatted.ok);
  }

  if (head === "mark") {
    const findingId = positional[1];
    const statusRaw = positional[2]?.toLowerCase() as ReviewFindingDispositionStatus | undefined;
    const reason = positional.slice(3).join(" ").trim() || undefined;
    if (!findingId || !statusRaw || !["addressed", "accepted_as_risk", "unresolved"].includes(statusRaw)) {
      return reply(
        "review",
        "Usage: /review mark <finding-id> <addressed|accepted_as_risk|unresolved> [reason]",
        false,
      );
    }
    const res = store.markFindingDisposition(findingId, statusRaw, reason, "operator", agent.getObjective());
    if (!res.ok) return reply("review", res.error || "Could not update finding disposition.", false);
    if (agent.getObjective() && agent.durable) {
      try {
        agent.checkpointDurableState();
        ctx.host.saveSession?.();
      } catch {}
    }
    if (wantsJson) return reply("review", JSON.stringify(res.finding, null, 2));
    return reply(
      "review",
      `Marked finding ${findingId} as '${statusRaw}'${res.finding?.disposition.reason ? ` (${res.finding.disposition.reason})` : ""}.`,
    );
  }

  let scope: DiffReviewScope = "session";
  let selectedFiles: string[] | undefined;
  if (head === "files") {
    selectedFiles = positional.slice(1);
    if (!selectedFiles.length) {
      return reply("review", "Usage: /review files <path...> [session|working|base]", false);
    }
    const maybeScope = parseDiffScope(selectedFiles[selectedFiles.length - 1]);
    if (maybeScope && selectedFiles.length > 1) {
      scope = maybeScope;
      selectedFiles = selectedFiles.slice(0, -1);
    } else {
      scope = "working";
    }
  } else if (head) {
    const parsedScope = parseDiffScope(head);
    if (!parsedScope) {
      return reply(
        "review",
        `Unknown /review subcommand '${positional[0]}'. Usage: /review [session|turn|working|base|files <path...>|status|show <finding-id>|mark <finding-id> <addressed|accepted_as_risk|unresolved> [reason]] [--model <m>] [--required] [--force] [--json]`,
        false,
      );
    }
    scope = parsedScope;
  }

  const report = await agent.runEngineeringReview({
    scope,
    selectedFiles,
    required,
    force,
    signal: ctx.signal,
    ...(modelOverride || endpointOverride ? { reviewerTarget: { ...(modelOverride ? { model: modelOverride } : {}), ...(endpointOverride ? { endpoint: endpointOverride } : {}) } } : {}),
  });
  return reply(
    "review",
    wantsJson ? JSON.stringify(report, null, 2) : formatReviewReportText(report),
    report.verdict !== "unable_to_review",
  );
}

export const WORKSPACE_HANDLERS: Record<string, SlashHandler> = {
  diff,
  review,
  git: gitStatus,
  stage,
  commit,
  checkpoint,
  checkpoints,
  undo,
  worktree,
  audit,
  test,
  copy,
  paste,
  context,
};
