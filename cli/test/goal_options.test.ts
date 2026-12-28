import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseBatchWords } from "../src/batch.js";
import {
  GOAL_MAX_ARGS_CHARS,
  GOAL_USAGE,
  parseGoalCommandLine,
  type GoalCommandLine,
} from "../src/goal_options.js";
import {
  admitGoalContract,
  createGoalRecord,
  projectGoal,
  reduceGoalEvent,
  type GoalEvent,
} from "../src/goal_reducer.js";

const LIMITS = { maxTotalTokens: 1_000_000 };
const parse = (args: string, limits = LIMITS): GoalCommandLine => parseGoalCommandLine(args, limits);

function start(args: string): Extract<GoalCommandLine, { kind: "start" }> {
  const result = parse(args);
  assert.equal(result.kind, "start", JSON.stringify(result));
  return result as Extract<GoalCommandLine, { kind: "start" }>;
}

function code(args: string): string {
  const result = parse(args);
  assert.equal(result.kind, "error", `expected error for ${JSON.stringify(args)} got ${JSON.stringify(result)}`);
  return (result as Extract<GoalCommandLine, { kind: "error" }>).code;
}

const q = (text: string) => `"${text}"`;

test("accept table", () => {
  const rows: Array<[string, string, Record<string, unknown>]> = [
    ["bare objective", "fix the parser", {}],
    ["objective with surrounding space", "   fix the parser  \n", { objective: "fix the parser" }],
    ["verify double", `--verify ${q("npm test")} -- go`, { verify: ["npm test"] }],
    ["verify single", `--verify 'npm test' -- go`, { verify: ["npm test"] }],
    ["verify unquoted", `--verify make -- go`, { verify: ["make"] }],
    ["verify equals", `--verify=${q("npm test")} -- go`, { verify: ["npm test"] }],
    ["verify equals unquoted", `--verify=make -- go`, { verify: ["make"] }],
    ["verify repeated keeps order", `--verify a --verify b --verify c -- go`, { verify: ["a", "b", "c"] }],
    ["max-turns", `--max-turns 6 go`, { maxTurns: 6 }],
    ["max-turns equals", `--max-turns=6 go`, { maxTurns: 6 }],
    ["max-turns min", `--max-turns 1 go`, { maxTurns: 1 }],
    ["max-turns max", `--max-turns 5000 go`, { maxTurns: 5000 }],
    ["max-tokens", `--max-tokens 120000 go`, { maxTokens: 120000 }],
    ["max-tokens at limit", `--max-tokens 1000000 go`, { maxTokens: 1_000_000 }],
    ["timeout s", `--timeout 90s go`, { timeoutMs: 90_000 }],
    ["timeout m", `--timeout 30m go`, { timeoutMs: 1_800_000 }],
    ["timeout h", `--timeout 2h go`, { timeoutMs: 7_200_000 }],
    ["timeout 72h", `--timeout 72h go`, { timeoutMs: 259_200_000 }],
    ["timeout 4320m", `--timeout 4320m go`, { timeoutMs: 259_200_000 }],
    ["check-timeout default", `go`, { checkTimeoutMs: 300_000 }],
    ["check-timeout 3m", `--check-timeout 3m go`, { checkTimeoutMs: 180_000 }],
    ["check-timeout 1h", `--check-timeout 1h go`, { checkTimeoutMs: 3_600_000 }],
    ["check-timeout 60m", `--check-timeout 60m go`, { checkTimeoutMs: 3_600_000 }],
    ["legacy time-limit", `--time-limit 30 go`, { timeLimitMinutes: 30 }],
    ["legacy time-limit fractional", `--time-limit 0.5 go`, { timeLimitMinutes: 0.5 }],
    ["legacy flags then dash dash", `--max-turns 3 --time-limit 10 -- go`, { maxTurns: 3, timeLimitMinutes: 10 }],
    ["spec example", `--verify "npm test" --verify "npm run build" --max-turns 6 --max-tokens 120000 --timeout 30m -- Fix parser failures and preserve documented API behavior`, { verify: ["npm test", "npm run build"], maxTurns: 6, maxTokens: 120000, timeoutMs: 1_800_000, objective: "Fix parser failures and preserve documented API behavior" }],
    ["flags without dash dash", `--verify x --max-turns 2 do the thing`, { verify: ["x"], maxTurns: 2, objective: "do the thing" }],
    ["tab separators", `--verify\tx\t--\tgo`, { verify: ["x"], objective: "go" }],
    ["NBSP separators", `--verify\u00a0x\u00a0--\u00a0go`, { verify: ["x"], objective: "go" }],
    ["CRLF separators", `--max-turns 2\r\n--\r\ngo`, { maxTurns: 2, objective: "go" }],
    ["unicode verify", `--verify "echo é日本" -- go`, { verify: ["echo é日本"] }],
    ["leading dashes in objective without flags", `-x fix`, { objective: "-x fix" }],
    ["flag-like word later in objective", `fix --verify bug`, { objective: "fix --verify bug" }],
    ["objective starting with subcommand word after dash dash", `-- status of build`, { objective: "status of build" }],
  ];
  assert.ok(rows.length >= 25);
  for (const [name, input, expected] of rows) {
    const result = start(input);
    const { objective, ...options } = expected;
    if (objective !== undefined) assert.equal(result.objective, objective, name);
    for (const [key, value] of Object.entries(options)) assert.deepEqual((result.options as Record<string, unknown>)[key], value, `${name}: ${key}`);
  }
});

test("absent options are omitted and the check timeout defaults", () => {
  const result = start("go");
  assert.deepEqual({ ...result.options }, { checkTimeoutMs: 300_000 });
});

test("reject table with codes", () => {
  const over = (n: number) => "x".repeat(n);
  const rows: Array<[string, string]> = [
    ["--bogus go", "unknown_option"],
    ["--Verify x go", "unknown_option"],
    ["--verify= -- go", "empty_command"],
    ["--verifyx y go", "unknown_option"],
    ["--verify", "missing_value"],
    ["--verify   ", "missing_value"],
    ["--verify --max-turns 3 go", "missing_value"],
    ["--max-turns", "missing_value"],
    ['--verify "" -- go', "empty_command"],
    ['--verify "   " -- go', "empty_command"],
    ["--verify '' -- go", "empty_command"],
    ["--verify \"a\0b\" -- go", "nul"],
    ["--verify a -- go\0", "nul"],
    ["go\0", "nul"],
    ['--verify "unterminated -- go', "unmatched_quote"],
    ["--verify 'unterminated -- go", "unmatched_quote"],
    ['--verify "a\\" -- go', "unmatched_quote"],
    ["--max-turns 1 --max-turns 2 go", "duplicate_option"],
    ["--max-tokens 1 --max-tokens 2 go", "duplicate_option"],
    ["--timeout 1m --timeout 2m go", "duplicate_option"],
    ["--check-timeout 1m --check-timeout 2m go", "duplicate_option"],
    ["--time-limit 1 --time-limit 2 go", "duplicate_option"],
    ["--max-turns 1 --max-turns=2 go", "duplicate_option"],
    ["--timeout 5 go", "invalid_duration"],
    ["--timeout 5x go", "invalid_duration"],
    ["--timeout 1.5m go", "invalid_duration"],
    ["--timeout -1m go", "invalid_duration"],
    ["--timeout 0m go", "invalid_duration"],
    ["--timeout +5m go", "invalid_duration"],
    ["--timeout 1e3s go", "invalid_duration"],
    ["--timeout m go", "invalid_duration"],
    ["--timeout 05m go", "invalid_duration"],
    ["--timeout 5M go", "invalid_duration"],
    ["--timeout 5ms go", "invalid_duration"],
    ["--timeout 5d go", "invalid_duration"],
    ["--timeout 99999999999999999999h go", "invalid_duration"],
    ["--timeout 73h go", "out_of_range"],
    ["--timeout 4321m go", "out_of_range"],
    ["--timeout 259201s go", "out_of_range"],
    ["--check-timeout 61m go", "out_of_range"],
    ["--check-timeout 2h go", "out_of_range"],
    ["--check-timeout 3601s go", "out_of_range"],
    ["--check-timeout 0s go", "invalid_duration"],
    ["--max-turns 0 go", "out_of_range"],
    ["--max-turns 5001 go", "out_of_range"],
    ["--max-turns -1 go", "invalid_integer"],
    ["--max-turns 1e3 go", "invalid_integer"],
    ["--max-turns 0x10 go", "invalid_integer"],
    ["--max-turns 1.5 go", "invalid_integer"],
    ["--max-turns abc go", "invalid_integer"],
    ["--max-turns +3 go", "invalid_integer"],
    ['--max-turns "" go', "invalid_integer"],
    ["--max-turns 007 go", "leading_zero"],
    ["--max-turns 00 go", "leading_zero"],
    ["--max-turns=\" 12\" go", "invalid_integer"],
    ["--max-tokens 9007199254740993 go", "unsafe_integer"],
    ["--max-tokens 99999999999999999999999 go", "unsafe_integer"],
    ["--max-tokens 1000001 go", "out_of_range"],
    ["--max-tokens 0 go", "out_of_range"],
    ["--max-tokens 1e3 go", "invalid_integer"],
    ["--time-limit 0 go", "invalid_time_limit"],
    ["--time-limit -5 go", "invalid_time_limit"],
    ["--time-limit abc go", "invalid_time_limit"],
    ["--time-limit 1e3 go", "invalid_time_limit"],
    ["--time-limit 0x10 go", "invalid_time_limit"],
    ["--time-limit Infinity go", "invalid_time_limit"],
    [`--time-limit ${"9".repeat(400)} go`, "invalid_time_limit"],
    [Array.from({ length: 17 }, () => "--verify x").join(" ") + " -- go", "too_many_checks"],
    [`--verify ${over(4097)} -- go`, "command_too_long"],
    [`--verify ${"é".repeat(2049)} -- go`, "command_too_long"],
    ["--verify x", "objective_required"],
    ["--verify x --", "objective_required"],
    ["--", "objective_required"],
    ["--max-turns 3 --  \n ", "objective_required"],
    ["", "empty"],
    ["   \n\t ", "empty"],
    [`${over(GOAL_MAX_ARGS_CHARS + 1)}`, "args_too_long"],
    [`${over(24_001)}`, "objective_too_long"],
    [`--verify x -- ${over(24_001)}`, "objective_too_long"],
    ["list extra", "usage"],
    ["show", "usage"],
    ["show a b", "usage"],
    ["status a b", "usage"],
    ["status 'unclosed", "invalid_quoting"],
  ];
  assert.ok(rows.length >= 45);
  for (const [input, expected] of rows) assert.equal(code(input), expected, JSON.stringify(input.slice(0, 80)));
});

test("limits at N-1, N and N+1", () => {
  const verify = (n: number) => Array.from({ length: n }, (_, i) => `--verify c${i}`).join(" ") + " -- go";
  assert.equal(start(verify(15)).options.verify?.length, 15);
  assert.equal(start(verify(16)).options.verify?.length, 16);
  assert.equal(code(verify(17)), "too_many_checks");

  const bytes = (n: number) => `--verify ${"a".repeat(n)} -- go`;
  assert.equal(start(bytes(4095)).options.verify?.[0]?.length, 4095);
  assert.equal(start(bytes(4096)).options.verify?.[0]?.length, 4096);
  assert.equal(code(bytes(4097)), "command_too_long");
  assert.equal(start(`--verify ${"é".repeat(2048)} -- go`).options.verify?.[0]?.length, 2048);
  assert.equal(code(`--verify ${"é".repeat(2048)}a -- go`), "command_too_long");

  for (const [n, ok] of [[4999, true], [5000, true], [5001, false]] as const) {
    assert.equal(parse(`--max-turns ${n} go`).kind, ok ? "start" : "error", `turns ${n}`);
  }
  const limits = { maxTotalTokens: 777 };
  assert.equal(parseGoalCommandLine("--max-tokens 776 go", limits).kind, "start");
  assert.equal(parseGoalCommandLine("--max-tokens 777 go", limits).kind, "start");
  assert.equal(parseGoalCommandLine("--max-tokens 778 go", limits).kind, "error");

  assert.equal(parse("--timeout 71h go").kind, "start");
  assert.equal(parse("--timeout 72h go").kind, "start");
  assert.equal(parse("--timeout 4321m go").kind, "error");
  assert.equal(parse("--timeout 259199s go").kind, "start");
  assert.equal(parse("--timeout 259201s go").kind, "error");
  assert.equal(parse("--check-timeout 59m go").kind, "start");
  assert.equal(parse("--check-timeout 1h go").kind, "start");
  assert.equal(parse("--check-timeout 3601s go").kind, "error");

  assert.equal(start(`${"x".repeat(23_999)}`).objective.length, 23_999);
  assert.equal(start(`${"x".repeat(24_000)}`).objective.length, 24_000);
  assert.equal(code(`${"x".repeat(24_001)}`), "objective_too_long");
  assert.equal(start(`  ${"x".repeat(24_000)}  `).objective.length, 24_000, "limit applies after trim");
});

test("no shell expansion", () => {
  const rows: Array<[string, string]> = [
    ['--verify "echo $HOME" -- go', "echo $HOME"],
    ["--verify 'echo $HOME' -- go", "echo $HOME"],
    ["--verify echo$HOME -- go", "echo$HOME"],
    ['--verify "echo `whoami`" -- go', "echo `whoami`"],
    ['--verify "echo $(whoami)" -- go', "echo $(whoami)"],
    ['--verify "ls *.ts" -- go', "ls *.ts"],
    ["--verify ~ -- go", "~"],
    ['--verify "cat ~/x" -- go', "cat ~/x"],
    ["--verify ${HOME} -- go", "${HOME}"],
    ['--verify "a && b | c; d > e" -- go', "a && b | c; d > e"],
    ['--verify "echo \\$HOME" -- go', "echo \\$HOME"],
    ['--verify "a\\\\b" -- go', "a\\b"],
    ['--verify "say \\"hi\\"" -- go', 'say "hi"'],
    ["--verify 'it\\' -- go", "it\\"],
    ["--verify \"it's\" -- go", "it's"],
    ["--verify 'say \"hi\"' -- go", 'say "hi"'],
    ['--verify "a"b\'c\' -- go', "abc"],
    ["--verify 'C:\\dir\\file' -- go", "C:\\dir\\file"],
    ["--verify %PATH% -- go", "%PATH%"],
  ];
  for (const [input, expected] of rows) assert.equal(start(input).options.verify?.[0], expected, input);
  assert.equal(start('go $HOME `x` $(y) *.ts ~').objective, "go $HOME `x` $(y) *.ts ~");
});

test("objective preservation", () => {
  assert.equal(start('--verify x -- Say "hi" and \'bye\'').objective, 'Say "hi" and \'bye\'');
  assert.equal(start("--verify x -- Line1\nLine2\r\n  Line3").objective, "Line1\nLine2\r\n  Line3");
  assert.equal(start("--verify x -- MiXeD CaSe").objective, "MiXeD CaSe");
  assert.equal(start("--verify x -- --verify y --max-turns 3").objective, "--verify y --max-turns 3");
  assert.equal(start("--verify x -- -- inner").objective, "-- inner");
  assert.equal(start("--verify x -- a -- b").objective, "a -- b");
  assert.equal(start("--verify x -- --").objective, "--");
  assert.equal(start("-- -rf things").objective, "-rf things");
  assert.equal(start("--verify x --    spaced   words  ").objective, "spaced   words");
  assert.equal(start("fix `a` \"unclosed").objective, "fix `a` \"unclosed");
  assert.equal(start("--verify x -- \\ back\\slash").objective, "\\ back\\slash");
  assert.equal(start("--verify x -- 日本語 \u{1F600}").objective, "日本語 \u{1F600}");
  assert.equal(start("lone -- inside").objective, "lone -- inside");
  assert.equal(start("--verify x -- a\u00a0b").objective, "a\u00a0b");
  assert.equal(start("\u00a0\u2003 padded objective \u3000").objective, "padded objective");
  assert.equal(start("--verify x --\n multi\nline").objective, "multi\nline");
  assert.equal(start("fix --verify bug").options.verify, undefined);
  assert.equal(start("fix --max-turns 3").options.maxTurns, undefined);
});

test("subcommand words and the double dash", () => {
  assert.equal(start("-- status").objective, "status");
  assert.equal(start("-- list everything now").objective, "list everything now");
  assert.equal(code("--verify x status"), "options_not_applicable");
  assert.equal(start("--verify x -- status").objective, "status");
  assert.equal(code("--timeout 1m pause the world"), "options_not_applicable");
  assert.equal(start("--timeout 1m -- pause the world").objective, "pause the world");
});

test("compatibility with the current executeGoalCommand parsing", () => {
  // 1. bare subcommands
  assert.deepEqual(parse("list"), { kind: "subcommand", name: "list", operands: [] });
  assert.deepEqual(parse("  STATUS  "), { kind: "subcommand", name: "status", operands: [] });
  // 2. optional and required ids, same word splitting as parseBatchWords
  assert.deepEqual(parse("status g-1"), { kind: "subcommand", name: "status", operands: ["g-1"] });
  assert.deepEqual(parse('show "g 1"'), { kind: "subcommand", name: "show", operands: ["g 1"] });
  assert.deepEqual(parse("evidence"), { kind: "subcommand", name: "evidence", operands: [] });
  for (const input of ["requirements descope g r 'because it is out'", "pause 'a b'", "requirements accept g\\ x r"]) {
    const words = parseBatchWords(input);
    assert.deepEqual([...(parse(input) as { operands: string[] }).operands], words.slice(1), input);
  }
  // 3. arity errors use the existing usage strings
  const arity: Array<[string, string]> = [
    ["list x", "Usage: /goal list"],
    ["show", "Usage: /goal show <id>"],
    ["show a b", "Usage: /goal show <id>"],
    ["status a b", "Usage: /goal status [id]"],
    ["evidence a b", "Usage: /goal evidence [id]"],
    ["pause a b", "Usage: /goal pause [id]"],
    ["resume a b", "Usage: /goal resume [id] [--retry | --rebaseline]"],
    ["resume a --force", "Usage: /goal resume [id] [--retry | --rebaseline]"],
    ["resume a --retry --rebaseline", "Usage: /goal resume [id] [--retry | --rebaseline]"],
    ["cancel a b", "Usage: /goal cancel [id]"],
    ["requirements a b c", "Usage: /goal requirements [goal-id [unit-id]]"],
    ["requirements accept g", "Usage: /goal requirements accept <goal-id> <requirement-id> [<unit-id>]"],
    ["requirements accept g r u x", "Usage: /goal requirements accept <goal-id> <requirement-id> [<unit-id>]"],
    ["requirements descope g r", "Usage: /goal requirements descope <goal-id> <requirement-id> <reason>"],
  ];
  for (const [input, usage] of arity) assert.deepEqual(parse(input), { kind: "error", code: "usage", message: usage }, input);
  assert.equal(parse("requirements accept g r").kind, "subcommand");
  assert.equal(parse("requirements accept g r u").kind, "subcommand");
  assert.equal(parse("requirements descope g r some reason").kind, "subcommand");
  assert.equal(parse("requirements").kind, "subcommand");
  assert.equal(parse("requirements g u").kind, "subcommand");
  // 4. today a prose objective that begins with a command word is still dispatched as that subcommand
  assert.deepEqual(parse("status of the build is bad"), { kind: "error", code: "usage", message: "Usage: /goal status [id]" });
  // 5. legacy leading flags stay accepted; today they are stripped and then the first word is dispatched
  assert.equal(code("--max-turns 3 status"), "options_not_applicable");
  assert.equal(code("--time-limit 5 --max-turns 2 list"), "options_not_applicable");
  const legacy = start("--max-turns 3 --time-limit 7.5 refactor everything");
  assert.equal(legacy.objective, "refactor everything");
  assert.equal(legacy.options.maxTurns, 3);
  assert.equal(legacy.options.timeLimitMinutes, 7.5);
  // 6. legacy double dash form
  assert.equal(start("--max-turns 3 -- status").objective, "status");
  // 7. bare empty input shows usage
  assert.deepEqual(parse("  "), { kind: "error", code: "empty", message: GOAL_USAGE });
  // 8. unknown leading flags are rejected (message names the flag)
  const unknown = parse("--wat x") as { message: string };
  assert.match(unknown.message, /Unknown \/goal option '--wat'/);
});

test("usage strings stay in sync with goal_command.ts", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/goal_command.ts", import.meta.url)), "utf8");
  const parserSource = fs.readFileSync(fileURLToPath(new URL("../src/goal_options.ts", import.meta.url)), "utf8");
  // One source of truth: the command imports GOAL_USAGE and keeps no copy of the usage text.
  assert.match(source, /import \{[^}]*\bparseGoalCommandLine\b[^}]*\} from "\.\/goal_options\.js"/);
  assert.ok(!source.includes("Usage: /goal"), "goal_command.ts must not carry its own usage text");
  for (const option of ["--verify", "--max-turns", "--max-tokens", "--timeout", "--check-timeout", "--time-limit", "[--]"]) {
    assert.ok(GOAL_USAGE.includes(option), option);
  }
  for (const line of GOAL_USAGE.split("\n")) assert.ok(parserSource.includes(line), line);
  for (const usage of ["Usage: /goal list", "Usage: /goal requirements [goal-id [unit-id]]", "Usage: /goal requirements accept <goal-id> <requirement-id> [<unit-id>]", "Usage: /goal requirements descope <goal-id> <requirement-id> <reason>"]) {
    assert.ok(parserSource.includes(usage), usage);
  }
});

test("error messages stay short, escaped and free of paths and stacks", () => {
  const nasty = `--bogus\u0007\u001b[31m${"A".repeat(5000)}\n/home/user/secret`;
  const result = parse(nasty) as { kind: string; message: string };
  assert.equal(result.kind, "error");
  assert.ok(result.message.length < 200, String(result.message.length));
  assert.doesNotMatch(result.message, /[\u0000-\u0008\u000b-\u001f\u007f]/);
  assert.doesNotMatch(result.message, /\n/);
  assert.doesNotMatch(result.message, /\bat .*\.ts|node_modules|\/home\//);
  const badNumber = parse(`--max-turns ${"9".repeat(500)} go`) as { message: string };
  assert.ok(badNumber.message.length < 200);
  const badVerify = parse(`--verify "${"y".repeat(3000)} go`) as { message: string };
  assert.ok(badVerify.message.length < 200);
  assert.match((parse("--max-turns 1\u0000") as { message: string }).message, /NUL/);
});

test("deterministic, deeply frozen and side-effect free", () => {
  const input = `--verify a --verify "b c" --max-turns 3 --timeout 5m -- Obj`;
  const first = parse(input);
  assert.deepEqual(parse(input), first);
  assert.deepEqual(parse(input), first);
  assert.ok(Object.isFrozen(first));
  const s = first as Extract<GoalCommandLine, { kind: "start" }>;
  assert.ok(Object.isFrozen(s.options));
  assert.ok(Object.isFrozen(s.options.verify));
  assert.throws(() => { (s.options.verify as string[]).push("x"); }, TypeError);
  assert.throws(() => { (s as { objective: string }).objective = "x"; }, TypeError);
  const sub = parse("show a") as Extract<GoalCommandLine, { kind: "subcommand" }>;
  assert.ok(Object.isFrozen(sub) && Object.isFrozen(sub.operands));
  const err = parse("--nope x");
  assert.ok(Object.isFrozen(err));
  assert.notEqual(parse(input), parse(input), "fresh object per call");
  const env = { ...process.env };
  const cwd = process.cwd();
  parse(input);
  assert.deepEqual({ ...process.env }, env);
  assert.equal(process.cwd(), cwd);
});

test("pathological inputs finish quickly", () => {
  const cases = [
    "--verify " + '"'.repeat(100_000),
    "--verify " + '\\"'.repeat(50_000) + ' -- go',
    "--verify " + "'a".repeat(50_000),
    " ".repeat(100_000) + "x",
    "--max-turns " + "9".repeat(100_000),
    "--" + " ".repeat(100_000) + "-".repeat(10_000),
    Array.from({ length: 30_000 }, () => "--").join(" "),
    "--timeout " + "1".repeat(100_000) + "m go",
    "a".repeat(GOAL_MAX_ARGS_CHARS),
    "--verify " + '"\\'.repeat(60_000),
  ];
  const started = performance.now();
  for (const input of cases) parse(input);
  assert.ok(performance.now() - started < 2000, `took ${performance.now() - started}ms`);
});

test("review: flags before a subcommand are an error, never silently dropped", () => {
  for (const line of ["--max-turns 2 resume", "--time-limit 5 cancel", "--time-limit 5 --max-turns 2 list"]) {
    assert.equal(code(line), "options_not_applicable", line);
  }
  // Any flag before a subcommand word is an error: a mistyped `cancel` must never start a paid run. `--` forces an objective.
  for (const line of ["--max-tokens 5 status", "--timeout 1m list", "--verify x pause", "--timeout 5m cancel g1", "--check-timeout 1m resume"]) {
    assert.equal(code(line), "options_not_applicable", line);
  }
  assert.equal(parse("--timeout 5m -- cancel g1").kind, "start");
});

test("review: --verify rejects newlines and control characters, stores the trimmed command", () => {
  for (const bad of ["make\nrm -rf x", "make\rx", "a\u001bb", "a\u0085b", "a\u2028b", "a\u007fb"]) {
    assert.equal(code(`--verify "${bad}" -- go`), "control_character", JSON.stringify(bad));
  }
  assert.deepEqual(start('--verify "  npm test  " -- go').options.verify, ["npm test"]);
  assert.deepEqual(start('--verify "a\tb" -- go').options.verify, ["a\tb"]);
});

test("review: --timeout and --time-limit are one option; limits are range checked", () => {
  assert.equal(code("--time-limit 5 --timeout 1h go"), "conflicting_options");
  assert.equal(code("--timeout 1h --time-limit 5 go"), "conflicting_options");
  assert.equal(code("--time-limit 0.000001 go"), "invalid_time_limit");
  assert.equal(code("--time-limit 0.01 go"), "invalid_time_limit");
  assert.equal(code("--time-limit 4321 go"), "invalid_time_limit");
  assert.equal(code("--time-limit 999999999 go"), "invalid_time_limit");
  assert.equal(start("--time-limit 4320 go").options.timeLimitMinutes, 4320);
  assert.equal(start("--time-limit 0.02 go").options.timeLimitMinutes, 0.02);
});

test("review: an unquoted backslash in an option value is rejected, not half-decoded", () => {
  assert.equal(code("--verify foo\\ bar -- go"), "unquoted_backslash");
  assert.deepEqual(start('--verify "foo\\\\bar" -- go').options.verify, ["foo\\bar"]);
});

test("review: error text escapes bidi and zero-width characters and does not echo verify commands", () => {
  for (const ch of ["\u202e", "\u200b", "\u2066", "\ufeff"]) {
    const r = parse(`--bogus${ch}x go`) as { message: string };
    assert.doesNotMatch(r.message, new RegExp(ch), JSON.stringify(ch));
  }
  const r = parse('--verify "TOKEN=hunter2 make') as { code: string; message: string };
  assert.equal(r.code, "unmatched_quote");
  assert.doesNotMatch(r.message, /hunter2/);
});

test("review: an invalid caller token limit is an error, not a misleading range message", () => {
  for (const bad of [0, -1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
    const r = parseGoalCommandLine("--max-tokens 5 go", { maxTotalTokens: bad });
    assert.equal((r as { code?: string }).code, "invalid_limits", String(bad));
  }
});

test("review: an explicit --check-timeout is recorded even when it equals the default", () => {
  for (const line of ["--check-timeout 5m -- go", "--check-timeout 300s -- go", "--check-timeout=5m go"]) {
    assert.equal(start(line).options.checkTimeoutExplicit, true, line);
  }
  assert.equal(start("go").options.checkTimeoutExplicit, undefined);
});

const REDUCER_HEAD = "a".repeat(40);
const REDUCER_TREE = "b".repeat(40);
const REDUCER_CAND = "c".repeat(40);
const REDUCER_H = (c: string) => c.repeat(64);

function reducerRecord(patch: { maxTurns?: number; maxTokens?: number; timeoutMs?: number } = {}) {
  const parsed = start('--verify "npm test" --check-timeout 2m -- Fix parser');
  const admitted = admitGoalContract({
    goalId: "goal-1",
    sessionId: "sess-1",
    objective: parsed.objective,
    worktree: { worktreeRoot: "/work/tree", repoId: "repo-1", branch: "feature/goal", head: REDUCER_HEAD, tree: REDUCER_TREE },
    bounds: { ...patch, checkTimeoutMs: parsed.options.checkTimeoutMs },
    maxAllowedTokens: 1_000_000,
    checks: parsed.options.verify!.map((command) => ({
      id: "tests", kind: "test" as const, command, cwd: ".", requirement: "required" as const,
      requirementIds: ["R1"], authority: "operator" as const,
    })),
    requirements: [{ id: "R1" }],
    review: { independentRequired: true },
  });
  assert.equal(admitted.ok, true, JSON.stringify(admitted));
  if (!admitted.ok) throw new Error("admission failed");
  return createGoalRecord(admitted.contract, { driverGeneration: 1 });
}

test("GOAL1 integration: parsed options admit a goal contract that seals through deterministic verification and review", () => {
  let record = reducerRecord();
  const send = (body: Record<string, unknown>) => {
    const result = reduceGoalEvent(record, { driverGeneration: 1, ...body } as unknown as GoalEvent);
    assert.equal(result.accepted, true, `${String(body["type"])}: ${result.reason}`);
    record = result.record;
  };
  send({ type: "start_planning" });
  send({ type: "reserve_attempt", attemptId: "att-1" });
  send({ type: "dispatch_attempt" });
  send({
    type: "settle_attempt", outcome: "candidate",
    candidate: { repoId: "repo-1", branch: "feature/goal", head: REDUCER_HEAD, tree: REDUCER_CAND, materialHash: REDUCER_H("4"), candidateId: "cand-1", scopeRevision: 1, worktreeRoot: "/work/tree" },
  });
  send({ type: "record_check_result", planDigest: record.contract.planDigest, candidateId: "cand-1", outcome: "PASSED", evidenceDigests: [REDUCER_H("e")] });
  send({ type: "record_review", candidateId: "cand-1", verdict: "PASS", digest: REDUCER_H("d") });
  send({ type: "prepare_seal", intentId: "seal-1", manifestDigest: REDUCER_H("f") });
  send({ type: "commit_seal", intentId: "seal-1", receiptDigest: REDUCER_H("9") });
  assert.equal(projectGoal(record).goalStatus, "COMPLETE");
});

test("GOAL1 integration: parsed option caps pause reservations and need an audited amendment", () => {
  let record = reducerRecord({ maxTurns: 1, maxTokens: 100, timeoutMs: 1_000 });
  const send = (body: Record<string, unknown>) => {
    const result = reduceGoalEvent(record, { driverGeneration: 1, ...body } as unknown as GoalEvent);
    assert.equal(result.accepted, true, `${String(body["type"])}: ${result.reason}`);
    record = result.record;
  };
  send({ type: "start_planning" });
  send({ type: "record_active_time", deltaMs: 999 });
  assert.equal(record.activeMs, 999);
  send({ type: "reserve_inference", requestId: "req-1", tokens: 100 });
  send({ type: "reconcile_inference", requestId: "req-1", usage: { kind: "reported", tokens: 100 } });
  const overToken = reduceGoalEvent(record, { driverGeneration: 1, type: "reserve_inference", requestId: "req-2", tokens: 1 } as unknown as GoalEvent);
  assert.deepEqual([overToken.accepted, overToken.reason, overToken.record.pause?.reason], [false, "TOKEN_LIMIT", "TOKEN_LIMIT"]);
  record = overToken.record;
  send({ type: "amend_budget", authorizedBy: "release-owner", maxTokens: 150, maxTurns: 2, timeoutMs: 2_000 });
  assert.equal(record.status, "ACTIVE");
  assert.equal(record.budgetAmendments.length, 1);
});
