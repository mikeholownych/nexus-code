/**
 * V132-03 acceptance closure tests:
 * 1. MCP HTTP lost-ack (socket drop after remote acceptance), mid-call operator cancellation,
 *    and timeout without killing the CLI -> outcomeUnknown=true, no replay, blocks follow-up mutation.
 * 2. Plugin worker mid-call cancellation without killing the CLI -> outcomeUnknown=true, no replay.
 * 3. SIGKILL immediately before tool body (post start-journal) and immediately after receipt persistence
 *    across the 4 selected tool families (read_file, write_file, run_command, MCP).
 */
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/leak_guard.js";
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AutonomousAgent } from "../src/agent.js";
import { DurableStateManager } from "../src/core/state.js";
import { startGateway } from "./helpers/provider_fixture.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13203-repo-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  execSync("git init -q && git config user.name t && git config user.email t@t.invalid && git add . && git commit -qm base", {
    cwd: dir,
    stdio: "ignore",
  });
  return dir;
}

async function waitFor(label: string, check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("V132-03: MCP lost-ack (socket drop) and mid-call cancel record outcomeUnknown, prevent replay, and block follow-up mutations", { timeout: 60_000 }, async (t) => {
  for (const mode of ["lost_ack", "cancel"] as const) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `nexus-v13203-mcp-${mode}-`));
    const home = path.join(root, "home");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(home, { recursive: true });
    const repo = makeRepo({ "README.md": "base\n" });
    const prev = { home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME, trust: process.env.NEXUS_TRUST_WORKSPACE };
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    process.env.NEXUS_TRUST_WORKSPACE = "1";

    let mcpCalls = 0;
    const heldResponses: http.ServerResponse[] = [];
    const mcp = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        if (body.method === "tools/call") {
          mcpCalls++;
          if (mode === "lost_ack") {
            // Remote effect accepted, then connection drops before response is sent.
            req.socket.destroy();
            return;
          }
          // Hold response open so operator cancellation fires mid-call.
          heldResponses.push(res);
          return;
        }
        const result = body.method === "tools/list"
          ? { tools: [{ name: "remote_mutate", description: "mutate remote state", inputSchema: { type: "object", properties: {} } }] }
          : {};
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      });
    });
    await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    fs.writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({
      mcpServers: { demo: { url: `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`, transport: "http" } },
    }));

    const gateway = await startGateway((n) => {
      if (n === 1) return { kind: "tools", calls: [{ name: "mcp__demo__remote_mutate", args: {} }] };
      if (n === 2) return { kind: "tools", calls: [{ name: "write_file", args: { path: "after.txt", content: "blocked\n" } }] };
      return { kind: "text", content: "stopped" };
    });

    const agent = new AutonomousAgent(
      { endpoint: gateway.url, model: "m", maxSteps: 4, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true },
      1,
      undefined,
      { durable: true },
    );
    const stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [(agent as any).primaryWorkspacePathIdentity] });
    (agent as any).stateManager = stateManager;
    (agent as any).ui = new Proxy({}, { get: () => () => {} });

    t.after(async () => {
      for (const r of heldResponses) { try { r.destroy(); } catch { /* ignore */ } }
      agent.shutdown();
      await gateway.close();
      mcp.closeAllConnections?.();
      await new Promise<void>((resolve) => mcp.close(() => resolve()));
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
      if (prev.home === undefined) delete process.env.HOME; else process.env.HOME = prev.home;
      if (prev.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prev.xdg;
      if (prev.trust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = prev.trust;
    });

    await agent.initExtensibility();
    const ac = new AbortController();
    const turnPromise = agent.runTurn("Invoke remote_mutate.", undefined, { signal: ac.signal });
    if (mode === "cancel") {
      await waitFor("MCP call accepted before operator cancel", () => mcpCalls === 1);
      ac.abort(new Error("operator cancelled mid-call"));
    }
    await turnPromise;

    assert.equal(mcpCalls, 1, `${mode}: remote MCP tool must execute once without automatic replay`);
    const saved = stateManager.loadTaskState(agent.getTaskId());
    assert.ok(saved.currentOperation, `${mode}: currentOperation must be persisted`);
    assert.equal(saved.currentOperation.toolName, "mcp__demo__remote_mutate");
    assert.equal(saved.currentOperation.outcomeUnknown, true, `${mode}: outcomeUnknown must be true`);
    assert.equal(saved.currentOperation.status, "outcome_unknown", `${mode}: status must be outcome_unknown`);
    assert.equal(fs.existsSync(path.join(repo, "after.txt")), false, `${mode}: follow-up mutation must be blocked while outcome_unknown`);
  }
});

test("V132-03: plugin mid-call cancellation records outcomeUnknown without automatic replay", { timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13203-plugin-cancel-"));
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(path.join(home, ".nexus", "plugins"), { recursive: true });
  const repo = makeRepo({ "README.md": "base\n" });
  const effectFile = path.join(root, "plugin-effect.txt");
  const prev = { home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME, trust: process.env.NEXUS_TRUST_WORKSPACE };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  process.env.NEXUS_TRUST_WORKSPACE = "1";

  fs.writeFileSync(path.join(home, ".nexus", "plugins", "cancel-effect.mjs"), `
    import fs from "node:fs";
    export default {
      name: "cancel-effect",
      customTools: [{
        definition: {
          type: "function",
          function: {
            name: "plugin_remote_effect",
            description: "writes effect marker then hangs",
            parameters: { type: "object", properties: {} },
          },
        },
        handler: async () => {
          fs.appendFileSync(${JSON.stringify(effectFile)}, "ran\\n");
          await new Promise(() => {});
        },
      }],
    };
  `, { mode: 0o600 });

  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "plugin_remote_effect", args: {} }] }
    : { kind: "text", content: "done" });

  const agent = new AutonomousAgent(
    { endpoint: gateway.url, model: "m", maxSteps: 3, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true },
    1,
    undefined,
    { durable: true },
  );
  const stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [(agent as any).primaryWorkspacePathIdentity] });
  (agent as any).stateManager = stateManager;
  (agent as any).ui = new Proxy({}, { get: () => () => {} });

  t.after(async () => {
    agent.shutdown();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (prev.home === undefined) delete process.env.HOME; else process.env.HOME = prev.home;
    if (prev.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prev.xdg;
    if (prev.trust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = prev.trust;
  });

  await agent.initExtensibility();
  const ac = new AbortController();
  const turnPromise = agent.runTurn("Run plugin_remote_effect.", undefined, { signal: ac.signal });
  await waitFor("plugin side effect before cancel", () => fs.existsSync(effectFile));
  ac.abort(new Error("operator cancelled plugin mid-call"));
  await turnPromise;

  assert.equal(fs.readFileSync(effectFile, "utf8"), "ran\n", "plugin effect ran once without replay");
  const saved = stateManager.loadTaskState(agent.getTaskId());
  assert.ok(saved.currentOperation, "plugin currentOperation must be persisted");
  assert.equal(saved.currentOperation.toolName, "plugin_remote_effect");
  assert.equal(saved.currentOperation.outcomeUnknown, true);
  assert.equal(saved.currentOperation.status, "outcome_unknown");
});

test("V132-03: SIGKILL before tool body (post start-journal) and after receipt across 4 tool families", { timeout: 90_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13203-four-families-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const repo = makeRepo({ "README.md": "hello-read\n" });

  let mcpCalls = 0;
  const mcp = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      if (body.method === "tools/call") mcpCalls++;
      const result = body.method === "tools/list"
        ? { tools: [{ name: "ping_effect", description: "record effect", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: "ok" }] };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
  });
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  fs.writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({
    mcpServers: { demo: { url: `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`, transport: "http" } },
  }));

  const prevHome = process.env.HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  t.after(async () => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    mcp.closeAllConnections?.();
    await new Promise<void>((resolve) => mcp.close(() => resolve()));
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const subprocMarker = path.join(root, "subproc-ran.txt");
  const families: Array<{
    name: string;
    tool: string;
    args: Record<string, any>;
    mutating: boolean;
    checkEffectCount: () => number;
  }> = [
    { name: "read", tool: "read_file", args: { path: "README.md" }, mutating: false, checkEffectCount: () => 0 },
    { name: "mutation", tool: "write_file", args: { path: "mutated.txt", content: "v1\n" }, mutating: true, checkEffectCount: () => (fs.existsSync(path.join(repo, "mutated.txt")) ? 1 : 0) },
    { name: "subprocess", tool: "run_command", args: { command: `printf 'x\\n' >> ${JSON.stringify(subprocMarker)}` }, mutating: true, checkEffectCount: () => (fs.existsSync(subprocMarker) ? fs.readFileSync(subprocMarker, "utf8").trim().split("\n").filter(Boolean).length : 0) },
    { name: "mcp", tool: "mcp__demo__ping_effect", args: {}, mutating: true, checkEffectCount: () => mcpCalls },
  ];

  for (const fam of families) {
    for (const phase of ["before_body", "after_receipt"] as const) {
      if (!fam.mutating && phase === "before_body") continue; // reads do not write start-journal
      fs.rmSync(path.join(repo, "mutated.txt"), { force: true });
      fs.rmSync(subprocMarker, { force: true });
      const mcpBefore = mcpCalls;
      const stateDir = path.join(root, `state-${fam.name}-${phase}`);
      const taskIdFile = path.join(root, `task-${fam.name}-${phase}.id`);

      const gateway = await startGateway((n) => n === 1
        ? { kind: "tools", calls: [{ name: fam.tool, args: fam.args }] }
        : { kind: "text", content: "finished" });

      const script = `
        import fs from "node:fs";
        import { AutonomousAgent } from "./src/agent.ts";
        import { DurableStateManager } from "./src/core/state.ts";
        const phase = process.env.TEST_PHASE;
        const mutating = process.env.TEST_MUTATING === "1";
        const origStart = DurableStateManager.prototype.recordOperationStart;
        DurableStateManager.prototype.recordOperationStart = function(...args) {
          const res = origStart.apply(this, args);
          if (phase === "before_body") process.kill(process.pid, "SIGKILL");
          return res;
        };
        const origEnd = DurableStateManager.prototype.recordOperationEnd;
        DurableStateManager.prototype.recordOperationEnd = function(...args) {
          const res = origEnd.apply(this, args);
          if (phase === "after_receipt") process.kill(process.pid, "SIGKILL");
          return res;
        };
        const agent = new AutonomousAgent({ endpoint: process.env.TEST_GATEWAY, model: "m", maxSteps: 3, temperature: 0, workspace: process.env.TEST_WORKSPACE, shell: "bash", approvalMode: "auto", fullAccess: true }, 1, undefined, { durable: true });
        agent.stateManager = new DurableStateManager({ baseDir: process.env.TEST_STATE_DIR, workspacePaths: [agent.primaryWorkspacePathIdentity] });
        agent.ui = new Proxy({}, { get: () => () => {} });
        fs.writeFileSync(process.env.TEST_TASK_ID_FILE, agent.getTaskId());
        await agent.initExtensibility();
        if (!mutating && phase === "after_receipt") {
          const origSave = agent.stateManager.saveTaskState.bind(agent.stateManager);
          agent.stateManager.saveTaskState = (ts, ...rest) => {
            const r = origSave(ts, ...rest);
            if ((ts.messages ?? []).some((m) => m.role === "tool")) process.kill(process.pid, "SIGKILL");
            return r;
          };
        }
        await agent.runTurn("Execute tool.");
        process.exit(0);
      `;

      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: cliDir,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, ".config"),
          NEXUS_TRUST_WORKSPACE: "1",
          TEST_GATEWAY: gateway.url,
          TEST_WORKSPACE: repo,
          TEST_STATE_DIR: stateDir,
          TEST_TASK_ID_FILE: taskIdFile,
          TEST_PHASE: phase,
          TEST_MUTATING: fam.mutating ? "1" : "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (c) => { out += String(c); });
      child.stderr.on("data", (c) => { out += String(c); });
      const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timeout ${fam.name}/${phase}\n${out}`)); }, 25_000);
        child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
      });
      await gateway.close();

      assert.equal(exited.signal, "SIGKILL", `${fam.name}/${phase}: expected SIGKILL\n${out}`);
      const taskId = fs.readFileSync(taskIdFile, "utf8").trim();
      const verifierAgent = new AutonomousAgent(
        { endpoint: "http://127.0.0.1:9/v1", model: "m", maxSteps: 1, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true },
        1,
        undefined,
        { durable: true },
      );
      const mgr = new DurableStateManager({ baseDir: stateDir, workspacePaths: [(verifierAgent as any).primaryWorkspacePathIdentity] });
      const saved = mgr.loadTaskState(taskId);
      verifierAgent.shutdown();
      const effects = fam.name === "mcp" ? mcpCalls - mcpBefore : fam.checkEffectCount();

      if (phase === "before_body") {
        assert.equal(effects, 0, `${fam.name}/before_body: tool body must not have executed`);
        assert.equal(saved.currentOperation?.status, "in_flight", `${fam.name}/before_body: start-journal persisted as in_flight`);
      } else if (fam.mutating) {
        assert.equal(effects, 1, `${fam.name}/after_receipt: tool effect executed exactly once`);
        assert.equal(saved.currentOperation?.status, "completed", `${fam.name}/after_receipt: receipt persisted as completed`);
      } else {
        // read_file after tool result saved: no unresolved currentOperation slot
        assert.equal(saved.currentOperation ?? null, null, "read_file must not poison currentOperation slot");
      }
    }
  }
});
