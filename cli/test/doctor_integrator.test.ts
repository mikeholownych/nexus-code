import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runDoctor } from "../src/doctor.js";

test("doctor checks only the operator peer handshake, diagnoses duplicate hooks and masks argv", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-peer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  const dir = path.join(home, ".config/nexus");
  const file = path.join(dir, "integrators.json");
  const log = path.join(home, "requests");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(workspace);
  const inspect = async () => {
    const report = await runDoctor({ home, timeoutMs: 2000, config: {
      workspace, maxSteps: 2, model: "m", endpoint: "http://127.0.0.1:9/v1", shell: "bash", temperature: 0,
    } });
    const result = report.findings.find(item => item.id === "integrators.config");
    assert.ok(result);
    assert.ok(!JSON.stringify(result).includes("private-argument"));
    return result;
  };
  const write = (command: string[]) => fs.writeFileSync(file, JSON.stringify({ version: 1, integrators: [
    { name: "peer", required: true, command, decision_deadline_ms: 1000 },
  ] }), { mode: 0o600 });
  assert.equal((await inspect()).status, "skip");
  fs.writeFileSync(file, "{", { mode: 0o600 });
  assert.equal((await inspect()).status, "fail");
  write(["missing-program-example", "private-argument"]);
  assert.match((await inspect()).explanation, /resolve/);
  const command = (mode: string) => ["python3", "-I", path.resolve("test/fixtures/integrator/peer.py"), mode, log, "peer"];
  write(command("mismatch"));
  assert.equal((await inspect()).status, "fail");
  write(command("none"));
  assert.equal((await inspect()).status, "pass");
  fs.writeFileSync(path.join(dir, "hooks.json"), JSON.stringify({
    version: 1, hooks: { "pre-tool": [{ name: "second", tools: ["*"], command: ["python3", "private-argument"] }] },
  }), { mode: 0o600 });
  const warning = await inspect();
  assert.equal(warning.status, "warn");
  assert.match(warning.explanation, /hooks\.json/);
  assert.match(warning.explanation, /integrators\.json/);
  const messages = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).type);
  assert.deepEqual(messages, ["hello", "hello", "hello"]);
});
