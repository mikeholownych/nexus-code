import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCommand } from "../src/protocol.js";
import { HARD_MAX_FLIGHT_LOG_BYTES, verifyFlightLog } from "../src/flight.js";
import { linkRecord } from "../src/core/hash_chain.js";

test("receipt.verify parses and rejects malformed payloads", () => {
  assert.deepEqual(parseCommand(JSON.stringify({ v: 1, type: "receipt.verify", id: "verify-1" })), { type: "receipt.verify", id: "verify-1" });
  for (const [message, expected] of [
    [{ v: 1, type: "receipt.verify" }, /requires id/],
    [{ v: 1, type: "receipt.verify", id: "" }, /requires id/],
    [{ v: 1, type: "receipt.verify", id: 1 }, /requires id/],
    [{ v: 1, type: "receipt.verify", id: "x", unexpected: true }, /does not accept additional fields/],
  ] as const) assert.throws(() => parseCommand(JSON.stringify(message)), expected);
});

test("receipt.verify requires experimental negotiation", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-verify-"));
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  let app: import("../src/core/app.js").ApplicationCore | undefined;
  try {
    const { ApplicationCore } = await import("../src/core/app.js");
    const { SidecarServer } = await import("../src/sidecar.js");
    const config = { endpoint: "http://127.0.0.1:9", model: "test", maxSteps: 1, temperature: 0, workspace: home, shell: "bash", readOnly: true, fullAccess: false };
    app = new ApplicationCore(config);
    const events: any[] = [];
    const server = new SidecarServer({ app, write: (line: string) => events.push(JSON.parse(line)), historyFile: path.join(home, "history") });
    await server.handleLine(JSON.stringify({ v: 1, type: "receipt.verify", id: "verify" }));
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(events.at(-1)?.code, "EXPERIMENTAL_DISABLED");
  } finally {
    app?.shutdown();
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("flight-log verification returns existing verdicts and errors for missing data", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-chain-"));
  try {
    const log = path.join(home, "current.flightlog");
    const linked = linkRecord({ type: "session_start", eventId: "evt-1", timestamp: "now", payload: {} }, undefined);
    fs.writeFileSync(log, `${JSON.stringify(linked)}\n`);
    assert.equal(verifyFlightLog(log).status, "intact");
    fs.writeFileSync(log, `${JSON.stringify({ type: "legacy" })}\n`);
    assert.equal(verifyFlightLog(log).status, "unchained");
    fs.writeFileSync(log, "not-json\n");
    assert.equal(verifyFlightLog(log).status, "broken");
    assert.throws(() => verifyFlightLog(path.join(home, "missing.flightlog")), { code: "ENOENT" });
    fs.writeFileSync(log, "\n");
    assert.throws(() => verifyFlightLog(log), /no records/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("flight-log verification rejects an oversized sparse log without reading it", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-chain-oversize-"));
  try {
    const log = path.join(home, "oversized.flightlog");
    const fd = fs.openSync(log, "w");
    try {
      fs.ftruncateSync(fd, HARD_MAX_FLIGHT_LOG_BYTES + 1);
    } finally {
      fs.closeSync(fd);
    }
    assert.throws(() => verifyFlightLog(log), /exceeds the supported size limit/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("receipt.verify is experimental, BUSY during a turn, and returns the selected session log verdict", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-protocol-"));
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const { SidecarServer } = await import("../src/sidecar.js");
    const { linkRecord } = await import("../src/core/hash_chain.js");
    let logPath = path.join(home, "selected.flightlog");
    const linked = linkRecord({ type: "session_start", eventId: "evt-2", timestamp: "now", payload: {} }, undefined);
    fs.writeFileSync(logPath, `${JSON.stringify(linked)}\n`);
    const agent = {
      setApprovalMode() {}, bindSessionDiff() {}, setArchiveSink() {}, setProgressListener() {},
      getApprovalMode: () => "read-only", getContextBudget: () => ({ totalActiveTokens: 0, contextLimit: 65536 }), getActivePlan: () => [], getSettledTurns: () => 0,
      getFlightRecorder: () => ({ getLogPath: () => logPath }),
    };
    const app = {
      getConfig: () => ({ workspace: home, endpoint: "http://127.0.0.1:9", model: "test", readOnly: true, fullAccess: false, approvalMode: "read-only" }),
      getAgent: () => agent,
      getSessionManager: () => ({ generateSessionId: () => "sid", getSessionsDir: () => home }),
    };
    const events: any[] = [];
    const server = new SidecarServer({ app: app as any, write: (line) => events.push(JSON.parse(line)), historyFile: path.join(home, "history") });
    await server.handleLine(JSON.stringify({ v: 1, type: "initialize", id: "init", client: { name: "test", version: "1" }, experimental: true }));
    (server as any).activeTurn = Promise.resolve();
    await server.handleLine(JSON.stringify({ v: 1, type: "receipt.verify", id: "busy" }));
    assert.equal(events.at(-1)?.code, "BUSY");
    delete (server as any).activeTurn;
    await server.handleLine(JSON.stringify({ v: 1, type: "receipt.verify", id: "verify" }));
    assert.equal(events.at(-1)?.type, "receipt.verify.result");
    assert.deepEqual(events.at(-1)?.verdict, { status: "intact", records: 1, head: linked.chain });
    logPath = path.join(home, "missing.flightlog");
    await server.handleLine(JSON.stringify({ v: 1, type: "receipt.verify", id: "missing" }));
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(events.at(-1)?.code, "INTERNAL");
    logPath = path.join(home, "oversized.flightlog");
    const oversizedFd = fs.openSync(logPath, "w");
    try {
      fs.ftruncateSync(oversizedFd, HARD_MAX_FLIGHT_LOG_BYTES + 1);
    } finally {
      fs.closeSync(oversizedFd);
    }
    await server.handleLine(JSON.stringify({ v: 1, type: "receipt.verify", id: "oversized" }));
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(events.at(-1)?.id, "oversized");
    assert.equal(events.at(-1)?.code, "INTERNAL");
    logPath = home;
    await server.handleLine(JSON.stringify({ v: 1, type: "receipt.verify", id: "unreadable" }));
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(events.at(-1)?.id, "unreadable");
    assert.equal(events.at(-1)?.code, "INTERNAL");
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
