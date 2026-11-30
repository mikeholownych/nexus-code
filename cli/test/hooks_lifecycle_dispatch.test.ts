import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { HookRegistry, HOOK_EVENTS, type HookEvent } from "../src/core/hooks.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hook-lifecycle-"));
const home = path.join(root, "home");
const workspace = path.join(root, "workspace");
const operatorFile = path.join(home, ".config", "nexus", "hooks.json");
const oldHome = process.env.HOME;
fs.mkdirSync(path.dirname(operatorFile), { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
process.env.HOME = home;
after(() => {
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  fs.rmSync(root, { recursive: true, force: true });
});

const eventNames: Record<HookEvent, string> = {
  "pre-tool": "PreToolUse",
  "post-tool": "PostToolUse",
  "pre-verify": "PreVerify",
  "post-verify": "PostVerify",
  "permission-request": "PermissionRequest",
  "session-start": "SessionStart",
  "session-end": "SessionEnd",
  stop: "Stop",
  "pre-compact": "PreCompact",
};

test("nexus hooks test dispatches every declared event with its own event identity", async () => {
  for (const event of HOOK_EVENTS) {
    fs.writeFileSync(operatorFile, JSON.stringify({ version: 1, hooks: {
      [event]: [{ name: "lifecycle", tools: ["*"], command: ["/bin/true"] }],
    } }));
    fs.chmodSync(operatorFile, 0o600);
    const inputs: Record<string, unknown>[] = [];
    const registry = new HookRegistry({
      workspace: () => workspace,
      readOnly: () => false,
      permissionMode: () => "review",
      sessionId: () => "session-test",
      operatorFile,
      run: async (request) => {
        inputs.push(JSON.parse(request.stdin));
        return { exit: 0, signal: null, stdout: "", stderr: "", durationMs: 1 };
      },
    });

    const result = await registry.tryEvent(event, "lifecycle", { marker: event }, { success: true, output: "", error: null });
    assert.equal(result.runs.length, 1, `${event} hook must run`);
    assert.equal(inputs[0]?.nexus_event, event);
    assert.equal(inputs[0]?.hook_event_name, eventNames[event]);
    assert.deepEqual(inputs[0]?.tool_input, { marker: event });
  }
});
