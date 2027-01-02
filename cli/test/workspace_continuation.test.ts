import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { latestWorkspaceSessionId, type SessionManager } from "../src/session.js";
import { startupSessionToProtect } from "../src/core/startup_gc.js";

test("GOAL3 continuation selects and protects the newest session in the selected workspace", () => {
  const sessions = { listSessions: () => [
    { id: "new-other", workspace: "/fixture/other" },
    { id: "new-local", workspace: "/fixture/project" },
    { id: "old-local", workspace: "/fixture/project" },
  ] } as unknown as SessionManager;
  assert.equal(latestWorkspaceSessionId(sessions, path.join("/fixture/project", ".")), "new-local");
  assert.equal(latestWorkspaceSessionId(sessions, "/fixture/empty"), undefined);
  assert.deepEqual(startupSessionToProtect({ continue: true, resume: true, workspace: "/fixture/project" }, sessions), { id: "new-local" });
  assert.deepEqual(startupSessionToProtect({ continue: true, resume: true, workspace: "/fixture/empty" }, sessions), { id: undefined });
  assert.deepEqual(startupSessionToProtect({ resume: true }, sessions), { id: "new-other" });
});

test("GOAL3 REPL and sidecar reject conflicting continuation flags", () => {
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const args of [
    ["src/index.ts", "repl", "--continue", "--resume", "fixture-session"],
    ["src/sidecar.ts", "--continue", "--resume", "fixture-session"],
  ]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", ...args], {
      cwd: cli, encoding: "utf8", timeout: 30_000,
    });
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /--continue and --resume are mutually exclusive/);
    assert.doesNotMatch(result.stdout + result.stderr, /^\s+at /m, "a usage error prints no stack trace");
  }
});
