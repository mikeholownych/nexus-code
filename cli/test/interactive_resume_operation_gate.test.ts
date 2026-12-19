/** Finding #1: interactive resume must not replay an unresolved tool call without an explicit operator decision. */
import "./helpers/leak_guard.js";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { ApplicationCore } from "../src/core/app.js";
import { SidecarServer } from "../src/sidecar.js";
import { SessionManager } from "../src/session.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { DurableStateManager, type InFlightOperationRecord } from "../src/core/state.js";
import { argsFingerprint } from "../src/core/operation_identity.js";
import { DEFAULT_CONTINUATION, type HarnessConfig } from "../src/types.js";
import { startGateway, makeRepo, makeHome, waitForEvent, waitUntil, type Reply } from "./helpers/fixtures.js";

function quiet<T extends AutonomousAgent>(agent: T): T {
  (agent as unknown as { ui: unknown }).ui = new Proxy({}, { get: () => () => {} });
  return agent;
}

const noArchive = () => ({ messages: [], unreadableLines: 0, uncommittedLines: 0, missingCompactions: [] });

function unresolvedOpFor(id: string, args: Record<string, unknown>, seq = 1): InFlightOperationRecord {
  return {
    invocationId: id,
    seq,
    toolName: "write_file",
    argsSummary: JSON.stringify(args).slice(0, 200),
    argsHash: argsFingerprint("write_file", args),
    startedAt: new Date().toISOString(),
    status: "outcome_unknown",
    outcomeUnknown: true,
  };
}

function configFor(endpoint: string, workspace: string): HarnessConfig {
  return {
    endpoint, model: "m", maxSteps: 6, temperature: 0, workspace, shell: "bash",
    approvalMode: "auto", fullAccess: true, continuation: { ...DEFAULT_CONTINUATION },
  } as HarnessConfig;
}

describe("interactive resume operation gate", () => {
  test("REPL restore reconstructs the unresolved operation and blocks identical reissue in auto mode until approved", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-op-gate-repl-"));
    const repo = makeRepo({ "README.md": "invented repository\n" });
    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = root;
    process.env.XDG_CONFIG_HOME = path.join(root, ".config");
    const target = { path: "ledger.txt", content: "approved write\n" };
    const args = { path: target.path, content: target.content, overwrite: true };
    const op = unresolvedOpFor("call_ledger_replay", args);
    const sessionId = "session_20261218_120000_gate0001";
    const stateDir = path.join(root, ".nexus", "tasks");
    const sessionsDir = path.join(root, ".nexus", "sessions");
    let sideEffects = 1;
    const gw = await startGateway((n): Reply => n % 2 === 1
      ? { kind: "tools", calls: [{ id: "call_ledger_retry", name: "write_file", args }] }
      : { kind: "text", content: "handled" });
    try {
      const identity = WorkspacePath.fromSelectedWorkspace(repo);
      const seed = quiet(new AutonomousAgent(configFor(gw.url, repo), 1, undefined, { durable: true }));
      const system = seed.getMessages()[0];
      seed.shutdown();
      const messages = [
        system,
        { role: "user", content: "Write ledger.txt." },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: op.invocationId, type: "function", function: { name: "write_file", arguments: JSON.stringify(args) } }],
        },
      ];
      const sessions = new SessionManager(sessionsDir, () => identity);
      sessions.saveSession({
        id: sessionId,
        workspace: repo,
        model: "m",
        messages,
        currentOperation: op,
        unresolvedOperations: [op],
        decisionHistory: [],
      } as any, identity);
      const restored = quiet(new AutonomousAgent(configFor(gw.url, repo), 1, undefined, { durable: true }));
      const internals = restored as any;
      internals.stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [identity] });
      internals.bridge.executeTool = async () => {
        sideEffects++;
        return { success: true, output: "write complete" };
      };
      try {
        const loaded = sessions.loadSession(sessionId);
        assert.ok(loaded);
        restored.restoreConversation(loaded, noArchive);
        assert.equal(restored.getCurrentOperation()?.invocationId, "call_ledger_replay");
        assert.ok(restored.getUnresolvedOperations().some((entry) => entry.invocationId === "call_ledger_replay"));

        const prompts: Array<{ tool: string; requireOperatorDecision: boolean | undefined }> = [];
        let allow = false;
        const confirm = async (tool: string, _values: Record<string, unknown>, _signal?: AbortSignal, options?: { requireOperatorDecision?: boolean }) => {
          prompts.push({ tool, requireOperatorDecision: options?.requireOperatorDecision });
          return allow;
        };
        await restored.runTurn("Retry the write.", confirm);
        assert.equal(sideEffects, 1, "an unresolved replay must not take effect before explicit approval");
        assert.equal(prompts.length, 1);
        assert.equal(prompts[0].requireOperatorDecision, true, "auto mode must not bypass the unresolved-operation decision");

        allow = true;
        await restored.runTurn("Retry the write.", confirm);
        assert.equal(sideEffects, 2, "explicit approval allows exactly one replay");
        assert.equal(prompts.at(-1)?.requireOperatorDecision, true);
        assert.equal(restored.getCurrentOperation(), null);
        assert.ok(restored.getDecisionHistory().some((entry) =>
          entry.type === "retry_authorized"
          && entry.invocationId === "call_ledger_replay"
          && entry.retryOfInvocationId === "call_ledger_replay"));
        sessions.saveSession({
          id: sessionId,
          workspace: repo,
          model: "m",
          messages: restored.getMessages(),
          currentOperation: restored.getCurrentOperation(),
          unresolvedOperations: restored.getUnresolvedOperations(),
          decisionHistory: restored.getDecisionHistory(),
        } as any, identity);
        const saved = sessions.loadSession(sessionId);
        assert.ok(saved?.decisionHistory?.some((entry) => entry.type === "retry_authorized" && entry.invocationId === "call_ledger_replay"));
      } finally {
        restored.shutdown();
      }
    } finally {
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
    }
  });

  test("sidecar/ACP session.resume gates an identical reissue, keeps side effects at one, and records approval lineage", async () => {
    const home = makeHome();
    const repo = makeRepo({ "README.md": "invented repository\n" });
    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    const target = { path: "schedule.txt", content: "approved schedule\n" };
    const args = { path: target.path, content: target.content, overwrite: true };
    const op = unresolvedOpFor("call_schedule_replay", args);
    const sessionId = "session_20261218_130000_gate0002";
    let sideEffects = 1;
    const gw = await startGateway((n): Reply => n % 2 === 1
      ? { kind: "tools", calls: [{ id: "call_schedule_retry", name: "write_file", args }] }
      : { kind: "text", content: "schedule handled" });
    try {
      const app = new ApplicationCore(configFor(gw.url, repo));
      const events: Array<Record<string, any>> = [];
      const agent = app.getAgent();
      const identity = agent.getWorkspacePathIdentity();
      const sessions = app.getSessionManager();
      const system = agent.getMessages()[0];
      sessions.saveSession({
        id: sessionId,
        workspace: repo,
        model: "m",
        messages: [
          system,
          { role: "user", content: "Write schedule.txt." },
          {
            role: "assistant",
            content: "",
            tool_calls: [{ id: op.invocationId, type: "function", function: { name: "write_file", arguments: JSON.stringify(args) } }],
          },
        ],
        currentOperation: op,
        unresolvedOperations: [op],
        decisionHistory: [],
      } as any, identity);
      const server = new SidecarServer({
        app,
        mode: "auto",
        resume: sessionId,
        write: (line) => events.push(JSON.parse(line)),
        historyFile: path.join(home, "history"),
      });
      server.start();
      try {
        await waitForEvent(events, (event) => event.type === "history");
        assert.equal(agent.getCurrentOperation()?.invocationId, "call_schedule_replay");
        (app.getAgent() as any).bridge.executeTool = async () => {
          sideEffects++;
          return { success: true, output: "schedule written" };
        };
        void server.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "turn-gate-1", text: "Retry the schedule write." }));
        const approval = await waitForEvent(events, (event) => event.type === "approval.request" && event.tool === "write_file");
        assert.equal(sideEffects, 1, "auto mode and resume must not replay before approval");
        await server.handleLine(JSON.stringify({ v: 1, type: "approve", id: approval.id, always: true }));
        await server.idle();
        assert.equal(sideEffects, 2, "explicit approval allows the replay once");
        const saved = sessions.loadSession(sessionId);
        assert.ok(saved);
        assert.ok(saved?.decisionHistory?.some((entry) =>
          entry.type === "retry_authorized"
          && entry.invocationId === "call_schedule_replay"
          && entry.retryOfInvocationId === "call_schedule_replay"),
          `expected retry lineage in persisted session history: ${JSON.stringify(saved?.decisionHistory)}`);
        assert.equal(saved?.unresolvedOperations?.length ?? 0, 0);
      } finally {
        await server.handleLine(JSON.stringify({ v: 1, type: "cancel" }));
        await server.idle();
        app.shutdown();
      }
    } finally {
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
    }
  });
});
