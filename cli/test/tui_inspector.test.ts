import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sessionFiles } from "../src/surface_facts.js";
import { ApplicationCore } from "../src/core/app.js";
import { buildConfig } from "../src/config.js";
import { SidecarServer } from "../src/sidecar.js";
import { describeChange, snapshot } from "../src/file_diff.js";

test("inspector totals track net session edits and distinguish partial and unavailable history", t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-totals-")));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const dir = path.join(root, "workspace");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "unrelated"), "untracked");
  const app = new ApplicationCore(buildConfig({workspace: dir, model: "fixture", endpoint: "http://127.0.0.1:1/v1"}));
  const server = new SidecarServer({app, mode: "auto", write: () => {}});
  const agent = app.getAgent();
  const tracker = agent.getSessionDiffTracker();
  const read = () => JSON.parse(server.attachSnapshot().common[1]).session_files;
  let id = 0;
  function edit(name: string, value: string | null) {
    const filePath = path.join(dir, name);
    const before = snapshot(filePath);
    if (value === null) fs.unlinkSync(filePath);
    else fs.writeFileSync(filePath, value);
    const after = snapshot(filePath);
    const change = describeChange(name, before, after);
    assert.ok(change);
    tracker.recordEdit({turnId: "turn", callId: String(++id), tool: "edit_file", filePath, before, after, change});
  }
  edit("file", "a\n");
  edit("file", "a\nb\n");
  assert.deepEqual(read(), {total: 1, added: 2, removed: 0, files: [{path: "file", added: 2, removed: 0}]});
  edit("file", null);
  assert.equal(read()?.total, 0);
  edit("binary", "\0abc");
  assert.equal(read()?.added, null);
  assert.equal(read()?.files[0].removed, null);
  assert.equal(sessionFiles(agent, "other", dir), undefined);
  assert.equal(sessionFiles(agent, tracker.getSessionId(), root), undefined);
});
