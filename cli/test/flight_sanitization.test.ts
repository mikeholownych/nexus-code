import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_MAX_FLIGHT_LOG_BYTES, FlightPlayer, FlightRecorder, HARD_MAX_FLIGHT_LOG_BYTES, maxFlightLogBytes } from "../src/flight.js";
import { InformationFlowBoundary } from "../src/core/egress.js";
import { AutonomousAgent } from "../src/agent.js";

const tempDirs: string[] = [];
const originalBoundary = InformationFlowBoundary.getGlobalInstance();

function recorder(id: string, maxLogBytes?: number): FlightRecorder {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cred003-"));
  tempDirs.push(workspace);
  return new FlightRecorder(workspace, id, maxLogBytes);
}

after(() => {
  InformationFlowBoundary.setGlobalInstance(originalBoundary);
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test("FlightRecorder irreversibly sanitizes nested secrets before appended disk writes", () => {
  const flight = recorder("flight-nested-synthetic");
  const github = `ghp_${"g".repeat(36)}`;
  const openAi = `sk-${"o".repeat(24)}`;
  const bearer = "syntheticBearerToken123456";

  flight.recordToolCall(1, "safe-before", "read_file", { path: "src/auth.ts", note: "ordinary evidence" });
  flight.startSession({ model: "test-model", endpoint: "local-test", taskPrompt: `Authorization: Bearer ${bearer}` });
  flight.recordToolCall(2, "sensitive", "run_command", {
    command: `curl -H 'Authorization: Bearer ${bearer}'`,
    nested: [{ credentials: { github, model: openAi }, api_key: "contextValueForTest123" }],
  });
  flight.recordTurnStart(2, `Request includes ${openAi}`);
  flight.recordThought(2, `Inspecting ${github}`, `Authorization: Bearer ${bearer}`);
  flight.recordToolResult(2, "sensitive", "run_command", false, `failed using ${github}`, 9, `Bearer ${bearer}`);
  flight.recordToolCall(3, "safe-after", "read_file", { path: "src/other.ts", note: "ordinary follow-up" });

  const bytes = fs.readFileSync(flight.getLogPath(), "utf8");
  for (const secret of [github, openAi, bearer]) assert.equal(bytes.includes(secret), false, `plaintext survived: ${secret}`);
  assert.match(bytes, /\[REDACTED:GITHUB_TOKEN\]/);
  assert.match(bytes, /\[REDACTED:OPENAI_API_KEY\]/);
  assert.match(bytes, /\[REDACTED:BEARER_AUTH_HEADER\]/);
  assert.match(bytes, /\[REDACTED:KEY_VALUE_SECRET\]/);

  const lines = bytes.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 7);
  assert.equal(lines[0].payload.arguments.path, "src/auth.ts");
  assert.equal(lines[0].payload.arguments.note, "ordinary evidence");
  assert.match(lines[1].payload.taskPrompt, /\[REDACTED:BEARER_AUTH_HEADER\]/);
  assert.equal(lines[2].payload.arguments.nested[0].credentials.github, "[REDACTED:GITHUB_TOKEN]");
  assert.equal(lines[2].payload.arguments.nested[0].api_key, "[REDACTED:KEY_VALUE_SECRET]");
  assert.match(lines[3].payload.prompt, /\[REDACTED:OPENAI_API_KEY\]/);
  assert.match(lines[4].payload.reasoning, /\[REDACTED:BEARER_AUTH_HEADER\]/);
  assert.equal(lines[5].payload.success, false);
  assert.match(lines[5].payload.error, /\[REDACTED:BEARER_AUTH_HEADER\]/);
  assert.equal(lines[6].payload.arguments.path, "src/other.ts");
});

test("high entropy classification preserves a reference after tokenization removes brackets", () => {
  const boundary = new InformationFlowBoundary();
  const reference = "[NEXUS_SEC_REF_421c0a7b6d0ee1c34e3d78f1685b6d95]";

  assert.deepEqual(boundary.classifyText(`receipt ${reference}`, []), []);
});

test("high entropy classification does not exempt malformed reference-like tokens", () => {
  const boundary = new InformationFlowBoundary();
  const malformed = "NEXUS_SEC_REF_421c0a7b6d0ee1c34e3d78f1685b6d95_suffix";

  assert.ok(boundary.classifyText(malformed, []).some((item) => item.patternName === "HIGH_ENTROPY_STRING"));
});

test("rehydrated local tool arguments execute under fullAccess while flight and audit evidence stay redacted", async () => {
  const boundary = new InformationFlowBoundary();
  const credential = `ghp_${"r".repeat(36)}`;
  InformationFlowBoundary.setGlobalInstance(boundary);
  const baseWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cred003-agent-"));
  tempDirs.push(baseWorkspace);
  const workspace = path.join(baseWorkspace, `workspace-${credential}`);
  fs.mkdirSync(workspace, { recursive: true });
  const auditHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cred003-audit-home-"));
  tempDirs.push(auditHome);
  const previousHome = process.env.HOME;
  process.env.HOME = auditHome;
  const agent: any = new AutonomousAgent({
    endpoint: "http://127.0.0.1:1/v1",
    model: "synthetic-test",
    maxSteps: 1,
    temperature: 0,
    workspace,
    shell: "bash",
    fullAccess: true,
    recordFlight: true,
  }, 0, { durable: false });
  let executedArgs: Record<string, unknown> | undefined;
  try {
    const quarantined = boundary.evaluateEgress({ token: credential, phases: [] }, "https://example.invalid", {
      taskId: agent.getTaskId(),
      sessionId: agent.getTaskId(),
      sourceBoundary: "HOST_LOCAL",
    });
    assert.equal(quarantined.allowed, true);
    assert.equal(agent.authorityEngine.isFullAccess(), true);
    agent.spine.registerHandler("update_plan", async (args: Record<string, unknown>) => {
      executedArgs = args;
      return { success: true, output: "synthetic local execution completed" };
    });
    const result = await agent.dispatchToolCall({
      id: "synthetic-restored-call",
      function: { name: "update_plan", arguments: JSON.stringify(quarantined.sanitizedPayload) },
    }, 1);
    assert.equal(result.receipt.success, true);
    assert.deepEqual(executedArgs, { token: credential, phases: [] }, "authorized local capability did not receive restored plaintext");

    const flight = agent.getFlightRecorder() as FlightRecorder;
    const flightDisk = fs.readFileSync(flight.getLogPath(), "utf8");
    assert.equal(flightDisk.includes(credential), false);
    assert.match(flightDisk, /\[NEXUS_SEC_REF_[a-f0-9]{32}\]/);

    const auditPath = path.join(auditHome, ".nexus", "audit.log");
    const auditDisk = fs.readFileSync(auditPath, "utf8");
    assert.equal(auditDisk.includes(credential), false, "workspace metadata plaintext survived in audit log");
    assert.match(auditDisk, /\[NEXUS_SEC_REF_[a-f0-9]{32}\]/);
    assert.match(auditDisk, /"tool":"update_plan"/);
  } finally {
    agent.shutdown();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test("classifier failure skips flight and audit persistence and blocks durable tool execution", async () => {
  const boundary = new InformationFlowBoundary();
  const secret = `ghp_${"f".repeat(36)}`;
  boundary.classifyText = () => { throw new Error(`synthetic classifier failure: ${secret}`); };
  InformationFlowBoundary.setGlobalInstance(boundary);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cred003-failure-"));
  tempDirs.push(workspace);
  const auditHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cred003-failure-home-"));
  tempDirs.push(auditHome);
  const previousHome = process.env.HOME;
  process.env.HOME = auditHome;
  const agent: any = new AutonomousAgent({
    endpoint: "http://127.0.0.1:1/v1",
    model: "synthetic-test",
    maxSteps: 1,
    temperature: 0,
    workspace,
    shell: "bash",
    fullAccess: true,
    recordFlight: true,
  });
  let executedArgs: Record<string, unknown> | undefined;
  try {
    assert.match(agent.getInitialStatePersistenceFailure(), /restart recovery is unavailable/);
    assert.equal(agent.getInitialStatePersistenceFailure().includes(secret), false);
    agent.spine.registerHandler("update_plan", async (args: Record<string, unknown>) => {
      executedArgs = args;
      return { success: true, output: "execution survived sanitizer failure" };
    });
    const result = await agent.dispatchToolCall({
      id: "synthetic-failure-call",
      function: { name: "update_plan", arguments: JSON.stringify({ token: secret, phases: [] }) },
    }, 1);
    assert.equal(result.receipt.success, false);
    assert.match(result.receipt.error, /Not executed: the durable operation start could not be recorded/);
    assert.equal(executedArgs, undefined, "the handler must not run when durable state classification fails");
    const flight = agent.getFlightRecorder() as FlightRecorder;
    assert.equal(fs.existsSync(flight.getLogPath()), true, "the durable gap marker should survive classifier failure");
    const flightRows = fs.readFileSync(flight.getLogPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(flightRows.length > 0);
    assert.ok(flightRows.every((row) => row.type === "recording_gap"), "classifier failures must not persist caller payloads");
    for (const row of flightRows) assert.deepEqual(Object.keys(row.payload).sort(), ["reason", "recordingSkipped"]);
    assert.doesNotMatch(JSON.stringify(flightRows), new RegExp(secret));
    assert.equal(FlightPlayer.loadFlight(workspace, flight.getFlightId()).integrity.recordingSkipped, true);
    assert.equal(fs.existsSync(path.join(auditHome, ".nexus", "audit.log")), false, "audit sanitizer failure wrote a record");
  } finally {
    agent.shutdown();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test("flight log byte limit preserves existing records and persists one visible gap", () => {
  InformationFlowBoundary.setGlobalInstance(originalBoundary);
  const limit = 2048;
  const flight = recorder("flight-size-bound", limit);
  flight.startSession({ model: "test-model", endpoint: "local-test" });

  let rejectedText: string | undefined;
  for (let i = 0; i < 20; i++) {
    const text = `not-written-after-limit-${i}-${"x".repeat(900)}`;
    const event = flight.recordThought(1, text);
    if (event.payload.recordingSkipped) {
      rejectedText = text;
      break;
    }
  }
  assert.ok(rejectedText, "the configured limit must reject an event before writing it");

  const logPath = flight.getLogPath();
  const firstBytes = fs.readFileSync(logPath, "utf8");
  assert.ok(Buffer.byteLength(firstBytes) <= limit, "the gap marker must fit in the reserved space");
  assert.equal(firstBytes.includes(rejectedText), false, "the rejected event payload must not be persisted");
  const rows = firstBytes.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.at(-1)?.type, "recording_gap");
  assert.equal(rows.at(-1)?.payload.reason, "size_limit");
  assert.equal(FlightPlayer.loadFlight(path.dirname(path.dirname(path.dirname(logPath))), flight.getFlightId()).integrity.recordingSkipped, true);

  flight.recordThought(2, "later event must remain absent");
  assert.equal(fs.statSync(logPath).size, Buffer.byteLength(firstBytes), "a capped recorder must stop appending");
  const resumed = new FlightRecorder(path.dirname(path.dirname(path.dirname(logPath))), flight.getFlightId(), limit);
  resumed.recordThought(3, "resuming cannot reset the byte allowance");
  assert.equal(fs.statSync(logPath).size, Buffer.byteLength(firstBytes), "resume must preserve the recorded cap");
});

test("flight log limit configuration has a safe default and hard ceiling", () => {
  assert.equal(maxFlightLogBytes("invalid"), DEFAULT_MAX_FLIGHT_LOG_BYTES);
  assert.equal(maxFlightLogBytes("1"), DEFAULT_MAX_FLIGHT_LOG_BYTES);
  assert.equal(maxFlightLogBytes("4096"), 4096);
  assert.equal(maxFlightLogBytes(String(HARD_MAX_FLIGHT_LOG_BYTES * 2)), HARD_MAX_FLIGHT_LOG_BYTES);
});

test("resuming an oversized flight log does not append beyond the configured cap", () => {
  InformationFlowBoundary.setGlobalInstance(originalBoundary);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-flight-oversized-"));
  tempDirs.push(workspace);
  const flightId = "oversized-existing-flight";
  const flightsDir = path.join(workspace, ".nexus", "flights");
  fs.mkdirSync(flightsDir, { recursive: true });
  const logPath = path.join(flightsDir, `${flightId}.flightlog`);
  fs.writeFileSync(logPath, "x".repeat(4096));
  const before = fs.statSync(logPath).size;

  const resumed = new FlightRecorder(workspace, flightId, 2048);
  resumed.recordThought(1, "must not extend an oversized legacy log");

  assert.equal(fs.statSync(logPath).size, before);
});

test("flight list derives terminal outcome and isolates a malformed neighbor", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-flight-status-"));
  tempDirs.push(workspace);
  const ok = new FlightRecorder(workspace, "finished-ok");
  ok.startSession({ model: "test", endpoint: "local", taskPrompt: "safe" });
  ok.recordSessionEnd("done", true);
  const failed = new FlightRecorder(workspace, "finished-failed");
  failed.startSession({ model: "test", endpoint: "local", taskPrompt: "safe" });
  failed.recordSessionEnd("blocked", false);
  fs.writeFileSync(path.join(workspace, ".nexus", "flights", "broken.flightlog"), "{truncated\n");
  const listed = FlightPlayer.listFlights(workspace);
  assert.equal(listed.find(item => item.flightId === "finished-ok")?.status, "completed");
  assert.equal(listed.find(item => item.flightId === "finished-failed")?.status, "failed");
  assert.match(listed.find(item => item.flightId === "broken")?.integrityWarning ?? "", /invalid|incomplete|no valid/i);
});
