import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const cli = path.resolve(import.meta.dirname, "..");
const runner = path.join(cli, "scripts", "run_tests.mjs");
const run = (file: string, extra: NodeJS.ProcessEnv = {}) => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  // Set by the outer node:test run: a nested run that inherits it reports to the parent and runs nothing itself.
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [runner, file], { cwd: cli, env, encoding: "utf8", timeout: 60_000 });
};

test("temp directories a test leaves behind are removed with the run", (t) => {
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
    test("leaks a directory", () => fs.writeFileSync(${JSON.stringify(marker)}, fs.mkdtempSync(path.join(os.tmpdir(), "leaked-"))));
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
