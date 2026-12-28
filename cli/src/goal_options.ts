/*
 * Reference coding (XERJ, local node): searched "parse duration flag value quoted argument" with
 * --prefix goose, opencode and codex. Hits: opencode packages/stats parseFlags (flag loop that rejects
 * non-flag arguments), codex-rs shell-command quoting (shell-aware tokenising); nothing reusable for
 * duration grammar or a prefix-only option scanner.
 * Adopted: the flag loop shape (name, then value, fail on the first unknown) and the lesson that quoting
 * is decoded once by the tokenizer, never re-parsed. Borrowed from this repo: parseBatchWords for
 * subcommand operands so existing /goal subcommands split exactly as before.
 * Rejected: shell-grade parsing (expansion, globbing, $VAR, backticks) and regex-driven option scanning
 * (backtracking risk); a hand-written single-pass scanner is used instead.
 */
import { parseBatchWords } from "./batch.js";

export const GOAL_MAX_OBJECTIVE_CHARS = 24_000;
export const GOAL_MAX_VERIFY_CHECKS = 16;
export const GOAL_MAX_VERIFY_BYTES = 4096;
export const GOAL_MAX_TURNS = 5000;
export const GOAL_MAX_TIMEOUT_MS = 72 * 3_600_000;
export const GOAL_MAX_CHECK_TIMEOUT_MS = 3_600_000;
export const GOAL_DEFAULT_CHECK_TIMEOUT_MS = 5 * 60_000;
/** Worst case for 16 checks: 4096 bytes each with every character escaped, plus 32 characters of flag syntax. */
export const GOAL_OPTION_ALLOWANCE_CHARS = GOAL_MAX_VERIFY_CHECKS * (2 * GOAL_MAX_VERIFY_BYTES + 32);
export const GOAL_MAX_ARGS_CHARS = GOAL_MAX_OBJECTIVE_CHARS + GOAL_OPTION_ALLOWANCE_CHARS;

export const GOAL_USAGE = [
  "Usage: /goal [--verify <command>]... [--max-turns N] [--max-tokens N] [--timeout 30m] [--check-timeout 5m] [--time-limit minutes] [--] <objective>",
  "       --check-timeout requires at least one --verify command; verified goals need a branch checkout in Git",
  "       /goal status [id] | list | show <id>",
  "       /goal pause [id] | resume [id] [--retry | --rebaseline] | cancel [id]",
  "       /goal requirements [goal-id [unit-id]] | evidence [id]",
  "       /goal requirements accept <goal-id> <requirement-id> [<unit-id>]",
  "       /goal requirements descope <goal-id> <requirement-id> <reason>",
].join("\n");

export type GoalSubcommandName = "status" | "list" | "show" | "pause" | "resume" | "cancel" | "evidence" | "requirements";

export interface GoalStartOptions {
  readonly verify?: readonly string[];
  readonly maxTurns?: number;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  readonly checkTimeoutMs: number;
  /** True when --check-timeout was given, even with the default value. */
  readonly checkTimeoutExplicit?: boolean;
  readonly timeLimitMinutes?: number;
}

export type GoalCommandLine =
  | { readonly kind: "start"; readonly objective: string; readonly options: GoalStartOptions }
  | { readonly kind: "subcommand"; readonly name: GoalSubcommandName; readonly operands: readonly string[] }
  | { readonly kind: "error"; readonly code: string; readonly message: string };

type GoalError = Extract<GoalCommandLine, { kind: "error" }>;
type Draft = { -readonly [K in keyof GoalStartOptions]: K extends "verify" ? string[] | undefined : GoalStartOptions[K] };
type Handler = (draft: Draft, value: string, limits: GoalLimits) => GoalError | undefined;
interface GoalLimits { maxTotalTokens: number }
interface Word { value: string; end: number }

const SUBCOMMANDS: ReadonlySet<string> = new Set(["status", "list", "show", "pause", "resume", "cancel", "requirements", "evidence"]);
const SINGLETONS: ReadonlySet<string> = new Set(["max-turns", "max-tokens", "timeout", "check-timeout", "time-limit"]);

function fail(code: string, message: string): GoalError {
  return { kind: "error", code, message };
}

/** Short, control-character-escaped excerpt of user input for error messages. */
function snippet(text: string): string {
  const chars = Array.from(text.slice(0, 120));
  let out = "";
  for (const char of chars.slice(0, 40)) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2060 && code <= 0x206f) || code === 0xfeff
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : char;
  }
  return `'${out}${chars.length > 40 || text.length > 120 ? "..." : ""}'`;
}

const isWs = (char: string | undefined): boolean => char !== undefined && /\s/u.test(char);

function skipWs(text: string, from: number): number {
  let i = from;
  while (i < text.length && isWs(text[i])) i++;
  return i;
}

function unmatched(text: string, from: number): GoalError {
  void text; void from; // never echo the value: a --verify command can carry an inline secret
  return fail("unmatched_quote", "Unmatched quote in a /goal option value.");
}

/** Reads quoted and unquoted segments up to unquoted whitespace. Decodes once; performs no expansion. */
function readWord(text: string, from: number): Word | GoalError {
  let i = from;
  let value = "";
  while (i < text.length && !isWs(text[i])) {
    const char = text[i];
    if (char === "\\") return fail("unquoted_backslash", "A backslash in a /goal option value must be inside quotes.");
    if (char !== "'" && char !== '"') { value += char; i++; continue; }
    if (char === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) return unmatched(text, from);
      value += text.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    const end = readDouble(text, i + 1);
    if (!end) return unmatched(text, from);
    value += end.value;
    i = end.end;
  }
  return { value, end: i };
}

function readDouble(text: string, from: number): Word | undefined {
  let value = "";
  for (let i = from; i < text.length; i++) {
    const char = text[i];
    if (char === '"') return { value, end: i + 1 };
    const next = text[i + 1];
    if (char === "\\" && (next === '"' || next === "\\")) { value += next; i++; continue; }
    value += char;
  }
  return undefined;
}

function parseCount(value: string): number | GoalError {
  if (!/^[0-9]+$/.test(value)) return fail("invalid_integer", `Expected a decimal integer, got ${snippet(value)}.`);
  if (value.length > 1 && value.startsWith("0")) return fail("leading_zero", `Leading zeros are not allowed: ${snippet(value)}.`);
  const n = Number(value);
  if (!Number.isSafeInteger(n)) return fail("unsafe_integer", `Integer out of safe range: ${snippet(value)}.`);
  return n;
}

function boundedCount(value: string, max: number, label: string): number | GoalError {
  const n = parseCount(value);
  if (typeof n !== "number") return n;
  return n >= 1 && n <= max ? n : fail("out_of_range", `${label} must be from 1 to ${max}.`);
}

function parseDurationMs(value: string, maxMs: number, label: string): number | GoalError {
  const match = /^([1-9][0-9]{0,15})([smh])$/.exec(value);
  if (!match) return fail("invalid_duration", `${label} must be a positive integer with unit s, m or h, got ${snippet(value)}.`);
  const unit = match[2] === "s" ? 1000 : match[2] === "m" ? 60_000 : 3_600_000;
  const ms = Number(match[1]) * unit;
  return ms <= maxMs ? ms : fail("out_of_range", `${label} must be at most ${maxMs / 3_600_000}h.`);
}

function setNumber<K extends "maxTurns" | "maxTokens" | "timeoutMs" | "checkTimeoutMs">(draft: Draft, key: K, parsed: number | GoalError): GoalError | undefined {
  if (typeof parsed !== "number") return parsed;
  draft[key] = parsed;
  return undefined;
}

const VERIFY_CONTROL = new RegExp(`[\\u0000-\\u0008\\u000a-\\u001f\\u007f-\\u009f${String.fromCharCode(0x2028, 0x2029)}]`);

function addVerify(draft: Draft, raw: string): GoalError | undefined {
  if (raw.includes("\0")) return fail("nul", "A NUL character is not allowed in a --verify command.");
  const value = raw.trim();
  if (value === "") return fail("empty_command", "--verify requires a non-empty command.");
  if (VERIFY_CONTROL.test(value)) return fail("control_character", "A --verify command must be one line without control characters.");
  if (Buffer.byteLength(value, "utf8") > GOAL_MAX_VERIFY_BYTES) return fail("command_too_long", `A --verify command may be at most ${GOAL_MAX_VERIFY_BYTES} bytes.`);
  const list = draft.verify ?? (draft.verify = []);
  if (list.length >= GOAL_MAX_VERIFY_CHECKS) return fail("too_many_checks", `At most ${GOAL_MAX_VERIFY_CHECKS} --verify checks are allowed.`);
  list.push(value);
  return undefined;
}

function setTimeLimit(draft: Draft, value: string): GoalError | undefined {
  const minutes = /^[0-9]+(?:\.[0-9]+)?$/.test(value) ? Number(value) : Number.NaN;
  const ms = minutes * 60_000;
  if (!Number.isFinite(minutes) || ms < 1000 || ms > GOAL_MAX_TIMEOUT_MS) {
    return fail("invalid_time_limit", `--time-limit expects a positive number of minutes, got ${snippet(value)}.`);
  }
  draft.timeLimitMinutes = minutes;
  return undefined;
}

const HANDLERS: Readonly<Record<string, Handler>> = {
  verify: (d, v) => addVerify(d, v),
  "max-turns": (d, v) => setNumber(d, "maxTurns", boundedCount(v, GOAL_MAX_TURNS, "--max-turns")),
  "max-tokens": (d, v, l) => setNumber(d, "maxTokens", boundedCount(v, l.maxTotalTokens, "--max-tokens")),
  timeout: (d, v) => setNumber(d, "timeoutMs", parseDurationMs(v, GOAL_MAX_TIMEOUT_MS, "--timeout")),
  "check-timeout": (d, v) => {
    const error = setNumber(d, "checkTimeoutMs", parseDurationMs(v, GOAL_MAX_CHECK_TIMEOUT_MS, "--check-timeout"));
    if (!error) d.checkTimeoutExplicit = true;
    return error;
  },
  "time-limit": (d, v) => setTimeLimit(d, v),
};

interface Scan { draft: Draft; flags: number; pos: number; explicitEnd: boolean }

/** Consumes one leading flag at `pos`; returns the position after its value. */
function scanFlag(text: string, pos: number, scan: Scan, seen: Set<string>, limits: GoalLimits): number | GoalError {
  let tokenEnd = pos;
  while (tokenEnd < text.length && !isWs(text[tokenEnd])) tokenEnd++;
  const eq = text.indexOf("=", pos);
  const hasEq = eq >= 0 && eq < tokenEnd;
  const name = text.slice(pos + 2, hasEq ? eq : tokenEnd);
  const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : undefined;
  if (!handler) return fail("unknown_option", `Unknown /goal option ${snippet(`--${name}`)}.`);
  if (SINGLETONS.has(name) && seen.has(name)) return fail("duplicate_option", `--${name} may be given only once.`);
  if ((name === "timeout" && seen.has("time-limit")) || (name === "time-limit" && seen.has("timeout"))) {
    return fail("conflicting_options", "--timeout and --time-limit set the same limit; give only one.");
  }
  seen.add(name);
  const valueStart = hasEq ? eq + 1 : skipWs(text, tokenEnd);
  if (!hasEq && (valueStart >= text.length || (text.startsWith("--", valueStart) && isFlagLike(text, valueStart)))) {
    return fail("missing_value", `--${name} requires a value.`);
  }
  const word = readWord(text, valueStart);
  if ("kind" in word) return word;
  const error = handler(scan.draft, word.value, limits);
  if (error) return error;
  scan.flags++;
  return word.end;
}

/** An unquoted value that starts with `--` is treated as a missing value, not as data. */
function isFlagLike(text: string, at: number): boolean {
  return text[at] === "-" && text[at + 1] === "-";
}

function scanOptions(text: string, limits: GoalLimits): Scan | GoalError {
  const scan: Scan = { draft: { checkTimeoutMs: GOAL_DEFAULT_CHECK_TIMEOUT_MS } as Draft, flags: 0, pos: 0, explicitEnd: false };
  const seen = new Set<string>();
  let pos = skipWs(text, 0);
  while (text.startsWith("--", pos)) {
    const after = text[pos + 2];
    if (after === undefined || isWs(after)) {
      scan.explicitEnd = true;
      pos = skipWs(text, pos + 2);
      break;
    }
    const next = scanFlag(text, pos, scan, seen, limits);
    if (typeof next !== "number") return next;
    pos = skipWs(text, next);
  }
  scan.pos = pos;
  return scan;
}

/** Arity checks copied from executeGoalCommand so wiring keeps its exact messages. */
function subcommandUsage(name: string, words: readonly string[]): string | undefined {
  if (name === "list") return words.length === 1 ? undefined : "Usage: /goal list";
  if (name === "status" || name === "show" || name === "evidence") {
    return (name === "show" && words.length !== 2) || words.length > 2 ? `Usage: /goal ${name}${name === "show" ? " <id>" : " [id]"}` : undefined;
  }
  if (name === "requirements") return requirementsUsage(words);
  if (name === "resume") {
    // `--retry` allows one more attempt after a stall; `--rebaseline` adopts the reviewed workspace as the new baseline.
    const flags = words.slice(1).filter((word) => word.startsWith("--"));
    const known = flags.every((flag) => flag === "--retry" || flag === "--rebaseline");
    return known && flags.length <= 1 && words.length - flags.length <= 2 ? undefined : "Usage: /goal resume [id] [--retry | --rebaseline]";
  }
  return words.length > 2 ? `Usage: /goal ${name} [id]` : undefined;
}

function requirementsUsage(words: readonly string[]): string | undefined {
  const action = words[1]?.toLowerCase();
  if (action === "accept") return words.length === 4 || words.length === 5 ? undefined : "Usage: /goal requirements accept <goal-id> <requirement-id> [<unit-id>]";
  if (action === "descope") return words.length >= 5 ? undefined : "Usage: /goal requirements descope <goal-id> <requirement-id> <reason>";
  if (words.length === 3) return undefined;
  return words.length > 2 ? "Usage: /goal requirements [goal-id [unit-id]]" : undefined;
}

function parseSubcommand(text: string, name: string): GoalCommandLine {
  let words: string[];
  try { words = parseBatchWords(text); }
  catch { return fail("invalid_quoting", `Unmatched quote or trailing escape in /goal ${name} arguments.`); }
  const usage = subcommandUsage(name, words);
  if (usage) return fail("usage", usage);
  return { kind: "subcommand", name: name as GoalSubcommandName, operands: words.slice(1) };
}

function parseObjective(text: string, draft: Draft): GoalCommandLine {
  const objective = text.trim();
  if (!objective) return fail("objective_required", "An objective is required.\n" + GOAL_USAGE);
  if (objective.length > GOAL_MAX_OBJECTIVE_CHARS) return fail("objective_too_long", `goal objective exceeds ${GOAL_MAX_OBJECTIVE_CHARS.toLocaleString("en-US")} characters`);
  return { kind: "start", objective, options: { ...draft } };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function parseUnfrozen(args: string, limits: GoalLimits): GoalCommandLine {
  if (typeof args !== "string") return fail("invalid_input", "/goal arguments must be a string.");
  if (args.length > GOAL_MAX_ARGS_CHARS) return fail("args_too_long", `/goal arguments exceed ${GOAL_MAX_ARGS_CHARS} characters.`);
  if (args.includes("\0")) return fail("nul", "A NUL character is not allowed in /goal arguments.");
  if (!Number.isSafeInteger(limits.maxTotalTokens) || limits.maxTotalTokens < 1) return fail("invalid_limits", "maxTotalTokens must be a positive safe integer.");
  if (!args.trim()) return fail("empty", GOAL_USAGE);
  const scan = scanOptions(args, limits);
  if ("kind" in scan) return scan;
  const rest = args.slice(scan.pos);
  const first = scan.explicitEnd ? undefined : /^\S+/u.exec(rest)?.[0].toLowerCase();
  const subcommandAllowed = first !== undefined && SUBCOMMANDS.has(first);
  if (subcommandAllowed && scan.flags > 0) return fail("options_not_applicable", `Options cannot be combined with /goal ${first}; a start option does not change an existing goal.`);
  if (subcommandAllowed) return parseSubcommand(rest, first);
  if (scan.flags > 0 || scan.explicitEnd) return parseObjective(rest, scan.draft);
  return parseObjective(args, scan.draft);
}

/**
 * Pure parser for `/goal` arguments. Options are recognised only as a leading prefix; a standalone `--`
 * ends option and subcommand recognition. The result is deeply frozen.
 */
export function parseGoalCommandLine(args: string, limits: { maxTotalTokens: number }): GoalCommandLine {
  return deepFreeze(parseUnfrozen(args, limits));
}
