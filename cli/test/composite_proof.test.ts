/** Q2: one authenticated proof behind a worktree receipt, and `nexus verify --ci` reaching the same proof without a prompt or a model. */
import "./helpers/leak_guard.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { normalizedProofDigest, parseProof, proofCandidate, proofChecks, proofDigest, proofProblem, type CompositeProof } from "../src/core/composite_proof.js";
import { verifyChange, type VerifyCiRequest, type VerifyOperatorContext } from "../src/core/verify.js";
import { reviewEvidence } from "../src/core/verify_review.js";
import { DEFAULT_CONTINUATION } from "../src/types.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { runWorktreeCommand } from "../src/worktrunk/command.js";
import { readRegistry, writeRegistry } from "../src/worktrunk/registry.js";
import { authenticatedProof, captureVerificationState, ensureReceiptKey, inspectGate, recordGoalReceiptUnderSealGuard, recordVerification, type ProofEvidence } from "../src/worktrunk/verification.js";
import { startGateway } from "./helpers/fixtures.js";
import { BASE_FILES, MATH_FIXED, assertVerifyResult, git, runCli, writeFiles } from "./helpers/verify_fixture.js";

const SHA = "a".repeat(64);
const RULE_FILE = ".nexus/rules/10-math.md";
const RULE = '---\npaths: ["src/**"]\nstage: test\nverify:\n  - "node check-math.mjs"\n---\nKeep addition exact.\n';
const CHECK = 'import fs from "node:fs"; const ok = fs.readFileSync("src/math.js", "utf8").includes("a + b"); console.log(ok ? "math ok" : "error: math broken"); process.exit(ok ? 0 : 1);\n';
/** Without the variable `node --test` sees that it runs inside this test process and prints no summary. */
const TEST_PACKAGE = JSON.stringify({ name: "proof-fixture", version: "1.0.0", private: true, type: "module", scripts: { test: "env -u NODE_TEST_CONTEXT node --test test/*.test.mjs" } });
const FILES = { ...BASE_FILES, "package.json": TEST_PACKAGE, "check-math.mjs": CHECK, [RULE_FILE]: RULE };

/** A repository with a linked worktree on `feat/r` whose working tree fixes the bug. `HOME` is the operator's, for this test only. */
function fixture(t: TestContext, files: Record<string, string> = FILES) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-proof-")));
  const repo = path.join(root, "proj");
  const home = path.join(root, "home");
  const previous = process.env.HOME;
  fs.mkdirSync(home);
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  writeFiles(repo, files);
  git(repo, "init", "-q", "-b", "main");
  for (const [key, value] of [["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"], ["maintenance.auto", "false"]]) git(repo, "config", key, value);
  git(repo, "add", "-A", "-f");
  git(repo, "commit", "-qm", "init");
  setWorkspaceTrusted(repo, true);
  const made = runWorktreeCommand(["switch", "-c", "feat/r", "--no-copy"], { cwd: repo, home, readOnly: false });
  assert.equal(made.success, true, made.output);
  const dir = path.join(repo, ".nexus/worktrees/feat-r");
  return { root, repo, home, dir, common: path.join(repo, ".git") };
}

const ci = (over: Partial<VerifyCiRequest> = {}): VerifyCiRequest => ({ stage: "test", approveRuleChecks: true, requireReview: false, ...over });
const verifyCi = async (dir: string, request: VerifyCiRequest = ci(), over: VerifyOperatorContext = {}) => {
  const result = await verifyChange({ worktree: dir }, { verifierCommand: "npm test", deliverables: ["src/math.js"], sandbox: { engine: "none" }, ci: request, ...over });
  assertVerifyResult(JSON.parse(JSON.stringify(result)));
  return result;
};

const evidenceFor = (state: { head: string; tree: string }, over: Partial<ProofEvidence> = {}): ProofEvidence => ({
  goal: null,
  checks: proofChecks({ command: "npm test", status: "PASSED", exitCode: 0, evidenceSha256: SHA, complete: true }, undefined),
  reviews: [{ role: "independent", state: "PASSED", candidate: proofCandidate(state.head, state.tree), verdictSha256: SHA, decisionId: null }],
  ...over,
});

test("a proof holds only when every check and review passed, completely, for this candidate", () => {
  const state = { head: "1".repeat(40), tree: "2".repeat(40) };
  const good: CompositeProof = { version: 1, workspace: SHA, ...state, rules: null, ...evidenceFor(state) };
  assert.equal(proofProblem(good, state), undefined);
  assert.equal(proofDigest(parseProof(JSON.stringify(good))!), proofDigest(good));

  const check = good.checks[0];
  const review = good.reviews[0];
  const refused: Array<[string, CompositeProof, RegExp]> = [
    ["another tree", { ...good, tree: "3".repeat(40) }, /another commit or tree/],
    ["no check", { ...good, checks: [] }, /holds no check/],
    ["a failed check", { ...good, checks: [{ ...check, status: "FAILED", exitCode: 1 }] }, /did not pass/],
    ["a denied check", { ...good, checks: [{ ...check, status: "UNAPPROVED", exitCode: null }] }, /did not pass/],
    ["a pass with a non-zero exit", { ...good, checks: [{ ...check, exitCode: 1 }] }, /did not pass/],
    ["output that was cut", { ...good, checks: [{ ...check, complete: false }] }, /incomplete/],
    ["no output digest", { ...good, checks: [{ ...check, evidenceSha256: null }] }, /no evidence digest/],
    ["one obligation claimed twice", { ...good, checks: [check, { ...check, id: "again" }] }, /claimed twice/],
    ["a review of another candidate", { ...good, reviews: [{ ...review, candidate: SHA }] }, /another candidate/],
    ["a stale review", { ...good, reviews: [{ ...review, state: "STALE" }] }, /is STALE/],
    ["a review with no verdict", { ...good, reviews: [{ ...review, verdictSha256: null }] }, /no verdict digest/],
  ];
  for (const [name, proof, reason] of refused) {
    assert.match(proofProblem(proof, state) ?? "accepted", reason, name);
    assert.notEqual(proofDigest(proof), proofDigest(good), `${name} changes the digest`);
  }
  for (const text of ["", "[]", JSON.stringify({ ...good, version: 2 }), JSON.stringify({ ...good, extra: 1 }), JSON.stringify({ ...good, checks: [{ ...check, complete: "yes" }] })]) assert.equal(parseProof(text), undefined, text);

  const noisy = { ...good, workspace: "b".repeat(64), checks: [{ ...check, evidenceSha256: "c".repeat(64) }] };
  assert.equal(normalizedProofDigest(noisy), normalizedProofDigest(good), "timings in the output and the clone's place are not part of what was established");
  assert.notEqual(normalizedProofDigest({ ...good, checks: [{ ...check, command: "true" }] }), normalizedProofDigest(good));
});

test("a rule that asks for the verifier's own command adds an obligation, not a second run", () => {
  const checks = proofChecks({ command: "npm test", status: "PASSED", exitCode: 0, evidenceSha256: SHA, complete: true }, {
    stage: "test", status: "PASSED", inventorySha256: SHA,
    checks: [{ checkId: "r1#check-1", command: "npm test", status: "PASSED", outputSha256: SHA, reused: true }, { checkId: "r2#check-1", command: "npm run lint", status: "PASSED", exitCode: 0, outputSha256: SHA, complete: true }],
  });
  assert.deepEqual(checks.map((check) => check.obligations), [["verifier", "r1#check-1"], ["r2#check-1"]]);
});

test("the merge gate refuses a receipt when its tree, reviewer, stored proof or signature changes", (t) => {
  const f = fixture(t, BASE_FILES);
  writeFiles(f.dir, { "src/math.js": MATH_FIXED });
  const state = captureVerificationState(f.dir)!;
  const reason = () => inspectGate(f.dir, undefined, f.home).reason;
  const record = (evidence: ProofEvidence) => recordVerification(f.dir, "npm test", state, f.home, undefined, evidence);

  const good = evidenceFor(state);
  assert.equal(record({ ...good, checks: [{ ...good.checks[0], complete: false }] }), false, "cut output earns no receipt");
  assert.equal(record({ ...good, reviews: [{ ...good.reviews[0], candidate: SHA }] }), false, "a review of something else earns no receipt");
  assert.equal(reason(), "absent");
  assert.equal(record(good), true);
  assert.equal(reason(), "match");
  assert.equal(authenticatedProof(f.dir, state, f.home)?.reviews.length, 1);

  const { registry } = readRegistry(f.common);
  const signed = registry.verifications![0];
  const file = path.join(f.common, "nexus/proofs", `${signed.proof!.slice("proof-v1:".length)}.json`);
  const stored = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, stored.replace('"role":"independent"', '"role":"self"'));
  assert.equal(reason(), "proof_invalid", "the reviewer cannot be swapped");
  fs.rmSync(file);
  assert.equal(reason(), "proof_invalid", "a missing proof is not a pass");
  assert.equal(authenticatedProof(f.dir, state, f.home), undefined);
  fs.writeFileSync(file, stored);
  assert.equal(reason(), "match");

  writeRegistry(f.common, { ...registry, verifications: [{ ...signed, proof: undefined }] });
  assert.equal(reason(), "signature_invalid", "the proof cannot be dropped from a signed receipt");
  writeRegistry(f.common, { ...registry, verifications: [{ ...signed, mac: "0".repeat(64) }] });
  assert.equal(reason(), "signature_invalid");
  writeRegistry(f.common, registry);

  writeFiles(f.dir, { "src/math.js": `${MATH_FIXED}// later\n` });
  assert.equal(reason(), "wrong_tree");

  assert.equal(recordVerification(f.dir, "npm test", undefined, f.home, undefined, evidenceFor(captureVerificationState(f.dir)!)), true);
  writeRegistry(f.common, { ...readRegistry(f.common).registry, verifications: readRegistry(f.common).registry.verifications!.slice(-1) });
  assert.equal(recordVerification(f.dir, "npm test", undefined, f.home, undefined, evidenceFor(captureVerificationState(f.dir)!, { reviews: [] })), true);
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1, "proofs no receipt names are removed");
});

test("verify --ci runs the checks project rules require and states one proof", async (t) => {
  const f = fixture(t);
  writeFiles(f.dir, { "src/math.js": MATH_FIXED });
  const passed = await verifyCi(f.dir);
  assert.equal(passed.ci?.ruleChecks?.status, "PASSED", passed.detail);
  assert.deepEqual(passed.ci?.proof?.checks.map((check) => check.command), ["npm test", "node check-math.mjs"]);
  assert.equal(git(f.dir, "check-ignore", "--no-index", ".nexus"), ".nexus", "a repository that ignores .nexus can be verified");
  assert.equal(proofDigest(passed.ci!.proof!), passed.ci!.proofDigest);
  assert.equal(passed.verdict, (await verifyChange({ worktree: f.dir }, { verifierCommand: "npm test", deliverables: ["src/math.js"], sandbox: { engine: "none" } })).verdict, "passing rule checks do not change the verdict");

  const unapproved = await verifyCi(f.dir, ci({ approveRuleChecks: false }));
  assert.equal(unapproved.reason, "RULE_CHECK_UNAPPROVED");
  assert.equal(unapproved.exitCode, 3);
  assert.equal(unapproved.ci?.proof, undefined);

  // An ignored rule never reaches the Git tree; it still has to be satisfied.
  fs.appendFileSync(path.join(f.common, "info/exclude"), "local.md\n");
  writeFiles(f.dir, { ".nexus/rules/local.md": '---\nstage: test\nverify:\n  - "node -e \'process.exit(4)\'"\n---\nlocal\n' });
  const ignored = await verifyCi(f.dir);
  assert.equal(ignored.head?.tree, passed.head?.tree);
  assert.equal(ignored.reason, "RULE_CHECK_FAILED");
  assert.equal(ignored.exitCode, 1);
});

test("verify --ci blocks a change that edits the rule covering it, until the operator approves the edit", async (t) => {
  const f = fixture(t);
  writeFiles(f.dir, { "src/math.js": MATH_FIXED, [RULE_FILE]: RULE.replace("check-math.mjs", "-e 0") });
  assert.equal((await verifyCi(f.dir)).reason, "RULE_PLAN_CHANGED");
  const approved = await verifyCi(f.dir, ci(), { approvedVerificationEdits: [RULE_FILE] });
  assert.equal(approved.verdict, "REGRESSION_FREE", `${approved.reason}: ${approved.detail}`);
});

test("verify --ci refuses a required check that rewrites the files it judges", async (t) => {
  const f = fixture(t, { ...FILES, "check-math.mjs": 'import fs from "node:fs"; fs.appendFileSync("src/math.js", "// touched\\n");\n' });
  writeFiles(f.dir, { "src/math.js": MATH_FIXED });
  assert.equal((await verifyCi(f.dir)).reason, "CANDIDATE_CHANGED");
});

test("verify --ci accepts only a review this machine authenticates for exactly this change", async (t) => {
  const f = fixture(t);
  writeFiles(f.dir, { "src/math.js": MATH_FIXED });
  const absent = await verifyCi(f.dir, ci({ requireReview: true }));
  assert.equal(absent.reason, "REVIEW_EVIDENCE_UNAVAILABLE");
  assert.equal(absent.exitCode, 3);

  const rules = (await verifyCi(f.dir)).ci!.proof!.rules!;
  const state = captureVerificationState(f.dir)!;
  assert.equal(recordVerification(f.dir, "npm test", state, f.home, rules, evidenceFor(state)), true);
  const accepted = await verifyCi(f.dir, ci({ requireReview: true }));
  assert.equal(accepted.ci?.review, "ACCEPTED", accepted.detail);
  assert.equal(accepted.ci?.proof?.reviews[0].role, "independent");

  writeFiles(f.dir, { "src/math.js": `${MATH_FIXED}// later\n` });
  assert.equal((await verifyCi(f.dir)).reason, "REVIEW_EVIDENCE_UNAVAILABLE", "work once sealed with a review still needs one after an edit");
});

test("an interactive receipt and verify --ci establish the same proof for one candidate", { timeout: 90_000 }, async (t) => {
  const f = fixture(t);
  const call = (name: string, args: Record<string, unknown>) => ({ kind: "tools" as const, calls: [{ name, args }] });
  const script = [call("read_file", { path: "src/math.js" }), call("write_file", { path: "src/math.js", content: MATH_FIXED, overwrite: true }), call("task_completed", { summary: "done" })];
  const gateway = await startGateway((n) => script[n - 1] ?? { kind: "text", content: "stopping" });
  const agent = new AutonomousAgent({
    endpoint: gateway.url, model: "fixture", maxSteps: 6, temperature: 0, workspace: f.dir, shell: "bash", approvalMode: "auto", fullAccess: true,
    authoritativeVerifierCommand: "npm test", trustedDeliverableFiles: ["src/math.js"], continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 },
  } as unknown as ConstructorParameters<typeof AutonomousAgent>[0]);
  Reflect.set(agent, "ui", new Proxy({}, { get: () => () => {} }));
  try {
    await agent.runTurn("Fix add.");
    assert.equal(inspectGate(f.dir, undefined, f.home).reason, "match", JSON.stringify(agent.getLastTurnResult()?.verification));
  } finally {
    agent.shutdown();
    await gateway.close();
  }
  const interactive = authenticatedProof(f.dir, undefined, f.home)!;
  const headless = await verifyCi(f.dir);
  assert.deepEqual(interactive.checks.map((check) => check.command), ["npm test", "node check-math.mjs"]);
  assert.equal(headless.ci?.normalizedProofSha256, normalizedProofDigest(interactive), JSON.stringify([headless.reason, headless.ci?.proof, interactive]));
});

test("the --ci options are refused without --ci", async () => {
  for (const args of [["--require-review"], ["--approve-rule-checks"], ["--stage", "release"], ["--ci", "--stage", "dev"]]) assert.equal((await runCli(args)).code, 2, args.join(" "));
});

test("verify --ci publishes no proof when the guard or the reviewer refuses the change", async (t) => {
  const f = fixture(t, { ...FILES, ".github/workflows/ci.yml": "jobs:\n  test:\n    steps:\n      - run: npm test\n" });
  writeFiles(f.dir, { "src/math.js": MATH_FIXED });
  const operator: VerifyOperatorContext = { verifierCommand: "npm test", deliverables: ["src/math.js"], sandbox: { engine: "none" }, ci: ci() };
  const rejected = await verifyChange({ worktree: f.dir }, operator, {
    reviewEvidence: (evidence) => ({ ...reviewEvidence(evidence), verdict: "REJECT", suspectedDefects: [{ path: "src/math.js", description: "wrong" }] }),
  });
  assert.equal(rejected.reason, "REVIEW_REJECTED", rejected.detail);
  writeFiles(f.dir, { ".github/workflows/ci.yml": "jobs: {}\n" });
  const guarded = await verifyCi(f.dir);
  assert.equal(guarded.reason, "VERIFICATION_EDIT_BLOCKED", guarded.detail);
  for (const { ci: published } of [rejected, guarded]) {
    assert.equal(published?.ruleChecks?.status, "PASSED");
    assert.deepEqual([published?.proof, published?.proofDigest, published?.normalizedProofSha256], [undefined, undefined, undefined]);
  }
});

test("an ordinary receipt recorded after a reviewed one neither hides the review nor removes the obligation", async (t) => {
  const f = fixture(t);
  writeFiles(f.dir, { "src/math.js": MATH_FIXED });
  const rules = (await verifyCi(f.dir)).ci!.proof!.rules!;
  const state = captureVerificationState(f.dir)!;
  ensureReceiptKey(f.home);
  assert.ok(recordGoalReceiptUnderSealGuard(f.dir, `goal-v1:${SHA}`, state, f.home, rules, evidenceFor(state, { goal: SHA })));
  assert.equal(recordVerification(f.dir, "npm test", state, f.home, rules, evidenceFor(state, { reviews: [] })), true);
  assert.equal((await verifyCi(f.dir, ci({ requireReview: true }))).ci?.review, "ACCEPTED");
  writeFiles(f.dir, { "src/math.js": `${MATH_FIXED}// later\n` });
  assert.equal((await verifyCi(f.dir)).reason, "REVIEW_EVIDENCE_UNAVAILABLE");
});

test("one usable receipt opens the gate when another for the same candidate lost its proof", (t) => {
  const f = fixture(t, BASE_FILES);
  writeFiles(f.dir, { "src/math.js": MATH_FIXED });
  const state = captureVerificationState(f.dir)!;
  ensureReceiptKey(f.home);
  assert.ok(recordGoalReceiptUnderSealGuard(f.dir, `goal-v1:${SHA}`, state, f.home, undefined, evidenceFor(state, { goal: SHA })));
  assert.equal(recordVerification(f.dir, "npm test", state, f.home, undefined, evidenceFor(state)), true);
  const drop = (goal: boolean) => {
    const record = readRegistry(f.common).registry.verifications!.find((item) => item.verifier.startsWith("goal-v1:") === goal)!;
    fs.rmSync(path.join(f.common, "nexus/proofs", `${record.proof!.slice("proof-v1:".length)}.json`));
  };
  drop(true);
  assert.equal(inspectGate(f.dir, undefined, f.home).reason, "match");
  drop(false);
  assert.equal(inspectGate(f.dir, undefined, f.home).reason, "proof_invalid");
});

test("a receipt that cannot be stored leaves the earlier receipt and its proof usable", (t) => {
  const f = fixture(t, BASE_FILES);
  writeFiles(f.dir, { "src/math.js": MATH_FIXED });
  const state = captureVerificationState(f.dir)!;
  assert.equal(recordVerification(f.dir, "npm test", state, f.home, undefined, evidenceFor(state)), true);
  const file = path.join(f.common, "nexus/worktrees.json");
  const proofs = path.join(f.common, "nexus/proofs");
  const before = fs.readdirSync(proofs);
  const registry = fs.readFileSync(file, "utf8");
  fs.renameSync(file, `${file}.kept`);
  fs.mkdirSync(file);
  let stored = false;
  try { stored = recordVerification(f.dir, "npm test", state, f.home, undefined, evidenceFor(state, { reviews: [] })); } catch { /* an unwritable registry may also throw */ }
  assert.equal(stored, false);
  fs.rmdirSync(file);
  fs.renameSync(`${file}.kept`, file);
  assert.equal(fs.readFileSync(file, "utf8"), registry);
  assert.ok(before.every((name) => fs.readdirSync(proofs).includes(name)), "the proof an existing receipt names stays");
  assert.equal(inspectGate(f.dir, undefined, f.home).reason, "match");
});
