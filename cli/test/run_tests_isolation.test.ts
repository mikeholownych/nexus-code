import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactForPersistence } from "../src/core/persistence_protection.js";

const cli = path.resolve(import.meta.dirname, "..");
const runner = path.join(cli, "scripts", "run_tests.mjs");
const run = (file: string, extra: NodeJS.ProcessEnv = {}) => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  // Set by the outer node:test run: a nested run that inherits it reports to the parent and runs nothing itself.
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [runner, file], { cwd: cli, env, encoding: "utf8", timeout: 60_000 });
};

test("temp directories a test leaves behind, read-only ones too, are removed with the run, whose name does not read as a secret", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  const marker = path.join(root, "left-behind");
  const fixture = path.join(root, "leaks.test.ts");
  fs.writeFileSync(fixture, `
    import { test } from "node:test";
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    test("leaks a directory", () => {
      const leaked = fs.mkdtempSync(path.join(os.tmpdir(), "leaked-"));
      fs.mkdirSync(path.join(leaked, "locked"));
      fs.writeFileSync(path.join(leaked, "locked", "file"), "x");
      fs.chmodSync(path.join(leaked, "locked"), 0o500);
      fs.writeFileSync(${JSON.stringify(marker)}, leaked);
    });
  `);
  const result = run(fixture);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const leaked = fs.readFileSync(marker, "utf8");
  assert.equal(fs.existsSync(leaked), false);
  assert.equal(fs.existsSync(path.dirname(leaked)), false, "the run's own temp directory is gone too");
  // Two random names in one path are read as a secret, and a background job refuses to start under such a path.
  const names = { workspace: `/tmp/${path.basename(path.dirname(leaked))}/nexus-spaced-yNNW21/fixture repo with spaces` };
  assert.deepEqual(redactForPersistence(names), names);
});

// The dedicated evaluator account reaches its staged runtime through this directory.
test("another account can pass through the run's temp directory, but not list it", { skip: process.platform === "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  const marker = path.join(root, "mode");
  const fixture = path.join(root, "mode.test.ts");
  fs.writeFileSync(fixture, `
    import { test } from "node:test";
    import fs from "node:fs";
    import os from "node:os";
    test("records the mode", () => {
      fs.writeFileSync(${JSON.stringify(marker)}, String(fs.statSync(os.tmpdir()).mode & 0o777));
    });
  `);
  const result = run(fixture);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(Number(fs.readFileSync(marker, "utf8")), 0o711);
});

// Tests of permission failures leave directories that refuse removal until the owner's bits are restored.
test("directories a test left without owner permissions are still removed", { skip: process.platform === "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  const marker = path.join(root, "left-behind");
  const fixture = path.join(root, "locks.test.ts");
  fs.writeFileSync(fixture, `
    import { test } from "node:test";
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    test("leaves a locked directory", () => {
      const top = fs.mkdtempSync(path.join(os.tmpdir(), "locked-"));
      for (const mode of [0o600, 0o000, 0o500]) {
        const dir = path.join(top, "m" + mode.toString(8));
        fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
        fs.writeFileSync(path.join(dir, "nested", "file"), "x");
        fs.chmodSync(dir, mode);
      }
      fs.writeFileSync(${JSON.stringify(marker)}, top);
    });
  `);
  const result = run(fixture);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.existsSync(fs.readFileSync(marker, "utf8")), false);
});

test("a test file that does not exist is refused by name, not waited for", () => {
  const result = run("test/no_such_file.test.ts", { NEXUS_TEST_FILE_TIMEOUT_SECS: "120" });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /no such test file: test\/no_such_file\.test\.ts/);
});
