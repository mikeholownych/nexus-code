import "./helpers/leak_guard.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

test("GOAL3 installed Ratatui PTY preserves inspector choice at compact and wide widths", { timeout: 60000, skip: process.platform !== "linux" }, () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const result = execFileSync("python3", [path.join(root, "cli/test/fixtures/goal_tui_pty.py"),
    path.join(root, "core/target/release/nexus-tui"), process.execPath], { encoding: "utf8", timeout: 55000 });
  for (const width of [85, 119, 120, 140]) assert.match(result, new RegExp(`PTY ${width} columns passed`));
});
