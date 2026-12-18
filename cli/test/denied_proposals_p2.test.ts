import "./helpers/leak_guard.js";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ApplicationCore } from "../src/core/app.js";
import { buildConfig } from "../src/config.js";
import { runRetentionGc } from "../src/core/retention.js";
import { SessionManager } from "../src/session.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { SidecarServer } from "../src/sidecar.js";
import { startGateway, makeRepo, makeHome, waitForEvent, Reply } from "./helpers/fixtures.js";

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsxBin = path.join(cliRoot, "node_modules", ".bin", "tsx");
const cliEntry = path.join(cliRoot, "src", "index.ts");

describe("P2: denied approval proposals persistence, resume badges, export/audit, and companion cleanup", () => {
  test("denied edit writes bounded redacted approvals.jsonl, logs DENIED audit record, includes diff in /export, and recovers badge + tool.detail on --resume", async () => {
    const originalText = "export const feeBasisPoints = 15;\n";
    const expectedSha256 = createHash("sha256").update(originalText, "utf8").digest("hex");
    const secretToken = `ghp_${"A7b9C2d4E6f8G1h3J5k7L9m2N4p6Q8r0S2t4"}`;
    const repo = makeRepo({ "src/ledger_calc.ts": originalText });
    const home = makeHome();
    const previousHome = process.env.HOME;
    process.env.HOME = home;

    let step = 0;
    const gw = await startGateway(() => {
      step++;
      if (step === 1) {
        return {
          kind: "tools",
          calls: [
            {
              id: "call_tariff_1",
              name: "edit_file",
              args: {
                path: "src/ledger_calc.ts",
                old_content: "export const feeBasisPoints = 15;\n",
                new_content: `export const feeBasisPoints = 45;\n// token=${secretToken}\n`,
              },
            },
          ],
        } as Reply;
      }
      return { kind: "text", content: "Understood, leaving ledger_calc.ts unchanged." };
    });

    let sessionId = "";
    let approvalId = "";
    try {
      const app1 = new ApplicationCore({
        endpoint: gw.url,
        model: "m",
        maxSteps: 4,
        temperature: 0,
        workspace: repo,
        shell: "bash",
        approvalMode: "review",
        fullAccess: false,
      });
      const events1: any[] = [];
      const server1 = new SidecarServer({
        app: app1,
        mode: "review",
        write: (line) => events1.push(JSON.parse(line)),
      });
      server1.start();
      try {
        void server1.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "turn-1", text: "Update feeBasisPoints in src/ledger_calc.ts" }));
        const req = await waitForEvent(events1, (e) => e.type === "approval.request");
        approvalId = req.id;
        assert.match(approvalId, /^approval-\d+$/);
        await server1.handleLine(JSON.stringify({ v: 1, type: "deny", id: approvalId }));
        await server1.idle();

        assert.equal(fs.readFileSync(path.join(repo, "src", "ledger_calc.ts"), "utf8"), originalText);

        const sessions = app1.getSessionManager().listSessions();
        assert.equal(sessions.length, 1);
        sessionId = sessions[0].id;
        const sessionsDir = app1.getSessionManager().getSessionsDir();
        const approvalsPath = path.join(sessionsDir, `${sessionId}.approvals.jsonl`);
        assert.equal(fs.existsSync(approvalsPath), true, "expected <sessionId>.approvals.jsonl to exist");
        assert.equal(fs.lstatSync(approvalsPath).mode & 0o777, 0o600, "approvals.jsonl must be mode 0600");

        const rawLines = fs.readFileSync(approvalsPath, "utf8").trim().split("\n");
        assert.equal(rawLines.length, 1);
        assert.ok(Buffer.byteLength(`${rawLines[0]}\n`, "utf8") <= 65536);
        assert.equal(rawLines[0].includes(secretToken), false, "plaintext secret must never persist in approvals.jsonl");

        const record = JSON.parse(rawLines[0]);
        assert.equal(record.approvalId, approvalId);
        assert.equal(record.turnId, "turn-1");
        assert.equal(record.callId, "call_tariff_1");
        assert.equal(record.actor, "agent");
        assert.equal(record.tool, "edit_file");
        assert.equal(record.targetPath, "src/ledger_calc.ts");
        assert.equal(record.decision, "denied");
        assert.equal(record.beforeSha256, expectedSha256);
        assert.equal(record.truncated, false);
        assert.match(record.proposedDiffPreview, /\+export const feeBasisPoints = 45;/);

        // Verify /audit log entry and slash /audit output
        const auditLogPath = path.join(home, ".nexus", "audit.log");
        assert.equal(fs.existsSync(auditLogPath), true, "expected ~/.nexus/audit.log to record denied action");
        const auditRecords = fs.readFileSync(auditLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
        const deniedAudit = auditRecords.find((r) => r.status === "DENIED");
        assert.ok(deniedAudit, "expected an audit.log record with status DENIED");
        assert.equal(deniedAudit.denialReason, "OPERATOR_DENIED");
        assert.equal(deniedAudit.tool, "edit_file");
        assert.equal(deniedAudit.targetPath, "src/ledger_calc.ts");

        await server1.handleLine(JSON.stringify({ v: 1, type: "slash", id: "sl-audit", command: "audit", args: "" }));
        const auditSlash = await waitForEvent(events1, (e) => e.type === "slash.result" && e.id === "sl-audit");
        assert.ok(auditSlash?.success);
        assert.match(auditSlash.output, /DENIED/);
        assert.match(auditSlash.output, /OPERATOR_DENIED/);

        // Verify /export Markdown includes redacted tool-call argument summaries and denied-proposal diff
        await server1.handleLine(JSON.stringify({ v: 1, type: "slash", id: "sl-export", command: "export", args: "" }));
        const exportSlash = await waitForEvent(events1, (e) => e.type === "slash.result" && e.id === "sl-export");
        assert.ok(exportSlash?.success);
        const exportMdPath = path.join(repo, `nexus-session-${sessionId}.md`);
        const exportMd = fs.readFileSync(exportMdPath, "utf8");
        assert.equal(exportMd.includes(secretToken), false, "export Markdown must not leak plaintext secret");
        assert.match(exportMd, /src\/ledger_calc\.ts/);
        assert.match(exportMd, /\+export const feeBasisPoints = 45;/);
      } finally {
        await server1.handleLine(JSON.stringify({ v: 1, type: "cancel" }));
        await server1.idle();
        app1.shutdown();
      }

      // Restart a fresh SidecarServer with --resume and verify history badge + tool.detail diff recovery
      const app2 = new ApplicationCore({
        endpoint: gw.url,
        model: "m",
        maxSteps: 4,
        temperature: 0,
        workspace: repo,
        shell: "bash",
        approvalMode: "review",
        fullAccess: false,
      });
      const events2: any[] = [];
      const server2 = new SidecarServer({
        app: app2,
        mode: "review",
        resume: sessionId,
        write: (line) => events2.push(JSON.parse(line)),
      });
      server2.start();
      try {
        const historyEvent = events2.find((e) => e.type === "history");
        assert.ok(historyEvent, "expected history event on resume");
        const deniedEntry = historyEvent.messages.find((m: any) => m.role === "tool" && m.tool === "edit_file");
        assert.ok(deniedEntry, "expected tool entry in resumed history");
        assert.equal(deniedEntry.status, "denied");
        assert.equal(deniedEntry.approvalId, approvalId);

        await server2.handleLine(JSON.stringify({ v: 1, type: "tool.detail", id: "detail-1", evidence: approvalId }));
        const detailEvent = await waitForEvent(events2, (e) => e.type === "tool.detail" && e.id === "detail-1");
        assert.ok(detailEvent, "expected tool.detail recovery from approvals.jsonl");
        assert.equal(detailEvent.tool, "edit_file");
        assert.equal(detailEvent.subject, "src/ledger_calc.ts");
        assert.equal(detailEvent.status, "denied");
        assert.match(detailEvent.diff ?? "", /\+export const feeBasisPoints = 45;/);
        assert.equal((detailEvent.diff ?? "").includes(secretToken), false);
      } finally {
        await server2.handleLine(JSON.stringify({ v: 1, type: "cancel" }));
        await server2.idle();
        app2.shutdown();
      }
    } finally {
      await gw.close();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("enforces 64 KiB per-record cap with truncated:true and honors approval.retain_denied_diffs = false", async () => {
    const repo = makeRepo();
    const home = makeHome();
    const previousHome = process.env.HOME;
    process.env.HOME = home;

    // Write nexus.toml with [approval] retain_denied_diffs = false for the second run
    const largeContent = Array.from({ length: 2400 }, (_, i) => `export const bucketRow${i} = ${i * 3};`).join("\n") + "\n";
    let callNum = 0;
    const gw = await startGateway(() => {
      callNum++;
      if (callNum === 1) {
        return {
          kind: "tools",
          calls: [{ id: "call_big_1", name: "write_file", args: { path: "src/huge_table.ts", content: largeContent } }],
        } as Reply;
      }
      if (callNum === 3) {
        return {
          kind: "tools",
          calls: [{ id: "call_nodiff_1", name: "write_file", args: { path: "src/omitted_preview.ts", content: "export const flag = true;\n" } }],
        } as Reply;
      }
      return { kind: "text", content: "Stopped after denial." };
    });

    try {
      // 1. Default retain_denied_diffs = true with >64 KiB payload
      const app1 = new ApplicationCore({
        endpoint: gw.url,
        model: "m",
        maxSteps: 4,
        temperature: 0,
        workspace: repo,
        shell: "bash",
        approvalMode: "review",
        fullAccess: false,
      });
      const events1: any[] = [];
      const server1 = new SidecarServer({ app: app1, mode: "review", write: (l) => events1.push(JSON.parse(l)) });
      server1.start();
      try {
        void server1.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "t-big", text: "Write huge_table.ts" }));
        const req = await waitForEvent(events1, (e) => e.type === "approval.request");
        await server1.handleLine(JSON.stringify({ v: 1, type: "deny", id: req.id }));
        await server1.idle();

        const sid1 = app1.getSessionManager().listSessions()[0].id;
        const line1 = fs.readFileSync(path.join(app1.getSessionManager().getSessionsDir(), `${sid1}.approvals.jsonl`), "utf8");
        assert.ok(Buffer.byteLength(line1, "utf8") <= 65536, `record exceeded 64 KiB: ${Buffer.byteLength(line1, "utf8")}`);
        const rec1 = JSON.parse(line1.trim());
        assert.equal(rec1.truncated, true);
        assert.equal(typeof rec1.proposedDiffPreview, "string");
        assert.ok(rec1.proposedDiffPreview.length > 0);
      } finally {
        app1.shutdown();
      }

      // 2. Configure [approval] retain_denied_diffs = false in ~/.config/nexus/nexus.toml
      const tomlDir = path.join(home, ".config", "nexus");
      fs.mkdirSync(tomlDir, { recursive: true });
      fs.writeFileSync(path.join(tomlDir, "nexus.toml"), "[approval]\nretain_denied_diffs = false\n");

      const built = buildConfig({ workspace: repo, endpoint: gw.url, model: "m", mode: "review" });
      assert.equal(built.approval?.retainDeniedDiffs, false);

      const app2 = new ApplicationCore(built);
      const events2: any[] = [];
      const server2 = new SidecarServer({ app: app2, mode: "review", write: (l) => events2.push(JSON.parse(l)) });
      server2.start();
      try {
        void server2.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "t-nodiff", text: "Write omitted_preview.ts" }));
        const req2 = await waitForEvent(events2, (e) => e.type === "approval.request");
        await server2.handleLine(JSON.stringify({ v: 1, type: "deny", id: req2.id }));
        await server2.idle();

        const sid2 = (server2 as any).sessionId as string;
        const line2 = fs.readFileSync(path.join(app2.getSessionManager().getSessionsDir(), `${sid2}.approvals.jsonl`), "utf8").trim();
        const rec2 = JSON.parse(line2);
        assert.equal("proposedDiffPreview" in rec2, false, "proposedDiffPreview must be omitted when retain_denied_diffs is false");
        assert.equal(rec2.tool, "write_file");
        assert.equal(rec2.targetPath, "src/omitted_preview.ts");
        assert.equal(rec2.decision, "denied");
        assert.equal(rec2.truncated, false);
      } finally {
        app2.shutdown();
      }
    } finally {
      await gw.close();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("attributes delegated spawn_subagent denied writes with actor:subagent and subagentProfile", async () => {
    const repo = makeRepo();
    const home = makeHome();
    const previousHome = process.env.HOME;
    process.env.HOME = home;

    let parentCalls = 0;
    let subCalls = 0;
    const gw = await startGateway((_n, body: any) => {
      const joined = (body.messages as any[]).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      if (joined.includes("[Subagent Objective]")) {
        subCalls++;
        if (subCalls === 1) {
          return {
            kind: "tools",
            calls: [{ id: "sub_write_1", name: "write_file", args: { path: "src/worker_quota.ts", content: "export const quota = 5;\n" } }],
          } as Reply;
        }
        return {
          kind: "tools",
          calls: [{ id: "sub_done_1", name: "task_completed", args: { summary: "Operator denied worker_quota.ts write." } }],
        } as Reply;
      }
      parentCalls++;
      if (parentCalls === 1) {
        return {
          kind: "tools",
          calls: [{ id: "parent_spawn_1", name: "spawn_subagent", args: { prompt: "Create src/worker_quota.ts", profile: "implementer", max_steps: 3 } }],
        } as Reply;
      }
      return { kind: "text", content: "Delegated task finished without writing." };
    });

    try {
      const app = new ApplicationCore({
        endpoint: gw.url,
        model: "m",
        maxSteps: 6,
        temperature: 0,
        workspace: repo,
        shell: "bash",
        approvalMode: "review",
        fullAccess: false,
        worktree: true,
        worktreeBranch: "feat/quota-worker",
      });
      const events: any[] = [];
      const server = new SidecarServer({ app, mode: "review", write: (l) => events.push(JSON.parse(l)) });
      server.start();
      try {
        void server.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "turn-sub", text: "Delegate worker_quota creation" }));
        const req = await waitForEvent(events, (e) => e.type === "approval.request");
        assert.equal(req.tool, "write_file");
        await server.handleLine(JSON.stringify({ v: 1, type: "deny", id: req.id }));
        await server.idle();

        const sid = (server as any).sessionId as string;
        const approvalsPath = path.join(app.getSessionManager().getSessionsDir(), `${sid}.approvals.jsonl`);
        assert.equal(fs.existsSync(approvalsPath), true);
        const rec = JSON.parse(fs.readFileSync(approvalsPath, "utf8").trim());
        assert.equal(rec.approvalId, req.id);
        assert.equal(rec.turnId, "turn-sub");
        assert.equal(rec.callId, "sub_write_1");
        assert.equal(rec.actor, "subagent");
        assert.equal(rec.subagentProfile, "implementer");
        assert.equal(rec.tool, "write_file");
        assert.equal(rec.targetPath, "src/worker_quota.ts");
        assert.equal(rec.decision, "denied");
      } finally {
        await server.handleLine(JSON.stringify({ v: 1, type: "cancel" }));
        await server.idle();
        app.shutdown();
      }
    } finally {
      await gw.close();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("nexus sessions delete <sessionId> and nexus gc atomically purge approvals.jsonl, diff-ledger.json, and .diffs/ while rejecting path traversal", () => {
    const home = makeHome();
    const repo = makeRepo();
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const sessionsDir = path.join(home, ".nexus", "sessions");
      const sm = new SessionManager(sessionsDir, () => WorkspacePath.fromSelectedWorkspace(repo));

      const populateSession = (sid: string, ageDays: number) => {
        sm.saveSession({
          id: sid,
          title: `Session ${sid}`,
          workspace: repo,
          model: "m",
          messages: [
            { role: "user", content: "check companions" },
            { role: "assistant", content: "companions written" },
          ],
        });
        sm.appendArchivedHistory(sid, [{ role: "user", content: "archived line" }], "comp-1");
        fs.writeFileSync(path.join(sessionsDir, `${sid}.approvals.jsonl`), '{"approvalId":"approval-1","decision":"denied"}\n', { mode: 0o600 });
        fs.writeFileSync(path.join(sessionsDir, `${sid}.diff-ledger.json`), '{"turns":[]}\n', { mode: 0o600 });
        fs.mkdirSync(path.join(sessionsDir, `${sid}.diffs`), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(sessionsDir, `${sid}.diffs`, "e1-c1.diff"), "--- a/x\n+++ b/x\n", { mode: 0o600 });

        if (ageDays > 0) {
          const past = new Date(Date.now() - ageDays * 86_400_000);
          for (const p of [
            path.join(sessionsDir, `${sid}.json`),
            path.join(sessionsDir, `${sid}.messages.jsonl`),
            path.join(sessionsDir, `${sid}.history.jsonl`),
            path.join(sessionsDir, `${sid}.approvals.jsonl`),
            path.join(sessionsDir, `${sid}.diff-ledger.json`),
            path.join(sessionsDir, `${sid}.diffs`, "e1-c1.diff"),
            path.join(sessionsDir, `${sid}.diffs`),
          ]) {
            fs.utimesSync(p, past, past);
          }
        }
      };

      const sidDelete = "session_20261218_100000_del00001";
      const sidGc = "session_20261201_100000_exp00002";
      populateSession(sidDelete, 0);
      populateSession(sidGc, 45);

      const outsideCanary = path.join(home, ".nexus", "outside.json");
      fs.writeFileSync(outsideCanary, '{"keep":true}\n');

      // 1. Path traversal must be rejected
      const bad = spawnSync(process.execPath, [tsxBin, cliEntry, "sessions", "delete", "../outside"], {
        cwd: cliRoot,
        env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") },
        encoding: "utf8",
      });
      assert.notEqual(bad.status, 0, "expected path-traversal sessionId to fail");
      assert.equal(fs.existsSync(outsideCanary), true, "outside file must remain untouched");

      // 2. nexus sessions delete <sidDelete> purges primary, companions, .diffs/, and index entry
      const del = spawnSync(process.execPath, [tsxBin, cliEntry, "sessions", "delete", sidDelete], {
        cwd: cliRoot,
        env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") },
        encoding: "utf8",
      });
      assert.equal(del.status, 0, `sessions delete failed: ${del.stderr || del.stdout}`);
      for (const suffix of [".json", ".messages.jsonl", ".history.jsonl", ".approvals.jsonl", ".diff-ledger.json", ".diffs"]) {
        assert.equal(fs.existsSync(path.join(sessionsDir, `${sidDelete}${suffix}`)), false, `expected ${sidDelete}${suffix} to be deleted`);
      }
      assert.equal(sm.listSessions().some((s) => s.id === sidDelete), false, "deleted session must be removed from index");
      assert.equal(fs.existsSync(path.join(sessionsDir, `${sidGc}.approvals.jsonl`)), true, "unrelated session must remain intact");

      // 3. nexus gc purges expired session and all companion files + .diffs/
      const gcRes = runRetentionGc({ maxAgeDays: 30, workspace: repo });
      assert.equal(gcRes.errors.length, 0, JSON.stringify(gcRes.errors));
      for (const suffix of [".json", ".messages.jsonl", ".history.jsonl", ".approvals.jsonl", ".diff-ledger.json", ".diffs"]) {
        assert.equal(fs.existsSync(path.join(sessionsDir, `${sidGc}${suffix}`)), false, `expected GC to purge ${sidGc}${suffix}`);
      }
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
