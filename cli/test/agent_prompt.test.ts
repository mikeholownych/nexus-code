import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";

test("agent instructions preserve unbounded progress and require evidence-bounded status answers", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-agent-prompt-"));
  const agent = new AutonomousAgent({
    endpoint: "http://127.0.0.1:1/v1",
    model: "prompt-test",
    workspace,
    shell: "bash",
  } as any);
  try {
    const prompt = (agent as any).buildSystemPrompt() as string;
    assert.match(prompt, /`maxSteps` is a per-segment checkpoint size, not a cumulative limit/);
    assert.match(prompt, /continue progressing work across segments/);
    assert.match(prompt, /Handle the operator's latest direct question first/);
    assert.match(prompt, /A timeout means the command exceeded its deadline; it does not identify the cause or a failing test/);
    assert.match(prompt, /truncated output is not proof that omitted checks failed/);
  } finally {
    agent.shutdown();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
