import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyCandidateVerification,
  representativeSuiteLimitations,
  selectLiveVerificationTarget,
  writeEngLocal06Fixture,
} from "../src/ceri/representative_suite.js";

const fixedNormalizer = `export function normalizeLocalToolSchema(schema) {
  if (schema === null || typeof schema !== "object") return schema;
  const output = structuredClone(schema);
  const walk = (value) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value.type === "array" && !Object.hasOwn(value, "items")) value.items = { type: "string" };
    if (value.properties && typeof value.properties === "object") {
      for (const child of Object.values(value.properties)) walk(child);
    }
    if (value.items) walk(value.items);
  };
  walk(output);
  if (output.type === "object" && typeof output.additionalProperties !== "boolean") output.additionalProperties = false;
  return output;
}
`;

test("blocked live run verifies the frozen candidate, not the clean integration worktree", (t) => {
  const root = mkdtempSync(join(tmpdir(), "nexus-ceri-candidate-verify-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const integrationWorktree = join(root, "integration");
  const candidateWorktree = join(root, "candidate");
  mkdirSync(integrationWorktree);
  mkdirSync(candidateWorktree);
  writeEngLocal06Fixture(integrationWorktree);
  writeEngLocal06Fixture(candidateWorktree);
  writeFileSync(join(candidateWorktree, "src/schema_target.mjs"), fixedNormalizer, "utf8");

  const blockedTarget = selectLiveVerificationTarget(
    {
      integrations: [],
      git: {
        integrationWorktree,
        units: { "fix-schema": { worktree: candidateWorktree } },
      },
    },
    root,
  );
  assert.deepEqual(blockedTarget, { path: candidateWorktree, kind: "candidate_unit_worktree" });

  const runVerifier = (cwd: string) =>
    spawnSync(process.execPath, ["--test", "test/schema_target.test.mjs"], {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: root, NODE_ENV: "test" },
    });

  const candidateResult = runVerifier(blockedTarget.path);
  assert.equal(candidateResult.status, 0, `${candidateResult.stdout}\n${candidateResult.stderr}`);
  assert.deepEqual(classifyCandidateVerification(["src/schema_target.mjs"], candidateResult.status ?? 1, true), {
    changesCorrect: true,
    changesRelevant: true,
    changesReviewable: true,
    regressionsDetected: false,
    requiredVerifiersRanAndPassed: true,
  });

  const baselineResult = runVerifier(integrationWorktree);
  assert.equal(baselineResult.status, 1, "the unchanged integration tree retains the seeded failure");
  assert.deepEqual(classifyCandidateVerification([], baselineResult.status ?? 1, true), {
    changesCorrect: false,
    changesRelevant: false,
    changesReviewable: false,
    regressionsDetected: false,
    requiredVerifiersRanAndPassed: false,
  });
});

test("completed live integration is verified in its integration worktree", (t) => {
  const root = mkdtempSync(join(tmpdir(), "nexus-ceri-integrated-verify-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const integrationWorktree = join(root, "integration");
  const candidateWorktree = join(root, "candidate");
  mkdirSync(integrationWorktree);
  mkdirSync(candidateWorktree);
  const target = selectLiveVerificationTarget(
    {
      integrations: [{ unitId: "fix-schema" }],
      git: {
        integrationWorktree,
        units: { "fix-schema": { worktree: candidateWorktree } },
      },
    },
    root,
  );
  assert.deepEqual(target, { path: integrationWorktree, kind: "integration_worktree" });
});

test("suite limitations describe a live attempt and its actual review status", () => {
  const limitations = representativeSuiteLimitations([
    {
      taskId: "eng-local-06",
      executionMode: "live_local_provider",
      verdict: "FAILED_WITH_EVIDENCE",
      independentReview: { status: "available_passed", reason: "3/3 reviewers submitted" },
    },
  ]);
  assert.ok(limitations[0].includes("live attempt was executed and recorded as FAILED_WITH_EVIDENCE"));
  assert.ok(!limitations[0].includes("remains NOT_RUN"));
  assert.ok(limitations[1].includes("independent review as available_passed"));
  assert.ok(!limitations[1].includes("no live independent-review result is claimed"));
});
