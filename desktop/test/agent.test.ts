import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Agent } from "../src/host/agent.js";
import { Workspace } from "../src/host/workspace.js";
import { Files } from "../src/host/files.js";
import { StreamRegistry } from "../src/contracts/streams.js";
import { workspaceUri } from "../src/contracts/uri.js";
const exec = promisify(execFile);
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

async function setup() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-agent-"));
  const root = path.join(temp, "workspace"), runtime = path.join(temp, "runtime");
  await fs.mkdir(root); await fs.mkdir(path.join(runtime, "cli", "dist"), { recursive: true });
  await fs.writeFile(path.join(runtime, "package.json"), '{"type":"module"}');
  if (process.env.NEXUS_TEST_SDK) await fs.symlink(process.env.NEXUS_TEST_SDK, path.join(runtime, "cli", "dist", "lib.js"));
  else await fs.copyFile(path.join(fixtures, "agent-sdk.mjs"), path.join(runtime, "cli", "dist", "lib.js"));
  await fs.copyFile(path.join(fixtures, "agent-peer.mjs"), path.join(runtime, "cli", "dist", "sidecar.js"));
  if (process.platform === "win32") await fs.copyFile(process.execPath, path.join(runtime, "node.exe"));
  else await fs.symlink(process.execPath, path.join(runtime, "node"));
  await fs.chmod(path.join(runtime, process.platform === "win32" ? "node.exe" : "node"), 0o755);
  const git = (...args: string[]) => exec("git", args, { cwd: root });
  await git("init"); await fs.writeFile(path.join(root, "file.txt"), "old\n");
  await git("add", "file.txt"); await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial");
  const workspace = await Workspace.open(root, true), files = new Files(workspace);
  const events: Record<string, unknown>[] = [];
  const streams = new StreamRegistry(message => {
    const p = (message as { params?: { data?: string; terminal?: string } }).params;
    if (p?.data) events.push(JSON.parse(Buffer.from(p.data, "base64").toString()) as Record<string, unknown>);
  });
  const agent = new Agent(workspace, files, streams, { state: "sandboxed", engine: "bubblewrap", policyDigest: "a".repeat(64) }, runtime, true);
  const wait = async (type: string) => {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      const e = events.find(v => v.type === type);
      if (e) return e;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error("Missing event: " + type);
  };
  return { root, workspace, agent, streams, events, wait, cleanup: async () => {
    await agent.close(); streams.close(); files.close(); await fs.rm(temp, { recursive: true, force: true });
  } };
}

test("scoped approvals reject stale trees and duplicate answers", async () => {
  const f = await setup();
  try {
    const info = await f.agent.info();
    assert.equal(info.contextTokens, 10);
    assert.equal(info.routes.find(r => r.role === "planning")?.model, "planner");
    const turn = await f.agent.submit("execute", "approve me", [], "operation-one");
    const a = await f.wait("approval");
    const scope = { turnId: turn.turnId, requestId: String(a.requestId), actionDigest: String(a.actionDigest) };
    await fs.writeFile(path.join(f.root, "file.txt"), "changed\n");
    await assert.rejects(f.agent.answer(scope, "approve"), /Workspace changed/);
    await assert.rejects(f.agent.answer(scope, "approve"), /stale/);
    await f.wait("result");
    await assert.rejects(f.agent.submit("execute", "again", [], "operation-one"), /already submitted/);
    const receipt = f.agent.receipt(turn.turnId);
    assert.equal(receipt.chain, "intact");
    assert.equal(receipt.verifier, "test");
    assert.doesNotMatch(f.agent.exportEvidence(turn.turnId), /changed|fixture|test/);
    assert.equal((await f.agent.gate()).valid, true);
  } finally { await f.cleanup(); }
});

test("pins changes, reports unknown usage and restores only scoped sessions", async () => {
  const f = await setup();
  try {
    const uri = workspaceUri(f.workspace.scope.workspaceId, ["file.txt"]);
    const turn = await f.agent.submit("plan", "inspect", [], "operation-two");
    const diff = await f.wait("file.diff");
    await f.wait("result");
    assert.equal((await f.agent.hunk(turn.turnId, String(diff.hunkId))).current, true);
    assert.equal((await f.agent.childDetail(turn.turnId, "child-one")).profile, "reviewer");
    const child = f.agent.childOpen(turn.turnId, "child-one");
    await f.wait("snapshot");
    f.streams.cancel(f.workspace.scope, child.stream);
    await assert.rejects(f.agent.childDetail("foreign", "child-one"));
    await fs.writeFile(path.join(f.root, "file.txt"), "changed\n");
    assert.equal((await f.agent.hunk(turn.turnId, String(diff.hunkId))).current, false);
    await assert.rejects(f.agent.hunk("foreign", String(diff.hunkId)));
    const result = f.events.find(e => e.type === "result")!;
    assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: null, costUsd: null });
    await assert.rejects(f.agent.restore("invalid"));
    await f.agent.restore("session-one");
    assert.equal((await f.agent.info()).history[0].text, "restored");
    await f.agent.submit("plan", "stale", [{ uri, revision: "0".repeat(64), unsaved: false }], "operation-three");
    assert.match(String((await f.wait("error")).message), /Attached file changed/);
  } finally { await f.cleanup(); }
});

test("model selection requires a catalog and preserves explicit route boundaries", async () => {
  const f = await setup();
  try {
    await assert.rejects(f.agent.route({ provider: "local", model: "fixture" }));
    const catalog = await f.agent.models();
    assert.equal(catalog.models[0].model, "fixture");
    await assert.rejects(f.agent.route({ provider: "other", model: "fixture" }));
    await f.agent.route(catalog.models[0]);
    await f.agent.submit("plan", "inspect", [], "route-one");
    assert.match(String((await f.wait("error")).message), /Reset the selected route/);
    await f.agent.resetRoute();
    assert.equal((await f.agent.info()).model, "fixture");
  } finally { await f.cleanup(); }
});

test("Windows execution refusal remains enforced", async () => {
  const f = await setup();
  const files = new Files(f.workspace), streams = new StreamRegistry(() => {});
  const agent = new Agent(f.workspace, files, streams, { state: "sandboxed", engine: "bubblewrap", policyDigest: "a".repeat(64) }, f.root, false);
  try { await assert.rejects(agent.submit("execute", "write", [], "windows-refused"), /sandbox unavailable/); }
  finally { await agent.close(); streams.close(); files.close(); await f.cleanup(); }
});

test("execution is blocked without qualified host posture", async () => {
  const f = await setup();
  const files = new Files(f.workspace), streams = new StreamRegistry(() => {});
  const agent = new Agent(f.workspace, files, streams, { state: "blocked", reason: "unavailable" }, "", true);
  try { await assert.rejects(agent.submit("execute", "write", [], "blocked-one"), /sandbox unavailable/); }
  finally { await agent.close(); streams.close(); files.close(); await f.cleanup(); }
});


test("waiver review and disposition stay bound to the current workspace action", async () => {
  const f = await setup();
  try {
    const turn = await f.agent.submit("execute", "waiver", [], "waiver-operation");
    const a = await f.wait("approval");
    assert.equal(a.waiverAvailable, true);
    const scope = { turnId: turn.turnId, requestId: String(a.requestId), actionDigest: String(a.actionDigest) };
    await assert.rejects(f.agent.requestWaiver({ ...scope, turnId: "foreign" }, "reason"), /stale/);
    const review = await f.agent.requestWaiver(scope, "reason");
    await assert.rejects(f.agent.requestWaiver(scope, "again"), /already/);
    await assert.rejects(f.agent.decideWaiver(scope, "foreign", "grant"), /stale/);
    const receipt = await f.agent.decideWaiver(scope, review.reviewId, "grant");
    assert.equal(receipt.receiptId, "receipt-waiver");
    await assert.rejects(f.agent.decideWaiver(scope, review.reviewId, "grant"), /stale/);
    await f.wait("result");
  } finally { await f.cleanup(); }
});

test("waiver cannot grant after the target changes", async () => {
  const f = await setup();
  try {
    const turn = await f.agent.submit("execute", "waiver", [], "waiver-stale");
    const a = await f.wait("approval");
    const scope = { turnId: turn.turnId, requestId: String(a.requestId), actionDigest: String(a.actionDigest) };
    const review = await f.agent.requestWaiver(scope, "reason");
    await fs.writeFile(path.join(f.root, "file.txt"), "external change");
    await assert.rejects(f.agent.decideWaiver(scope, review.reviewId, "grant"), /Workspace changed/);
  } finally { await f.cleanup(); }
});
