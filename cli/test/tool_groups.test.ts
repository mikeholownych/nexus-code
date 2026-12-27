/**
 * Rarely used tools are offered only when a task needs them (each offered schema is sent with every request), and are
 * never out of reach: the operator's request, enable_tools, or a direct call turns their group on for the conversation.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { DEFAULT_CONTINUATION } from "../src/types.js";
import { startGateway, Reply } from "./helpers/fixtures.js";
import { startFakeMcp } from "./helpers/tool_characterization.js";
import { groupsTriggeredBy, mcpGroupsTriggeredBy } from "../src/core/tool_groups.js";

const names = (agent: any): string[] => agent.getEffectiveTools().map((t: any) => t.function.name);

test("by default the browser, LSP, web, extra-search and knowledge tools are not offered; enable_tools is", () => {
  const agent: any = new AutonomousAgent({ endpoint: "http://127.0.0.1:9/v1", model: "m", maxSteps: 1, workspace: os.tmpdir(), shell: "bash" } as any);
  try {
    const offered = names(agent);
    for (const hidden of ["browser_navigate", "lsp_hover", "search_web", "fetch_web", "hybrid_search", "manage_knowledge"]) assert.ok(!offered.includes(hidden), hidden);
    for (const core of ["read_file", "edit_file", "run_command", "run_tests", "search_code", "task_completed", "enable_tools"]) assert.ok(offered.includes(core), core);
  } finally {
    agent.shutdown();
  }
});

test("the operator's request turns groups on", () => {
  assert.deepEqual(groupsTriggeredBy("Take a screenshot of the page at localhost:3000"), ["browser"]);
  assert.deepEqual(groupsTriggeredBy("Read https://example.com/spec and implement it"), ["web"]);
  assert.deepEqual(groupsTriggeredBy("Fix the off-by-one in slugify.js"), []);
});

test("enable_tools and a direct call to a hidden tool both offer its group from the next step", { timeout: 60_000 }, async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-groups-"));
  // LSP tools are only advertised/enabled in trusted workspaces (F-08 posture alignment).
  setWorkspaceTrusted(repo, true);
  const steps: Reply[] = [
    { kind: "tools", calls: [{ name: "enable_tools", args: { groups: ["lsp"] } }] },
    { kind: "tools", calls: [{ name: "cst_symbols", args: { path: "." } }] },
    { kind: "text", content: "done" },
  ];
  const gw = await startGateway((n) => steps[n - 1] ?? { kind: "text", content: "done" });
  const agent: any = new AutonomousAgent({ endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0, workspace: repo, shell: "bash", continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 } } as any);
  agent.ui = new Proxy({}, { get: () => () => {} });
  try {
    await agent.runTurn("Look around.");
    const toolsAt = (i: number) => ((gw.requests[i] as any).tools ?? []).map((t: any) => t.function.name);
    assert.ok(!toolsAt(0).includes("lsp_hover"), "not offered at first");
    assert.ok(toolsAt(1).includes("lsp_hover"), "offered after enable_tools");
    assert.ok(!toolsAt(1).includes("cst_symbols"));
    assert.ok(toolsAt(2).includes("cst_symbols"), "offered after a direct call");
    const result = (gw.requests[1] as any).messages.filter((m: any) => m.role === "tool").at(-1);
    assert.match(result.content, /Enabled lsp: lsp_definition, lsp_hover, lsp_diagnostics/);
  } finally {
    agent.shutdown();
    await gw.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

/** Twenty tools of about 1,100 characters each: two such servers are over a tenth of a 65,536-token window, one is not. */
const manyTools = (prefix: string): object[] => Array.from({ length: 20 }, (_, i) => ({
  name: `${prefix}_${i}`,
  description: `Tool ${i}. ${"It does one small thing to a record. ".repeat(25)}`,
  inputSchema: { type: "object", properties: { text: { type: "string", description: "What to send." } }, required: ["text"] },
}));

/** An agent in a throwaway repository with the given MCP servers connected, and a scripted model. */
async function withServers(servers: Record<string, object[]>, steps: Reply[], check: (agent: any, requests: any[]) => Promise<void>, config: object = {}): Promise<void> {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-mcp-groups-"));
  const running = await Promise.all(Object.values(servers).map((tools) => startFakeMcp(tools)));
  const gw = await startGateway((n) => steps[n - 1] ?? { kind: "text", content: "done" });
  const agent: any = new AutonomousAgent({ endpoint: gw.url, model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash", contextLimit: 65_536, fullAccess: true, continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 }, ...config } as any);
  agent.ui = new Proxy({}, { get: () => () => {} });
  try {
    await agent.initExtensibility();
    for (const [i, name] of Object.keys(servers).entries()) {
      const added = await agent.getMcpManager().addServer(name, { url: running[i].url, transport: "http" }, true);
      assert.ok(added.success, added.error);
    }
    await agent.initExtensibility();
    await check(agent, gw.requests);
  } finally {
    agent.shutdown();
    await gw.close();
    await Promise.all(running.map((server) => server.close()));
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

const sent = (request: any): string[] => (request.tools ?? []).map((t: any) => t.function.name);
const lastResult = (request: any): string => request.messages.filter((m: any) => m.role === "tool").at(-1).content;

test("large MCP servers are offered on demand: enable_tools lists them, and a server enabled stays", { timeout: 60_000 }, async () => {
  const steps: Reply[] = [
    { kind: "tools", calls: [{ name: "enable_tools", args: { groups: ["mcp:tracker"] } }] },
    { kind: "tools", calls: [{ name: "mcp__tracker__issue_3", args: { text: "hello" } }] },
    { kind: "tools", calls: [{ name: "enable_tools", args: { groups: ["mcp:nowhere"] } }] },
  ];
  await withServers({ tracker: manyTools("issue"), wiki: manyTools("page") }, steps, async (agent, requests) => {
    await agent.runTurn("Look around.", async () => true);
    assert.ok(!sent(requests[0]).some((name) => name.startsWith("mcp__")), "none at first");
    const enable = requests[0].tools.find((t: any) => t.function.name === "enable_tools").function;
    assert.match(enable.description, /mcp:tracker — MCP server tools: issue_0, issue_1,/);
    assert.ok(enable.parameters.properties.groups.items.enum.includes("mcp:wiki"));

    assert.match(lastResult(requests[1]), /Enabled mcp:tracker: mcp__tracker__issue_0/);
    assert.equal(sent(requests[1]).filter((name) => name.startsWith("mcp__tracker__")).length, 20);
    assert.ok(!sent(requests[1]).some((name) => name.startsWith("mcp__wiki__")), "the other server stays hidden");
    assert.match(lastResult(requests[2]), /echo:hello/, "an enabled tool runs");
    assert.match(lastResult(requests[3]), /name one or more of: .*mcp:tracker, mcp:wiki/, "an unknown group is refused with the ones that exist");
    assert.ok(sent(requests[3]).includes("mcp__tracker__issue_3"), "still offered");
  });
});

test("a request that names an MCP server, or a direct call, turns that server on", { timeout: 60_000 }, async () => {
  const steps: Reply[] = [{ kind: "tools", calls: [{ name: "mcp__wiki__page_1", args: { text: "direct" } }] }];
  await withServers({ tracker: manyTools("issue"), wiki: manyTools("page") }, steps, async (agent, requests) => {
    await agent.runTurn("Find the open bugs in Tracker.", async () => true);
    assert.ok(sent(requests[0]).includes("mcp__tracker__issue_0") && !sent(requests[0]).includes("mcp__wiki__page_1"));
    assert.match(lastResult(requests[1]), /echo:direct/, "a hidden tool the model names still runs");
    assert.ok(sent(requests[1]).includes("mcp__wiki__page_1"));
  });
  assert.deepEqual(mcpGroupsTriggeredBy("Open a GitHub issue", ["github", "git"]), ["mcp:github"], "whole names only");
});

test("MCP tools that fit are all offered, and an agent that cannot call enable_tools is offered all of its own", { timeout: 60_000 }, async () => {
  await withServers({ tracker: manyTools("issue") }, [], async (agent) => {
    assert.equal(names(agent).filter((name) => name.startsWith("mcp__")).length, 20, "one server is under the share");
  });
  await withServers({ tracker: manyTools("issue"), wiki: manyTools("page") }, [], async (agent) => {
    assert.ok(!names(agent).some((name) => name.startsWith("mcp__")));
    agent.delegatedToolAllowList = new Set(["read_file", ...agent.mcpServerTools().get("tracker"), ...agent.mcpServerTools().get("wiki")]);
    assert.equal(names(agent).filter((name) => name.startsWith("mcp__")).length, 40);
  });
});
