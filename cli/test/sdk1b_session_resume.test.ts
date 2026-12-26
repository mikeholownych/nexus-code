import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EXPERIMENTAL_FEATURES, parseCommand, ProtocolError } from "../src/protocol.js";
import { SidecarServer } from "../src/sidecar.js";
import { SessionManager } from "../src/session.js";
import { TaskStateReadError } from "../src/core/state.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { SessionSocketServer } from "../src/session_socket.js";
import { trackResource } from "./helpers/leak_guard.js";

const validId = "session_20261209_120000_abcd1234";

test("parseCommand accepts the typed session.resume request", () => {
  assert.deepEqual(parseCommand(JSON.stringify({ v: 1, type: "session.resume", id: "resume-1", session: validId })), {
    type: "session.resume",
    id: "resume-1",
    session: validId,
  });
});

test("session.resume rejects empty, unsafe, and overlong session ids", () => {
  for (const session of ["", "../outside", ".", "x".repeat(161)]) {
    assert.throws(
      () => parseCommand(JSON.stringify({ v: 1, type: "session.resume", id: "resume-bad", session })),
      (error: unknown) => error instanceof ProtocolError && error.id === "resume-bad" && /safe session id/.test(error.message),
      `session id ${JSON.stringify(session)} must be rejected as malformed`,
    );
  }
});

test("session.resume rejects an overlong request id without echoing it", () => {
  const oversizedId = "r".repeat(161);
  assert.throws(
    () => parseCommand(JSON.stringify({ v: 1, type: "session.resume", id: oversizedId, session: validId })),
    (error: unknown) => error instanceof ProtocolError && error.id === undefined && /at most 160/.test(error.message),
  );
});

test("session.resume is announced as an experimental feature", () => {
  assert.ok(EXPERIMENTAL_FEATURES.includes("session.resume"));
});

interface SessionRecord {
  id: string;
  messages: Array<{ role: string; content: string }>;
  workspace?: string;
  approvalMode?: string;
  readOnly?: boolean;
  fullAccess?: boolean;
  sandbox?: string;
  activePlan?: unknown[];
  lastTurn?: unknown;
}

function makeServer(records: Map<string, SessionRecord> = new Map(), sessionManagerOverride?: any) {
  const events: any[] = [];
  const binds: string[] = [];
  const approvalModes: string[] = [];
  const live = { sessionId: "", messages: [{ role: "user", content: "live conversation" }], workspace: process.cwd(), restoreCalls: 0 };
  const manager = {
    generateSessionId: () => "session_current",
    getSessionsDir: () => "/tmp/nexus-sessions",
    loadSession: (id: string) => records.get(id) ?? null,
    recoverLoadedSession: (session: SessionRecord) => ({ state: { sessionId: session.id, taskId: session.id } }),
    readArchivedHistory: () => ({ messages: [], unreadableLines: 0, missingCompactions: [], byCompaction: new Map() }),
    appendArchivedHistory() {},
  };
  const agent = {
    setApprovalMode(mode: string) { approvalModes.push(mode); },
    getApprovalMode() { return approvalModes.at(-1) ?? "review"; },
    bindSessionDiff(id: string) { binds.push(id); },
    getWorkspacePathIdentity() { return undefined; },
    getCandidateTracker() { return undefined; },
    getWorktreeManager() { return undefined; },
    getAuthorityEngine() { return undefined; },
    setWorkspace() {},
    setArchiveSink() {},
    setProgressListener() {},
    restoreConversation(session: SessionRecord) { live.messages = session.messages; live.restoreCalls++; },
    setActivePlan() {},
    getMessages() { return live.messages; },
    hasUnverifiedChanges() { return false; },
  };
  const config = { workspace: live.workspace, approvalMode: "review", readOnly: false, fullAccess: false };
  const app = {
    getConfig() { return config; },
    getAgent() { return agent; },
    getSessionManager() { return sessionManagerOverride ?? manager; },
  };
  const server = new SidecarServer({
    app: app as any,
    mode: "review",
    experimentalFeatures: ["session.resume"],
    write: (line) => events.push(JSON.parse(line)),
    historyFile: path.join(os.tmpdir(), "nexus-sdk1b-resume-history"),
  });
  (server as any).emitSessionState = () => events.push({ type: "session.state", session: (server as any).sessionId });
  return { server, events, binds, approvalModes, live, config, manager };
}

async function initializeExperimental(server: SidecarServer): Promise<void> {
  await server.handleLine(JSON.stringify({
    v: 1,
    type: "initialize",
    id: "init-1",
    client: { name: "sdk1b-test", version: "1.0" },
    experimental: true,
  }));
}

test("session.resume fails closed unless initialize enabled the experimental feature", async () => {
  const rig = makeServer();
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "session.resume", id: "resume-1", session: validId }));
  assert.equal(rig.events.at(-1).code, "EXPERIMENTAL_DISABLED");
  assert.equal(rig.manager.loadSession(validId), null);
  assert.equal(rig.live.restoreCalls, 0);
});

test("unknown session returns NOT_FOUND and preserves the live conversation and session", async () => {
  const rig = makeServer();
  const originalSession = (rig.server as any).sessionId;
  const originalMessages = [...rig.live.messages];
  await initializeExperimental(rig.server);
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "session.resume", id: "resume-unknown", session: validId }));
  const error = rig.events.find((event) => event.type === "error" && event.id === "resume-unknown");
  assert.equal(error?.code, "NOT_FOUND");
  assert.equal((rig.server as any).sessionId, originalSession);
  assert.deepEqual(rig.live.messages, originalMessages);
  assert.equal(rig.live.restoreCalls, 0);
  assert.deepEqual(rig.binds, ["session_current"], "a failed resume must not rebind the live session");
  assert.equal(rig.events.some((event) => event.type === "session.resumed" || event.type === "history"), false);
});

test("an unreadable saved record returns INTERNAL without changing live state", async () => {
  const rig = makeServer();
  rig.manager.loadSession = () => ({ id: validId, messages: null } as unknown as SessionRecord);
  const originalSession = (rig.server as any).sessionId;
  await initializeExperimental(rig.server);
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "session.resume", id: "resume-corrupt", session: validId }));
  assert.equal(rig.events.find((event) => event.id === "resume-corrupt")?.code, "INTERNAL");
  assert.equal((rig.server as any).sessionId, originalSession);
  assert.deepEqual(rig.live.messages, [{ role: "user", content: "live conversation" }]);
  assert.equal(rig.live.restoreCalls, 0);
});

test("a persisted TaskStateReadError is INTERNAL and does not replace the live session", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sdk1b-resume-read-error-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const manager = new SessionManager(path.join(root, "sessions"), () => WorkspacePath.fromSelectedWorkspace(workspace));
  manager.saveSession({ id: validId, workspace, messages: [{ role: "user", content: "persisted" }] });
  const stateManager = manager.getStateManager();
  const originalLoad = stateManager.loadTaskState.bind(stateManager);
  (stateManager as any).loadTaskState = (id: string, ...args: unknown[]) => {
    if (id === validId) throw new TaskStateReadError(id, "injected I/O failure");
    return (originalLoad as any)(id, ...args);
  };
  const rig = makeServer(new Map(), manager);
  const originalSession = (rig.server as any).sessionId;
  const originalMessages = [...rig.live.messages];
  try {
    await initializeExperimental(rig.server);
    await rig.server.handleLine(JSON.stringify({ v: 1, type: "session.resume", id: "resume-read-error", session: validId }));
    assert.equal(rig.events.find((event) => event.id === "resume-read-error")?.code, "INTERNAL");
    assert.equal((rig.server as any).sessionId, originalSession);
    assert.deepEqual(rig.live.messages, originalMessages);
    assert.equal(rig.live.restoreCalls, 0);
    assert.equal(rig.binds.length, 1, "a failed resume must not rebind the live session");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a successful resume reports session.resumed, history, then current session state without restoring saved authority", async () => {
  const saved: SessionRecord = {
    id: validId,
    messages: [{ role: "user", content: "saved conversation" }],
    workspace: process.cwd(),
    approvalMode: "auto",
  };
  const rig = makeServer(new Map([[validId, saved]]));
  await initializeExperimental(rig.server);
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "session.resume", id: "resume-ok", session: validId }));
  const resumed = rig.events.findIndex((event) => event.type === "session.resumed");
  const history = rig.events.findIndex((event, index) => index > resumed && event.type === "history");
  const state = rig.events.findIndex((event, index) => index > history && event.type === "session.state");
  assert.ok(resumed >= 0 && resumed < history && history < state, "resume acknowledgement precedes transcript and current state");
  assert.equal(rig.events[resumed].id, "resume-ok");
  assert.equal(rig.events[resumed].session, validId);
  assert.equal(rig.events[history].session, validId);
  assert.equal(rig.events[state].session, validId);
  assert.deepEqual(rig.live.messages, saved.messages);
  assert.deepEqual(rig.approvalModes, ["review"], "resume retains current authority instead of saved approval mode");
  assert.equal(rig.config.workspace, process.cwd());
  assert.equal(rig.config.approvalMode, "review");
});

test("cross-workspace resume refuses saved conversation and broader saved authority", async () => {
  const savedWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sdk1b-saved-workspace-"));
  const saved: SessionRecord = {
    id: validId,
    messages: [{ role: "user", content: "saved conversation" }],
    workspace: savedWorkspace,
    approvalMode: "auto",
    readOnly: false,
    fullAccess: true,
    sandbox: "unconfined",
  };
  const rig = makeServer(new Map([[validId, saved]]));
  try {
    await initializeExperimental(rig.server);
    await rig.server.handleLine(JSON.stringify({ v: 1, type: "session.resume", id: "resume-out-of-scope", session: validId }));
    assert.equal(rig.events.find((event) => event.id === "resume-out-of-scope")?.code, "NOT_PERMITTED");
    assert.equal((rig.server as any).sessionId, "session_current");
    assert.deepEqual(rig.live.messages, [{ role: "user", content: "live conversation" }]);
    assert.equal(rig.live.restoreCalls, 0);
    assert.deepEqual(rig.binds, ["session_current"]);
    assert.deepEqual(rig.approvalModes, ["review"]);
    assert.equal(rig.config.workspace, process.cwd());
    assert.equal(rig.config.approvalMode, "review");
    assert.equal(rig.config.readOnly, false);
    assert.equal(rig.config.fullAccess, false);
  } finally {
    fs.rmSync(savedWorkspace, { recursive: true, force: true });
  }
});

test("a restore failure returns INTERNAL and blocks turns until a later resume succeeds", async () => {
  const saved: SessionRecord = { id: validId, messages: [{ role: "user", content: "saved" }], workspace: process.cwd() };
  const rig = makeServer(new Map([[validId, saved]]));
  await initializeExperimental(rig.server);
  const agent = (rig.server as any).app.getAgent();
  let submits = 0;
  (rig.server as any).submit = () => { submits++; };
  agent.restoreConversation = () => { throw new Error("restore exploded"); };
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "session.resume", id: "resume-failed", session: validId }));
  assert.equal(rig.events.find((event) => event.id === "resume-failed")?.code, "INTERNAL");
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "turn-blocked", text: "hello" }));
  assert.equal(rig.events.find((event) => event.id === "turn-blocked")?.code, "INTERNAL");
  let slashCalls = 0;
  (rig.server as any).slash = () => { slashCalls++; };
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "slash", id: "step-blocked", command: "step", args: "" }));
  assert.equal(rig.events.find((event) => event.id === "step-blocked")?.code, "INTERNAL");
  assert.equal(slashCalls, 0, "/step must not reach slash routing while restore recovery is required");
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "turn-still-blocked", text: "hello" }));
  assert.equal(rig.events.find((event) => event.id === "turn-still-blocked")?.code, "INTERNAL");
  assert.equal(submits, 0);
  agent.restoreConversation = (session: SessionRecord) => { rig.live.messages = session.messages; };
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "session.resume", id: "resume-recovered", session: validId }));
  assert.equal(rig.events.some((event) => event.type === "session.resumed" && event.id === "resume-recovered"), true);
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "turn-after-recovery", text: "hello" }));
  assert.equal(submits, 1);
});

test("an active turn rejects session.resume with BUSY before loading the requested session", async () => {
  const rig = makeServer(new Map([[validId, { id: validId, messages: [] }]]));
  await initializeExperimental(rig.server);
  const loadSession = rig.manager.loadSession;
  let loads = 0;
  rig.manager.loadSession = (id: string) => { loads++; return loadSession(id); };
  (rig.server as any).activeTurn = Promise.resolve();
  await rig.server.handleLine(JSON.stringify({ v: 1, type: "session.resume", id: "resume-busy", session: validId }));
  assert.equal(rig.events.find((event) => event.id === "resume-busy")?.code, "BUSY");
  assert.equal(loads, 0, "a busy resume must not read or change session state");
});

test("the session socket refuses session.resume instead of forwarding it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sdk1b-resume-socket-"));
  let forwarded = 0;
  const socketServer = new SessionSocketServer({
    dir,
    session: {
      async handleLine() { forwarded++; },
      attachSnapshot() { return { common: ['{"v":1,"type":"hello","protocol":1}\n'], controller: [] }; },
      socketMayDriveTurns() { return true; },
    },
  });
  let client: net.Socket | undefined;
  trackResource("session socket server", dir, () => (socketServer as any).server.listening, () => socketServer.close());
  try {
    const info = await socketServer.listen();
    const token = JSON.parse(fs.readFileSync(info.descriptor, "utf8")).token as string;
    const lines: any[] = [];
    let buffer = "";
    client = net.createConnection(info.socket);
    client.setEncoding("utf8");
    client.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line) lines.push(JSON.parse(line));
      }
    });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 3000;
      while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(predicate(), `socket event did not arrive: ${JSON.stringify(lines)}`);
    };
    await new Promise<void>((resolve, reject) => {
      client!.once("connect", resolve);
      client!.once("error", reject);
    });
    client.write(JSON.stringify({ v: 1, type: "attach", id: "attach-1", token, role: "control" }) + "\n");
    await waitFor(() => lines.some((event) => event.type === "attached"));
    client.write(JSON.stringify({ v: 1, type: "session.resume", id: "socket-resume", session: validId }) + "\n");
    await waitFor(() => lines.some((event) => event.id === "socket-resume"));
    assert.equal(lines.find((event) => event.id === "socket-resume")?.code, "NOT_PERMITTED");
    assert.equal(forwarded, 0);
  } finally {
    client?.destroy();
    await socketServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
