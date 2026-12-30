import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

test("the file watchdog reports which test was active when it timed out", () => {
  const cli = path.resolve(import.meta.dirname, "..");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-timeout-diagnostic-"));
  const fixture = path.join(root, "blocked.test.mjs");
  fs.writeFileSync(fixture, `
    import test from "node:test";
    test("blocked fixture test", async () => {
      await new Promise(() => setInterval(() => {}, 1000));
    });
  `);

  try {
    const env = { ...process.env, NEXUS_TEST_FILE_TIMEOUT_SECS: "1", NEXUS_KEEP_TEST_HOME: "0" };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [path.join(cli, "scripts", "run_tests.mjs"), fixture], {
      cwd: cli,
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    assert.equal(result.error, undefined, output);
    assert.equal(result.status, 1, output);
    assert.match(output, /TEST FILE TIMEOUT after 1s: .*blocked\.test\.mjs/);
    assert.match(output, /active test: blocked fixture test \(nesting 0\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a helper-defined timeout belongs to its requested file and the next file runs", () => {
  const cli = path.resolve(import.meta.dirname, "..");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "watchdog-owner-"));
  try {
    const blocked = path.join(root, "blocked.test.mjs");
    const first = path.join(root, "before.test.mjs");
    fs.writeFileSync(first, 'import test from "node:test"; test("before", () => {});');
    const next = path.join(root, "next.test.mjs");
    const witness = path.join(root, "next-ran");
    fs.writeFileSync(path.join(root, "helper.mjs"), `
      import test from "node:test";
      export function register() {
        test("blocked in helper", () => new Promise(() => setInterval(() => {}, 1000)));
      }
    `);
    fs.writeFileSync(blocked, 'import { register } from "./helper.mjs"; register();');
    fs.writeFileSync(next, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(witness)}, "ran");`);
    const env = { ...process.env, NEXUS_TEST_FILE_TIMEOUT_SECS: "5", NEXUS_KEEP_TEST_HOME: "0" };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ["scripts/run_tests.mjs", first, blocked, next], {
      cwd: cli, env, encoding: "utf8", timeout: 45_000,
    });
    assert.equal(run.error, undefined);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /active test: blocked in helper/);
    assert.ok(run.stderr.includes("TEST FILE TIMEOUT after 5s: " + blocked), "watchdog lost the requested file");
    assert.equal(fs.readFileSync(witness, "utf8"), "ran");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
