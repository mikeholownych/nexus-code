import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { AutonomousAgent } from "../src/agent.js";

function quiet(agent: AutonomousAgent): AutonomousAgent {
  (agent as any).ui = new Proxy({}, { get: () => () => {} });
  return agent;
}

test("RH-STREAM-3: spawn tool.start child_id is the delegation outcome id", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rh-stream-child-"));
  const original = AutonomousAgent.prototype.runSubagent;
  AutonomousAgent.prototype.runSubagent = async () => ({ completed: true, summary: "child done" });
  const starts: { tool: string; child_id?: string }[] = [];
  const ends: { tool: string; child_id?: string; delegate?: { child_id?: string; outcome?: string } }[] = [];
  let calls = 0;
  const agent = quiet(new AutonomousAgent({
    endpoint: "http://127.0.0.1:9/v1",
    model: "m",
    maxSteps: 4,
    temperature: 0,
    workspace: dir,
    shell: "bash",
    approvalMode: "auto",
    fullAccess: true,
  } as any));
  agent.setObserver({
    onToolStart: (event) => starts.push(event),
    onToolEnd: (event) => ends.push(event),
  });
  (agent as any).client = {
    endpoint: "http://127.0.0.1:9/v1",
    hasEverSucceeded: () => true,
    chatCompletionStream: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          role: "assistant",
          content: "",
          tool_calls: [{
            id: "call-spawn",
            type: "function",
            function: {
              name: "spawn_subagent",
              arguments: JSON.stringify({ prompt: "Report the workspace state.", profile: "researcher" }),
            },
          }],
        };
      }
      return { role: "assistant", content: "done" };
    },
  };
  try {
    await agent.runTurn("delegate a read-only look");
    const start = starts.find((event) => event.tool === "spawn_subagent");
    const end = ends.find((event) => event.tool === "spawn_subagent");
    assert.ok(start?.child_id, "tool.start carries child_id");
    assert.equal(end?.child_id, start?.child_id);
    assert.equal(end?.delegate?.child_id, start?.child_id);
    assert.equal(end?.delegate?.outcome, "completed");
    const toolMessage = (agent as any).messages.find((message: { role?: string; name?: string }) => message.role === "tool" && message.name === "spawn_subagent");
    assert.ok(toolMessage, "the parent received the spawn result");
    const outcome = JSON.parse(String(toolMessage.content));
    assert.equal(outcome.id, start?.child_id);
    assert.equal(starts.filter((event) => event.tool === "spawn_subagent").length, 1);
  } finally {
    AutonomousAgent.prototype.runSubagent = original;
    agent.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
