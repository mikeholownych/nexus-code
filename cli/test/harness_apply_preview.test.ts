import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HarnessOrchestrator } from "../src/core/harness/orchestrator.js";
import { HarnessStore } from "../src/core/harness/store.js";
import { buildApplyPreview } from "../src/core/harness/apply_preview.js";

describe("harness apply preview", () => {
  it("writes review-only preview artifacts without mutating live harness", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hir-preview-"));
    const base = path.join(tmp, "base"); fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, "SYSTEM.md"), "base\n");
    const cand = path.join(tmp, "cand"); fs.mkdirSync(cand, { recursive: true });
    fs.writeFileSync(path.join(cand, "SYSTEM.md"), "improved\n");
    const suite = path.join(tmp, "suite.json");
    fs.writeFileSync(suite, JSON.stringify({ schemaVersion: 1, id: "s", cases: [{ id: "c1", description: "d", prompt: "p", expected: { artifactPath: "SYSTEM.md" } }] }));
    const store = new HarnessStore({ rootDir: path.join(tmp, "state") });
    const orch = new HarnessOrchestrator(store);
    const run = await orch.init({ taskSuitePath: suite, basePath: base, store });
    const done = await orch.run(run.id, { store, mock: true, candidatePaths: [cand] });
    const preview = buildApplyPreview(store, done.id);
    assert.ok(fs.existsSync(path.join(preview.previewDir, "preview.json")));
    assert.ok(fs.existsSync(path.join(preview.previewDir, "preview.md")));
    const md = fs.readFileSync(path.join(preview.previewDir, "preview.md"), "utf8");
    assert.match(md, /review-only/i);
    assert.match(md, /Rollback \/ safety/);
    assert.match(md, /reverting that reviewed commit\/PR/);
    assert.match(md, /Live mutation: false/);
    assert.match(md, /Recommended action:/);
    assert.match(md, /do not apply to live harness\/profile state/i);
    const json = JSON.parse(fs.readFileSync(path.join(preview.previewDir, "preview.json"), "utf8"));
    assert.equal(json.liveMutation, false);
    assert.ok(Array.isArray(json.rollbackPlan));
    assert.ok(json.rollbackPlan.some((r: string) => /reverting that reviewed commit\/PR/i.test(r)));
    assert.deepEqual(preview.rollbackPlan, json.rollbackPlan);
    assert.equal(json.noApplyWarning, preview.noApplyWarning);

    // Simulate a diff saved by a previous release before protected persistence.
    const candidate = store.loadCandidate(done.candidateIds[0]);
    const fixtureToken = "ghp_" + "aB3".repeat(12);
    fs.appendFileSync(candidate.diffRef, `+ token=${fixtureToken}\n`);
    const rebuilt = buildApplyPreview(store, done.id);
    const diff = fs.readFileSync(path.join(rebuilt.previewDir, `${candidate.id}.diff.txt`), "utf8");
    assert.equal(diff.includes(fixtureToken), false);
    assert.match(diff, /REDACTED/);
    assert.ok(fs.readFileSync(candidate.diffRef, "utf8").includes(fixtureToken));
  });
});
