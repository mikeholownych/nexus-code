import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("nexus operation validate accepts a valid spec without creating operation state", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-op-validate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  const stateDir = path.join(root, "state");
  const specPath = path.join(root, "op.json");
  fs.writeFileSync(specPath, JSON.stringify({
    objective: "Validate only",
    units: [
      { id: "a", prompt: "do a" },
      { id: "b", prompt: "do b", dependsOn: ["a"] },
    ],
  }));

  const out = execFileSync(process.execPath, ["--import", "tsx", path.join(cliDir, "src/index.ts"), "operation", "validate", specPath, "-w", workspace], {
    cwd: cliDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, ".config"), NEXUS_STATE_DIR: stateDir, NO_COLOR: "1" },
  });
  assert.match(out, /Operation spec is valid: Validate only/);
  assert.match(out, /b ← a/);
  assert.deepEqual(fs.existsSync(path.join(stateDir, "tasks")) ? fs.readdirSync(path.join(stateDir, "tasks")) : [], []);
});

test("nexus operation validate refuses invalid spec with usage error and no state", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-op-validate-bad-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  const stateDir = path.join(root, "state");
  const specPath = path.join(root, "bad.json");
  fs.writeFileSync(specPath, JSON.stringify({ objective: "Bad", units: [{ id: "a", prompt: "x", depends: ["b"] }] }));

  let status = 0;
  let stderr = "";
  try {
    execFileSync(process.execPath, ["--import", "tsx", path.join(cliDir, "src/index.ts"), "operation", "validate", specPath, "-w", workspace], {
      cwd: cliDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      env: { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, ".config"), NEXUS_STATE_DIR: stateDir, NO_COLOR: "1" },
    });
  } catch (error: any) {
    status = Number(error?.status ?? -1);
    stderr = String(error?.stderr ?? "");
  }
  assert.equal(status, 2, stderr);
  assert.match(stderr, /unknown unit 'a' key 'depends'/);
  assert.deepEqual(fs.existsSync(path.join(stateDir, "tasks")) ? fs.readdirSync(path.join(stateDir, "tasks")) : [], []);
});

test("DR224: validate refuses the unit ID '__proto__' and accepts IDs with dots", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-op-validate-ids-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  const specPath = path.join(root, "op.json");
  const validate = (ids: string[]) => {
    fs.writeFileSync(specPath, JSON.stringify({ objective: "IDs", units: ids.map((id) => ({ id, prompt: "p" })) }));
    return execFileSync(process.execPath, ["--import", "tsx", path.join(cliDir, "src/index.ts"), "operation", "validate", specPath, "-w", workspace], {
      cwd: cliDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
      env: { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, ".config"), NEXUS_STATE_DIR: path.join(root, "state"), NO_COLOR: "1" },
    });
  };
  assert.match(validate([".docs", "ui..panel", "app.v2", "constructor"]), /Operation spec is valid/);
  const stderrOf = (error: unknown) => String((error as { stderr?: unknown }).stderr);
  assert.throws(() => validate(["__proto__"]), (error: unknown) => /'__proto__' is not supported/.test(stderrOf(error)));
  // Two different lone surrogates hash and slug alike (UTF-8 turns both into U+FFFD), so they would share one branch and worktree.
  assert.throws(() => validate(["\ud800", "\ud801"]), (error: unknown) => /not well-formed Unicode/.test(stderrOf(error)));
  assert.throws(() => validate(["ok", "a\udc00b"]), (error: unknown) => /not well-formed Unicode/.test(stderrOf(error)));
  assert.match(validate(["naïve", "日本語", "😀"]), /Operation spec is valid/);
});
