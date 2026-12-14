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
    ["rg -n hidden", "Search"],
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
    "rg -n x *", "rg -n hidden ../outside", "npm test" + " ".repeat(4096), "git diff " + "arg ".repeat(65),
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
