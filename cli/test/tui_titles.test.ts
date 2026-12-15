import assert from "node:assert/strict";
import test from "node:test";
import { shellTitle, toolSubject, toolSummary } from "../src/protocol.js";

test("titles classify the complete literal request and never replace approval text", () => {
  for (const [command, expected] of [
    ["cd cli && nohup bash -c 'npm run typecheck' > /tmp/check.log 2>&1 &", "Typecheck · cli"],
    ['cd "core" && sh -c "cargo clippy --all-targets"', "Clippy · core"],
    ["cargo clippy --locked --manifest-path core/Cargo.toml --all-targets -- -D warnings", "Clippy · core"],
    ["cargo test --locked --manifest-path core/Cargo.toml --bin nexus-tui", "Tests · nexus-tui"],
    ["grep -rn 'pattern' cli/src", "Search · cli/src"],
    ["rg -n hidden", "Search repository"],
    ["find . -name '*.ts' -type f", "Find files"], ["find cli/src -maxdepth 2 -type f -name \"*.ts\"", "Find files · cli/src"],
    ["cd core && find . -type d", "Find files · core"], ["find src -iname README.md -print", "Find files · src"], ["cd core && ls src", "List · core/src"],
    ["ls", "List files"], ["ls -la", "List files"], ["ls -la cli/src", "List · cli/src"], ["tree -L 2 docs", "List · docs"], ["rg -n privateNeedle", "Search repository"], ["grep -rn privateNeedle cli/src", "Search · cli/src"],
    ["cd cli && nohup bash -c 'ls -a test' > /tmp/ls.log 2>&1 &", "List · cli/test"],
    ["rg TODO", "Search repository"], ["rg 'foo|bar\\(x' cli/src", "Search · cli/src"],
    ["grep -rni \"needs input\" docs", "Search · docs"], ["grep -rn secret_token_value core/src", "Search · core/src"],
    ["npm run test", "Tests"], ["npm test", "Tests"],
    ["git diff", "Git diff"], ["git status", "Git status"], ["git log", "Git log"],
  ]) {
    assert.equal(shellTitle({ command }), expected, command);
    assert.equal(toolSubject({ command }, "run_command"), command);
  }
  assert.equal(shellTitle({ command: "npm run typecheck", cwd: "cli" }), "Typecheck · cli");
});

test("ambiguous, unbounded and nonliteral requests fall back without echoing inputs", () => {
  for (const command of [
    "cd ../cli && npm test", "git reset", "git diff | cat", "git diff; echo hi", "git diff && git status",
    "git diff > ./local", "git diff > /tmp/../x", "git diff\n", "git diff\x1b", "TOKEN=value npm test",
    "bash -c 'sh -c \"git diff\"'", "bash -c 'git diff", "npm test --token hidden", "grep -rn $(whoami)",
    "rg -n x *", "rg -n hidden ../outside",
    "find . -delete", "find . -name x -delete", "find . -exec rm {} ;", "find . -name '*.ts' -exec cat {} +", "find / -type f", "find ../x",
    "find . -fprint /tmp/x", "find . | xargs rm", "ls /etc", "ls ../x", "ls -la | head", "ls a b", "tree -I node_modules", "ls $(pwd)",
    "find ." + " -print".repeat(65), "ls" + " -l".repeat(65), "rg '-n' cli/src", 'rg "-n" cli/src',
    "bash -c \"rg '$(whoami)' .\"", "sh -c \"ls `id`\"", "bash -c \"find . -name '*.ts'\\\\\"",
    "ls -L 2 docs", "rg -E utf8 privateNeedle", "rg -r replacement privateNeedle", "rg -L privateNeedle", "tree -H docs",
    "cd cli && find ." + " -print".repeat(62), "bash -c 'find ." + " -print".repeat(63) + "'",
    "bash -c 'find ." + " -print".repeat(59) + " > /tmp/title-check.log 2>&1 &'", "rg -h needle cli/src",
    "rg 'a' a b", 'rg "$HOME" .', "grep -rn `id` .", "grep --include=x -r y .", "rg -f patterns.txt", "rg 'x'; rm y", "rg x /etc", "npm test" + " ".repeat(4096), "git diff " + "arg ".repeat(65),
  ]) assert.equal(shellTitle({ command }), "Run shell command", command);
});

test("preview transport preserves the total and tail before presentation", () => {
  for (const lines of [0, 3, 4, 8, 1000]) {
    const stdout = Array.from({ length: lines }, (_, i) => String(i)).join("\n");
    const summary = toolSummary(true, JSON.stringify({ stdout, stderr: "", exit_code: 0 }));
    assert.equal(summary.lines, lines);
    assert.equal(summary.preview?.split("\n").at(-1), lines ? String(lines - 1) : "");
  }
});

test("discovery titles never echo the pattern or a glob", () => {
  for (const command of ["rg 'api_key_value_12345' cli/src", "grep -rn hunter2_password .", "find . -name '*secret*'", "ls -la ."]) {
    const title = shellTitle({ command });
    assert.doesNotMatch(title, /api_key|hunter2|secret|\*/, command);
    assert.match(title, /^(Search|Find files|List)/, command);
  }
  assert.equal(shellTitle({ command: "ls", cwd: "cli" }), "List · cli");
  // The 64-token bound counts a quoted operand once and allows exactly 64.
  assert.equal(shellTitle({ command: "find ." + " -print".repeat(62) }), "Find files");
  assert.equal(shellTitle({ command: "find ." + " -print".repeat(63) }), "Run shell command");
  assert.equal(shellTitle({ command: "cd cli && find ." + " -print".repeat(59) }), "Find files · cli");
  assert.equal(shellTitle({ command: "rg 'foo bar baz' cli/src" }), "Search · cli/src");
  assert.equal(shellTitle({ command: "bash -c \"rg 'foo|bar' cli/src\"" }), "Search · cli/src");
  assert.equal(shellTitle({ command: "rg x", cwd: "." }), "Search repository");
});
