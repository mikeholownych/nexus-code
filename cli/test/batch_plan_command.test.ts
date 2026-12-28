import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { executeBatchCommand } from "../src/batch_command.js";
import { defaultTaskStateDir } from "../src/core/state.js";
import { readOnlySlashAllowed } from "../src/sidecar.js";
import type { HarnessConfig } from "../src/types.js";

test("batch planning saves an inspectable proposal without creating a batch", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "nexus-batch-plan-command-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", workspace]);
  const config: HarnessConfig = {
    workspace, endpoint: "http://127.0.0.1:1", model: "test-planner",
    shell: "bash", maxSteps: 1, temperature: 0,
  };
  const plan = {
    version: 1,
    objective: "Inspect project conventions",
    acceptanceCriteria: ["Record the package manager"],
    checks: [{ id: "final", command: "printf \\raw", cwd: ".", expectation: "exit 0", timeoutSeconds: 10, required: true }], risks: [], assumptions: [], blockers: [],
    units: [{
      id: "inspect", title: "Inspect conventions", objective: "Find package manager",
      role: "researcher", mode: "read", required: true, dependsOn: [], scope: ["."],
      acceptanceCriteria: ["Identify the package manager"], checks: [], outputs: ["Report"], handoffs: [],
    }],
  };
  const requestedObjective = "Find out how this repository runs tests";
  const outcome = await executeBatchCommand(`plan "${requestedObjective}"`, config, undefined, undefined, {
    async propose(input) {
      assert.equal(input, requestedObjective);
      return { plan, provenance: { resourceId: "primary", model: "test-planner", disclosure: "local" } };
    },
  });
  assert.equal(outcome.success, true, outcome.output);
  assert.match(outcome.output, /Proposal saved/);
  const envelope = JSON.parse(outcome.output.slice(outcome.output.indexOf("\n") + 1));
  assert.equal(envelope.requestedObjective, requestedObjective);
  assert.equal(envelope.plan.units[0].id, "inspect");
  assert.equal(envelope.plan.checks[0].command, plan.checks[0].command);
  assert.equal(envelope.provenance.model, "test-planner");
  assert.deepEqual(await executeBatchCommand(`plan show ${envelope.id}`, config), outcome);
  // A session that fell back to read-only after a checkpoint failure keeps a writable config: only the command filter
  // and this branch stop a write.
  assert.equal(readOnlySlashAllowed("batch", `plan SHOW ${envelope.id}`), true);
  const drafts = () => readdirSync(join(dirname(defaultTaskStateDir()), "batch-plans"), { recursive: true }).map(String)
    .filter((file) => /plan-[^/\\]+\.json$/.test(file)).sort();
  const before = drafts();
  assert.ok(before.some((file) => file.endsWith(`${envelope.id}.json`)), before.join("\n"));
  let proposals = 0;
  assert.deepEqual(await executeBatchCommand(`plan SHOW ${envelope.id}`, config, undefined, undefined, {
    async propose() {
      proposals++;
      return { plan, provenance: { resourceId: "primary", model: "test-planner", disclosure: "local" } };
    },
  }), outcome);
  assert.equal(proposals, 0, "SHOW must not start a proposal");
  assert.deepEqual(drafts(), before, "SHOW must not save a draft");
  assert.match((await executeBatchCommand("list", config)).output, /No batches/);
});

test("batch planning refuses execution and read-only draft creation and execution before inference", async () => {
  const config: HarnessConfig = {
    workspace: process.cwd(), endpoint: "http://127.0.0.1:1", model: "test-planner",
    shell: "bash", maxSteps: 1, temperature: 0, readOnly: true,
  };
  const dependencies = { async propose(): Promise<never> { return assert.fail("unexpected inference"); } };
  const readOnly = await executeBatchCommand("plan objective", config, undefined, undefined, dependencies);
  assert.equal(readOnly.success, false);
  assert.match(readOnly.output, /cannot save/);
  const accept = await executeBatchCommand("plan accept draft digest", config, undefined, undefined, dependencies);
  assert.equal(accept.success, false);
  assert.match(accept.output, /cannot execute an approved plan/);
});

test("an operator can import a revised draft without executing it", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "nexus-batch-plan-edit-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config: HarnessConfig = {
    workspace, endpoint: "http://127.0.0.1:1", model: "test-planner",
    shell: "bash", maxSteps: 1, temperature: 0,
  };
  const plan = {
    version: 1, objective: "Revised objective", acceptanceCriteria: ["Record result"],
    checks: [{ id: "final", command: "git status --short", cwd: ".", expectation: "exit 0", timeoutSeconds: 10, required: true }],
    risks: [], assumptions: [], blockers: [],
    units: [{
      id: "inspect", title: "Inspect files", objective: "Read files", role: "researcher",
      mode: "read", required: true, dependsOn: [], scope: ["."],
      acceptanceCriteria: ["Report contents"], checks: [], outputs: ["Report"], handoffs: [],
    }],
  };
  writeFileSync(join(workspace, "edited plan.json"), JSON.stringify(plan));
  const result = await executeBatchCommand('plan import "edited plan.json"', config, undefined, undefined, {
    async propose(): Promise<never> { return assert.fail("unexpected inference"); },
  });
  assert.equal(result.success, true, result.output);
  assert.equal(JSON.parse(result.output.slice(result.output.indexOf("\n") + 1)).plan.objective, "Revised objective");
  assert.match((await executeBatchCommand("list", config)).output, /No batches/);
});

test("batch review records findings against the displayed digest without approving the draft", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "nexus-batch-plan-review-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config: HarnessConfig = {
    workspace, endpoint: "http://127.0.0.1:1", model: "test-planner",
    shell: "bash", maxSteps: 1, temperature: 0,
  };
  const plan = {
    version: 1, objective: "Inspect project", acceptanceCriteria: ["Record result"],
    checks: [{ id: "final", command: "git status --short", cwd: ".", expectation: "exit 0", timeoutSeconds: 10, required: true }],
    risks: [], assumptions: [], blockers: [],
    units: [{
      id: "inspect", title: "Inspect files", objective: "Read files", role: "researcher",
      mode: "read", required: true, dependsOn: [], scope: ["."],
      acceptanceCriteria: ["Report contents"], checks: [], outputs: ["Report"], handoffs: [],
    }],
  };
  const saved = await executeBatchCommand("plan Inspect project", config, undefined, undefined, {
    async propose() {
      return { plan, provenance: { resourceId: "primary", model: "test-planner", disclosure: "local" } };
    },
  });
  assert.equal(saved.success, true, saved.output);
  const draft = JSON.parse(saved.output.slice(saved.output.indexOf("\n") + 1));
  const reviewed = await executeBatchCommand(`plan review ${draft.id}`, config, undefined, undefined, {
    async review(selected) {
      assert.equal(selected.digest, draft.digest);
      return {
        review: { findings: [{ category: "acceptance", summary: "Define the output format", blocking: true }], uncertainty: [] },
        provenance: { resourceId: "planner", model: "test-reviewer", disclosure: "local" },
      };
    },
  });
  assert.equal(reviewed.success, true, reviewed.output);
  const shown = await executeBatchCommand(`plan show ${draft.id}`, config);
  assert.match(shown.output, /Define the output format/);
  assert.match(shown.output, new RegExp(draft.digest));
  assert.match((await executeBatchCommand("list", config)).output, /No batches/);
});

test("long plan inspection is paged with stable digests and every review finding is retrievable", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "nexus-batch-plan-pages-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config: HarnessConfig = {
    workspace, endpoint: "http://127.0.0.1:1", model: "test-planner",
    shell: "bash", maxSteps: 1, temperature: 0,
  };
  const base = {
    version: 1, objective: "Inspect long plan", acceptanceCriteria: ["Return all inspection details"],
    checks: [{ id: "final", command: "git status --short", cwd: ".", expectation: "exit 0", timeoutSeconds: 10, required: true }],
    risks: [], assumptions: [], blockers: [],
    units: Array.from({ length: 28 }, (_, index) => ({
      id: `inspect-${index}`, title: `Inspection ${index}`, objective: `Read and report ${"context ".repeat(40)}${index}`,
      role: "researcher", mode: "read", required: true, dependsOn: [], scope: ["."],
      acceptanceCriteria: [`Capture complete result ${index} ${"detail ".repeat(35)}`], checks: [], outputs: [`Output ${index}`], handoffs: [],
    })),
  };
  const saved = await executeBatchCommand("plan Inspect long plan", config, undefined, undefined, {
    async propose() { return { plan: base, provenance: { resourceId: "primary", model: "test-planner", disclosure: "local" } }; },
  });
  assert.equal(saved.success, true, saved.output);
  const draftId = saved.output.match(/draft (plan-[A-Za-z0-9-]+) \(([a-f0-9]{64})\)/)?.[1];
  const draftDigest = saved.output.match(/draft plan-[A-Za-z0-9-]+ \(([a-f0-9]{64})\)/)?.[1];
  assert.ok(draftId && draftDigest);
  assert.ok(saved.output.length < 7_000, "proposal output stays below the sidecar message bound");
  const reviewed = await executeBatchCommand(`plan review ${draftId}`, config, undefined, undefined, {
    async review() {
      return {
        review: { findings: Array.from({ length: 16 }, (_, index) => ({ category: "scope", summary: `Review finding ${index} ${"evidence ".repeat(30)}`, blocking: false })), uncertainty: [] },
        provenance: { resourceId: "reviewer", model: "test-reviewer", disclosure: "local" },
      };
    },
  });
  assert.equal(reviewed.success, true, reviewed.output);
  const pages = [reviewed.output];
  const pageCount = Number(reviewed.output.match(/Plan page 1 of (\d+)/)?.[1] ?? 1);
  for (let page = 1; page < pageCount; page++) {
    const result = await executeBatchCommand(`plan show ${draftId} ${page}`, config);
    assert.equal(result.success, true, result.output);
    assert.ok(result.output.length < 7_000);
    pages.push(result.output);
  }
  const all = pages.join("\n");
  assert.match(all, new RegExp(draftDigest!));
  for (let index = 0; index < 16; index++) assert.match(all, new RegExp(`Review finding ${index}`));
  assert.match(all, /inspect-27/);
});
