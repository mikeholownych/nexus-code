import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import { ApplicationCore, TaskExecutionResult } from "../src/core/app.js";
import { InteractiveRepl } from "../src/repl.js";
import { TerminalDashboard } from "../src/tui.js";
import { HarnessConfig } from "../src/types.js";
import { CandidateTracker, hashContent } from "../src/core/candidate.js";
import { DEFAULT_RECOVERY_POLICY } from "../src/core/provider_recovery.js";

describe("WP-10: Application Core & CLI/TUI Projection Convergence (INC-11, UI-001..UI-007)", () => {
  let tmpDir: string;
  let gitRepoDir: string;

  let activeApps: ApplicationCore[] = [];

  beforeEach(() => {
    activeApps = [];
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-app-test-"));
    gitRepoDir = path.join(tmpDir, "repo");

    fs.mkdirSync(gitRepoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: gitRepoDir });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: gitRepoDir });
    execFileSync("git", ["config", "user.email", "tester@nexus.local"], { cwd: gitRepoDir });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: gitRepoDir });

    fs.writeFileSync(path.join(gitRepoDir, "README.md"), "# Test Project\n");
    fs.mkdirSync(path.join(gitRepoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(gitRepoDir, "src", "index.ts"), "export const answer = 42;\n");
    execFileSync("git", ["add", "."], { cwd: gitRepoDir });
    execFileSync("git", ["commit", "-m", "Initial commit"], { cwd: gitRepoDir });
  });

  afterEach(() => {
    for (const a of activeApps) {
      try {
        a.shutdown();
      } catch {}
    }
    activeApps = [];
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  function createTestConfig(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
    return {
      endpoint: "http://localhost:1234/v1",
      model: "test-model",
      workspace: gitRepoDir,
      maxSteps: 5,
      temperature: 0.1,
      shell: "bash",
      ...overrides,
    };
  }

  function createApp(overrides: Partial<HarnessConfig> = {}): ApplicationCore {
    const config = createTestConfig(overrides);
    const app = new ApplicationCore(config);
    activeApps.push(app);
    return app;
  }

  test("UI-001: ApplicationCore serves as single unified application model for CLI and REPL", () => {
    const app = createApp();

    assert.ok(app.getAgent(), "Must provide AutonomousAgent");
    assert.ok(app.getSpine(), "Must provide ExecutionSpine");
    assert.ok(app.getAuthorityEngine(), "Must provide AuthorityAdmissionEngine");
    assert.ok(app.getCandidateTracker(), "Must provide CandidateTracker");
    assert.ok(app.getStateManager(), "Must provide DurableStateManager");
    assert.ok(app.getSessionManager(), "Must provide SessionManager");

    // REPL initializes over the exact same ApplicationCore instance
    const repl = new InteractiveRepl(app, true);
    assert.strictEqual(repl.getApp(), app, "REPL must bind directly to shared ApplicationCore");
    assert.strictEqual(repl.getApp().getTaskId(), app.getTaskId(), "Task identity must be identical");
  });

  test("UI-002 & UI-003: Structured TaskExecutionResult and JSON output format", async () => {
    const app = createApp();

    // Populate plan milestones in agent
    const agent = app.getAgent();
    // Nothing listens on the test endpoint; fail the inference at once instead of waiting for the provider.
    (agent as any).recoveryPolicy = { ...DEFAULT_RECOVERY_POLICY, deadlineMs: 0 };
    agent.setActivePlan([
      { name: "Inspect architecture", status: "completed", detail: "Done" },
      { name: "Implement changes", status: "in_progress" },
    ]);
    app.checkpointState("Initial plan defined");

    // Execute task with JSON mode enabled
    let taskEndedEvent: TaskExecutionResult | undefined;
    app.on("task:end", (res) => {
      taskEndedEvent = res;
    });

    const result = await app.runTask("Inspect project structure", { json: true });

    assert.ok(result);
    assert.strictEqual(typeof result.taskId, "string");
    assert.strictEqual(result.taskId, app.getTaskId());
    assert.strictEqual(typeof result.success, "boolean");
    assert.strictEqual(typeof result.durationMs, "number");
    assert.ok(Array.isArray(result.plan));
    assert.strictEqual(result.plan.length, 2);
    assert.strictEqual(result.plan[0].status, "completed");
    assert.ok(Array.isArray(result.validationReceipts));
    assert.ok(result.tokenStats);
    assert.strictEqual(typeof result.tokenStats.total, "number");

    // Event matches return value
    assert.strictEqual(taskEndedEvent?.taskId, result.taskId);

    // Verify machine-readable JSON serialization
    const serialized = JSON.stringify(result);
    const deserialized = JSON.parse(serialized);
    assert.strictEqual(deserialized.taskId, result.taskId);
    assert.strictEqual(deserialized.plan[0].name, "Inspect architecture");
  });

  test("UI-004 & UI-005: TerminalDashboard projects live ApplicationCore state without separate loop", () => {
    const app = createApp();

    // Define plan milestones and record candidate receipt
    app.getAgent().setActivePlan([
      { name: "Phase 1: Discovery", status: "completed" },
      { name: "Phase 2: Validation", status: "in_progress" },
    ]);

    const tracker = app.getCandidateTracker();
    const candidate = tracker.computeCandidateIdentitySync(gitRepoDir);
    const receipt = tracker.recordValidationReceipt({
      candidateId: candidate.candidateId,
      verifierCommand: "npm test",
      exitCode: 0,
      stdoutHash: hashContent("ok"),
      status: "PASSED",
      materialDependencies: [],
    });

    app.getStateManager().recordCandidateAndReceipt(app.getTaskId(), {
      candidateId: candidate.candidateId,
      candidateIdentity: candidate,
      receipt,
    });
    app.checkpointState();
    // A durable receipt alone is historical evidence, not the agent's active selection.
    assert.equal(app.getActiveValidationReceipt(), null);
    // Supply the selected receipt to exercise the dashboard projection independently of verification.
    (app.getAgent() as unknown as { activeValidationReceipt: typeof receipt }).activeValidationReceipt = receipt;

    // Render snapshot directly from ApplicationCore
    const dashboard = new TerminalDashboard(app);
    const snapshot = dashboard.renderSnapshot(100, 30);

    assert.ok(snapshot.includes("NEXUS"));
    assert.ok(snapshot.includes("Discovery"), "Must project Phase 1 from ApplicationCore");
    assert.ok(snapshot.includes("Validation"), "Must project Phase 2 from ApplicationCore");
    assert.ok(snapshot.includes(`task ${app.getTaskId()}`), "Must project Task ID from ApplicationCore");
    assert.ok(snapshot.includes(candidate.candidateId.slice(0, 12)), "Must project Candidate ID");
    assert.ok(snapshot.includes("PASSED"), "Must project validation receipt status from ApplicationCore");
    assert.strictEqual(app.getActiveValidationReceipt()?.receiptId, receipt.receiptId, "ApplicationCore must expose active validation receipt");
  });

  test("Ratatui projection prioritizes objective and human activity summaries", () => {
    const app = createApp();
    const syntheticSecret = "sk-testpresentationcanary0123456789abcdef";
    app.getAgent().setMessages([
      { role: "user", content: `Map the auth flow ${syntheticSecret}` },
      { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/auth/guard.ts" }) } }] },
      { role: "tool", name: "read_file", content: `Authentication rejects a missing principal\napi_key=${syntheticSecret}` },
      { role: "assistant", content: "The route enforces a principal before dispatch." },
    ]);

    const snapshot = new TerminalDashboard(app).renderSnapshot(100, 28);
    // CI and interactive terminals can enable ANSI styling. Assertions below
    // verify the projected text, independently of its terminal presentation.
    const plainSnapshot = snapshot.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
    assert.ok(plainSnapshot.includes("OBJECTIVE  Map the auth flow"));
    assert.ok(plainSnapshot.includes("Reading file"));
    assert.ok(plainSnapshot.includes("Authentication rejects a missing principal"));
    assert.ok(plainSnapshot.includes("Model response"));
    assert.equal(plainSnapshot.includes(syntheticSecret), false, "TUI projection must redact sensitive values from view data");
  });

  test("DR82 snapshots show visible prose before tools and only completed changes", () => {
    const app = createApp();
    const calls = ["read_file", "write_file"].map((name, i) => ({
      id: "call-" + i, type: "function" as const, function: { name, arguments: "{}" },
    }));
    const failures = [
      "[Nexus refused: not executed] the turn stopped before this call. No action was taken.",
      "[Nexus refused: not executed] recovery refusal",
      "Not executed: batch interrupted",
      "No result was recorded for this call: missing",
      "Cancelled by operator before execution.",
    ];
    app.getAgent().setMessages([
      { role: "assistant", content: "<thought>hidden</thought>Visible prose", tool_calls: calls },
      ...failures.map(content => ({ role: "tool" as const, name: "write_file", content })),
      { role: "tool", name: "write_file", content: "saved" },
      { role: "assistant", content: "<think>hidden</think>" },
      { role: "assistant", content: "<thought>hidden" },
      { role: "assistant", content: [{ type: "reasoning", text: "hidden" }, { type: "text", text: "Finished" }] },
    ]);
    const dashboard = new TerminalDashboard(app);
    const plain = dashboard.renderSnapshot(110, 40);
    const state = dashboard["projectState"]();
    assert.doesNotMatch(plain + JSON.stringify(state), /hidden/);
    assert.deepEqual(state.activity.map(item => item.kind), [
      "finding", "tool", "tool", ...failures.map(() => "failure"), "change", "finding",
    ]);
    assert.equal(state.activity.at(-1)?.summary, "Finished");
    assert.equal(plain.split("Visible prose").length, 2);
    assert.ok(plain.indexOf("Visible prose") < plain.indexOf("Reading file"));
    assert.ok(plain.indexOf("Reading file") < plain.indexOf("Writing file"));
    assert.equal(plain.split("Writing file complete").length, 2);
    assert.equal(plain.split("write_file needs attention").length, failures.length + 1);
    app.getAgent().setMessages(Array.from({ length: 25 }, (_, i) => ({
      role: "assistant" as const, content: "entry-" + i,
    })));
    const recent = dashboard["projectState"]().activity;
    assert.equal(recent.length, 24);
    assert.equal(recent[0].summary, "entry-1");
    assert.doesNotMatch(dashboard.renderSnapshot(100, 40), /entry-0/);
  });

  test("DR82 objective clipping counts cells without splitting graphemes", () => {
    const app = createApp();
    const dashboard = new TerminalDashboard(app);
    for (const [input, expected] of [
      ["a".repeat(25) + "🙂more", "a".repeat(25) + "…"],
      ["a".repeat(25) + "e\u0301more", "a".repeat(25) + "e\u0301…"],
      ["a".repeat(24) + "雪more", "a".repeat(24) + "雪…"],
      ["a".repeat(24) + "👩‍💻more", "a".repeat(24) + "👩‍💻…"],
      ["a".repeat(27), "a".repeat(27)],
    ]) {
      app.getAgent().setMessages([{ role: "user", content: input }]);
      const plain = dashboard.renderSnapshot(41, 28).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
      assert.equal(plain.split("\n")[1], "OBJECTIVE  " + expected);
      assert.equal(Buffer.from(plain).toString(), plain);
    }
  });

  test("UI-006: Unified slash commands via ApplicationCore", async () => {
    const app = createApp();

    // 1. /plan add
    const addRes = await app.executeSlashCommand("plan", "add Setup environment");
    assert.strictEqual(addRes.success, true);
    assert.strictEqual(app.getActivePlan().length, 1);
    assert.strictEqual(app.getActivePlan()[0].name, "Setup environment");
    assert.strictEqual(app.getActivePlan()[0].status, "pending");

    // 2. /plan start
    const startRes = await app.executeSlashCommand("plan", "start 1");
    assert.strictEqual(startRes.success, true);
    assert.strictEqual(app.getActivePlan()[0].status, "in_progress");

    // 3. /plan done
    const doneRes = await app.executeSlashCommand("plan", "done 1");
    assert.strictEqual(doneRes.success, true);
    assert.strictEqual(app.getActivePlan()[0].status, "completed");

    // Checkpoint verified on disk
    const state = app.getTaskState();
    assert.strictEqual(state.activePlan[0].status, "completed");
    assert.strictEqual(state.milestones.length, 1);

    // 4. /status
    const statusRes = await app.executeSlashCommand("status");
    assert.strictEqual(statusRes.success, true);
    assert.strictEqual(statusRes.data.taskId, app.getTaskId());
    assert.strictEqual(statusRes.data.model, "test-model");

    // 5. /tokens
    const tokensRes = await app.executeSlashCommand("tokens");
    assert.strictEqual(tokensRes.success, true);
    assert.strictEqual(typeof tokensRes.data.total, "number");

    // 6. Unknown command fails gracefully
    const unknownRes = await app.executeSlashCommand("unknown_cmd");
    assert.strictEqual(unknownRes.success, false);
  });

  test("ACT-004 & AUTH-001: Operator direct shell command runs through ExecutionSpine with operator actor", async () => {
    const app = createApp();

    let capturedOperatorEvent: any;
    app.on("operator:command", (ev) => {
      capturedOperatorEvent = ev;
    });

    const receipt = await app.executeOperatorCommand("echo 'operator shell test'");

    assert.ok(receipt);
    assert.strictEqual(receipt.toolName, "run_command");
    assert.strictEqual(receipt.actor, "operator", "Actor identity must be 'operator'");
    assert.strictEqual(receipt.executionDomain, "operator_direct_shell");
    assert.strictEqual(receipt.success, true);
    assert.ok(receipt.output && receipt.output.includes("operator shell test"));

    assert.ok(capturedOperatorEvent);
    assert.strictEqual(capturedOperatorEvent.command, "echo 'operator shell test'");
    assert.strictEqual(capturedOperatorEvent.receipt.actor, "operator");
  });

  test("Negative Path: Read-only configuration denies operator mutating commands", async () => {
    const app = createApp({ readOnly: true });

    // Attempting a mutating command in read-only mode fails closed
    const receipt = await app.executeOperatorCommand("rm -rf src/index.ts");
    assert.strictEqual(receipt.success, false);
    assert.strictEqual(receipt.status, "DENIED");
    assert.match(receipt.error!, /Read-only mode/);

    // Verify file remains on disk
    assert.strictEqual(fs.existsSync(path.join(gitRepoDir, "src", "index.ts")), true);
  });

  test("UI-001 & State Recovery: Recover task into ApplicationCore and continue execution", async () => {
    const app1 = createApp();
    const taskId = app1.getTaskId();

    // Define initial plan and checkpoint
    app1.getAgent().setActivePlan([
      { name: "Step 1: Init", status: "completed" },
      { name: "Step 2: Work", status: "in_progress" },
    ]);
    app1.checkpointState("Step 1 done");

    // Reconstruct new ApplicationCore pointing to same workspace
    const app2 = createApp();
    assert.notStrictEqual(app2.getTaskId(), taskId);

    // Recover previous task state into app2
    const rec = await app2.recoverTask(taskId);
    assert.strictEqual(rec.success, true);
    assert.strictEqual(app2.getTaskId(), taskId, "Recovered task ID must become active task ID");
    assert.strictEqual(app2.getActivePlan().length, 2);
    assert.strictEqual(app2.getActivePlan()[0].status, "completed");
  });
});

test("dashboard builds and reuses the selected Cargo target and honors explicit overrides", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-viewer-test-"));
  const env = { ...process.env };
  const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  try {
    const target = path.join(dir, "target");
    const log = path.join(dir, "calls");
    const cargo = path.join(dir, "cargo");
    fs.writeFileSync(cargo, '#!/bin/sh\nprintf "cargo\\n" >> "$VIEWER_LOG"\nmkdir -p "$CARGO_TARGET_DIR/release"\nprintf \'#!/bin/sh\\nprintf "viewer\\\\n" >> "$VIEWER_LOG"\\n\' > "$CARGO_TARGET_DIR/release/nexus-tui"\nchmod +x "$CARGO_TARGET_DIR/release/nexus-tui"\n', { mode: 0o755 });
    Object.assign(process.env, { CARGO_TARGET_DIR: target, PATH: dir + path.delimiter + env.PATH, VIEWER_LOG: log });
    delete process.env.NEXUS_HOME;
    delete process.env.NEXUS_TUI_BIN;
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const dashboard = Object.create(TerminalDashboard.prototype) as TerminalDashboard;
    (dashboard as any).projectState = () => ({});
    await dashboard.launchInteractive();
    await dashboard.launchInteractive();
    assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), ["cargo", "viewer", "viewer"]);
    const override = path.join(dir, "override");
    fs.writeFileSync(override, '#!/bin/sh\nprintf "override\\n" >> "$VIEWER_LOG"\n', { mode: 0o755 });
    process.env.NEXUS_TUI_BIN = override;
    await dashboard.launchInteractive();
    assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").at(-1), "override");
    process.env.NEXUS_TUI_BIN = path.join(dir, "missing");
    await assert.rejects(dashboard.launchInteractive(), /missing/);
    delete process.env.NEXUS_TUI_BIN;
    process.env.NEXUS_HOME = path.join(dir, "missing-package");
    await assert.rejects(dashboard.launchInteractive(), /missing/);
    delete process.env.NEXUS_HOME;
    process.env.CARGO_TARGET_DIR = path.join(dir, "failed");
    fs.writeFileSync(cargo, "#!/bin/sh\nexit 23\n", { mode: 0o755 });
    await assert.rejects(dashboard.launchInteractive(), /23/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    if (stdinTTY) Object.defineProperty(process.stdin, "isTTY", stdinTTY); else delete (process.stdin as any).isTTY;
    if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY); else delete (process.stdout as any).isTTY;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
