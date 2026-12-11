import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { HarnessOrchestrator } from "../src/core/harness/orchestrator.js";
import { HarnessStore } from "../src/core/harness/store.js";
import { MockProbeAdapter, type ProbeInput } from "../src/core/harness/probe_adapter.js";
import { RealProbeAdapter } from "../src/core/harness/real_probe_adapter.js";
import { prepareSandboxedProbeCommand, PROBE_TEMP_ROOT, runProbeProcess } from "../src/core/harness/probe_process.js";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-assurance-"));
  const base = path.join(root, "base");
  fs.mkdirSync(base);
  fs.writeFileSync(path.join(base, "artifact.txt"), "ok\n");
  const suite = path.join(root, "suite.json");
  fs.writeFileSync(suite, JSON.stringify({
    schemaVersion: 1,
    id: "assurance-suite",
    cases: [{ id: "case-1", description: "fixture", prompt: "inspect fixture", expected: { artifactPath: "artifact.txt" } }],
  }));
  const store = new HarnessStore({ rootDir: path.join(root, "state") });
  return { root, base, suite, store };
}

function probe(input: ProbeInput) {
  const at = new Date().toISOString();
  return {
    schemaVersion: 1 as const,
    id: `hprobe-${input.candidateId}`,
    runId: input.runId,
    candidateId: input.candidateId,
    caseId: input.case.id,
    status: "SUCCEEDED" as const,
    startedAt: at,
    endedAt: at,
    metrics: { wallClockMs: 1, tokens: 0, toolErrors: 0, verifierPass: true, score: 1 },
    artifacts: {},
    observations: [],
  };
}

test("probe process keeps shell metacharacters in argv literal", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-process-argv-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, "must-not-exist");
  const argument = `$(touch ${marker}); echo injected`;
  const result = await runProbeProcess("node", ["-e", "process.stdout.write(process.argv[1])", argument], { cwd: root, timeoutMs: 2_000 });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, argument);
  assert.equal(fs.existsSync(marker), false);
});

test("real probe workspace ignores environment-controlled temporary directories", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-temp-root-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const candidate = path.join(root, "candidate");
  const controlledTemp = path.join(root, "controlled-temp");
  fs.mkdirSync(candidate);
  fs.mkdirSync(controlledTemp);

  const tempKeys = ["TMPDIR", "TMP", "TEMP"] as const;
  const original = Object.fromEntries(tempKeys.map((key) => [key, process.env[key]]));
  try {
    for (const key of tempKeys) process.env[key] = controlledTemp;
    const result = await new RealProbeAdapter({ allowUnsandboxed: true }).run({
      runId: "hir-env-temp-root",
      candidateId: "candidate",
      candidatePath: candidate,
      case: { id: "env-temp-root", description: "temp root", prompt: "unused", expected: { verifierCommand: "test -d ." } },
      timeoutMs: 2_000,
    });
    const workspace = result.observations.find((entry) => entry.startsWith("isolated_workspace="))?.slice("isolated_workspace=".length);
    assert.equal(result.status, "SUCCEEDED", result.observations.join("; "));
    assert.ok(workspace, "real probe reports its isolated workspace");
    assert.ok(path.resolve(workspace).startsWith(`${path.resolve(PROBE_TEMP_ROOT)}${path.sep}`));
    assert.equal(path.resolve(workspace).startsWith(`${path.resolve(controlledTemp)}${path.sep}`), false);
  } finally {
    for (const key of tempKeys) {
      const value = original[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("probe process sends explicitly approved verifier scripts over stdin", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-process-script-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = "printf '%s' 'literal; $HOME'";
  const result = await runProbeProcess("bash", ["-s"], {
    cwd: root,
    timeoutMs: 2_000,
    stdinScript: script,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "literal; $HOME");
});

test("sandboxed verifier scripts stay out of process argv", () => {
  const script = "printf '%s' 'literal; $HOME'";
  const bwrap = prepareSandboxedProbeCommand("bwrap", [
    "/usr/bin/bwrap", "--bind", "/tmp/work", "/tmp/work", "bash", "-c", script,
  ]);
  assert.deepEqual(bwrap.args.slice(-2), ["bash", "-s"]);
  assert.equal(bwrap.args.includes(script), false);
  assert.equal(bwrap.stdinScript, script);

  const docker = prepareSandboxedProbeCommand("docker", [
    "/usr/bin/docker", "run", "--rm", "image@sha256:digest", "sh", "-c", script,
  ]);
  assert.deepEqual(docker.args.slice(-2), ["sh", "-s"]);
  assert.deepEqual(docker.args.slice(0, 2), ["run", "--interactive"]);
  assert.equal(docker.args.includes(script), false);
  assert.equal(docker.stdinScript, script);

  const seatbelt = prepareSandboxedProbeCommand("seatbelt", [
    "/usr/bin/sandbox-exec", "-p", "(version 1)\n(deny default)", "/bin/sh", "-c", script,
  ]);
  assert.deepEqual(seatbelt.args.slice(-2), ["/bin/sh", "-s"]);
  assert.equal(seatbelt.args.includes(script), false);
  assert.equal(seatbelt.stdinScript, script);
});

test("probe process does not resolve an allowlisted executable through caller PATH", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-process-path-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const systemBwrap = ["/usr/bin/bwrap", "/bin/bwrap"].find((candidate) => fs.existsSync(candidate));
  if (process.platform === "win32" || !systemBwrap) {
    t.skip("trusted system Bubblewrap is unavailable on this platform");
    return;
  }

  const fakeBin = path.join(root, "bin");
  const marker = path.join(root, "path-shadowed");
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, "bwrap"), `#!/bin/sh\nprintf hijacked > ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });

  const result = await runProbeProcess("bwrap", ["--version"], {
    cwd: root,
    timeoutMs: 2_000,
    env: { PATH: fakeBin },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(marker), false, "caller PATH cannot replace the trusted Bubblewrap executable");
});

test("probe process ignores caller PATH when resolving verifier commands", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-process-command-path-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fakeBin = path.join(root, "bin");
  const marker = path.join(root, "path-command-ran");
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(
    path.join(fakeBin, "hir-probe-path-sentinel"),
    `#!/bin/sh\nprintf executed > ${JSON.stringify(marker)}\n`,
    { mode: 0o755 },
  );

  const result = await runProbeProcess("bash", ["-c", "hir-probe-path-sentinel; status=$?; printf '%s' \"$HOME|$TMPDIR|$TMP|$TEMP\"; exit \"$status\""], {
    cwd: root,
    timeoutMs: 2_000,
    env: { PATH: fakeBin, HOME: root, TMPDIR: root, TMP: root, TEMP: root },
  });

  assert.notEqual(result.status, 0, "verifier commands cannot resolve through a caller-supplied PATH");
  assert.equal(fs.existsSync(marker), false, "caller PATH cannot execute a replacement verifier command");
  const [home, tmpdir, tmp, temp] = result.stdout.split("|");
  assert.ok(home && path.basename(home).startsWith("nexus-probe-env-"), "probe gets a private temporary home");
  assert.equal(path.dirname(home), process.platform === "win32" ? "C:\\Windows\\Temp" : "/tmp");
  assert.deepEqual([tmpdir, tmp, temp], [home, home, home], "caller temporary paths are not inherited");
  assert.equal(fs.existsSync(home), false, "the private temporary home is removed when the child exits");
});

test("mock verifier never runs task-suite shell with host environment or writable host filesystem", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-mock-boundary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const candidate = path.join(root, "candidate");
  fs.mkdirSync(candidate);
  const marker = path.join(root, "host-write.txt");
  const original = process.env.HIR_TEST_SECRET;
  process.env.HIR_TEST_SECRET = "HIR_HOST_SECRET_SENTINEL";
  try {
    const result = await new MockProbeAdapter().run({
      runId: "hir-mock-boundary",
      candidateId: "candidate",
      candidatePath: candidate,
      case: {
        id: "untrusted-shell",
        description: "attempt host access",
        prompt: "not used by the mock adapter",
        expected: { verifierCommand: `printf '%s' "$HIR_TEST_SECRET" > '${marker}'` },
      },
      timeoutMs: 2_000,
    });
    assert.notEqual(result.status, "SUCCEEDED");
    assert.equal(fs.existsSync(marker), false, "the verifier could not write outside its temporary probe workspace");
    assert.ok(result.observations.some((entry) => entry.startsWith("os_sandbox=") || entry.startsWith("os_sandbox_unavailable:")));
  } finally {
    if (original === undefined) delete process.env.HIR_TEST_SECRET;
    else process.env.HIR_TEST_SECRET = original;
  }
});

test("operator cancellation stops an in-flight probe and cannot be overwritten by its stale run snapshot", async (t) => {
  const { root, base, suite, store } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = new HarnessOrchestrator(store);
  const run = await owner.init({ taskSuitePath: suite, basePath: base, store });
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pendingProbe = new Promise<void>((resolve) => { finish = resolve; });
  const adapter = {
    async run(input: ProbeInput) {
      entered();
      await pendingProbe;
      return probe(input);
    },
  };

  const running = owner.run(run.id, { store, adapter });
  await started;
  const cancelled = new HarnessOrchestrator(store).cancel(run.id);
  assert.equal(cancelled.status, "CANCELLED");
  finish();

  const result = await running;
  assert.equal(result.status, "CANCELLED");
  assert.equal(store.loadRun(run.id).status, "CANCELLED");
  assert.equal(store.loadReport(run.id), undefined);
});

test("probe cancellation terminates its child before a delayed side effect", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-process-cancel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const started = path.join(root, "started");
  const late = path.join(root, "late");
  const controller = new AbortController();
  const scriptPath = path.join(root, "cancel-child.cjs");
  fs.writeFileSync(scriptPath, "const fs = require('node:fs'); fs.writeFileSync(process.argv[3], 'started'); setTimeout(() => fs.writeFileSync(process.argv[4], 'late'), 600); setInterval(() => {}, 1000);\n", { mode: 0o600, flag: "wx" });
  const running = runProbeProcess("node", [scriptPath, "--", started, late], { cwd: root, timeoutMs: 5_000, signal: controller.signal });
  const deadline = Date.now() + 2_000;
  while (!fs.existsSync(started) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(started), "the probe process started before cancellation");
  controller.abort();
  const result = await running;
  assert.equal(result.cancelled, true);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(fs.existsSync(late), false, "the cancelled process did not continue to its later side effect");
});

test("probe cancellation terminates descendants launched by the direct executable", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-process-descendant-cancel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const started = path.join(root, "started");
  const late = path.join(root, "late");
  const controller = new AbortController();
  const scriptPath = path.join(root, "cancel-descendant.cjs");
  fs.writeFileSync(scriptPath, [
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    "fs.writeFileSync(process.argv[2], 'started');",
    "spawn(process.execPath, ['-e', \"setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'late'), 600)\", process.argv[3]], { stdio: 'ignore' });",
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n"), { mode: 0o600, flag: "wx" });
  const running = runProbeProcess("node", [scriptPath, started, late], { cwd: root, timeoutMs: 5_000, signal: controller.signal });
  const deadline = Date.now() + 2_000;
  while (!fs.existsSync(started) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(started), "the probe process started before cancellation");
  controller.abort();
  const result = await running;
  assert.equal(result.cancelled, true, JSON.stringify(result));
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(fs.existsSync(late), false, "cancelling the probe also terminates its subprocess tree");
});

for (const childStdio of ["ignore", "inherit"] as const) test(`probe completion terminates descendants with ${childStdio} stdio after leader exit`, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-process-normal-exit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const started = path.join(root, "started");
  const late = path.join(root, "late");
  const scriptPath = path.join(root, "leave-child.cjs");
  fs.writeFileSync(scriptPath, [
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    `spawn(process.execPath, ['-e', "const fs=require('node:fs');fs.writeFileSync(process.argv[1], 'started');setTimeout(()=>fs.writeFileSync(process.argv[2], 'late'), 700)", process.argv[2], process.argv[3]], { stdio: '${childStdio}' });`,
    "const deadline = Date.now() + 3500;",
    "const poll = setInterval(() => { if (fs.existsSync(process.argv[2])) { clearInterval(poll); process.stdout.write('ready\\n', () => process.exit(0)); } else if (Date.now() > deadline) process.exit(2); }, 10);",
    "",
  ].join("\n"), { mode: 0o600, flag: "wx" });
  const result = await runProbeProcess("node", [scriptPath, started, late], { cwd: root, timeoutMs: 5_000 });
  assert.equal(result.status, 0, JSON.stringify(result));
  assert.match(result.stdout, /ready/);
  assert.equal(result.outputTruncated, undefined, "normally drained output is complete");
  assert.equal(fs.existsSync(started), true, "the background child started before the probe leader exited");
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(fs.existsSync(late), false, "a normally completed probe does not leave a background child running");
});

test("probe marks output as truncated when it must close an inherited pipe", { skip: process.platform === "win32", timeout: 10_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-output-drain-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const childPid = path.join(root, "pipe-holder.pid");
  const leader = [
    'const { spawn } = require("node:child_process");',
    'const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { detached: true, stdio: ["ignore", "inherit", "ignore"] });',
    'require("node:fs").writeFileSync(process.argv[1], String(holder.pid));',
    'holder.unref();',
    'process.stdout.write("ready");',
  ].join("\n");
  try {
    const result = await runProbeProcess("node", ["-e", leader, childPid], { cwd: root, timeoutMs: 5_000 });
    assert.equal(result.status, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.stdout, "ready");
    assert.equal(result.outputTruncated, true, "a forced close cannot certify complete output");
  } finally {
    if (fs.existsSync(childPid)) {
      const pid = Number(fs.readFileSync(childPid, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    }
  }
});

test("probe adapters reject directory symlink cycles while copying candidate trees", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-symlink-cycle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const candidate = path.join(root, "candidate");
  fs.mkdirSync(candidate);
  fs.symlinkSync(".", path.join(candidate, "loop"), "dir");
  const input: ProbeInput = {
    runId: "hir-symlink-cycle",
    candidateId: "candidate",
    candidatePath: candidate,
    case: { id: "cycle", description: "cycle", prompt: "unused", expected: { artifactPath: "missing" } },
    timeoutMs: 1_000,
  };

  for (const adapter of [new MockProbeAdapter(), new RealProbeAdapter()]) {
    const result = await adapter.run(input);
    assert.equal(result.status, "FAILED");
    assert.ok(result.observations.some((entry) => entry.includes("directory symlink cycle")));
  }
});
