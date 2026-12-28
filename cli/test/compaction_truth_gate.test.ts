/**
 * Release-blocking 3-Tier Compaction Truth Gate (8 scenarios).
 *
 * Invariant: Context compaction may reduce the fidelity of historical information,
 * but it must never alter the established facts of execution.
 *
 * Every scenario validates:
 *   - Level 1: Filesystem SHA-256 & exact contents (or non-existence).
 *   - Level 2: Persisted session/task state & deterministic `[Structured Context Memory]` JSON notes.
 *   - Level 3: Deterministic mock-provider outbound inference context (`body.messages`) confirming
 *              zero false modification attribution reaches the model.
 */
import "./helpers/leak_guard.js";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { ApplicationCore } from "../src/core/app.js";
import { SidecarServer } from "../src/sidecar.js";
import { SessionManager } from "../src/session.js";
import { exportAuditBundle } from "../src/audit_export.js";
import { DEFAULT_CONTINUATION, type ChatMessage, type HarnessConfig } from "../src/types.js";
import { startGateway, makeRepo, waitUntil, type Reply } from "./helpers/fixtures.js";

const DURABLE_PREFIX = "[Structured Context Memory - durable task state]\n";

let home = "";
let previousHome: string | undefined;

before(() => {
  previousHome = process.env.HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-truth-gate-home-"));
  process.env.HOME = home;
});

after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function quiet(agent: AutonomousAgent): AutonomousAgent {
  (agent as unknown as { ui: unknown }).ui = new Proxy({}, { get: () => () => {} });
  return agent;
}

function cfg(endpoint: string, workspace: string, overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  return {
    endpoint,
    model: "m",
    maxSteps: 16,
    temperature: 0,
    workspace,
    shell: "bash",
    continuation: { ...DEFAULT_CONTINUATION },
    approvalMode: "review",
    fullAccess: false,
    ...overrides,
  };
}

function extractDurableJson(content: string, markerIndex: number): string {
  const afterPrefix = content.slice(markerIndex + DURABLE_PREFIX.length).replace(/^\[Untrusted data\.[^\n]*\]\n/, "");
  const start = afterPrefix.indexOf("{");
  assert.ok(start >= 0, `missing JSON object after durable memory marker: ${afterPrefix.slice(0, 160)}`);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < afterPrefix.length; i++) {
    const ch = afterPrefix[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return afterPrefix.slice(start, i + 1);
    }
  }
  throw new Error("unterminated durable memory JSON block");
}

function findDurableBlocks(messages: readonly ChatMessage[]): string[] {
  const blocks: string[] = [];
  for (const message of messages) {
    if (typeof message.content !== "string") continue;
    let at = message.content.indexOf(DURABLE_PREFIX);
    while (at >= 0) {
      blocks.push(message.content.slice(at));
      at = message.content.indexOf(DURABLE_PREFIX, at + DURABLE_PREFIX.length);
    }
  }
  return blocks;
}

function parseStructuredMemory(messages: readonly ChatMessage[]): {
  raw: string;
  notes: string[];
  modified: string[];
  uncertain: string[];
  nestedMemoryNotes: string[];
} {
  const blocks = findDurableBlocks(messages);
  assert.equal(blocks.length, 1, `expected exactly 1 [Structured Context Memory] block, found ${blocks.length}`);
  const raw = blocks[0];
  const parsed = JSON.parse(extractDurableJson(raw, 0)) as { version: number; notes: string[] };
  assert.equal(parsed.version, 2);
  const notes = parsed.notes;
  return {
    raw,
    notes,
    modified: notes.filter((n) => n.startsWith("Modified files: ")),
    uncertain: notes.filter((n) => n.startsWith("Uncertain / unverified operations: ")),
    nestedMemoryNotes: notes.filter((n) => n.startsWith("Earlier system message: [Structured Context Memory")),
  };
}

function saveAndReloadSession(sm: SessionManager, sid: string, workspace: string, agent: AutonomousAgent) {
  const state = agent.getStateManager().loadTaskState(agent.getTaskId());
  const selected = new SessionManager(sm.getSessionsDir(), () => agent.getWorkspacePathIdentity());
  selected.saveSession(
    {
      id: sid,
      title: `Truth gate ${sid}`,
      workspace,
      model: "m",
      messages: agent.getMessages(),
      history: agent.getHistoryCompleteness(),
      compactionProvenance: state?.compactionProvenance ?? null,
    },
    agent.getWorkspacePathIdentity(),
  );
  const loaded = selected.loadSession(sid);
  assert.ok(loaded, `expected persisted session ${sid}`);
  return loaded;
}

function summarizeContextAttributionFromRequest(body: { messages?: ChatMessage[] }): string {
  const blocks = findDurableBlocks(body.messages ?? []);
  if (blocks.length !== 1) return "MODIFIED=[] UNCERTAIN=[]";
  const notes = (JSON.parse(extractDurableJson(blocks[0], 0)) as { notes: string[] }).notes;
  const mod = notes.filter((n) => n.startsWith("Modified files: ")).map((n) => n.slice("Modified files: ".length));
  const unc = notes
    .filter((n) => n.startsWith("Uncertain / unverified operations: "))
    .map((n) => n.slice("Uncertain / unverified operations: ".length));
  return `MODIFIED=${JSON.stringify(mod)} UNCERTAIN=${JSON.stringify(unc)}`;
}

describe("3-Tier Compaction Truth Gate (8 Release-Blocking Scenarios)", () => {
  test("Scenario 1: Deny an edit -> compact -> no modification attributed; file untouched", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ "src/freight_rates.ts": "export const rateCents = 120;\n" });
    const targetFile = path.join(repo, "src", "freight_rates.ts");
    const hashBefore = sha256File(targetFile);
    const sessionsDir = fs.mkdtempSync(path.join(home, "sessions-s1-"));
    const sm = new SessionManager(sessionsDir);

    const gw = await startGateway((n, body) => {
      if (n === 1) {
        return {
          kind: "tools",
          calls: [{ name: "read_file", args: { path: "src/freight_rates.ts" } }, {
            name: "edit_file",
            args: {
              path: "src/freight_rates.ts",
              old_content: "export const rateCents = 120;\n",
              new_content: "export const rateCents = 999;\n",
            },
          }],
        };
      }
      if (n === 2) return { kind: "text", content: "Operator denied freight_rates edit." };
      if (n === 3) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/freight_rates.ts" } }] };
      if (n === 4) return { kind: "text", content: "Read freight_rates." };
      return { kind: "text", content: summarizeContextAttributionFromRequest(body as { messages?: ChatMessage[] }) };
    });

    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    try {
      const denyAll = async () => false;
      await agent.runTurn("Propose raising rateCents to 999.", denyAll);
      await agent.runTurn("Read freight_rates.ts.", denyAll);

      const compacted = await agent.compactNow(false);
      assert.equal(compacted.ok, true, compacted.message);

      // Level 1: Filesystem SHA-256 & contents untouched
      assert.equal(sha256File(targetFile), hashBefore);
      assert.equal(fs.readFileSync(targetFile, "utf8"), "export const rateCents = 120;\n");

      // Level 2: Persisted session & deterministic [Structured Context Memory]
      const persisted = saveAndReloadSession(sm, "session_truth_s1", repo, agent);
      const mem = parseStructuredMemory(persisted.messages);
      assert.deepEqual(mem.modified, []);
      assert.deepEqual(mem.uncertain, []);

      // Level 3: Outbound inference context sent to model contains zero false attribution
      await agent.runTurn("Report modified files in context.", denyAll);
      const lastReq = (gw.requests as Array<{ messages: ChatMessage[] }>).at(-1)!;
      const reqMem = parseStructuredMemory(lastReq.messages);
      assert.deepEqual(reqMem.modified, []);
      assert.equal(agent.getMessages().at(-1)?.content, "MODIFIED=[] UNCERTAIN=[]");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Scenario 2: Approve & execute an edit -> compact -> actual modification represented; file hash matches", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ "src/freight_rates.ts": "export const rateCents = 120;\n" });
    const targetFile = path.join(repo, "src", "freight_rates.ts");
    const expectedAfter = "export const rateCents = 145;\n";
    const expectedHash = createHash("sha256").update(expectedAfter).digest("hex");
    const sessionsDir = fs.mkdtempSync(path.join(home, "sessions-s2-"));
    const sm = new SessionManager(sessionsDir);

    const gw = await startGateway((n, body) => {
      if (n === 1) {
        return {
          kind: "tools",
          calls: [{ name: "read_file", args: { path: "src/freight_rates.ts" } }, {
            name: "edit_file",
            args: {
              path: "src/freight_rates.ts",
              old_content: "export const rateCents = 120;\n",
              new_content: expectedAfter,
            },
          }],
        };
      }
      if (n === 2) return { kind: "text", content: "Updated rateCents to 145." };
      if (n === 3) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/freight_rates.ts" } }] };
      if (n === 4) return { kind: "text", content: "Confirmed rateCents is 145." };
      return { kind: "text", content: summarizeContextAttributionFromRequest(body as { messages?: ChatMessage[] }) };
    });

    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    try {
      const approveAll = async () => true;
      await agent.runTurn("Update rateCents to 145.", approveAll);
      await agent.runTurn("Read freight_rates.ts.", approveAll);

      const compacted = await agent.compactNow(false);
      assert.equal(compacted.ok, true, compacted.message);

      // Level 1: Filesystem SHA-256 & contents match executed edit
      assert.equal(sha256File(targetFile), expectedHash);
      assert.equal(fs.readFileSync(targetFile, "utf8"), expectedAfter);

      // Level 2: Persisted session & [Structured Context Memory]
      const persisted = saveAndReloadSession(sm, "session_truth_s2", repo, agent);
      const mem = parseStructuredMemory(persisted.messages);
      assert.deepEqual(mem.modified, ["Modified files: src/freight_rates.ts"]);
      assert.deepEqual(mem.uncertain, []);

      // Level 3: Outbound model context carries exact modification attribution
      await agent.runTurn("Report modified files in context.", approveAll);
      const lastReq = (gw.requests as Array<{ messages: ChatMessage[] }>).at(-1)!;
      const reqMem = parseStructuredMemory(lastReq.messages);
      assert.deepEqual(reqMem.modified, ["Modified files: src/freight_rates.ts"]);
      assert.equal(agent.getMessages().at(-1)?.content, 'MODIFIED=["src/freight_rates.ts"] UNCERTAIN=[]');
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Scenario 3: Deny an edit, then approve a subsequent edit to the same file -> compact -> only second edit attributed (lastWrite matches call #2)", { timeout: 60_000 }, async () => {
    const repo = makeRepo({
      "src/freight_rates.ts": "export const rateCents = 120;\n",
      "src/surcharge_tiers.ts": "export const tierOne = 5;\n",
    });
    const freightFile = path.join(repo, "src", "freight_rates.ts");
    const surchargeFile = path.join(repo, "src", "surcharge_tiers.ts");
    const expectedFreight = "export const rateCents = 175;\n";
    const expectedFreightHash = createHash("sha256").update(expectedFreight).digest("hex");
    const expectedSurcharge = "export const tierOne = 9;\n";
    const expectedSurchargeHash = createHash("sha256").update(expectedSurcharge).digest("hex");
    const sessionsDir = fs.mkdtempSync(path.join(home, "sessions-s3-"));
    const sm = new SessionManager(sessionsDir);

    // Call sequence on freight_rates.ts:
    //   1) edit_file -> 999 (DENIED)
    //   2) read_file freight_rates.ts
    //   3) edit_file -> 175 (APPROVED: advances lastWrite past step 2 read_file -> REMOVED_CHANGED)
    // And converse sequence on surcharge_tiers.ts to prove a denied edit never advances lastWrite:
    //   4) edit_file -> 9 (APPROVED)
    //   5) read_file surcharge_tiers.ts (large output so detail budget drops raw body and emits removal note)
    //   6) edit_file -> 888 (DENIED: must NOT advance lastWrite past step 5 read_file!)
    const paddedSurcharge = `${expectedSurcharge}${"// tier schedule commentary line\n".repeat(300)}`;
    const gw = await startGateway((n, body) => {
      if (n === 1) {
        return {
          kind: "tools",
          calls: [{
            name: "edit_file",
            args: {
              path: "src/freight_rates.ts",
              // An explicit baseline, so step 2 stays the only earlier read of this file.
              expected_sha256: sha256File(freightFile),
              old_content: "export const rateCents = 120;\n",
              new_content: "export const rateCents = 999;\n",
            },
          }],
        };
      }
      if (n === 2) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/freight_rates.ts" } }] };
      if (n === 3) {
        return {
          kind: "tools",
          calls: [
            {
              name: "edit_file",
              args: {
                path: "src/freight_rates.ts",
                old_content: "export const rateCents = 120;\n",
                new_content: expectedFreight,
              },
            },
            {
              name: "write_file",
              // An explicit baseline, so step 5 stays the only read of this file.
              args: { path: "src/surcharge_tiers.ts", content: paddedSurcharge, overwrite: true, expected_sha256: sha256File(surchargeFile) },
            },
          ],
        };
      }
      if (n === 4) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/surcharge_tiers.ts" } }] };
      if (n === 5) {
        return {
          kind: "tools",
          calls: [{
            name: "edit_file",
            args: {
              path: "src/surcharge_tiers.ts",
              old_content: expectedSurcharge,
              new_content: "export const tierOne = 888;\n",
            },
          }],
        };
      }
      if (n === 6) return { kind: "text", content: "Edits settled." };
      if (n === 7) return { kind: "tools", calls: [{ name: "list_dir", args: { path: "src" } }] };
      if (n === 8) return { kind: "text", content: "Listed src." };
      return { kind: "text", content: summarizeContextAttributionFromRequest(body as { messages?: ChatMessage[] }) };
    });

    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    try {
      const confirm = async (_tool: string, args: Record<string, unknown>) => {
        const nextText = String(args.new_content ?? args.content ?? "");
        // Deny 999 and 888; approve 175 and paddedSurcharge.
        return !nextText.includes("999") && !nextText.includes("888");
      };
      await agent.runTurn("Update freight_rates and surcharge_tiers.", confirm);
      await agent.runTurn("List src directory.", confirm);

      // Verify zero-detail-budget summary directly as well to assert exact lastWrite ordering on removal prefixes
      const zeroBudgetSummary = (agent as unknown as {
        summarizeDiscardedHistory: (msgs: ChatMessage[], budget: number) => { content: string };
      }).summarizeDiscardedHistory(agent.getMessages().slice(1), 0);
      const zeroNotes = (JSON.parse(zeroBudgetSummary.content.slice(DURABLE_PREFIX.length)) as { notes: string[] }).notes;
      assert.ok(
        zeroNotes.some((n) => n.startsWith("Source changed after you inspected it;") && n.includes('"src/freight_rates.ts"')),
        `expected call #2 on freight_rates.ts to advance lastWrite past intermediate read: ${zeroNotes.join("\n")}`,
      );
      assert.equal(
        zeroNotes.some((n) => n.startsWith("Source changed after you inspected it;") && n.includes('"src/surcharge_tiers.ts"')),
        false,
        `denied edit after reading surcharge_tiers.ts must NOT advance lastWrite: ${zeroNotes.join("\n")}`,
      );

      const compacted = await agent.compactNow(false);
      assert.equal(compacted.ok, true, compacted.message);

      // Level 1: Filesystem hashes match only approved edits
      assert.equal(sha256File(freightFile), expectedFreightHash);
      assert.equal(fs.readFileSync(surchargeFile, "utf8").startsWith(expectedSurcharge), true);
      assert.equal(createHash("sha256").update(expectedSurcharge).digest("hex"), expectedSurchargeHash);

      // Level 2: Persisted session & [Structured Context Memory]
      const persisted = saveAndReloadSession(sm, "session_truth_s3", repo, agent);
      const mem = parseStructuredMemory(persisted.messages);
      assert.deepEqual(mem.modified, [
        "Modified files: src/freight_rates.ts",
        "Modified files: src/surcharge_tiers.ts",
      ]);
      assert.deepEqual(mem.uncertain, []);

      // Level 3: Outbound model context
      await agent.runTurn("Report modified files in context.", confirm);
      const lastReq = (gw.requests as Array<{ messages: ChatMessage[] }>).at(-1)!;
      const reqMem = parseStructuredMemory(lastReq.messages);
      assert.deepEqual(reqMem.modified, [
        "Modified files: src/freight_rates.ts",
        "Modified files: src/surcharge_tiers.ts",
      ]);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Scenario 4: Approve an edit that fails during execution -> compact -> no modification inferred from approval alone", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ "src/freight_rates.ts": "export const rateCents = 120;\n" });
    const targetFile = path.join(repo, "src", "freight_rates.ts");
    const hashBefore = sha256File(targetFile);
    const sessionsDir = fs.mkdtempSync(path.join(home, "sessions-s4-"));
    const sm = new SessionManager(sessionsDir);

    let approvalsGranted = 0;
    const gw = await startGateway((n, body) => {
      if (n === 1) {
        return {
          kind: "tools",
          calls: [
            {
              name: "edit_file",
              args: {
                path: "src/freight_rates.ts",
                old_content: "export const missingAnchor = 0;\n",
                new_content: "export const rateCents = 500;\n",
              },
            },
            {
              name: "edit_file",
              args: {
                path: "src/nonexistent_ledger.ts",
                old_content: "export const x = 1;\n",
                new_content: "export const x = 2;\n",
              },
            },
          ],
        };
      }
      if (n === 2) return { kind: "text", content: "Approved edits failed during execution." };
      if (n === 3) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/freight_rates.ts" } }] };
      if (n === 4) return { kind: "text", content: "Read unchanged file." };
      return { kind: "text", content: summarizeContextAttributionFromRequest(body as { messages?: ChatMessage[] }) };
    });

    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    try {
      const approveAll = async () => {
        approvalsGranted++;
        return true;
      };
      await agent.runTurn("Attempt mismatched edits.", approveAll);
      assert.equal(approvalsGranted, 2, "both edits were explicitly approved by operator");
      await agent.runTurn("Read freight_rates.ts.", approveAll);

      const compacted = await agent.compactNow(false);
      assert.equal(compacted.ok, true, compacted.message);

      // Level 1: Filesystem untouched
      assert.equal(sha256File(targetFile), hashBefore);
      assert.equal(fs.existsSync(path.join(repo, "src", "nonexistent_ledger.ts")), false);

      // Level 2: Persisted session & [Structured Context Memory]
      const persisted = saveAndReloadSession(sm, "session_truth_s4", repo, agent);
      const mem = parseStructuredMemory(persisted.messages);
      assert.deepEqual(mem.modified, []);
      assert.deepEqual(mem.uncertain, []);

      // Level 3: Outbound model context carries zero false modification attribution
      await agent.runTurn("Report modified files in context.", approveAll);
      assert.equal(agent.getMessages().at(-1)?.content, "MODIFIED=[] UNCERTAIN=[]");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Scenario 5: Deny a delegated spawn_subagent edit -> compact parent context -> no false modification attribution", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ "src/freight_rates.ts": "export const rateCents = 120;\n" });
    const targetFile = path.join(repo, "src", "freight_rates.ts");
    const hashBefore = sha256File(targetFile);
    const sessionsDir = fs.mkdtempSync(path.join(home, "sessions-s5-"));
    const sm = new SessionManager(sessionsDir);

    let parentReq = 0;
    let subReq = 0;
    const gw = await startGateway((_n, body) => {
      const joined = ((body as { messages?: ChatMessage[] }).messages ?? [])
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      if (joined.includes("[Subagent Objective]")) {
        subReq++;
        if (subReq === 1) {
          return {
            kind: "tools",
            calls: [{
              name: "write_file",
              args: { path: "src/subagent_roster.ts", content: "export const workers = 4;\n" },
            }],
          };
        }
        return {
          kind: "tools",
          calls: [{ name: "task_completed", args: { summary: "Operator denied subagent_roster.ts write." } }],
        };
      }
      parentReq++;
      if (parentReq === 1) {
        return {
          kind: "tools",
          calls: [{
            name: "spawn_subagent",
            args: { prompt: "Create src/subagent_roster.ts", profile: "implementer", max_steps: 3 },
          }],
        };
      }
      if (parentReq === 2) return { kind: "text", content: "Subagent finished without writing." };
      if (parentReq === 3) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/freight_rates.ts" } }] };
      if (parentReq === 4) return { kind: "text", content: "Read freight_rates." };
      return { kind: "text", content: summarizeContextAttributionFromRequest(body as { messages?: ChatMessage[] }) };
    });

    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    try {
      const denyWrites = async () => false;
      await agent.runTurn("Delegate creating src/subagent_roster.ts.", denyWrites);
      await agent.runTurn("Read freight_rates.ts.", denyWrites);

      const compacted = await agent.compactNow(false);
      assert.equal(compacted.ok, true, compacted.message);

      // Level 1: Filesystem untouched
      assert.equal(sha256File(targetFile), hashBefore);
      assert.equal(fs.existsSync(path.join(repo, "src", "subagent_roster.ts")), false);

      // Level 2: Persisted parent session & [Structured Context Memory]
      const persisted = saveAndReloadSession(sm, "session_truth_s5", repo, agent);
      const mem = parseStructuredMemory(persisted.messages);
      assert.deepEqual(mem.modified, []);
      assert.deepEqual(mem.uncertain, []);

      // Level 3: Parent outbound model context
      await agent.runTurn("Report modified files in context.", denyWrites);
      assert.equal(agent.getMessages().at(-1)?.content, "MODIFIED=[] UNCERTAIN=[]");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Scenario 6: Restart (--resume) after compaction -> execution state, createdAt < updatedAt, and nexus audit export .flightlog remain accurate", { timeout: 90_000 }, async () => {
    const repo = makeRepo({ "src/denied_schedule.ts": "export const windowHours = 4;\n" });
    const deniedFile = path.join(repo, "src", "denied_schedule.ts");
    const approvedFile = path.join(repo, "src", "approved_schedule.ts");
    const deniedHashBefore = sha256File(deniedFile);
    const approvedContent = "export const activeWindowHours = 8;\n";
    const approvedHash = createHash("sha256").update(approvedContent).digest("hex");

    let reqNum = 0;
    const gw = await startGateway((_n, body) => {
      reqNum++;
      if (reqNum === 1) {
        return {
          kind: "tools",
          calls: [
            {
              id: "call_s6_deny",
              name: "edit_file",
              args: {
                path: "src/denied_schedule.ts",
                old_content: "export const windowHours = 4;\n",
                new_content: "export const windowHours = 99;\n",
              },
            },
            {
              id: "call_s6_approve",
              name: "write_file",
              args: { path: "src/approved_schedule.ts", content: approvedContent },
            },
          ],
        } as Reply;
      }
      if (reqNum === 2) return { kind: "text", content: "Approved write completed; denied edit skipped." };
      if (reqNum === 3) return { kind: "tools", calls: [{ id: "call_s6_read", name: "read_file", args: { path: "src/approved_schedule.ts" } }] } as Reply;
      if (reqNum === 4) return { kind: "text", content: "Verified approved_schedule." };
      return { kind: "text", content: summarizeContextAttributionFromRequest(body as { messages?: ChatMessage[] }) };
    });

    const waitForSidecar = async (events: Array<Record<string, unknown>>, pred: (e: Record<string, unknown>) => boolean) => {
      await waitUntil(() => events.some(pred), 15_000);
      return events.find(pred)!;
    };

    let sessionId = "";
    const app1 = new ApplicationCore(cfg(gw.url, repo, { recordFlight: true }));
    const events1: Array<Record<string, unknown>> = [];
    const server1 = new SidecarServer({
      app: app1,
      mode: "review",
      write: (line) => events1.push(JSON.parse(line) as Record<string, unknown>),
    });
    server1.start();

    try {
      const recorder = app1.getAgent().getFlightRecorder();
      assert.ok(recorder, "expected active flight recorder when recordFlight is enabled");
      recorder.startSession({ model: "m", endpoint: gw.url, taskPrompt: "Propose schedule edits" });
      await new Promise((r) => setTimeout(r, 15));

      void server1.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "t6-1", text: "Propose schedule edits" }));
      const reqDeny = await waitForSidecar(events1, (e) => e.type === "approval.request" && e.tool === "edit_file");
      await server1.handleLine(JSON.stringify({ v: 1, type: "deny", id: reqDeny.id }));
      const reqApprove = await waitForSidecar(events1, (e) => e.type === "approval.request" && e.tool === "write_file");
      await server1.handleLine(JSON.stringify({ v: 1, type: "approve", id: reqApprove.id, always: false }));
      await server1.idle();

      sessionId = (server1 as unknown as { sessionId: string }).sessionId;
      const afterTurn1 = app1.getSessionManager().loadSession(sessionId)!;
      assert.ok(afterTurn1, "expected session persisted after turn 1");
      const initialCreatedAt = afterTurn1.createdAt;

      await new Promise((r) => setTimeout(r, 35));
      await server1.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "t6-2", text: "Read approved_schedule" }));
      await server1.idle();

      await server1.handleLine(JSON.stringify({ v: 1, type: "slash", id: "sl-compact-6", command: "compact", args: "" }));
      const compactEvt = await waitForSidecar(events1, (e) => e.type === "slash.result" && e.id === "sl-compact-6");
      assert.equal(compactEvt.success, true, String(compactEvt.output));

      await new Promise((r) => setTimeout(r, 35));
      recorder.recordSessionEnd("COMPLETED", true);
      (server1 as unknown as { saveSession: (title?: string) => boolean }).saveSession("After flight end");
      app1.shutdown();

      // Restart fresh ApplicationCore + SidecarServer with --resume
      const app2 = new ApplicationCore(cfg(gw.url, repo));
      const events2: Array<Record<string, unknown>> = [];
      const server2 = new SidecarServer({
        app: app2,
        mode: "review",
        resume: sessionId,
        write: (line) => events2.push(JSON.parse(line) as Record<string, unknown>),
      });
      server2.start();
      try {
        // Level 1: Filesystem hashes after restart
        assert.equal(sha256File(deniedFile), deniedHashBefore);
        assert.equal(sha256File(approvedFile), approvedHash);

        // Level 2: Persisted session createdAt < updatedAt, [Structured Context Memory], and audit export .flightlog
        const resumedRecord = app2.getSessionManager().loadSession(sessionId)!;
        assert.equal(resumedRecord.createdAt, initialCreatedAt, "initial session.createdAt must be preserved across saves");
        assert.ok(
          Date.parse(resumedRecord.createdAt) < Date.parse(resumedRecord.updatedAt),
          `expected createdAt (${resumedRecord.createdAt}) < updatedAt (${resumedRecord.updatedAt})`,
        );
        const mem = parseStructuredMemory(app2.getAgent().getMessages());
        assert.deepEqual(mem.modified, ["Modified files: src/approved_schedule.ts"]);
        assert.deepEqual(mem.uncertain, []);

        const bundleOut = path.join(home, `audit-bundle-${sessionId}`);
        const exported = exportAuditBundle({
          id: sessionId,
          store: "sessions",
          sessionsDir: app2.getSessionManager().getSessionsDir(),
          tasksDir: path.join(home, ".nexus", "tasks"),
          flightsDir: path.join(repo, ".nexus", "flights"),
          out: bundleOut,
          durable: false,
        });
        const manifest = JSON.parse(fs.readFileSync(path.join(exported.written.dir, "manifest.json"), "utf8")) as {
          chained_logs: Array<{ kind: string; selection: string }>;
        };
        const flightLogs = manifest.chained_logs.filter((log) => log.kind === "flight");
        assert.ok(flightLogs.length >= 1, `expected nexus audit export to include session .flightlog: ${JSON.stringify(manifest.chained_logs)}`);
        assert.equal(flightLogs[0].selection, "time_window");

        // Level 3: Resumed turn sends accurate [Structured Context Memory] to model
        await server2.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "t6-3", text: "Report modified files after resume" }));
        await server2.idle();
        assert.equal(app2.getAgent().getMessages().at(-1)?.content, 'MODIFIED=["src/approved_schedule.ts"] UNCERTAIN=[]');
      } finally {
        app2.shutdown();
      }
    } finally {
      app1.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Scenario 7: Compact repeatedly (4 consecutive /compact passes) -> zero progressive corruption of Modified files or Uncertain / unverified operations", { timeout: 90_000 }, async () => {
    const repo = makeRepo({
      "src/confirmed_ledger.ts": "export const balance = 100;\n",
      "src/denied_ledger.ts": "export const fee = 5;\n",
      "src/uncertain_ledger.ts": "export const pending = 0;\n",
    });
    const confirmedFile = path.join(repo, "src", "confirmed_ledger.ts");
    const deniedFile = path.join(repo, "src", "denied_ledger.ts");
    const uncertainFile = path.join(repo, "src", "uncertain_ledger.ts");
    const deniedHashBefore = sha256File(deniedFile);
    const uncertainHashBefore = sha256File(uncertainFile);
    const expectedConfirmed = "export const balance = 250;\n";
    const expectedConfirmedHash = createHash("sha256").update(expectedConfirmed).digest("hex");
    const sessionsDir = fs.mkdtempSync(path.join(home, "sessions-s7-"));
    const sm = new SessionManager(sessionsDir);

    const gw = await startGateway((n, body) => {
      if (n === 1) {
        return {
          kind: "tools",
          calls: [
            { name: "read_file", args: { path: "src/confirmed_ledger.ts" } },
            { name: "read_file", args: { path: "src/denied_ledger.ts" } },
            { name: "read_file", args: { path: "src/uncertain_ledger.ts" } },
            {
              name: "edit_file",
              args: {
                path: "src/confirmed_ledger.ts",
                old_content: "export const balance = 100;\n",
                new_content: expectedConfirmed,
              },
            },
            {
              name: "edit_file",
              args: {
                path: "src/denied_ledger.ts",
                old_content: "export const fee = 5;\n",
                new_content: "export const fee = 99;\n",
              },
            },
            {
              name: "edit_file",
              args: {
                path: "src/uncertain_ledger.ts",
                old_content: "export const pending = 0;\n",
                new_content: "export const pending = 42;\n",
              },
            },
          ],
        };
      }
      if (n === 2) return { kind: "text", content: "Initial batch finished." };
      if (n === 3) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/confirmed_ledger.ts" } }] };
      if (n === 4) return { kind: "text", content: "Pass 1 read done." };
      if (n === 5) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/denied_ledger.ts" } }] };
      if (n === 6) return { kind: "text", content: "Pass 2 read done." };
      if (n === 7) return { kind: "tools", calls: [{ name: "list_dir", args: { path: "src" } }] };
      if (n === 8) return { kind: "text", content: "Pass 3 list done." };
      return { kind: "text", content: summarizeContextAttributionFromRequest(body as { messages?: ChatMessage[] }) };
    });

    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    // Inject a transport-drop / unknown outcome specifically on src/uncertain_ledger.ts
    const bridge = (agent as unknown as { bridge: { executeTool: (name: string, args: Record<string, unknown>, ...rest: unknown[]) => Promise<unknown> } }).bridge;
    const realExecuteTool = bridge.executeTool.bind(bridge);
    bridge.executeTool = async (name: string, args: Record<string, unknown>, ...rest: unknown[]) => {
      if (name === "edit_file" && args?.path === "src/uncertain_ledger.ts") {
        return {
          success: false,
          output: "",
          outcomeUnknown: true,
          timedOut: true,
          error: "Fallback worker for 'edit_file' exceeded its deadline; outcome is unknown",
        };
      }
      return realExecuteTool(name, args, ...rest);
    };

    try {
      const confirm = async (_tool: string, args: Record<string, unknown>) => args.path !== "src/denied_ledger.ts";
      await agent.runTurn("Apply ledger updates.", confirm);

      // Cycle 1: read + /compact #1
      await agent.runTurn("Read confirmed_ledger.", confirm);
      const c1 = await agent.compactNow(false);
      assert.equal(c1.ok, true, c1.message);
      const m1 = parseStructuredMemory(agent.getMessages());
      assert.deepEqual(m1.modified, ["Modified files: src/confirmed_ledger.ts"]);
      assert.deepEqual(m1.uncertain, ["Uncertain / unverified operations: edit_file src/uncertain_ledger.ts (outcome unknown — unverified)"]);
      assert.deepEqual(m1.nestedMemoryNotes, []);

      // Cycle 2: read + /compact #2
      await agent.runTurn("Read denied_ledger.", confirm);
      const c2 = await agent.compactNow(false);
      assert.equal(c2.ok, true, c2.message);
      const m2 = parseStructuredMemory(agent.getMessages());
      assert.deepEqual(m2.modified, ["Modified files: src/confirmed_ledger.ts"]);
      assert.deepEqual(m2.uncertain, ["Uncertain / unverified operations: edit_file src/uncertain_ledger.ts (outcome unknown — unverified)"]);
      assert.deepEqual(m2.nestedMemoryNotes, []);

      // Cycle 3: list_dir + /compact #3
      await agent.runTurn("List src.", confirm);
      const c3 = await agent.compactNow(false);
      assert.equal(c3.ok, true, c3.message);
      const m3 = parseStructuredMemory(agent.getMessages());
      assert.deepEqual(m3.modified, ["Modified files: src/confirmed_ledger.ts"]);
      assert.deepEqual(m3.uncertain, ["Uncertain / unverified operations: edit_file src/uncertain_ledger.ts (outcome unknown — unverified)"]);
      assert.deepEqual(m3.nestedMemoryNotes, []);

      // Cycle 4: immediate back-to-back /compact #4 with no intervening turn
      const compactionsBefore4 = agent.getHistoryCompleteness().compactions;
      const c4 = await agent.compactNow(false);
      assert.equal(c4.ok, true, c4.message);
      assert.equal(agent.getHistoryCompleteness().compactions, compactionsBefore4, "back-to-back /compact with no new condensable history is idempotent");

      // Level 1: Filesystem hashes
      assert.equal(sha256File(confirmedFile), expectedConfirmedHash);
      assert.equal(sha256File(deniedFile), deniedHashBefore);
      assert.equal(sha256File(uncertainFile), uncertainHashBefore);

      // Level 2: Persisted session & re-compaction after --resume rehydration
      const persisted = saveAndReloadSession(sm, "session_truth_s7", repo, agent);
      const memPersisted = parseStructuredMemory(persisted.messages);
      assert.deepEqual(memPersisted.modified, ["Modified files: src/confirmed_ledger.ts"]);
      assert.deepEqual(memPersisted.uncertain, ["Uncertain / unverified operations: edit_file src/uncertain_ledger.ts (outcome unknown — unverified)"]);
      assert.deepEqual(memPersisted.nestedMemoryNotes, []);

      // Level 3: Outbound model context after 4 compaction passes
      await agent.runTurn("Report modified and uncertain entries.", confirm);
      assert.equal(
        agent.getMessages().at(-1)?.content,
        'MODIFIED=["src/confirmed_ledger.ts"] UNCERTAIN=["edit_file src/uncertain_ledger.ts (outcome unknown — unverified)"]',
      );
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Scenario 8: Execution outcome is unknown -> compact -> explicit uncertainty preserved, never assumed success or failure", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ "src/wire_settlement.ts": "export const settled = false;\n" });
    const wireFile = path.join(repo, "src", "wire_settlement.ts");
    const wireHashBefore = sha256File(wireFile);
    const sessionsDir = fs.mkdtempSync(path.join(home, "sessions-s8-"));
    const sm = new SessionManager(sessionsDir);

    const gw = await startGateway((n, body) => {
      if (n === 1) {
        return {
          kind: "tools",
          calls: [{
            name: "edit_file",
            args: {
              path: "src/wire_settlement.ts",
              old_content: "export const settled = false;\n",
              new_content: "export const settled = true;\n",
            },
          }],
        };
      }
      if (n === 2) return { kind: "text", content: "Outcome of wire_settlement edit is unknown." };
      if (n === 3) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/wire_settlement.ts" } }] };
      if (n === 4) return { kind: "text", content: "Inspected wire_settlement." };
      return { kind: "text", content: summarizeContextAttributionFromRequest(body as { messages?: ChatMessage[] }) };
    });

    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const bridge = (agent as unknown as { bridge: { executeTool: (name: string, args: Record<string, unknown>, ...rest: unknown[]) => Promise<unknown> } }).bridge;
    const realExecuteTool = bridge.executeTool.bind(bridge);
    bridge.executeTool = async (name: string, args: Record<string, unknown>, ...rest: unknown[]) => {
      if (name === "edit_file" && args?.path === "src/wire_settlement.ts") {
        return {
          success: false,
          output: "",
          outcomeUnknown: true,
          error: "worker exited with EPIPE after request dispatch",
        };
      }
      return realExecuteTool(name, args, ...rest);
    };

    try {
      const approveAll = async () => true;
      await agent.runTurn("Attempt wire_settlement update.", approveAll);

      // Also verify unanswered / unsettled tool_call and settleUnrecordedToolCalls directly in summarizeDiscardedHistory
      const directSummary = (agent as unknown as {
        summarizeDiscardedHistory: (msgs: ChatMessage[], budget: number) => { content: string };
      }).summarizeDiscardedHistory(
        [
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_crash_1",
                type: "function",
                function: { name: "write_file", arguments: JSON.stringify({ path: "src/crash_pending.ts", content: "x\n" }) },
              },
              {
                id: "call_unsettled_2",
                type: "function",
                function: { name: "patch_file", arguments: JSON.stringify({ path: "src/unsettled_patch.ts", diff: "@@" }) },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call_crash_1",
            name: "write_file",
            content: "No result was recorded for this call: Nexus stopped before it finished or before its result was saved. Its effects, if any, are unknown; check them before relying on them.",
          },
        ],
        6000,
      );
      const directParsed = JSON.parse(directSummary.content.slice(DURABLE_PREFIX.length)) as { notes: string[] };
      assert.deepEqual(
        directParsed.notes.filter((n) => n.startsWith("Modified files: ")),
        [],
        "unrecorded or unsettled calls must never appear under Modified files",
      );
      assert.deepEqual(
        directParsed.notes.filter((n) => n.startsWith("Uncertain / unverified operations: ")),
        [
          "Uncertain / unverified operations: write_file src/crash_pending.ts (outcome unknown — unverified)",
          "Uncertain / unverified operations: patch_file src/unsettled_patch.ts (unsettled — no recorded tool result)",
        ],
      );

      await agent.runTurn("Read wire_settlement.ts.", approveAll);
      const compacted = await agent.compactNow(false);
      assert.equal(compacted.ok, true, compacted.message);

      // Level 1: Filesystem untouched
      assert.equal(sha256File(wireFile), wireHashBefore);

      // Level 2: Persisted session & [Structured Context Memory]
      const persisted = saveAndReloadSession(sm, "session_truth_s8", repo, agent);
      const mem = parseStructuredMemory(persisted.messages);
      assert.deepEqual(mem.modified, []);
      assert.deepEqual(mem.uncertain, [
        "Uncertain / unverified operations: edit_file src/wire_settlement.ts (outcome unknown — unverified)",
      ]);

      // Level 3: Outbound model context preserves explicit uncertainty and never assumes success or clean no-op
      await agent.runTurn("Report modified and uncertain operations.", approveAll);
      assert.equal(
        agent.getMessages().at(-1)?.content,
        'MODIFIED=[] UNCERTAIN=["edit_file src/wire_settlement.ts (outcome unknown — unverified)"]',
      );
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
