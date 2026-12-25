import { createInterface } from "node:readline";
const root = process.argv[process.argv.indexOf("-w") + 1];
const send = e => process.stdout.write(JSON.stringify({ v: 1, ...e }) + "\n");
const state = () => send({ type: "session.state", workspace: root, session: "session-one", model: "fixture", context_tokens: 10, context_limit: 100, role_routes: [{ role: "planning", provider: "local", model: "planner", revision: "r1" }] });
let turnId = "sdk-turn";
const result = () => send({ type: "turn.result", turn_id: turnId, saved: true, receipt_id: "receipt-one",
  turn: { execution: "completed", outcome: "passed" }, usage: { inputTokens: 3 } });
send({ type: "hello", protocol: 1 }); state();
createInterface({ input: process.stdin }).on("line", line => {
  const e = JSON.parse(line);
  if (e.type === "child.subscribe") {
    const event = { ...e.key, seq: 1, kind: "status", text: "running" };
    send({ type: "child.snapshot", snapshot: { ...e.key, seq: 1, lost: false, events: [event], decisions: { status: "running" } } });
    send({ type: "child.detail", event: { ...e.key, seq: 2, kind: "tool", text: "reading" } });
  }
  if (e.type === "initialize") send({ type: "initialized", id: e.id, protocol: 1, capabilities: ["models.list", "model.select", "gate.status", "tool.detail", "child.subscribe", "child.unsubscribe"], experimental: ["session.resume", "receipt.verify"] });
  if (e.type === "session.resume") {
    if (e.session === "invalid") { send({ type: "error", id: e.id, code: "NOT_FOUND", message: "Not found" }); return; }
    send({ type: "session.resumed", id: e.id, session: e.session });
    send({ type: "history", session: e.session, messages: [{ role: "user", text: "restored" }] }); state();
  }
  if (e.type === "receipt") send({ type: "receipt", id: e.id, sections: [{ title: "Verifier", rows: [["command", "test"], ["at", "2026-01-01"]] }] });
  if (e.type === "receipt.verify") send({ type: "receipt.verify.result", id: e.id, verdict: { status: "intact", records: 1 } });
  if (e.type === "gate.status") send({ type: "gate.status.result", id: e.id, status: { valid: true, reason: "match", head: "abc", tree: "def", receipt_digest: "digest", checked_at: "today" } });
  if (e.type === "tool.detail") send({ type: "tool.detail", id: e.id, args: "redacted input", output: "redacted output" });
  if (e.type === "prompt.submit") { turnId = e.id; e.type = "fixture.prompt"; }
  if (e.type === "approve" || e.type === "deny") result();
  if (e.type === "shutdown") process.exit(0);
  if (e.type === "models.list") send({ type: "models.catalog", id: e.id, providers: [{ id: "local", connected: true, status: "ok" }], models: [{ provider: "local", id: "fixture" }], current: { provider: "local", model: "fixture" } });
  if (e.type === "model.select") send({ type: "model.result", id: e.id, success: true });
  if (e.type === "fixture.prompt") {
    send({ type: "activity", turn_id: turnId, phase: "planning", step: 1 });
    send({ type: "tool.start", turn_id: turnId, tool: "spawn_subagent", call_id: "child-one", evidence: "e1", profile: "reviewer", subject: "review" });
    send({ type: "file.diff", turn_id: turnId, path: "file.txt", preview: "@@ -1 +1 @@\n-old\n+new", truncated: false });
    if (e.text.includes("waiver")) send({ type: "approval.request", id: "approval-one", turn_id: turnId, tool: "write_file", subject: "file.txt", preview: "change",
      review: { kind: "command", command: "fixture" }, scoped_waiver: { scope: { hostId: "host", workspaceId: "ws", generation: "gen",
        turnId, requestId: "approval-one", actionDigest: "a".repeat(64) }, expiresAt: Date.now() + 120000 } });
    else if (e.text.includes("approve me")) send({ type: "approval.request", id: "approval-one", turn_id: turnId, tool: "write_file", subject: "file.txt", preview: "change", review: { kind: "command", command: "fixture" } });
    else result();
  }
  if (e.type === "fixture.answer") result();
});
