import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { newOperation } from "../src/core/operation.js";
import { OperationRunner } from "../src/core/operation_runner.js";
import type { RecoveryClock } from "../src/core/provider_recovery.js";
import { ResourceAdmissionConflictError, SharedResourceAdmission } from "../src/core/shared_resource_admission.js";
import type { ResourceDescriptor } from "../src/core/resources.js";

function fixture(): { root: string; dir: string; cleanup(): void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-resource-admission-"));
  const dir = path.join(root, "admission");
  return { root, dir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function resource(overrides: Partial<ResourceDescriptor> = {}): ResourceDescriptor {
  return {
    id: "shared-model",
    provider: "example-provider",
    endpoint: "https://inference.example.invalid/v1",
    model: "model-a",
    capabilities: ["chat"],
    maxConcurrentUnits: 1,
    ...overrides,
  };
}

function clock(): RecoveryClock {
  let now = Date.now();
  return { now: () => now, random: () => 0.5, sleep: async (ms) => { now += ms; } };
}

function controllableClock(): { clock: RecoveryClock; advance(ms: number): void } {
  let now = Date.now();
  return {
    clock: { now: () => now, random: () => 0.5, sleep: async (ms) => { now += ms; } },
    advance: (ms) => { now += ms; },
  };
}

test("shared slots compose across independent operation admission instances", () => {
  const f = fixture();
  try {
    const firstRunner = new SharedResourceAdmission(f.dir);
    const secondRunner = new SharedResourceAdmission(f.dir);
    const first = firstRunner.acquire(resource());
    assert.ok(first);
    assert.equal(secondRunner.acquire(resource()), null, "the second operation must not pass the same one-slot resource");
    first.release();
    const afterRelease = secondRunner.acquire(resource());
    assert.ok(afterRelease, "completion releases the slot to another operation");
    afterRelease.release();
  } finally {
    f.cleanup();
  }
});

test("configured capacity is shared and conflicting active declarations fail closed", () => {
  const f = fixture();
  try {
    const admission = new SharedResourceAdmission(f.dir, { operatorMaxUnits: 2 });
    const twoSlots = resource({ maxConcurrentUnits: 2 });
    const first = admission.acquire(twoSlots);
    const second = admission.acquire(twoSlots);
    assert.ok(first);
    assert.ok(second);
    assert.equal(admission.acquire(twoSlots), null);
    assert.throws(
      () => admission.acquire(resource({ maxConcurrentUnits: 1 })),
      (error: unknown) => error instanceof ResourceAdmissionConflictError,
    );
    first.release();
    second.release();
    const changed = admission.acquire(resource({ maxConcurrentUnits: 1 }));
    assert.ok(changed, "a new capacity declaration is accepted once the resource is idle");
    changed.release();
  } finally {
    f.cleanup();
  }
});

test("weighted CPU and memory reservations compose across operation admission instances", () => {
  const f = fixture();
  const capacity = { cpuMilli: 4_000, memoryBytes: 8 * 1024 * 1024 * 1024 };
  try {
    const firstAdmission = new SharedResourceAdmission(f.dir);
    const secondAdmission = new SharedResourceAdmission(f.dir);
    const first = firstAdmission.acquireExecutionResources(
      { cpuMilli: 2_500, memoryBytes: 2 * 1024 * 1024 * 1024 }, capacity,
    );
    assert.ok(first);
    const second = secondAdmission.acquireExecutionResources(
      { cpuMilli: 1_500, memoryBytes: 6 * 1024 * 1024 * 1024 }, capacity,
    );
    assert.ok(second, "both dimensions admit exactly at their configured aggregate capacity");
    assert.equal(secondAdmission.acquireExecutionResources({ cpuMilli: 1, memoryBytes: 1 }, capacity), null);
    first.release();
    const afterCpuRelease = secondAdmission.acquireExecutionResources({ cpuMilli: 2_500, memoryBytes: 1 }, capacity);
    assert.ok(afterCpuRelease);
    second.release();
    afterCpuRelease.release();
  } finally {
    f.cleanup();
  }
});

test("weighted admission rejects impossible requests and conflicting active capacity declarations", () => {
  const f = fixture();
  try {
    const admission = new SharedResourceAdmission(f.dir);
    const capacity = { cpuMilli: 2_000, memoryBytes: 4_000 };
    assert.throws(
      () => admission.acquireExecutionResources({ cpuMilli: 2_001, memoryBytes: 1 }, capacity),
      (error: unknown) => error instanceof ResourceAdmissionConflictError,
    );
    const active = admission.acquireExecutionResources({ cpuMilli: 1_000, memoryBytes: 2_000 }, capacity);
    assert.ok(active);
    assert.throws(
      () => admission.acquireExecutionResources({ cpuMilli: 500, memoryBytes: 1_000 }, { cpuMilli: 3_000, memoryBytes: 6_000 }),
      (error: unknown) => error instanceof ResourceAdmissionConflictError,
    );
    active.release();
    const changedCapacity = admission.acquireExecutionResources(
      { cpuMilli: 500, memoryBytes: 1_000 },
      { cpuMilli: 3_000, memoryBytes: 6_000 },
    );
    assert.ok(changedCapacity, "an operator may change the capacity after every lease has ended");
    changedCapacity.release();
  } finally {
    f.cleanup();
  }
});

test("workspace resource declarations cannot raise the operator-owned shared capacity", () => {
  const f = fixture();
  try {
    const admission = new SharedResourceAdmission(f.dir);
    const first = admission.acquire(resource({ maxConcurrentUnits: 64 }));
    assert.ok(first);
    assert.equal(
      admission.acquire(resource({ maxConcurrentUnits: 64 })),
      null,
      "operation specs may request local concurrency but cannot raise the default cross-operation ceiling",
    );
    first.release();

    const operatorAllowsTwo = new SharedResourceAdmission(f.dir, { operatorMaxUnits: 2 });
    const lowerDeclaredCapacity = operatorAllowsTwo.acquire(resource({ maxConcurrentUnits: 1 }));
    assert.ok(lowerDeclaredCapacity);
    lowerDeclaredCapacity.release();
  } finally {
    f.cleanup();
  }
});

test("persistent resource identity files have a race-safe hard bound", () => {
  const f = fixture();
  try {
    const admission = new SharedResourceAdmission(f.dir, { maxResourceIdentities: 1 });
    const first = admission.acquire(resource());
    assert.ok(first);
    first.release();

    assert.throws(
      () => admission.acquire(resource({ endpoint: "https://another-inference.example.invalid/v1" })),
      (error: unknown) => error instanceof ResourceAdmissionConflictError && /identity limit \(1\) reached/.test(error.message),
    );
    const existingIdentityStillWorks = admission.acquire(resource());
    assert.ok(existingIdentityStillWorks);
    existingIdentityStillWorks.release();
    assert.equal(fs.readdirSync(f.dir).filter((name) => /^[0-9a-f]{64}\.guard$/.test(name)).length, 1);
  } finally {
    f.cleanup();
  }
});

test("canonical identities hide endpoint credentials and query values", () => {
  const f = fixture();
  try {
    const admission = new SharedResourceAdmission(f.dir);
    const first = admission.acquire(resource({ endpoint: "https://alice:secret@inference.example.invalid/v1?token=top-secret" }));
    assert.ok(first);
    assert.equal(admission.acquire(resource({ endpoint: "https://inference.example.invalid/v1?token=other-secret" })), null);
    const entries = fs.readdirSync(f.dir);
    assert.equal(entries.some((entry) => /alice|secret|token|top-secret|other-secret/.test(entry)), false);
    for (const entry of entries.filter((name) => name.endsWith(".json"))) {
      const contents = fs.readFileSync(path.join(f.dir, entry), "utf8");
      assert.doesNotMatch(contents, /alice|secret|token|top-secret|other-secret/);
    }
    first.release();
  } finally {
    f.cleanup();
  }
});

test("a declared serving pool shares admission across its models", () => {
  const f = fixture();
  try {
    const admission = new SharedResourceAdmission(f.dir);
    const first = admission.acquire(resource({ model: "model-a", pool: "shared-pool" }));
    assert.ok(first);
    assert.equal(admission.acquire(resource({ model: "model-b", pool: "shared-pool" })), null);
    first.release();
  } finally {
    f.cleanup();
  }
});

test("unreadable admission metadata fails closed", () => {
  const f = fixture();
  try {
    const admission = new SharedResourceAdmission(f.dir);
    const first = admission.acquire(resource());
    assert.ok(first);
    first.release();
    const metadata = fs.readdirSync(f.dir).find((name) => name.endsWith(".json"));
    assert.ok(metadata);
    fs.writeFileSync(path.join(f.dir, metadata), "not-json", { mode: 0o600 });
    assert.throws(() => admission.acquire(resource()), (error: unknown) => error instanceof ResourceAdmissionConflictError);
  } finally {
    f.cleanup();
  }
});

test("simultaneous processes cannot both reserve a shared one-slot resource", async () => {
  const f = fixture();
  const children: ReturnType<typeof spawn>[] = [];
  try {
    const readyFiles = [path.join(f.root, "ready-1"), path.join(f.root, "ready-2")];
    const goFile = path.join(f.root, "go");
    const source = `
      import * as fs from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      import { SharedResourceAdmission } from "./src/core/shared_resource_admission.ts";
      const ready = process.env.READY_FILE;
      fs.writeFileSync(ready, "ready");
      const until = Date.now() + 5000;
      while (!fs.existsSync(process.env.GO_FILE) && Date.now() < until) await delay(10);
      if (!fs.existsSync(process.env.GO_FILE)) throw new Error("start barrier timed out");
      const admission = new SharedResourceAdmission(process.env.ADMISSION_DIR);
      const lease = admission.acquire({ id: "shared", provider: "p", endpoint: "https://inference.example.invalid/v1", model: "m", capabilities: ["chat"], maxConcurrentUnits: 1 });
      console.log(lease ? "acquired" : "busy");
      if (lease) { await delay(500); lease.release(); }
    `;
    children.push(...readyFiles.map((ready) => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { ...process.env, ADMISSION_DIR: f.dir, READY_FILE: ready, GO_FILE: goFile },
      stdio: ["ignore", "pipe", "pipe"],
    })));
    const outputs = children.map((child) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stdout, stderr }));
    }));
    const deadline = Date.now() + 5000;
    while (readyFiles.some((file) => !fs.existsSync(file)) && Date.now() < deadline) await delay(10);
    assert.ok(readyFiles.every((file) => fs.existsSync(file)), "both child processes reach the barrier");
    fs.writeFileSync(goFile, "go");
    const results = await Promise.all(outputs);
    assert.deepEqual(results.map((result) => result.code), [0, 0], results.map((result) => result.stderr).join("\n"));
    assert.deepEqual(results.map((result) => result.stdout.trim()).sort(), ["acquired", "busy"]);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    f.cleanup();
  }
});

test("simultaneous processes cannot overbook weighted CPU or memory", async () => {
  const f = fixture();
  const children: ReturnType<typeof spawn>[] = [];
  try {
    const readyFiles = [path.join(f.root, "weighted-ready-1"), path.join(f.root, "weighted-ready-2")];
    const goFile = path.join(f.root, "weighted-go");
    const source = `
      import * as fs from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      import { SharedResourceAdmission } from "./src/core/shared_resource_admission.ts";
      fs.writeFileSync(process.env.READY_FILE, "ready");
      const until = Date.now() + 5000;
      while (!fs.existsSync(process.env.GO_FILE) && Date.now() < until) await delay(10);
      if (!fs.existsSync(process.env.GO_FILE)) throw new Error("start barrier timed out");
      const admission = new SharedResourceAdmission(process.env.ADMISSION_DIR);
      const lease = admission.acquireExecutionResources({ cpuMilli: 3000, memoryBytes: 3000 }, { cpuMilli: 4000, memoryBytes: 4000 });
      console.log(lease ? "acquired" : "busy");
      if (lease) { await delay(500); lease.release(); }
    `;
    children.push(...readyFiles.map((ready) => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { ...process.env, ADMISSION_DIR: f.dir, READY_FILE: ready, GO_FILE: goFile },
      stdio: ["ignore", "pipe", "pipe"],
    })));
    const outputs = children.map((child) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stdout, stderr }));
    }));
    const deadline = Date.now() + 5000;
    while (readyFiles.some((file) => !fs.existsSync(file)) && Date.now() < deadline) await delay(10);
    assert.ok(readyFiles.every((file) => fs.existsSync(file)), "both child processes reach the weighted-admission barrier");
    fs.writeFileSync(goFile, "go");
    const results = await Promise.all(outputs);
    assert.deepEqual(results.map((result) => result.code), [0, 0], results.map((result) => result.stderr).join("\n"));
    assert.deepEqual(results.map((result) => result.stdout.trim()).sort(), ["acquired", "busy"]);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    f.cleanup();
  }
});

test("simultaneous processes cannot exceed the named shared operation capacity", async () => {
  const f = fixture();
  const children: ReturnType<typeof spawn>[] = [];
  try {
    const readyFiles = [path.join(f.root, "operation-ready-1"), path.join(f.root, "operation-ready-2")];
    const goFile = path.join(f.root, "operation-go");
    const source = `
      import * as fs from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      import { SharedResourceAdmission } from "./src/core/shared_resource_admission.ts";
      fs.writeFileSync(process.env.READY_FILE, "ready");
      const until = Date.now() + 5000;
      while (!fs.existsSync(process.env.GO_FILE) && Date.now() < until) await delay(10);
      if (!fs.existsSync(process.env.GO_FILE)) throw new Error("start barrier timed out");
      const admission = new SharedResourceAdmission(process.env.ADMISSION_DIR);
      const lease = admission.acquireNamed("durable-operation-unit", 1, "operation work unit");
      if (!lease) { console.log("busy"); process.exit(0); }
      console.log("acquired");
      await delay(500);
      lease.release();
    `;
    children.push(...readyFiles.map((ready) => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { ...process.env, ADMISSION_DIR: f.dir, READY_FILE: ready, GO_FILE: goFile },
      stdio: ["ignore", "pipe", "pipe"],
    })));
    const outputs = children.map((child) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stdout, stderr }));
    }));
    const deadline = Date.now() + 5000;
    while (readyFiles.some((file) => !fs.existsSync(file)) && Date.now() < deadline) await delay(10);
    assert.ok(readyFiles.every((file) => fs.existsSync(file)), "both child processes reach the start barrier");
    fs.writeFileSync(goFile, "go");
    const results = await Promise.all(outputs);
    assert.deepEqual(results.map((result) => result.code), [0, 0], results.map((result) => result.stderr).join("\n"));
    assert.deepEqual(results.map((result) => result.stdout.trim()).sort(), ["acquired", "busy"]);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    f.cleanup();
  }
});

test("simultaneous new identities cannot race past the persistent identity bound", async () => {
  const f = fixture();
  const children: ReturnType<typeof spawn>[] = [];
  try {
    const readyFiles = [path.join(f.root, "catalog-ready-1"), path.join(f.root, "catalog-ready-2")];
    const goFile = path.join(f.root, "catalog-go");
    const source = `
      import * as fs from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      import { SharedResourceAdmission } from "./src/core/shared_resource_admission.ts";
      const id = process.env.RESOURCE_ID;
      fs.writeFileSync(process.env.READY_FILE, "ready");
      const until = Date.now() + 5000;
      while (!fs.existsSync(process.env.GO_FILE) && Date.now() < until) await delay(10);
      if (!fs.existsSync(process.env.GO_FILE)) throw new Error("start barrier timed out");
      const admission = new SharedResourceAdmission(process.env.ADMISSION_DIR, { maxResourceIdentities: 1 });
      try {
        const lease = admission.acquire({ id, provider: "p", endpoint: "https://" + id + ".example.invalid/v1", model: "m", capabilities: ["chat"] });
        if (!lease) throw new Error("catalog guard unexpectedly busy");
        console.log("acquired:" + id);
        lease.release();
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("identity limit (1) reached")) throw error;
        console.log("rejected:" + id);
      }
    `;
    children.push(...readyFiles.map((ready, index) => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { ...process.env, ADMISSION_DIR: f.dir, READY_FILE: ready, GO_FILE: goFile, RESOURCE_ID: `identity-${index}` },
      stdio: ["ignore", "pipe", "pipe"],
    })));
    const outputs = children.map((child) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stdout, stderr }));
    }));
    const deadline = Date.now() + 5000;
    while (readyFiles.some((file) => !fs.existsSync(file)) && Date.now() < deadline) await delay(10);
    assert.ok(readyFiles.every((file) => fs.existsSync(file)), "both child processes reach the barrier");
    fs.writeFileSync(goFile, "go");
    const results = await Promise.all(outputs);
    assert.deepEqual(results.map((result) => result.code), [0, 0], results.map((result) => result.stderr).join("\n"));
    assert.deepEqual(results.map((result) => result.stdout.trim().startsWith("acquired:")).sort(), [false, true]);
    assert.equal(fs.readdirSync(f.dir).filter((name) => /^[0-9a-f]{64}\.guard$/.test(name)).length, 1);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    f.cleanup();
  }
});

test("a process crash releases its kernel-owned resource slot", async () => {
  const f = fixture();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const readyFile = path.join(f.root, "ready");
    const goFile = path.join(f.root, "go");
    const source = `
      import * as fs from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      import { SharedResourceAdmission } from "./src/core/shared_resource_admission.ts";
      fs.writeFileSync(process.env.READY_FILE, "ready");
      while (!fs.existsSync(process.env.GO_FILE)) await delay(10);
      const admission = new SharedResourceAdmission(process.env.ADMISSION_DIR);
      const lease = admission.acquire({ id: "shared", provider: "p", endpoint: "https://inference.example.invalid/v1", model: "m", capabilities: ["chat"], maxConcurrentUnits: 1 });
      if (!lease) throw new Error("slot unexpectedly busy");
      console.log("acquired");
      await delay(60000);
    `;
    child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { ...process.env, ADMISSION_DIR: f.dir, READY_FILE: readyFile, GO_FILE: goFile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(readyFile) && Date.now() < deadline) await delay(10);
    assert.ok(fs.existsSync(readyFile), "child reaches the start barrier");
    fs.writeFileSync(goFile, "go");
    while (!stdout.includes("acquired") && Date.now() < deadline) await delay(10);
    assert.match(stdout, /acquired/, stderr);
    child.kill("SIGKILL");
    assert.deepEqual(await closed, { code: null, signal: "SIGKILL" });
    const reclaimed = new SharedResourceAdmission(f.dir).acquire(resource());
    assert.ok(reclaimed, "the kernel releases a dead process's flock slot");
    reclaimed.release();
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    f.cleanup();
  }
});

test("a process crash releases and reconciles its weighted execution-resource lease", async () => {
  const f = fixture();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const readyFile = path.join(f.root, "weighted-crash-ready");
    const goFile = path.join(f.root, "weighted-crash-go");
    const source = `
      import * as fs from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      import { SharedResourceAdmission } from "./src/core/shared_resource_admission.ts";
      fs.writeFileSync(process.env.READY_FILE, "ready");
      while (!fs.existsSync(process.env.GO_FILE)) await delay(10);
      const admission = new SharedResourceAdmission(process.env.ADMISSION_DIR);
      const lease = admission.acquireExecutionResources({ cpuMilli: 3000, memoryBytes: 3000 }, { cpuMilli: 4000, memoryBytes: 4000 });
      if (!lease) throw new Error("weighted lease unexpectedly busy");
      console.log("acquired");
      await delay(60000);
    `;
    child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { ...process.env, ADMISSION_DIR: f.dir, READY_FILE: readyFile, GO_FILE: goFile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child!.once("error", reject);
      child!.once("close", (code, signal) => resolve({ code, signal }));
    });
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(readyFile) && Date.now() < deadline) await delay(10);
    assert.ok(fs.existsSync(readyFile), "child reaches the start barrier");
    fs.writeFileSync(goFile, "go");
    while (!stdout.includes("acquired") && Date.now() < deadline) await delay(10);
    assert.match(stdout, /acquired/, stderr);
    child.kill("SIGKILL");
    assert.deepEqual(await closed, { code: null, signal: "SIGKILL" });
    const capacity = { cpuMilli: 4_000, memoryBytes: 4_000 };
    const reclaimed = new SharedResourceAdmission(f.dir).acquireExecutionResources({ cpuMilli: 4_000, memoryBytes: 4_000 }, capacity);
    assert.ok(reclaimed, "the next admission removes the dead process's stale weighted record and lease");
    reclaimed.release();
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    f.cleanup();
  }
});

test("separate operation runners share one resource slot and leave the waiting unit unstarted", async () => {
  const f = fixture();
  const priorLimit = process.env.NEXUS_MAX_SHARED_OPERATION_UNITS;
  process.env.NEXUS_MAX_SHARED_OPERATION_UNITS = "2";
  try {
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    let finishFirst!: () => void;
    const gate = new Promise<void>((resolve) => { finishFirst = resolve; });
    const shared = resource();
    const sharedAdmission = () => new SharedResourceAdmission(f.dir);
    const firstState = newOperation("op-resource-a", "first", [{ id: "unit-a", prompt: "run" }], [shared], Date.now());
    const secondState = newOperation("op-resource-b", "second", [{ id: "unit-b", prompt: "run" }], [shared], Date.now());
    const firstRunner = new OperationRunner(firstState, {
      clock: clock(),
      resourceAdmission: sharedAdmission(),
      persist: () => undefined,
      executor: { run: async () => { firstStarted(); await gate; return { kind: "completed", summary: "first done", outcome: "NOT_REQUIRED" }; } },
    });
    let secondStarts = 0;
    const secondRunner = new OperationRunner(secondState, {
      clock: clock(),
      maxInProcessWaitMs: 0,
      resourceAdmission: sharedAdmission(),
      persist: () => undefined,
      executor: { run: async () => { secondStarts++; return { kind: "completed", summary: "second done", outcome: "NOT_REQUIRED" }; } },
    });

    const firstRun = firstRunner.run();
    await started;
    const waiting = await secondRunner.run();
    assert.equal(waiting.status, "WAITING");
    assert.equal(secondStarts, 0, "no side effect starts while the shared slot is held");
    assert.equal(secondState.units[0].status, "RUNNABLE");
    const releasedOperationSlot = sharedAdmission().acquireNamed("durable-operation-unit", 2, "operation work unit");
    assert.ok(releasedOperationSlot, "a provider-slot miss releases the already acquired aggregate slot");
    releasedOperationSlot.release();

    finishFirst();
    assert.equal((await firstRun).status, "COMPLETE");
    assert.equal((await secondRunner.run()).status, "COMPLETE");
    assert.equal(secondStarts, 1, "the next operation runs after the first releases its slot");
  } finally {
    if (priorLimit === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_UNITS;
    else process.env.NEXUS_MAX_SHARED_OPERATION_UNITS = priorLimit;
    f.cleanup();
  }
});

test("operation runners share declared CPU and memory reservations before unit dispatch", async () => {
  const f = fixture();
  const priorCpu = process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI;
  const priorMemory = process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES;
  process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI = "4000";
  process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES = "4000";
  try {
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    let finishFirst!: () => void;
    const gate = new Promise<void>((resolve) => { finishFirst = resolve; });
    const firstResource = resource({ id: "cpu-a", model: "model-a" });
    const secondResource = resource({ id: "cpu-b", model: "model-b" });
    const firstState = newOperation(
      "op-cpu-a", "first", [{ id: "unit-a", prompt: "run", executionResources: { cpuMilli: 3_000, memoryBytes: 2_000 } }],
      [firstResource], Date.now(), { maxConcurrentUnits: 1 },
    );
    const secondState = newOperation(
      "op-cpu-b", "second", [{ id: "unit-b", prompt: "run", executionResources: { cpuMilli: 2_000, memoryBytes: 3_000 } }],
      [secondResource], Date.now(), { maxConcurrentUnits: 1 },
    );
    const firstRunner = new OperationRunner(firstState, {
      clock: clock(), resourceAdmission: new SharedResourceAdmission(f.dir), persist: () => undefined,
      executor: { run: async () => { firstStarted(); await gate; return { kind: "completed", summary: "first done", outcome: "NOT_REQUIRED" }; } },
    });
    let secondStarts = 0;
    const secondRunner = new OperationRunner(secondState, {
      clock: clock(), maxInProcessWaitMs: 0, resourceAdmission: new SharedResourceAdmission(f.dir), persist: () => undefined,
      executor: { run: async () => { secondStarts++; return { kind: "completed", summary: "second done", outcome: "NOT_REQUIRED" }; } },
    });
    const firstRun = firstRunner.run();
    await started;
    const waiting = await secondRunner.run();
    assert.equal(waiting.status, "WAITING");
    assert.equal(secondStarts, 0, "aggregate CPU pressure prevents any tool or model side effect");
    assert.equal(secondState.units[0].status, "RUNNABLE");
    finishFirst();
    assert.equal((await firstRun).status, "COMPLETE");
    assert.equal((await secondRunner.run()).status, "COMPLETE");
    assert.equal(secondStarts, 1, "the waiting unit starts after weighted capacity is released");
  } finally {
    if (priorCpu === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI;
    else process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI = priorCpu;
    if (priorMemory === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES;
    else process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES = priorMemory;
    f.cleanup();
  }
});

test("provider admission misses release the weighted CPU and memory lease", async () => {
  const f = fixture();
  const priorCpu = process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI;
  const priorMemory = process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES;
  process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI = "4000";
  process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES = "4000";
  const admission = new SharedResourceAdmission(f.dir);
  const providerLease = admission.acquire(resource());
  try {
    assert.ok(providerLease);
    const state = newOperation("op-provider-miss", "objective", [{ id: "unit", prompt: "run" }], [resource()], Date.now());
    const runner = new OperationRunner(state, {
      clock: clock(), maxInProcessWaitMs: 0, resourceAdmission: admission, persist: () => undefined,
      executor: { run: async () => ({ kind: "completed", summary: "must not run", outcome: "NOT_REQUIRED" }) },
    });
    assert.equal((await runner.run()).status, "WAITING");
    const capacity = { cpuMilli: 4_000, memoryBytes: 4_000 };
    const recovered = admission.acquireExecutionResources(capacity, capacity);
    assert.ok(recovered, "provider denial must release the earlier weighted reservation");
    recovered.release();
  } finally {
    providerLease?.release();
    if (priorCpu === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI;
    else process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI = priorCpu;
    if (priorMemory === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES;
    else process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES = priorMemory;
    f.cleanup();
  }
});

test("a unit larger than operator CPU or memory capacity fails before execution", async () => {
  const f = fixture();
  const priorCpu = process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI;
  const priorMemory = process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES;
  process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI = "1000";
  process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES = "1000";
  let starts = 0;
  try {
    const state = newOperation(
      "op-over-resource-cap", "objective",
      [{ id: "unit", prompt: "run", executionResources: { cpuMilli: 2_000, memoryBytes: 500 } }],
      [resource()], Date.now(), { maxConcurrentUnits: 1 },
    );
    const runner = new OperationRunner(state, {
      clock: clock(), resourceAdmission: new SharedResourceAdmission(f.dir), persist: () => undefined,
      executor: { run: async () => { starts++; return { kind: "completed", summary: "must not run", outcome: "NOT_REQUIRED" }; } },
    });
    await assert.rejects(runner.run(), /exceeds the operator shared capacity/);
    assert.equal(starts, 0, "oversized reservations cannot reach the executor");
  } finally {
    if (priorCpu === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI;
    else process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI = priorCpu;
    if (priorMemory === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES;
    else process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES = priorMemory;
    f.cleanup();
  }
});

test("shared active operation capacity accepts only operator integers from 1 through 64", () => {
  const priorLimit = process.env.NEXUS_MAX_SHARED_OPERATION_UNITS;
  const state = newOperation("op-active-cap-config", "objective", [{ id: "unit", prompt: "run" }], [resource()], Date.now());
  try {
    for (const value of ["0", "65", "1.5", "-1", "not-a-number"]) {
      process.env.NEXUS_MAX_SHARED_OPERATION_UNITS = value;
      assert.throws(
        () => new OperationRunner(state, { executor: { run: async () => ({ kind: "completed", summary: "unused", outcome: "NOT_REQUIRED" }) }, persist: () => undefined }),
        /Invalid NEXUS_MAX_SHARED_OPERATION_UNITS/,
        `invalid setting ${JSON.stringify(value)} must fail before operation work starts`,
      );
    }
    process.env.NEXUS_MAX_SHARED_OPERATION_UNITS = "64";
    assert.doesNotThrow(() => new OperationRunner(state, {
      executor: { run: async () => ({ kind: "completed", summary: "unused", outcome: "NOT_REQUIRED" }) },
      persist: () => undefined,
    }));
  } finally {
    if (priorLimit === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_UNITS;
    else process.env.NEXUS_MAX_SHARED_OPERATION_UNITS = priorLimit;
  }
});

test("separate operations with different providers share the active operation cap", async () => {
  const f = fixture();
  const priorLimit = process.env.NEXUS_MAX_SHARED_OPERATION_UNITS;
  process.env.NEXUS_MAX_SHARED_OPERATION_UNITS = "1";
  try {
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    let finishFirst!: () => void;
    const gate = new Promise<void>((resolve) => { finishFirst = resolve; });
    const firstResource = resource({ id: "provider-a", endpoint: "https://provider-a.example.invalid/v1" });
    const secondResource = resource({ id: "provider-b", endpoint: "https://provider-b.example.invalid/v1" });
    const firstState = newOperation("op-active-cap-a", "first", [{ id: "unit-a", prompt: "run" }], [firstResource], Date.now());
    const secondState = newOperation("op-active-cap-b", "second", [{ id: "unit-b", prompt: "run" }], [secondResource], Date.now());
    const firstRunner = new OperationRunner(firstState, {
      clock: clock(),
      resourceAdmission: new SharedResourceAdmission(f.dir),
      persist: () => undefined,
      executor: { run: async () => { firstStarted(); await gate; return { kind: "completed", summary: "first done", outcome: "NOT_REQUIRED" }; } },
    });
    let secondStarts = 0;
    const secondTime = controllableClock();
    const secondRunner = new OperationRunner(secondState, {
      clock: secondTime.clock,
      maxInProcessWaitMs: 0,
      resourceAdmission: new SharedResourceAdmission(f.dir),
      persist: () => undefined,
      executor: { run: async () => { secondStarts++; return { kind: "completed", summary: "second done", outcome: "NOT_REQUIRED" }; } },
    });

    const firstRun = firstRunner.run();
    await started;
    const waiting = await secondRunner.run();
    assert.equal(waiting.status, "WAITING");
    assert.equal(secondStarts, 0, "the aggregate cap blocks work even when provider identities differ");
    assert.equal(secondState.units[0].status, "RUNNABLE");
    assert.match(secondState.wait?.reason ?? "", /shared operation/);

    finishFirst();
    assert.equal((await firstRun).status, "COMPLETE");
    secondTime.advance(1_000);
    assert.equal((await secondRunner.run()).status, "COMPLETE");
    assert.equal(secondStarts, 1, "the waiting operation starts after the active unit releases its lease");
  } finally {
    if (priorLimit === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_UNITS;
    else process.env.NEXUS_MAX_SHARED_OPERATION_UNITS = priorLimit;
    f.cleanup();
  }
});

test("shared CPU and memory capacities reject invalid operator settings before execution", () => {
  const priorCpu = process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI;
  const priorMemory = process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES;
  const state = newOperation("op-invalid-resource-capacity", "objective", [{ id: "unit", prompt: "run" }], [resource()], Date.now());
  try {
    for (const [key, values, pattern] of [
      ["NEXUS_MAX_SHARED_OPERATION_CPU_MILLI", ["0", "1.5", "-1", "not-a-number"], /Invalid NEXUS_MAX_SHARED_OPERATION_CPU_MILLI/],
      ["NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES", ["0", "1.5", "-1", "not-a-number"], /Invalid NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES/],
    ] as const) {
      for (const value of values) {
        process.env[key === "NEXUS_MAX_SHARED_OPERATION_CPU_MILLI" ? "NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES" : "NEXUS_MAX_SHARED_OPERATION_CPU_MILLI"] = "4000";
        process.env[key] = value;
        assert.throws(
          () => new OperationRunner(state, { executor: { run: async () => ({ kind: "completed", summary: "unused", outcome: "NOT_REQUIRED" }) }, persist: () => undefined }),
          pattern,
          `invalid setting ${JSON.stringify(value)} must fail before operation work starts`,
        );
      }
    }
  } finally {
    if (priorCpu === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI;
    else process.env.NEXUS_MAX_SHARED_OPERATION_CPU_MILLI = priorCpu;
    if (priorMemory === undefined) delete process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES;
    else process.env.NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES = priorMemory;
  }
});

test("unreadable shared admission state prevents an operation executor from starting", async () => {
  const f = fixture();
  try {
    const admission = new SharedResourceAdmission(f.dir);
    const seeded = admission.acquire(resource());
    assert.ok(seeded);
    seeded.release();
    const record = fs.readdirSync(f.dir).find((name) => name.endsWith(".json"));
    assert.ok(record);
    fs.writeFileSync(path.join(f.dir, record), "not-json", { mode: 0o600 });
    const state = newOperation("op-resource-corrupt", "objective", [{ id: "unit", prompt: "must not start" }], [resource()], Date.now());
    let starts = 0;
    const runner = new OperationRunner(state, {
      clock: clock(),
      resourceAdmission: admission,
      persist: () => undefined,
      executor: { run: async () => { starts++; return { kind: "completed", summary: "unexpected", outcome: "NOT_REQUIRED" }; } },
    });

    await assert.rejects(() => runner.run(), ResourceAdmissionConflictError);
    assert.equal(starts, 0);
    assert.equal(state.units[0].status, "RUNNABLE");
  } finally {
    f.cleanup();
  }
});

test("cancellation releases a resource slot after the active executor settles", async () => {
  const f = fixture();
  try {
    const controller = new AbortController();
    let started!: () => void;
    const didStart = new Promise<void>((resolve) => { started = resolve; });
    const firstState = newOperation("op-resource-cancel", "objective", [{ id: "unit", prompt: "cancel" }], [resource()], Date.now());
    const firstRunner = new OperationRunner(firstState, {
      clock: clock(),
      resourceAdmission: new SharedResourceAdmission(f.dir),
      persist: () => undefined,
      executor: {
        run: async (_unit, _resource, context) => {
          started();
          await new Promise<void>((resolve) => context.signal?.addEventListener("abort", () => resolve(), { once: true }));
          return { kind: "failed", cause: "EXECUTION_FAILED", reason: "cancelled", question: "cancelled", options: [] };
        },
      },
    });
    const run = firstRunner.run(controller.signal);
    await didStart;
    controller.abort();
    assert.equal((await run).status, "CANCELLED");
    const next = new SharedResourceAdmission(f.dir).acquire(resource());
    assert.ok(next, "the settled cancellation returns the slot");
    next.release();
  } finally {
    f.cleanup();
  }
});

test("failed parent closes release guards that were never handed to the caller", () => {
  for (const weighted of [false, true]) {
    for (const parent of ["catalog", "identity"]) {
      const f = fixture();
      const close = fs.closeSync;
      let injected = false;
      const admission = new SharedResourceAdmission(f.dir);
      const acquire = () => weighted
        ? admission.acquireExecutionResources(
          { cpuMilli: 1000, memoryBytes: 1024 },
          { cpuMilli: 1000, memoryBytes: 1024 },
        )
        : admission.acquire(resource());
      try {
        fs.closeSync = (fd) => {
          const names = fs.readdirSync(f.dir);
          const name = parent === "catalog"
            ? "catalog.guard"
            : names.find((entry) => /^[0-9a-f]{64}\.guard$/.test(entry));
          const stat = fs.fstatSync(fd);
          const named = name ? fs.statSync(path.join(f.dir, name), { throwIfNoEntry: false }) : undefined;
          const fail = !injected && named?.dev === stat.dev && named.ino === stat.ino;
          close(fd);
          if (fail) { injected = true; throw new Error("injected parent close"); }
        };
        syncBuiltinESMExports();
        assert.throws(acquire, /injected parent close/);
        assert.equal(injected, true);
        fs.closeSync = close;
        syncBuiltinESMExports();
        const lease = acquire();
        assert.ok(lease, "unreturned guard must have been released");
        lease.release();
      } finally {
        fs.closeSync = close;
        syncBuiltinESMExports();
        f.cleanup();
      }
    }
  }
});
