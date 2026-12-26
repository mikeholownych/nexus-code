/**
 * SPEC-01 effect classes: every capability declares what it can affect, and review mode asks before writes, commands
 * and network egress (HIST-05: network tools used to run unasked even under --approve). ACC-SAFE-02.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { AutonomousAgent } from "../src/agent.js";
import { isWorkspaceTrusted, setWorkspaceTrusted } from "../src/workspace_trust.js";
import { DurableStateManager } from "../src/core/state.js";
import { CapabilityRegistry, EFFECT_CLASSES, needsOperatorDecision, type EffectClass } from "../src/core/capabilities.js";
import { ApprovalPolicy } from "../src/core/approval_policy.js";
import { runDoctor, renderDoctorText } from "../src/doctor.js";
import { ApplicationCore } from "../src/core/app.js";
import { SidecarServer } from "../src/sidecar.js";
import { SessionManager } from "../src/session.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { buildSessionExport } from "../src/session_export.js";
import { scanSessions } from "../src/core/retention.js";
import {
  MAX_DENIED_APPROVAL_RECORD_BYTES,
  appendDeniedApprovalRecord,
  buildDeniedApprovalRecord,
  computeConfinedBeforeSha256,
  isValidSessionPersistenceId,
  readDeniedApprovalRecords,
} from "../src/core/denied_approvals.js";
import { startGateway } from "./helpers/provider_fixture.js";

const EXPECTED: Record<string, EffectClass> = {
  read_file: "read_workspace", list_dir: "read_workspace", search_code: "read_workspace", find_files: "read_workspace",
  search_symbols: "read_workspace", file_info: "read_workspace", batch_read: "read_workspace", file_tree: "read_workspace",
  git_status: "read_workspace", git_diff: "read_workspace", git_log: "read_workspace", cst_symbols: "read_workspace",
  outline_file: "read_workspace", trigram_search: "read_workspace", hybrid_search: "read_workspace",
  write_file: "write_workspace", edit_file: "write_workspace", patch_file: "write_workspace", delete_file: "write_workspace",
  manage_knowledge: "write_workspace",
  run_command: "exec", run_tests: "exec", lsp_hover: "exec", lsp_definition: "exec", lsp_diagnostics: "exec",
  fetch_web: "egress", search_web: "egress", browser_navigate: "egress", browser_screenshot: "write_workspace",
  browser_click: "egress", browser_type: "egress", browser_console_logs: "egress",
  spawn_subagent: "delegate", activate_skill: "context_inject",
  task_completed: "internal", update_plan: "internal", update_requirements: "internal", read_objective: "internal", read_tool_output: "internal",
  read_findings: "internal", read_archive: "internal", enable_tools: "internal",
};

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-approval-"));
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  execSync("git init -q && git config user.name t && git config user.email t@t.invalid && git add . && git commit -qm base", { cwd: repo, stdio: "ignore" });
  return repo;
}

function agentFor(url: string, repo: string, stateDir: string): AutonomousAgent {
  const agent = new AutonomousAgent({ endpoint: url, model: "m", maxSteps: 8, temperature: 0, workspace: repo, shell: "bash" } as any);
  const a = agent as any;
  a.stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [a.primaryWorkspacePathIdentity] });
  return agent;
}

describe("effect classes", () => {
  test("every registered capability declares the expected effect class", () => {
    const repo = makeRepo();
    const agent = agentFor("http://127.0.0.1:9/v1", repo, fs.mkdtempSync(path.join(os.tmpdir(), "nexus-approval-state-")));
    try {
      const caps = agent.capabilityRegistry.listCapabilities();
      const seen = new Set<string>();
      for (const cap of caps) {
        seen.add(cap.modelToolName);
        assert.ok(EFFECT_CLASSES.includes(cap.effect), `${cap.modelToolName} has no valid effect class`);
        assert.equal(cap.effect, EXPECTED[cap.modelToolName], `${cap.modelToolName} effect`);
      }
      for (const name of Object.keys(EXPECTED)) assert.ok(seen.has(name), `${name} is not registered`);
    } finally {
      agent.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("read_tool_output is not registered when output masking is off", () => {
    const previous = process.env.NEXUS_TOOL_OUTPUT_MASK_TOKENS;
    process.env.NEXUS_TOOL_OUTPUT_MASK_TOKENS = "off";
    const repo = makeRepo();
    const agent = agentFor("http://127.0.0.1:9/v1", repo, fs.mkdtempSync(path.join(os.tmpdir(), "nexus-approval-state-")));
    try {
      assert.equal(agent.capabilityRegistry.getByToolName("read_tool_output"), undefined);
    } finally {
      agent.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
      if (previous === undefined) delete process.env.NEXUS_TOOL_OUTPUT_MASK_TOKENS; else process.env.NEXUS_TOOL_OUTPUT_MASK_TOKENS = previous;
    }
  });

  test("review mode asks before writes, commands and egress; never before reads, delegation or bookkeeping", () => {
    const asked = EFFECT_CLASSES.filter(needsOperatorDecision);
    assert.deepEqual([...asked].sort(), ["egress", "exec", "write_workspace"]);
  });

  test("a capability without an effect class cannot be registered", () => {
    const registry = new CapabilityRegistry();
    assert.throws(
      () => registry.register({ id: "x", modelToolName: "x", category: "fs", mutating: false, sideEffectContract: "", backend: "ts_native", toolDefinition: { type: "function", function: { name: "x", description: "", parameters: {} } } } as any),
      /effect must be one of/,
    );
  });
});

describe("review-mode gate in the agent loop", () => {
  test("egress asks once per origin; reads never ask", async () => {
    const replies = [
      { kind: "tools" as const, calls: [{ name: "fetch_web", args: { url: "https://example.invalid/a" } }] },
      { kind: "tools" as const, calls: [{ name: "fetch_web", args: { url: "https://example.invalid/b" } }] },
      { kind: "tools" as const, calls: [{ name: "fetch_web", args: { url: "https://other.invalid/c" } }] },
      { kind: "tools" as const, calls: [{ name: "read_file", args: { path: "base.txt" } }] },
      { kind: "text" as const, content: "done" },
    ];
    const gw = await startGateway((n) => replies[Math.min(n, replies.length) - 1]);
    const repo = makeRepo();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-approval-state-"));
    const agent = agentFor(gw.url, repo, stateDir);
    const asked: string[] = [];
    try {
      await agent.runTurn("look things up", async (tool, args) => {
        asked.push(`${tool} ${args.url ?? args.path ?? ""}`);
        return true;
      });
      assert.deepEqual(asked, ["fetch_web https://example.invalid/a", "fetch_web https://other.invalid/c"]);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("a denied egress call does not run and is not remembered as approved", async () => {
    const replies = [
      { kind: "tools" as const, calls: [{ name: "fetch_web", args: { url: "https://example.invalid/a" } }] },
      { kind: "tools" as const, calls: [{ name: "fetch_web", args: { url: "https://example.invalid/a" } }] },
      { kind: "text" as const, content: "gave up" },
    ];
    const gw = await startGateway((n) => replies[Math.min(n, replies.length) - 1]);
    const repo = makeRepo();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-approval-state-"));
    const agent = agentFor(gw.url, repo, stateDir);
    let asks = 0;
    try {
      await agent.runTurn("look it up", async () => {
        asks++;
        return false;
      });
      assert.equal(asks, 2, "a denial is asked again next time, never silently allowed");
      const toolResults = gw.requests.at(-1)!.body.messages.filter((m: any) => m.role === "tool");
      assert.ok(toolResults.every((m: any) => /rejected by the user/.test(String(m.content))), "denied calls report the rejection");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("ApprovalPolicy permission-mode decision matrix", () => {
  const policy = new ApprovalPolicy();

  test("read_workspace and delegate never require operator decision", () => {
    for (const mode of ["auto", "review", "read-only"] as const) {
      for (const trusted of [true, false]) {
        assert.equal(policy.requiresDecision("read_workspace", { mode, trusted }), false);
        assert.equal(policy.requiresDecision("delegate", { mode, trusted }), false);
        assert.equal(policy.requiresDecision("internal", { mode, trusted }), false);
      }
    }
  });

  test("write_workspace requires decision in review mode, not in auto or read-only", () => {
    assert.equal(policy.requiresDecision("write_workspace", { mode: "review", trusted: true }), true);
    assert.equal(policy.requiresDecision("write_workspace", { mode: "review", trusted: false }), true);
    assert.equal(policy.requiresDecision("write_workspace", { mode: "auto", trusted: true }), false);
    assert.equal(policy.requiresDecision("write_workspace", { mode: "auto", trusted: false }), false);
    assert.equal(policy.requiresDecision("write_workspace", { mode: "read-only", trusted: true }), false);
    assert.equal(policy.requiresDecision("write_workspace", { mode: "auto", trusted: false, fullAccess: true }), false);
  });

  test("exec approval follows permission mode regardless of workspace trust", () => {
    assert.equal(policy.requiresDecision("exec", { mode: "review", trusted: true }), true);
    assert.equal(policy.requiresDecision("exec", { mode: "review", trusted: false }), true);
    // Auto mode follows the operator's permission setting in both trusted and untrusted folders.
    assert.equal(policy.requiresDecision("exec", { mode: "auto", trusted: false }), false);
    assert.equal(policy.requiresDecision("exec", { mode: "auto", trusted: true }), false);
    // fullAccess (--yes): never asks
    assert.equal(policy.requiresDecision("exec", { mode: "auto", trusted: false, fullAccess: true }), false);
    assert.equal(policy.requiresDecision("exec", { mode: "review", trusted: false, fullAccess: true }), false);
  });

  test("egress asks once per origin, then allows for that origin", () => {
    const approved = new Set<string>(["https://example.com"]);
    // Unapproved origin asks in review and auto mode
    assert.equal(policy.requiresDecision("egress", { mode: "review", trusted: true, egressOrigin: "https://other.com", approvedEgressOrigins: approved }), true);
    assert.equal(policy.requiresDecision("egress", { mode: "auto", trusted: true, egressOrigin: "https://other.com", approvedEgressOrigins: approved }), true);
    // Approved origin does not ask
    assert.equal(policy.requiresDecision("egress", { mode: "review", trusted: true, egressOrigin: "https://example.com", approvedEgressOrigins: approved }), false);
    assert.equal(policy.requiresDecision("egress", { mode: "auto", trusted: true, egressOrigin: "https://example.com", approvedEgressOrigins: approved }), false);
  });

  test("workspace trust does not change context-injection approval; untrusted sources remain gated", () => {
    assert.equal(policy.requiresDecision("context_inject", { mode: "review", trusted: false }), false);
    assert.equal(policy.requiresDecision("context_inject", { mode: "auto", trusted: false }), false);
    assert.equal(policy.requiresDecision("context_inject", { mode: "auto", trusted: true, isUntrustedSource: true }), true);
    assert.equal(policy.requiresDecision("context_inject", { mode: "auto", trusted: true, isUntrustedSource: false }), false);
  });
});

describe("headless execution (no onConfirm handler)", () => {
  test("REQ-SEC-101: the unset mode stays review in trusted and untrusted workspaces", async () => {
    const previousHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-default-review-home-"));
    process.env.HOME = home;
    try {
      for (const trusted of [false, true]) {
        const repo = makeRepo();
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-default-review-state-"));
        if (trusted) setWorkspaceTrusted(repo, true);
        const agent = agentFor("http://127.0.0.1:9/v1", repo, stateDir);
        const sentinel = path.join(repo, "must-not-run.txt");
        try {
          assert.equal(isWorkspaceTrusted(repo), trusted);
          assert.equal(agent.getApprovalMode(), "review");
          const command = await (agent as any).dispatchToolCall(
            { id: `exec-${trusted}`, type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: `printf escaped > '${sentinel}'` }) } },
            1,
            "agent",
          );
          assert.equal(command.receipt.status, "DENIED");
          assert.equal(command.receipt.denialReason, "DECISION_REQUIRED_NO_OPERATOR");
          assert.equal(fs.existsSync(sentinel), false, "exec must not run without review approval");

          const egress = await (agent as any).dispatchToolCall(
            { id: `egress-${trusted}`, type: "function", function: { name: "fetch_web", arguments: '{"url":"https://example.invalid"}' } },
            2,
            "agent",
          );
          assert.equal(egress.receipt.status, "DENIED");
          assert.equal(egress.receipt.denialReason, "DECISION_REQUIRED_NO_OPERATOR");
        } finally {
          agent.shutdown();
          fs.rmSync(repo, { recursive: true, force: true });
          fs.rmSync(stateDir, { recursive: true, force: true });
        }
      }
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("fails closed with DECISION_REQUIRED_NO_OPERATOR when tool requires decision", async () => {
    const replies = [
      { kind: "tools" as const, calls: [{ name: "write_file", args: { path: "test.txt", content: "hello" } }] },
      { kind: "text" as const, content: "finished" },
    ];
    const gw = await startGateway((n) => replies[Math.min(n, replies.length) - 1]);
    const repo = makeRepo();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-headless-state-"));
    const agent = agentFor(gw.url, repo, stateDir);
    agent.setApprovalMode("review"); // review mode gates write_workspace
    try {
      // Call runTurn WITHOUT an onConfirm handler
      // VC-9: the decision nobody can make ends the turn BLOCKED with a question instead of a refusal the model can route around.
      const turn = await agent.runTurn("write a file");
      assert.equal(turn.execution, "BLOCKED");
      assert.equal(turn.reason, "NEEDS_INPUT");
      assert.equal(turn.needsInput?.kind, "tool_approval");
      assert.equal(turn.needsInput?.subject.tool, "write_file");
      assert.equal(gw.requests.length, 1, "no further request: the model is not asked to work around the refusal");

      const call = { id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":"a.txt","content":"b"}' } };
      const dispatchRes = await (agent as any).dispatchToolCall(call, 1, "agent");
      assert.equal(dispatchRes.receipt.status, "DENIED");
      assert.equal(dispatchRes.receipt.denialReason, "DECISION_REQUIRED_NO_OPERATOR");
      assert.match(dispatchRes.receipt.error, /Tool 'write_file' requires operator approval \(write_workspace\), but no operator is present/);
      assert.match(dispatchRes.receipt.error, /--yes/);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("egress denial explains the explicit headless opt-in", async () => {
    const repo = makeRepo();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-headless-egress-state-"));
    const agent = agentFor("http://127.0.0.1:9/v1", repo, stateDir);
    agent.setApprovalMode("review");
    try {
      const result = await (agent as any).dispatchToolCall(
        { id: "egress-1", type: "function", function: { name: "fetch_web", arguments: '{"url":"https://example.invalid"}' } },
        1,
        "agent",
      );
      assert.equal(result.receipt.status, "DENIED");
      assert.equal(result.receipt.denialReason, "DECISION_REQUIRED_NO_OPERATOR");
      assert.match(result.receipt.error, /--yes to explicitly allow egress without an operator prompt/);
      assert.doesNotMatch(result.receipt.error, /--mode auto/);
    } finally {
      agent.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("posture reporting in doctor and sidecar", () => {
  test("doctor reports posture in json and formatted text", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-posture-doc-"));
    try {
      const report = await runDoctor({
        config: {
          workspace: ws,
          model: "test-model",
          endpoint: "http://127.0.0.1:9",
          shell: "bash",
          approvalMode: "review",
          readOnly: false,
        } as any,
      });
      assert.ok(report.posture, "doctor report contains posture");
      assert.equal(report.posture.mode, "review");
      assert.equal(report.posture.trusted, false);
      const text = renderDoctorText(report);
      assert.ok(text.includes("mode: review"), `doctor text contains posture: ${text}`);
      assert.ok(text.includes("workspace: untrusted"), `doctor text contains trust: ${text}`);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test("sidecar emits posture in session.state", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sidecar-posture-"));
    try {
      const app = new ApplicationCore({
        workspace: ws,
        model: "m",
        endpoint: "http://127.0.0.1:9",
        shell: "bash",
        approvalMode: "review",
      } as any);
      const events: any[] = [];
      const server = new SidecarServer({
        app,
        mode: "review",
        write: (line) => {
          events.push(JSON.parse(line));
        },
      });
      server.start();
      const stateEvt = events.find((e) => e.type === "session.state");
      assert.ok(stateEvt, "session.state event emitted");
      assert.ok(stateEvt.posture, "session.state contains posture");
      assert.equal(stateEvt.posture.mode, "review");
      assert.equal(stateEvt.posture.trusted, false);
      assert.equal(stateEvt.posture.sandbox, "off");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("denied approval companion persistence and export unit invariants", () => {
  test("validates session IDs, bounds records to 64 KiB, redacts secrets, and exports denied diffs", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-denied-unit-ws-"));
    const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-denied-unit-sessions-"));
    try {
      assert.equal(isValidSessionPersistenceId("session_20261218_120000_unit01"), true);
      assert.equal(isValidSessionPersistenceId("../escape"), false);
      assert.equal(isValidSessionPersistenceId("index.json"), false);

      fs.writeFileSync(path.join(ws, "tariff.ts"), "export const rate = 10;\n");
      const sha = computeConfinedBeforeSha256(ws, "tariff.ts");
      assert.match(sha ?? "", /^[a-f0-9]{64}$/);
      assert.equal(computeConfinedBeforeSha256(ws, "../outside.ts"), undefined);

      const secret = ["sk", "proj", "A9b8C7d6E5f4G3h2I1j0K9l8M7n6O5p4Q3r2"].join("-");
      const sid = "session_20261218_120000_unit01";
      const appended = appendDeniedApprovalRecord(sessionsDir, sid, {
        approvalId: "approval-1",
        turnId: "turn-u1",
        callId: "call_u1",
        actor: "subagent",
        subagentProfile: "implementer",
        tool: "edit_file",
        args: {
          path: "tariff.ts",
          old_content: "export const rate = 10;\n",
          new_content: `export const rate = 25;\nexport const token = "${secret}";\n`,
        },
        workspace: ws,
        retainDeniedDiffs: true,
      });
      assert.ok(appended);
      assert.equal(appended.beforeSha256, sha);
      assert.equal(appended.proposedDiffPreview?.includes(secret), false);

      const huge = buildDeniedApprovalRecord({
        approvalId: "approval-2",
        turnId: "turn-u2",
        callId: "call_u2",
        actor: "agent",
        tool: "write_file",
        args: { path: "big.ts", content: "export const row = 1;\n".repeat(4000) },
        workspace: ws,
      });
      assert.ok(Buffer.byteLength(huge.serializedLine, "utf8") <= MAX_DENIED_APPROVAL_RECORD_BYTES);
      assert.equal(huge.record.truncated, true);

      const omitted = buildDeniedApprovalRecord({
        approvalId: "approval-3",
        turnId: "turn-u3",
        callId: "call_u3",
        actor: "agent",
        tool: "run_command",
        args: { command: "rm -rf build" },
        workspace: ws,
        retainDeniedDiffs: false,
      });
      assert.equal("proposedDiffPreview" in omitted.record, false);

      const loaded = readDeniedApprovalRecords(sessionsDir, sid);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].approvalId, "approval-1");

      const sm = new SessionManager(sessionsDir, () => WorkspacePath.fromSelectedWorkspace(ws));
      sm.saveSession({
        id: sid,
        title: "Unit export check",
        workspace: ws,
        model: "m",
        messages: [
          { role: "user", content: "Update tariff" },
          {
            role: "assistant",
            content: "",
            tool_calls: [{
              id: "call_u1",
              type: "function",
              function: { name: "edit_file", arguments: JSON.stringify({ path: "tariff.ts" }) },
            }],
          },
          { role: "tool", tool_call_id: "call_u1", name: "edit_file", content: "Error executing edit_file: User cancelled execution." },
        ],
      });
      const saved = sm.loadSession(sid)!;
      assert.ok(saved);
      fs.writeFileSync(path.join(sessionsDir, `${sid}.diff-ledger.json`), '{"turns":[]}\n');
      fs.mkdirSync(path.join(sessionsDir, `${sid}.diffs`), { recursive: true });
      fs.writeFileSync(path.join(sessionsDir, `${sid}.diffs`, "e1.diff"), "--- a/tariff.ts\n+++ b/tariff.ts\n");

      const exp = buildSessionExport(sm, saved);
      assert.match(exp.markdown, /tariff\.ts/);
      assert.match(exp.markdown, /\+export const rate = 25;/);
      assert.equal(exp.markdown.includes(secret), false);

      const scanned = scanSessions(sessionsDir);
      assert.equal(scanned.items.length, 1, "companion .diff-ledger.json must not be scanned as a primary session");
      assert.equal(scanned.items[0].associatedFiles.length >= 3, true);

      assert.throws(() => sm.deleteSession("../escape"), /not a safe persistence name/);
      assert.equal(sm.deleteSession(sid), true);
      assert.equal(fs.existsSync(path.join(sessionsDir, `${sid}.approvals.jsonl`)), false);
      assert.equal(fs.existsSync(path.join(sessionsDir, `${sid}.diff-ledger.json`)), false);
      assert.equal(fs.existsSync(path.join(sessionsDir, `${sid}.diffs`)), false);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });
});
