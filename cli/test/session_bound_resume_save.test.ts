import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { runWorktreeCommand } from "../src/worktrunk/command.js";
import { SessionManager } from "../src/session.js";
import { ApplicationCore } from "../src/core/app.js";
import { InteractiveRepl } from "../src/repl.js";
import { SidecarServer } from "../src/sidecar.js";
import { makeHome } from "./helpers/fixtures.js";

// #1629: a record names the primary checkout and is bound to another one. Resume enters the bound checkout,
// so every later save runs with that checkout selected and must still recognise the record as its own.
for (const [surface, forked] of [["repl", false], ["repl", true], ["sidecar", false], ["sidecar", true]] as const) {
  test(`${surface}: progress saves after resuming ${forked ? "a fork" : "a session"} into its bound checkout`, () => {
    const previousHome = process.env.HOME;
    process.env.HOME = makeHome();
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-dr98-")));
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws);
    const git = (...a: string[]) => execFileSync("git", a, { cwd: ws, stdio: "ignore" });
    git("init", "-q", "-b", "main"); git("config", "user.email", "t@example.com"); git("config", "user.name", "T"); git("config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(ws, "a.txt"), "base\n"); git("add", "."); git("commit", "-q", "-m", "init");
    const made = runWorktreeCommand(["switch", "-c", "feature/x", "--no-copy"], { cwd: ws, home: process.env.HOME! });
    assert.equal(made.success, true, made.output);
    const tree = (made.data as { path: string }).path;
    fs.writeFileSync(path.join(tree, "a.txt"), "fork marker\n");
    const config = { endpoint: "http://127.0.0.1:9/v1", model: "m", maxSteps: 3, temperature: 0, workspace: ws, shell: "bash" };
    const app = new ApplicationCore(config as never);
    try {
      const agent = app.getAgent();
      const sessions = app.getSessionManager();
      const binding = { taskId: "bound", worktreePath: tree, branch: "feature/x", kind: "named" as const, bindingVersion: 1, createdAt: new Date().toISOString() };
      sessions.saveSession({
        id: "bound", workspace: ws, model: "m", worktreeBinding: binding, pinned: true, createdAt: "2025-01-02T03:04:05.000Z",
        messages: [{ role: "system", content: "s" }, { role: "user", content: "q" }, { role: "assistant", content: "a" }],
      } as never);
      const forkedId = forked ? sessions.forkSession("bound").id : "bound";
      const session = sessions.loadSession(forkedId)!;
      const bound = forked ? session.worktreeBinding!.worktreePath : tree;
      let save: () => void;
      let live: () => string;
      if (surface === "repl") {
        const repl = Object.create(InteractiveRepl.prototype) as any;
        repl.app = app; repl.agent = agent; repl.sessionManager = sessions; repl.config = app.getConfig();
        repl.restoreSavedSession(session);
        save = () => repl.saveCurrentSession("progress");
        live = () => repl.config.workspace;
      } else {
        const side = Object.create(SidecarServer.prototype) as any;
        side.app = app; side.childStream = { clear() {} }; side.childSubscriptions = new Map(); side.childTargets = new Map(); side.childIds = new Map(); side.childStableIds = new Map(); side.sessionAttachments = new Map(); side.emit = () => {}; side.emitHistory = () => {};
        const resumed = side.resumeSession(forkedId);
        assert.equal(resumed.ok, true, resumed.message);
        save = () => side.saveSession("progress");
        live = () => app.getConfig().workspace!;
      }
      assert.equal(live(), bound, "live workspace");
      assert.equal(agent.getConfig().workspace, bound, "agent workspace");
      
      for (const n of [1, 2]) {
        save();
        const stored = sessions.loadSession(forkedId)!;
        assert.equal(stored.worktreeBinding?.worktreePath, bound, `binding after save ${n}`);
        assert.equal(stored.pinned, session.pinned, `pin after save ${n}`);
      }
    } finally {
      app.shutdown();
      process.env.HOME = previousHome;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a save from a checkout the record has no binding to is refused by name", () => {
  const previousHome = process.env.HOME;
  process.env.HOME = makeHome();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-unbound-")));
  const [mine, other] = ["mine", "other"].map((name) => { const p = path.join(dir, name); fs.mkdirSync(p); return p; });
  const config = (workspace: string) => ({ endpoint: "http://127.0.0.1:9/v1", model: "m", maxSteps: 3, temperature: 0, workspace, shell: "bash" });
  const first = new ApplicationCore(config(mine) as never);
  const second = new ApplicationCore(config(other) as never);
  try {
    const record = { id: "owned", workspace: mine, model: "m", messages: [{ role: "user", content: "q" }] };
    first.getSessionManager().saveSession(record as never);
    assert.throws(() => second.getSessionManager().saveSession({ ...record, workspace: other } as never),
      { name: "SessionIdentityMismatchError" });
    assert.equal(first.getSessionManager().loadSession("owned")!.workspace, mine, "the record is untouched");
  } finally {
    first.shutdown();
    second.shutdown();
    process.env.HOME = previousHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
