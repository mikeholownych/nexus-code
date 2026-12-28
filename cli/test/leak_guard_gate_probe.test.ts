import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const cli = path.resolve(import.meta.dirname, "..");
const module = (file: string) => pathToFileURL(path.join(cli, file)).href;

// A gate probe is bounded work that finishes by itself, and on a loaded host it outlasts the guard's two seconds.
test("the guard waits for a gate probe that is still running when a file ends", { skip: process.platform === "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-leakguard-probe-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  execFileSync("git", ["init", "-q", repo]);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  // The first Git call of the probe is slow; the marker shows that it ran.
  const bin = path.join(root, "bin"), slowed = path.join(root, "slowed");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
[ -e ${JSON.stringify(slowed)} ] || { : > ${JSON.stringify(slowed)}; sleep 4; }
PATH=${JSON.stringify(process.env.PATH)} exec git "$@"
`, { mode: 0o755 });
  const fixture = path.join(root, "probing.test.ts");
  fs.writeFileSync(fixture, `
    import { test } from "node:test";
    import ${JSON.stringify(module("test/helpers/leak_guard.ts"))};
    import { inspectGateAsync } from ${JSON.stringify(module("src/worktrunk/gate_async.ts"))};
    test("starts a probe and does not wait", () => {
      inspectGateAsync(${JSON.stringify(repo)}).then(() => {}, (error) => { throw error; });
    });
  `);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--test", fixture], { cwd: cli, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(fs.existsSync(slowed), true, "the probe never reached the slowed git");
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
