import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { diagnosticLogEnabled, setDiagnosticLogCapture } from "../src/diagnostic_log.js";
import { isSandboxAvailable } from "../src/sandbox.js";
import { TerminalUI } from "../src/ui.js";
import { makeHome, makeRepo, resolveCliEntry, startGateway, trustWorkspace } from "./helpers/fixtures.js";

test("internal diagnostics are written only for a captured run or NEXUS_DEBUG=1", () => {
  const saved = process.env.NEXUS_DEBUG;
  try {
    delete process.env.NEXUS_DEBUG;
    assert.equal(diagnosticLogEnabled(), false);
    setDiagnosticLogCapture(true);
    assert.equal(diagnosticLogEnabled(), true);
    setDiagnosticLogCapture(false);
    process.env.NEXUS_DEBUG = "1";
    assert.equal(diagnosticLogEnabled(), true);
  } finally {
    setDiagnosticLogCapture(false);
    if (saved === undefined) delete process.env.NEXUS_DEBUG; else process.env.NEXUS_DEBUG = saved;
  }
});

test("without a terminal the spinner is silent but its failure reason is still printed", (t) => {
  if (process.stdout.isTTY) return t.skip("needs a non-terminal stdout");
  const errors: string[] = [];
  const written: string[] = [];
  t.mock.method(console, "error", (line: string) => { errors.push(line); });
  t.mock.method(process.stderr, "write", (chunk: string) => { written.push(String(chunk)); return true; });
  const ui = new TerminalUI();
  ui.startSpinner("Thinking and analyzing next step...");
  ui.stopSpinner(true);
  ui.startSpinner("Thinking and analyzing next step...");
  ui.stopSpinner(false, "Inference error: refused");
  assert.deepEqual(written, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Inference error: refused/);
});

test("a tool result line says what happened, not the first line of its JSON record", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line = "") => { lines.push(String(line)); });
  const record = JSON.stringify({ cancelled: false, command: "npm test", exit_code: 0 }, null, 2);
  new TerminalUI().printToolResult("run_command", true, record);
  assert.match(lines.join("\n"), /exit 0/);
  assert.doesNotMatch(lines.join("\n"), /cancelled|\/tui/);
  lines.length = 0;
  new TerminalUI("repl").printToolResult("run_command", true, record);
  assert.match(lines.join("\n"), /\/tui/, "the REPL, where /tui works, keeps the hint");
  lines.length = 0;
  new TerminalUI().printToolResult("list_dir", true, "\nsrc\n");
  assert.match(lines.join("\n"), /src/);
  lines.length = 0;
  new TerminalUI().printToolResult("edit_file", true, JSON.stringify({ dry_run: true, path: "add.js", message: "No changes written to disk." }));
  assert.match(lines.join("\n"), /dry_run/, "a record without an exit code keeps its text");
});

test("piped `nexus run` output carries no diagnostics; --json keeps them in logs", { skip: isSandboxAvailable() ? false : "no enforcing sandbox on this host" }, async () => {
  const gateway = await startGateway(() => ({ kind: "text", content: "All done." }));
  const home = makeHome();
  const repo = makeRepo({ "README.md": "demo\n" });
  const run = async (...flags: string[]) => {
    const child = spawn(process.execPath, [...resolveCliEntry(undefined, { forceSource: true }), "run", "--endpoint", gateway.url, "--model", "fixture", ...flags, "say hi"], {
      cwd: repo,
      env: { PATH: process.env.PATH, HOME: home, NEXUS_CORE_BIN: process.env.NEXUS_CORE_BIN, NEXUS_UPDATE_CHECK: "off", NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    await new Promise((resolve) => child.on("close", resolve));
    return { stdout, stderr };
  };
  try {
    trustWorkspace(home, repo);
    const [plain, machine] = await Promise.all([run(), run("--json")]);
    assert.match(plain.stdout, /All done\./);
    assert.doesNotMatch(plain.stdout + plain.stderr, /^\[[a-z_]+\]/m);
    const logs = JSON.parse(machine.stdout).logs as string[];
    assert.ok(logs.some((line) => line.startsWith("[context_admission]")));
    assert.ok(!logs.some((line) => line.includes("memory_prefix_drift")), "an empty memory prefix is not drift");
  } finally {
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
