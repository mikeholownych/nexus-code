import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ScopedWaivers, type WaiverScope } from "../src/core/scoped_waiver.js";
import { parseCommand } from "../src/protocol.js";
import { SidecarServer } from "../src/sidecar.js";
import { ApplicationCore } from "../src/core/app.js";
import { parsePolicyToml } from "../src/core/managed_policy_toml.js";
import { mergePolicies, validatePolicyDocument } from "../src/core/managed_policy.js";

const scope: WaiverScope = { hostId: "host", workspaceId: "workspace", generation: "g1", turnId: "turn", requestId: "request", actionDigest: "a".repeat(64) };

test("scoped waiver reviews are single-use, expiring and bound to every scope field", () => {
  let now = 100, permitted = true;
  const audit: object[] = [];
  const authority = new ScopedWaivers(() => permitted, r => audit.push(r), () => now);
  const review = authority.request(scope, scope, "reviewed", 200);
  for (const key of Object.keys(scope) as (keyof WaiverScope)[]) {
    const altered = { ...scope, [key]: key === "actionDigest" ? "b".repeat(64) : "foreign" };
    assert.throws(() => authority.decide(review.reviewId, altered, scope, "grant"));
    assert.throws(() => authority.decide(review.reviewId, scope, altered, "grant"));
  }
  permitted = false;
  assert.throws(() => authority.decide(review.reviewId, scope, scope, "grant"));
  permitted = true; now = 200;
  assert.throws(() => authority.decide(review.reviewId, scope, scope, "grant"));
  authority.clear();
  const next = authority.request(scope, scope, "reviewed", 300);
  const result = authority.decide(next.reviewId, scope, scope, "grant");
  assert.equal(result.decision, "grant");
  assert.throws(() => authority.decide(next.reviewId, scope, scope, "grant"));
  assert.equal(audit.length, 3);
  const broken = new ScopedWaivers(() => true, () => { throw new Error("disk full"); });
  assert.throws(() => broken.request(scope, scope, "reason", Date.now() + 10000), /disk full/);
});

test("repository policy cannot enable scoped waivers", () => {
  const doc = validatePolicyDocument(parsePolicyToml("schema_version = 3\n[approval]\nscoped_waivers = true"));
  const tier = { document: doc.document };
  assert.equal(mergePolicies(undefined, undefined, tier).approval.scoped_waivers.value, false);
  assert.equal(mergePolicies(tier).approval.scoped_waivers.value, true);
  const deny = { document: validatePolicyDocument(parsePolicyToml("schema_version = 3\n[approval]\nscoped_waivers = false")).document };
  assert.equal(mergePolicies(tier, deny).approval.scoped_waivers.value, false);
});

test("sidecar records a scoped disposition before settling the live action", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "waiver-test-"));
  const previous = process.env.NEXUS_STATE_DIR;
  process.env.NEXUS_STATE_DIR = path.join(root, "state");
  const app = new ApplicationCore({ workspace: root, model: "fixture", endpoint: "http://127.0.0.1:1",
    approvalMode: "review", sandbox: "bwrap", maxSteps: 1, temperature: 0, shell: "bash" } as never);
  const manager = app.getAgent().getBridge().getSecurityManager();
  const policy = manager.getEffectivePolicy();
  const original = manager.getEffectivePolicy.bind(manager);
  manager.getEffectivePolicy = () => ({ ...policy, approval: { ...policy.approval,
    scoped_waivers: { ...policy.approval.scoped_waivers, value: true } } });
  const events: Record<string, any>[] = [];
  const server = new SidecarServer({ app, mode: "review", historyFile: path.join(root, "history"),
    write: l => events.push(JSON.parse(l)) });
  const send = (msg: object) => server.handleLine(JSON.stringify({ v: 1, ...msg }));
  try {
    await send({ type: "initialize", id: "init", client: { name: "fixture", version: "1" }, experimental: true });
    const approval = (server as unknown as { openApproval(t: string, signal: AbortSignal, tool: string, args: object): Promise<boolean> })
      .openApproval("turn-one", new AbortController().signal, "write_file", { path: "file.txt", content: "example" });
    const offered = events.find(e => e.type === "approval.request")!.scoped_waiver;
    assert.ok(offered);
    await send({ type: "waiver.request", id: "bad", scope: { ...offered.scope, generation: "foreign" }, reason: "review" });
    assert.equal(events.at(-1)?.code, "NOT_PERMITTED");
    await send({ type: "waiver.request", id: "req", scope: offered.scope, reason: "review" });
    const review = events.at(-1)!;
    assert.equal(review.type, "waiver.result");
    await send({ type: "waiver.decide", id: "dec", scope: offered.scope, reviewId: review.reviewId, decision: "grant" });
    assert.equal(await approval, true);
    const receipt = events.at(-1)!;
    assert.equal(receipt.type, "waiver.disposition");
    const lines = fs.readFileSync(path.join(root, "state", "scoped-waivers", "audit.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.equal(lines[1].receiptId, receipt.receiptId);
    assert.equal(lines[1].decision, "grant");
    await send({ type: "waiver.decide", id: "again", scope: offered.scope, reviewId: review.reviewId, decision: "grant" });
    assert.equal(events.at(-1)?.code, "NOT_PERMITTED");
    assert.throws(() => parseCommand(JSON.stringify({ v: 1, type: "waiver.request", id: "bad", scope: {}, reason: "x" })));
  } finally {
    app.shutdown();
    if (previous === undefined) delete process.env.NEXUS_STATE_DIR; else process.env.NEXUS_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
