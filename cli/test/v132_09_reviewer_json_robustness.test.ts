import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import "./helpers/leak_guard.js";
import type { QualityChangeBinding, QualityReviewRole, WorkUnit } from "../src/core/operation.js";
import { AgentWorkUnitExecutor } from "../src/core/operation_runner_execution.js";
import type { UnitRunContext } from "../src/core/operation_runner.js";
import { extractQualityReviewerJsonObject, qualityChangeBindingSha256 } from "../src/core/operation_schema.js";
import { qualityReviewInstructionsDigest } from "../src/core/quality_review_prompts.js";
import { ROLE_PROFILES } from "../src/core/roles.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import type { HarnessConfig } from "../src/types.js";
import { startGateway } from "./helpers/fixtures.js";
import { acceptedQualityReview, type QualityReviewerAgentRole } from "./helpers/quality_reviewer_fixture.js";

const DIGEST = "a".repeat(64);

function makeBinding(): QualityChangeBinding {
  const source = {
    changeId: "change-robustness-1",
    sourceUnitId: "impl",
    workspaceId: "/workspace/project",
    repositoryIdentity: "local/project",
    taskIntent: "Fix local schema handling.",
    acceptanceCriteria: ["Schema normalization is covered by tests."],
    changedPaths: ["src/example.ts"],
    baseTree: "b".repeat(40),
    headTree: "c".repeat(40),
    baseRevision: "1".repeat(40),
    candidateRevision: "2".repeat(40),
    patchSha256: DIGEST,
    acceptanceDigest: "d".repeat(64),
    baseInstructions: [],
    instructionsDigest: qualityReviewInstructionsDigest([]),
    checkConfigDigest: "f".repeat(64),
  };
  return { ...source, bindingSha256: qualityChangeBindingSha256(source) };
}

function makeGitRepo(root: string): string {
  const ws = path.join(root, "repo");
  fs.mkdirSync(ws, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: ws });
  execFileSync("git", ["config", "user.email", "robust@example.invalid"], { cwd: ws });
  execFileSync("git", ["config", "user.name", "Robustness Test"], { cwd: ws });
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(path.join(ws, "src/example.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "."], { cwd: ws });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: ws });
  return ws;
}

function makeWorkUnit(role: QualityReviewerAgentRole): WorkUnit {
  return {
    id: `review-${role}`,
    title: ROLE_PROFILES[role].title,
    role,
    prompt: "Review only the supplied frozen candidate.",
    dependsOn: [],
    requires: {},
    status: "RUNNABLE",
    reroutes: [],
    runs: 0,
    unknownResumes: 0,
    modelsUsed: [],
  } as WorkUnit;
}

function makeContext(binding: QualityChangeBinding): UnitRunContext {
  return {
    objective: "Verify frozen candidate quality",
    dependencies: [],
    qualityReviewBinding: binding,
    qualityReviewDiff: {
      baseRevision: binding.baseRevision!,
      candidateRevision: binding.candidateRevision!,
      patchSha256: binding.patchSha256,
      changedPaths: binding.changedPaths!,
      text: "diff --git a/src/example.ts b/src/example.ts\n+export const x = 1;\n",
      omitted: 0,
      omittedNew: 0,
      omittedNested: 0,
    },
    qualityReviewBaseInstructions: [],
    bindAgentTask: () => {
      throw new Error("quality reviewer conversation must not be durably bound");
    },
    observeFailure: () => null,
    observeSuccess: () => {},
    shouldYield: () => false,
  };
}

test("extractQualityReviewerJsonObject handles fences, embedded backticks, and prose while failing closed on truncation/ambiguity", () => {
  const base = { role: "security", changeId: "c1", summary: "ok" };
  assert.deepEqual(extractQualityReviewerJsonObject(JSON.stringify(base)), base);

  // Fenced CRLF + trailing whitespace
  assert.deepEqual(
    extractQualityReviewerJsonObject(`  \`\`\`json\r\n${JSON.stringify(base)}\r\n\`\`\`  \r\n`),
    base,
  );

  // Embedded triple-backticks inside a JSON string field inside an outer ```json ... ``` fence
  const embedded = {
    role: "code",
    changeId: "c2",
    note: "Snippet:\n```ts\nconst a = 1;\n```\nend",
  };
  assert.deepEqual(
    extractQualityReviewerJsonObject(`\`\`\`json\n${JSON.stringify(embedded, null, 2)}\n\`\`\``),
    embedded,
  );

  // Prose preamble + epilogue around a fenced or unfenced balanced JSON object
  const withProse = `Here is my completed review report:\n\n\`\`\`json\n${JSON.stringify(embedded)}\n\`\`\`\n\nLet me know if you need more detail.`;
  assert.deepEqual(extractQualityReviewerJsonObject(withProse), embedded);

  const unfencedWithProse = `Review complete: ${JSON.stringify(base)} (end of report).`;
  assert.deepEqual(extractQualityReviewerJsonObject(unfencedWithProse), base);

  // Truncated JSON must throw (never repaired)
  assert.throws(() => extractQualityReviewerJsonObject('```json\n{"role":"security","changeId":"c1"'), /not valid JSON/);
  assert.throws(() => extractQualityReviewerJsonObject('{"role":"security","summary":"cut off'), /not valid JSON/);
  assert.throws(
    () => extractQualityReviewerJsonObject(`${JSON.stringify(base)}\n{"role":"security","changeId":"c2",`),
    /not valid JSON/,
    "a complete report must not hide a truncated trailing JSON object",
  );

  // Prose-only text must throw
  assert.throws(() => extractQualityReviewerJsonObject("No defects found in this change."), /not valid JSON/);

  // Two conflicting report-like JSON objects must throw (fail closed on ambiguity)
  const second = { role: "code", changeId: "c2", summary: "conflict" };
  assert.throws(
    () => extractQualityReviewerJsonObject(`${JSON.stringify(base)}\n${JSON.stringify(second)}`),
    /not valid JSON/,
  );
});

test("AgentWorkUnitExecutor validates quality review task_completed in-turn and recovers on step 2", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13209-json-recover-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = makeGitRepo(root);
  const binding = makeBinding();

  const validReport = acceptedQualityReview("quality_security", binding);
  const embeddedReport = {
    ...validReport,
    limitations: ["Inspected ```ts\nexport const x = 1;\n``` inline snippet"],
  };
  const proseWrappedFenced = `Here is the security review:\n\`\`\`json\n${JSON.stringify(embeddedReport, null, 2)}\n\`\`\`\nDone.`;

  const gateway = await startGateway((n) => {
    if (n === 1) {
      return {
        kind: "tools",
        calls: [{ name: "task_completed", args: { summary: "Looks clean, no security issues found." } }],
      };
    }
    return {
      kind: "tools",
      calls: [{ name: "task_completed", args: { summary: proseWrappedFenced } }],
    };
  });
  t.after(() => gateway.close());

  const resource: ResourceDescriptor = {
    id: "local-gw",
    provider: "local",
    endpoint: gateway.url,
    model: "m",
    capabilities: ["tools"],
    rank: 0,
    contextLength: 65_536,
  };
  const executor = new AgentWorkUnitExecutor({
    baseConfig: {
      workspace,
      endpoint: gateway.url,
      model: "m",
      maxSteps: 5,
      temperature: 0,
      shell: "bash",
    } as HarnessConfig,
  });

  const outcome = await executor.run(makeWorkUnit("quality_security"), resource, makeContext(binding));
  assert.equal(outcome.kind, "completed", `expected completed after in-turn recovery, got ${JSON.stringify(outcome)}`);
  if (outcome.kind !== "completed") return;
  assert.equal(outcome.outcome, "REVIEW_SUBMITTED");
  assert.deepEqual(JSON.parse(outcome.summary), embeddedReport);
  assert.equal(gateway.requests.length, 2, "must complete in 2 inference calls within the same fresh invocation");

  const secondReqMessages = (gateway.requests[1] as { messages: Array<{ role: string; content: unknown }> }).messages;
  const toolFeedback = secondReqMessages
    .filter((m) => m.role === "tool")
    .map((m) => String(m.content))
    .join("\n");
  assert.match(toolFeedback, /Invalid quality review report in task_completed/, "in-turn tool error must instruct reviewer to fix payload");
});

test("AgentWorkUnitExecutor fails closed when quality reviewer exhausts steps with invalid task_completed payloads", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13209-json-failclosed-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = makeGitRepo(root);
  const binding = makeBinding();

  const gateway = await startGateway(() => ({
    kind: "tools",
    calls: [{ name: "task_completed", args: { summary: '{"role":"code","changeId":"wrong"}' } }],
  }));
  t.after(() => gateway.close());

  const resource: ResourceDescriptor = {
    id: "local-gw",
    provider: "local",
    endpoint: gateway.url,
    model: "m",
    capabilities: ["tools"],
    rank: 0,
    contextLength: 65_536,
  };
  const executor = new AgentWorkUnitExecutor({
    baseConfig: {
      workspace,
      endpoint: gateway.url,
      model: "m",
      maxSteps: 2,
      temperature: 0,
      shell: "bash",
    } as HarnessConfig,
  });

  const outcome = await executor.run(makeWorkUnit("quality_code"), resource, makeContext(binding));
  assert.equal(outcome.kind, "failed", "repeated invalid reviewer outputs must still fail closed");
});
