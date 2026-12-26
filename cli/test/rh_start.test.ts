import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { AutonomousAgent } from "../src/agent.js";
import { runDoctor } from "../src/doctor.js";
import { McpConnection } from "../src/mcp.js";

function quiet(agent: AutonomousAgent): AutonomousAgent {
  (agent as any).ui = new Proxy({}, { get: () => () => {} });
  return agent;
}

function workspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rh-start-"));
}

function agentIn(dir: string): AutonomousAgent {
  return quiet(new AutonomousAgent({
    endpoint: "http://127.0.0.1:9/v1",
    model: "m",
    maxSteps: 1,
    temperature: 0,
    workspace: dir,
    shell: "bash",
    approvalMode: "auto",
    fullAccess: true,
  } as any));
}

function userMcp(body: unknown): string {
  const file = path.join(os.homedir(), ".config", "nexus", "mcp.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(body));
  return file;
}

test("RH-START-1: a connect that never resolves does not block the turn, and the notice names the server", async () => {
  const dir = workspace();
  const mcpFile = userMcp({ mcpServers: { slowpoke: { command: "nexus-mcp-slowpoke" } } });
  const original = McpConnection.prototype.connect;
  const notices: string[] = [];
  let modelCalls = 0;
  let noticeBeforeModel = false;
  let modelAt = 0;
  McpConnection.prototype.connect = function (this: McpConnection) {
    assert.equal(this.serverName, "slowpoke");
    return new Promise(() => {});
  };
  const agent = agentIn(dir);
  agent.setObserver({ onNotice: (text) => notices.push(text) });
  (agent as any).client = {
    endpoint: "http://127.0.0.1:9/v1",
    hasEverSucceeded: () => true,
    chatCompletionStream: async () => {
      if (modelCalls === 0) modelAt = Date.now();
      noticeBeforeModel = notices.some((text) => text.includes("did not connect") && text.includes("slowpoke"));
      modelCalls += 1;
      return { role: "assistant", content: "ok" };
    },
  };
  const join = agent.joinExtensibility.bind(agent);
  let joinMs = 0;
  agent.joinExtensibility = async (budgetMs?: number) => {
    const started = Date.now();
    try {
      await join(budgetMs);
    } finally {
      joinMs = Date.now() - started;
    }
  };
  try {
    await agent.runTurn("say ok");
    assert.equal(modelCalls >= 1, true);
    assert.equal(noticeBeforeModel, true);
    assert.ok(modelAt > 0);
    assert.ok(joinMs < 1000, `extensibility join blocked the turn for ${joinMs}ms`);
  } finally {
    McpConnection.prototype.connect = original;
    agent.shutdown();
    fs.rmSync(mcpFile, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RH-START-2: a thrown connect degrades the process and is not retried", async () => {
  const dir = workspace();
  const agent = agentIn(dir);
  let loads = 0;
  let registryResets = 0;
  const manager = agent.getMcpManager();
  manager.loadAndConnect = async () => {
    loads += 1;
    throw new Error("connect exploded");
  };
  const registry = (agent as any).toolRegistry;
  const unregister = registry.unregisterExtensions.bind(registry);
  registry.unregisterExtensions = () => {
    registryResets += 1;
    unregister();
  };
  (agent as any).client = {
    endpoint: "http://127.0.0.1:9/v1",
    hasEverSucceeded: () => true,
    chatCompletionStream: async () => ({ role: "assistant", content: "ok" }),
  };
  try {
    await agent.runTurn("first");
    assert.equal(loads, 1);
    assert.equal(registryResets, 0);
    await agent.runTurn("second");
    assert.equal(loads, 1);
    assert.equal(registryResets, 0);
  } finally {
    agent.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RH-START-3: an untrusted workspace server is not connected", async () => {
  const dir = workspace();
  fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: "nexus-mcp-local" } } }));
  const original = McpConnection.prototype.connect;
  const connected: string[] = [];
  const notices: string[] = [];
  McpConnection.prototype.connect = async function (this: McpConnection) {
    connected.push(this.serverName);
    return false;
  };
  const agent = agentIn(dir);
  agent.setObserver({ onNotice: (text) => notices.push(text) });
  try {
    await (agent as any).joinExtensibility(200);
    assert.deepEqual(connected, []);
    assert.match(notices.join("\n"), /nexus trust/);
  } finally {
    McpConnection.prototype.connect = original;
    agent.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RH-START-4: doctor still does not start MCP servers", async () => {
  const dir = workspace();
  userMcp({ mcpServers: { listed: { command: "nexus-mcp-listed" } } });
  const original = McpConnection.prototype.connect;
  let connects = 0;
  McpConnection.prototype.connect = async () => {
    connects += 1;
    return false;
  };
  try {
    const report = await runDoctor({ config: { workspace: dir, endpoint: "http://127.0.0.1:9/v1", model: "m", shell: "bash" } as any, home: os.homedir(), timeoutMs: 2000 });
    const mcp = report.findings.find((finding) => finding.id === "mcp.config");
    assert.ok(mcp, "mcp.config finding");
    assert.match(mcp!.explanation, /Servers were inspected from configuration only; none was started/);
    assert.equal(connects, 0);
  } finally {
    McpConnection.prototype.connect = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
