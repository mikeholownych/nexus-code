import { prepareTransient } from "../src/core/spine_handlers.js";
import { SharedResourceAdmission } from "../src/core/shared_resource_admission.js";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { AutonomousAgent } from "../src/agent.js";
import { prepareInputs } from "../src/core/delegation_preflight.js";
import { ConvergenceScheduler, newOperation } from "../src/core/operation.js";
import { OperationRunner } from "../src/core/operation_runner.js";
import { ResourceRegistry } from "../src/core/resources.js";
import { startGateway, makeRepo } from "./helpers/fixtures.js";
import "./helpers/leak_guard.js";
import { fakeClock } from "./helpers/provider_fixture.js";
import { ApplicationCore } from "../src/core/app.js";
import { SidecarServer } from "../src/sidecar.js";
import { adaptToolDefinitionsForServer } from "../src/core/tool_grammar_provider.js";
import { spawnSubagentCapability } from "../src/core/capability_definitions/orchestration.js";

test("security review prepares only bounded tracked changes and respects explicit inputs", (t) => {
  const repo = makeRepo({ "other.txt": "first\n" });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const prepare = (inputs = {}, allowed = true) =>
    prepareInputs({ prompt: "Review", profile: "security_reviewer", inputs }, repo, repo, allowed);
  assert.match(prepare().error!, /unified_diff.*HEAD/);
  fs.writeFileSync(path.join(repo, "other.txt"), "staged\n");
  execFileSync("git", ["add", "other.txt"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "base.txt"), "unstaged\n");
  fs.writeFileSync(path.join(repo, "new.txt"), "untracked");
  const result = prepare();
  assert.ok(result.success, result.error);
  assert.equal(result.inputs.authorized_scope, repo);
  assert.match(result.inputs.unified_diff, /\+staged/);
  assert.match(result.inputs.unified_diff, /\+unstaged/);
  assert.doesNotMatch(result.inputs.unified_diff, /untracked/);
  assert.equal(prepare({}, false).success, false);
  assert.equal(prepare({ authorized_scope: "other.txt" }).success, false);
  const scoped = prepareTransient.call({
    depth: 0, delegatedChildrenStarted: 0, helperWindowOpen: () => false,
    config: {workspace: repo},
    authorityEngine: { getGrants: () => [
      {scope: "exact", capabilities: ["fs_read"], resources: ["other.txt"]},
      {scope: "workspace", capabilities: ["*"]},
    ] },
    capabilityRegistry: {getByToolName: () => ({id: "fs_read"})},
    getEffectiveTools: () => [{function: {name: "read_file"}}],
  }, {prompt: "review", profile: "security_reviewer"}, {});
  assert.match(scoped.error!, /unified_diff/);
  assert.equal(prepare({ unified_diff: " " }).success, false);
  assert.equal(prepare({ authorized_scope: "" }).success, false);
  fs.writeFileSync(path.join(repo, "base.txt"), "x".repeat(3000));
  assert.equal(prepare().success, false);
  const explicit = { authorized_scope: "src", unified_diff: "explicit" };
  assert.deepEqual(prepare(explicit).inputs, explicit);
  fs.writeFileSync(path.join(repo, "base.txt"), Buffer.from([0, 1, 2]));
  assert.equal(prepare().success, false);
});

test("invalid due set starts no units and corrected inputs release siblings", async (t) => {
  const dir = makeRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resources = ["a", "b"].map((id) => ({
    id,
    provider: id,
    endpoint: "https://example.invalid",
    model: id,
    rank: 0,
    capabilities: ["tools"],
  }));
  const units = ["a", "b"].map((id) => ({
    id,
    prompt: "inspect",
    role: "call_site_analyzer" as const,
    inputs: { symbol_name: "example", defining_path: id === "b" ? "" : "file.ts" },
    executionResources: { cpuMilli: 100, memoryBytes: 1024 },
  }));
  const state = newOperation("batch", "inspect", units, resources, Date.now(), {
    maxConcurrentUnits: 2,
    executionBudget: { cpuMilli: 200, memoryBytes: 2048 },
  });
  const starts: string[] = [];
  const runner = new OperationRunner(state, {
    resourceAdmission: new SharedResourceAdmission(dir),
    persist: () => {},
    executor: {
      async run(unit) {
        starts.push(unit.id);
        return { kind: "completed", summary: "ok", outcome: "NOT_REQUIRED" };
      },
    },
  });
  await runner.run();
  assert.deepEqual(starts, []);
  assert.equal(state.status, "BLOCKED");
  assert.equal(state.units[0].runs, 0);
  await runner.run();
  assert.deepEqual(starts, []);
  const decision = state.units[1].blocked!.decision;
  const option = decision.options.find((o) => o.action.kind === "set_inputs")!;
  new ConvergenceScheduler(state, new ResourceRegistry(resources), Date.now).resolve(
    decision.id,
    option.id,
    JSON.stringify({ defining_path: "src.ts" }),
  );
  await runner.run();
  assert.deepEqual(starts.sort(), ["a", "b"]);
});

for (const index of [0, 1, 2, -1]) {
  const cancel = index < 0;
  test(
    cancel
      ? "parent abort carries profile and elapsed time"
      : "interactive group rejects all before child inference, invalid position " + index,
    { timeout: 30000 },
    async (t) => {
      const repo = makeRepo();
      const valid = { name: "spawn_subagent", args: { prompt: "Inspect source" } };
      const invalid = { name: "spawn_subagent", args: { profile: "call_site_analyzer", prompt: "Inspect source", inputs: {} } };
      const calls = [valid, valid];
      calls.splice(index, 0, invalid);
      const gateway = await startGateway((n) => {
        if (n === 1) return { kind: "tools", calls: cancel ? [valid] : calls };
        if (cancel) setTimeout(() => agent.requestCancel(), 40);
        return { kind: "text", content: "Report", delayMs: cancel ? 1000 : 0 };
      });
      const agent = new AutonomousAgent({
        workspace: repo,
        model: "m",
        endpoint: gateway.url,
        maxSteps: 3,
        temperature: 0,
        shell: "bash",
        approvalMode: "auto",
        fullAccess: true,
      });
      t.after(async () => {
        agent.shutdown();
        await gateway.close();
        fs.rmSync(repo, { recursive: true, force: true });
      });
      const starts: any[] = [],
        ends: any[] = [];
      agent.setObserver({ onToolStart: (e) => starts.push(e), onToolEnd: (e) => ends.push(e) });
      await agent.runTurn("Inspect source");
      const schema = (gateway.requests[0] as any).tools.find((x: any) => x.function.name === "spawn_subagent").function;
      assert.match(schema.description, /security_reviewer: unified_diff, authorized_scope/);
      assert.ok(schema.parameters.properties.inputs.properties.unified_diff);
      assert.equal(gateway.requests.length, 2);
      if (cancel) {
        assert.equal(starts[0].profile, "semantic_explorer");
        assert.equal(ends.length, 1);
        assert.equal(ends[0].delegate.profile, "semantic_explorer");
        assert.equal(ends[0].delegate.outcome, "cancelled");
        assert.ok(ends[0].delegate.duration_ms >= 35);
      } else {
        assert.equal(starts.length, 0);
        assert.deepEqual(
          ends.map((e) => e.delegate.outcome),
          calls.map((_, i) => (i === index ? "invalid" : "not_started")),
        );
        assert.match(ends[index].error, /symbol_name.*defining_path/);
      }
    },
  );
}

test("flat provider schema preserves named inputs and specialist descriptions", () => {
  const source = spawnSubagentCapability.toolDefinition!;
  for (const provider of ["vllm", "llamacpp", "ollama"] as const) {
    const [tool] = adaptToolDefinitionsForServer(provider, [source]);
    assert.equal(tool.function.parameters.allOf, undefined);
    assert.match(tool.function.description, /security_reviewer: unified_diff, authorized_scope/);
    assert.ok(tool.function.parameters.properties.inputs.properties?.authorized_scope);
  }
  assert.ok(source.function.parameters.allOf);
});

test("a gateway receives a schema without conditional or property-name keywords, and its other tools are untouched", () => {
  const source = spawnSubagentCapability.toolDefinition!;
  const other = { type: "function" as const, function: { name: "read_file", description: "r", parameters: { type: "object" as const, properties: { path: { type: "string" } }, required: ["path"] } } };
  const [tool, same] = adaptToolDefinitionsForServer("gateway", [source, other]);
  const text = JSON.stringify(tool.function.parameters);
  for (const keyword of ["allOf", "\"if\"", "\"then\"", "propertyNames", "maxProperties"]) assert.equal(text.includes(keyword), false, keyword);
  assert.ok(tool.function.parameters.properties.inputs.properties?.authorized_scope, "named inputs stay");
  assert.match(tool.function.description, /security_reviewer: unified_diff, authorized_scope/);
  assert.equal(same, other, "a tool that needs no change is the same object");
  assert.ok(JSON.stringify(source.function.parameters).includes("propertyNames"), "the canonical definition is not mutated");
});

test("durable parent abort drains both runners and sends attributed sidecar events", async (t) => {
  const clock = fakeClock();
  const workspace = makeRepo();
  const app = new ApplicationCore({
    workspace,
    model: "m",
    endpoint: "http://localhost:1",
    maxSteps: 3,
    temperature: 0,
    shell: "bash",
    approvalMode: "auto",
    fullAccess: true,
  });
  t.after(() => {
    app.shutdown();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const events: any[] = [];
  const server = new SidecarServer({ app, mode: "auto", write: (line) => events.push(JSON.parse(line)) });
  const host = (server as any).slashHost("durable");
  const resources = ["a", "b"].map((id) => ({
    id,
    provider: id,
    endpoint: "https://example.invalid",
    model: id,
    rank: 0,
    capabilities: ["tools"],
  }));
  const units = ["a", "b"].map((id) => ({
    id,
    prompt: "inspect",
    role: "researcher" as const,
    executionResources: { cpuMilli: 100, memoryBytes: 1024 },
  }));
  const state = newOperation("abort", "inspect", units, resources, clock.now(), {
    maxConcurrentUnits: 2,
    executionBudget: { cpuMilli: 200, memoryBytes: 2048 },
  });
  const controller = new AbortController();
  let active = 0;
  const runner = new OperationRunner(state, {
    resourceAdmission: new SharedResourceAdmission(path.join(workspace, "leases")),
    clock,
    onDelegate: host.onDelegate,
    persist: () => {},
    executor: {
      async run(_unit, _resource, ctx) {
        active++;
        if (active === 2) {
          clock.advance(121000);
          controller.abort();
        }
        if (!ctx.signal!.aborted) await new Promise((resolve) => ctx.signal!.addEventListener("abort", resolve, { once: true }));
        clock.advance(500);
        active--;
        return { kind: "cancelled" };
      },
    },
  });
  await runner.run(controller.signal);
  assert.equal(active, 0);
  assert.equal(state.status, "CANCELLED");
  const ends = events.filter((e) => e.type === "tool.end");
  assert.equal(ends.length, 2);
  assert.equal(new Set(ends.map((e) => e.evidence)).size, 2);
  for (const e of ends) {
    assert.equal(e.profile, "researcher");
    assert.equal(e.outcome, "cancelled");
    assert.equal(e.duration_ms, 121000);
    assert.equal(e.effects_unknown, true);
    assert.ok(
      events.some((start) => start.type === "tool.start" && start.evidence === e.evidence && start.profile === e.profile),
    );
  }
  assert.equal(events.filter((e) => e.type === "activity" && e.profile === "researcher").length, 2);
});

test("security reviewer sees scoped workspace context on the child request only", { timeout: 30000 }, async (t) => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, "base.txt"), "unique-diff-body\n");
  const gateway = await startGateway((n) =>
    n === 1
      ? {
          kind: "tools",
          calls: [{ name: "spawn_subagent", args: { profile: "security_reviewer", prompt: "Audit the workspace changes" } }],
        }
      : { kind: "text", content: "Review complete." },
  );
  const agent = new AutonomousAgent({
    workspace: repo,
    model: "m",
    endpoint: gateway.url,
    maxSteps: 3,
    temperature: 0,
    shell: "bash",
    approvalMode: "auto",
    fullAccess: true,
  });
  t.after(async () => {
    agent.shutdown();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
  });
  await agent.runTurn("Review the entire workspace.");
  assert.equal(gateway.requests.length, 3);
  assert.doesNotMatch(JSON.stringify((gateway.requests[0] as any).tools), /unique-diff-body/);
  const child = JSON.stringify((gateway.requests[1] as any).messages);
  assert.match(child, /unique-diff-body/);
  assert.ok(child.includes(repo));
});

test("the sidecar keeps input provenance out of the feed and never stores a review patch in detail", (t) => {
  const workspace = makeRepo();
  const app = new ApplicationCore({
    workspace,
    model: "m",
    endpoint: "http://localhost:1",
    maxSteps: 3,
    temperature: 0,
    shell: "bash",
    approvalMode: "auto",
    fullAccess: true,
  });
  t.after(() => {
    app.shutdown();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const events: any[] = [];
  const server = new SidecarServer({ app, mode: "auto", write: (line) => events.push(JSON.parse(line)) });
  const observer = (server as any).observerFor("turn");
  const profile = "security_reviewer";
  const identity = { dispatch: 1, callId: "same", tool: "spawn_subagent" };
  observer.onToolStart({ ...identity, args: { profile, inputs: { unified_diff: "private-diff-marker" } } });
  observer.onToolEnd({ ...identity, success: false, output: "", delegate: { profile, outcome: "cancelled", duration_ms: 456 } });
  const refusal = {
    ...identity,
    dispatch: 2,
    success: false,
    error: "missing fields",
    output: "",
    delegate: { profile, outcome: "invalid" },
  };
  observer.onToolEnd(refusal);
  observer.onToolEnd(refusal);
  const ends = events.filter((e) => e.type === "tool.end");
  assert.equal(ends.length, 2);
  assert.equal(ends[1].duration_ms, undefined);
  assert.notEqual(ends[0].evidence, ends[1].evidence);
  assert.doesNotMatch(JSON.stringify(events), /unified_diff/);
  (server as any).toolDetail("detail", ends[0].evidence);
  const detail = events.at(-1);
  assert.equal(detail.outcome, "cancelled");
  assert.equal(detail.duration_ms, 456);
  assert.match(detail.args, /unified_diff.*supplied/);
  assert.doesNotMatch(JSON.stringify(events), /private-diff-marker/);
});
