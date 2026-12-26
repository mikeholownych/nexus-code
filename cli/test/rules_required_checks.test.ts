/** RULES3: checks that Markdown rules require are planned from the change, run before completion and signed into receipts. */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { AutonomousAgent } from "../src/agent.js";
import { planCandidateRuleChecks, captureRuleBaseline, checkoutRuleInventory } from "../src/core/rule_checks.js";
import { commandGate } from "../src/core/verifier_check.js";
import { parseCommandRules } from "../src/core/command_rules.js";
import { mergePolicies } from "../src/core/managed_policy.js";
import { planRuleChecks, readRuleInventory, ruleReceiptBinding, ruleReceiptProblem } from "../src/rules/check_plan.js";
import { DEFAULT_CONTINUATION } from "../src/types.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { runWorktreeCommand } from "../src/worktrunk/command.js";
import { readRegistry, writeRegistry } from "../src/worktrunk/registry.js";
import { captureVerificationState, inspectGate, recordVerification } from "../src/worktrunk/verification.js";
import { makeRepo, startGateway, type Reply } from "./helpers/fixtures.js";

const rule = (header: string): string => `---\n${header}\n---\nFollow the API contract.\n`;
const API = rule('paths: ["src/api/**"]\nstage: test\nverify:\n  - "node check-api.mjs"');
const RELEASE = rule('stage: release\nverify:\n  - "node check-release.mjs"');

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function workspaceWith(files: Record<string, string>): { root: string; home: string; cleanup: () => void } {
  const base = tempDir("nexus-rule-checks-");
  const root = path.join(base, "repo");
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return { root, home: path.join(base, "home"), cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

const inventoryOf = (w: { root: string; home: string }) => readRuleInventory({ workspace: w.root, homeDir: w.home, trusted: true });

test("only rules that cover the change, at a stage that includes them, add checks; shared commands run once", () => {
  const w = workspaceWith({
    ".nexus/rules/10-api.md": API,
    ".nexus/rules/20-also.md": rule('paths: ["src/**"]\nstage: test\nverify:\n  - "node check-api.mjs"'),
    ".nexus/rules/30-release.md": RELEASE,
  });
  try {
    const current = inventoryOf(w);
    const plan = (stage: "test" | "release", targets: string[]) => planRuleChecks({ stage, current, baseline: current, targets, targetsComplete: true });
    assert.deepEqual(plan("test", ["docs/a.md"]).checks, []);
    assert.equal(plan("test", ["docs/a.md"]).requiresProof, true);
    const api = plan("test", ["src/api/router.js"]);
    assert.deepEqual(api.checks.map((check) => check.command), ["node check-api.mjs"]);
    assert.deepEqual(api.checks[0].sources, [".nexus/rules/10-api.md", ".nexus/rules/20-also.md"]);
    assert.deepEqual(plan("release", ["src/api/router.js"]).checks.map((check) => check.command), ["node check-api.mjs", "node check-release.mjs"], "a release keeps its test checks");
  } finally { w.cleanup(); }
});

test("removing, editing or breaking a rule that covers the change blocks the plan", () => {
  const w = workspaceWith({ ".nexus/rules/10-api.md": API });
  const file = path.join(w.root, ".nexus/rules/10-api.md");
  try {
    const baseline = inventoryOf(w);
    const codes = (targets: string[]) => planRuleChecks({ stage: "test", current: inventoryOf(w), baseline, targets, targetsComplete: true }).problems.map((item) => item.code);
    assert.deepEqual(codes(["src/api/a.js"]), []);
    fs.writeFileSync(file, API.replace("node check-api.mjs", "true"));
    assert.deepEqual(codes(["src/api/a.js"]), ["RULE_PLAN_CHANGED"]);
    assert.deepEqual(codes(["docs/a.md"]), [], "a rule that never covered the change does not block it");
    fs.rmSync(file);
    assert.deepEqual(codes(["src/api/a.js"]), ["RULE_PLAN_CHANGED"]);
    fs.writeFileSync(file, "---\nverify: broken\n---\n");
    assert.ok(codes(["src/api/a.js"]).includes("RULE_INVENTORY_INCOMPLETE"));
  } finally { w.cleanup(); }
});

test("an unknown change list blocks only when a rule depends on it", () => {
  const w = workspaceWith({ ".nexus/rules/10-api.md": API });
  const plain = workspaceWith({ ".nexus/rules/10-all.md": rule('stage: test\nverify:\n  - "true"') });
  try {
    const codes = (x: typeof w) => { const current = inventoryOf(x); return planRuleChecks({ stage: "test", current, baseline: current, targets: [], targetsComplete: false }).problems.map((item) => item.code); };
    assert.deepEqual(codes(w), ["RULE_TARGETS_INCOMPLETE"]);
    assert.deepEqual(codes(plain), []);
  } finally { w.cleanup(); plain.cleanup(); }
});

test("a receipt statement is current only for the same rules", () => {
  const w = workspaceWith({ ".nexus/rules/10-api.md": API });
  try {
    const current = inventoryOf(w);
    const plan = planRuleChecks({ stage: "test", current, baseline: current, targets: ["src/api/a.js"], targetsComplete: true });
    const binding = ruleReceiptBinding(plan, [{ checkId: plan.checks[0].checkId, outputSha256: "a".repeat(64) }]);
    assert.equal(ruleReceiptProblem(binding, current), undefined);
    assert.equal(ruleReceiptProblem(undefined, current), "rules_proof_missing");
    assert.equal(ruleReceiptProblem("rules-v1:test:nonsense", current), "rules_stale");
    fs.mkdirSync(path.join(w.home, ".nexus/rules"), { recursive: true });
    fs.writeFileSync(path.join(w.home, ".nexus/rules/global.md"), RELEASE);
    assert.equal(ruleReceiptProblem(binding, inventoryOf(w)), "rules_stale", "a new global rule leaves the Git tree unchanged and still ends the proof");
  } finally { w.cleanup(); }
});

test("without a recorded baseline, a rule file that differs from its commit blocks the plan", () => {
  const previousHome = process.env.HOME;
  const home = tempDir("nexus-rule-home-");
  process.env.HOME = home;
  const repo = makeRepo({ ".nexus/rules/10-api.md": API, "src/api/a.js": "1\n" });
  try {
    setWorkspaceTrusted(repo, true);
    const baseline = captureRuleBaseline(repo, home);
    fs.writeFileSync(path.join(repo, "src/api/a.js"), "2\n");
    const plan = (base?: typeof baseline) => planCandidateRuleChecks({ workspace: repo, homeDir: home, stage: "test", baseline: base, touched: { targets: [], complete: true } });
    assert.deepEqual(plan(baseline).checks.map((check) => check.command), ["node check-api.mjs"], "the change is found through Git, not only through tools");
    assert.deepEqual(plan().problems, []);
    fs.appendFileSync(path.join(repo, ".nexus/rules/10-api.md"), "more\n");
    assert.deepEqual(plan().problems.map((item) => item.code), ["RULE_PLAN_CHANGED"]);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("without a recorded baseline, removing the last rule that required a check blocks; prose rules do not", () => {
  const previousHome = process.env.HOME;
  const home = tempDir("nexus-rule-home-");
  process.env.HOME = home;
  const repo = makeRepo({ ".nexus/rules/10-api.md": API, ".nexus/rules/20-prose.md": "Write short sentences.\n", "src/api/a.js": "1\n" });
  try {
    setWorkspaceTrusted(repo, true);
    const codes = () => planCandidateRuleChecks({ workspace: repo, homeDir: home, stage: "test", baseline: undefined, touched: { targets: [], complete: true } }).problems.map((item) => item.code);
    const file = path.join(repo, ".nexus/rules/10-api.md");
    for (const weakened of [undefined, "Only prose now.\n"]) {
      if (weakened) fs.writeFileSync(file, weakened); else fs.rmSync(file);
      assert.deepEqual(codes(), ["RULE_PLAN_CHANGED"]);
    }
    execFileSync("git", ["rm", "-qf", ".nexus/rules/10-api.md"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "drop the rule"], { cwd: repo });
    fs.appendFileSync(path.join(repo, ".nexus/rules/20-prose.md"), "More.\n");
    fs.writeFileSync(path.join(repo, ".nexus/rules/30-new.md"), "New prose.\n");
    assert.deepEqual(codes(), []);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const READ: Reply = { kind: "tools", calls: [{ name: "read_file", args: { path: "src/api/a.js" } }] };
const EDIT = (content: string): Reply => ({ kind: "tools", calls: [{ name: "write_file", args: { path: "src/api/a.js", content, overwrite: true } }] });
const DONE: Reply = { kind: "tools", calls: [{ name: "task_completed", args: { summary: "done" } }] };

async function complete(script: Reply[], options: { files?: Record<string, string>; config?: Record<string, unknown>; commandRules?: unknown[]; confirm?: (tool: string, args: any, signal?: AbortSignal, options?: { requireOperatorDecision?: boolean }) => Promise<boolean> } = {}) {
  const previousHome = process.env.HOME;
  const home = tempDir("nexus-rule-home-");
  process.env.HOME = home;
  const repo = makeRepo({
    ".nexus/rules/10-api.md": API,
    "check-api.mjs": 'import fs from "node:fs"; const ok = fs.readFileSync("src/api/a.js", "utf8").includes("good"); console.log(ok ? "api ok" : "error: api contract broken"); process.exit(ok ? 0 : 1);\n',
    "src/api/a.js": "exports.v = 'old';\n",
    ...options.files,
  });
  setWorkspaceTrusted(repo, true);
  if (options.commandRules) {
    fs.mkdirSync(path.join(home, ".config/nexus"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config/nexus/command_rules.json"), JSON.stringify({ version: 1, rules: options.commandRules }));
  }
  const requests: any[] = [];
  const gateway = await startGateway((n, body) => { requests.push(structuredClone(body)); return script[n - 1] ?? { kind: "text", content: "stopping" }; });
  const agent = new AutonomousAgent({
    endpoint: gateway.url, model: "fixture", maxSteps: 8, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true,
    authoritativeVerifierCommand: "node -e 0", continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 }, ...options.config,
  } as any);
  (agent as any).ui = new Proxy({}, { get: () => () => {} });
  try {
    const turn = await agent.runTurn("Improve the api module.", options.confirm as any);
    const tools = requests.at(-1)?.messages.filter((m: any) => m.role === "tool").map((m: any) => m.content).join("\n") ?? "";
    return { turn, tools, evidence: agent.getLastTurnResult()?.verification };
  } finally {
    agent.shutdown();
    await gateway.close();
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("a failing rule check refuses completion although the verifier passed; the fixed change completes", { timeout: 60_000 }, async () => {
  const { evidence } = await complete([READ, EDIT("bad\n"), DONE, EDIT("good\n"), DONE]);
  assert.equal(evidence?.ruleChecks?.status, "PASSED");
  assert.deepEqual(evidence?.ruleChecks?.checks.map((check) => [check.command, check.status]), [["node check-api.mjs", "PASSED"]]);

  const failed = await complete([READ, EDIT("bad\n"), DONE]);
  assert.match(failed.tools, /RULE_CHECK_FAILED[\s\S]*api contract broken/);
  assert.equal(failed.evidence?.status, "FAILED", "the verifier's own pass cannot stand for the turn");
});

test("a change cannot drop its own check by editing the rule", { timeout: 60_000 }, async () => {
  const { tools, evidence } = await complete([
    READ, EDIT("bad\n"),
    { kind: "tools", calls: [{ name: "run_command", args: { command: "rm .nexus/rules/10-api.md" } }] },
    DONE,
  ]);
  assert.match(tools, /RULE_PLAN_CHANGED/);
  assert.notEqual(evidence?.status, "PASSED");
});

test("a denied rule check leaves the work unverified", { timeout: 60_000 }, async () => {
  const asked: string[] = [];
  const { tools, evidence } = await complete([READ, EDIT("good\n"), DONE], {
    config: { approvalMode: "review", fullAccess: false },
    confirm: async (tool, args) => { if (tool === "verifier") asked.push(args.command); return !(tool === "verifier" && args.command === "node check-api.mjs"); },
  });
  assert.ok(asked.includes("node check-api.mjs"), "the rule's command is shown for approval");
  assert.match(tools, /RULE_CHECK_UNAPPROVED/);
  assert.equal(evidence?.ruleChecks?.reason, "RULE_CHECK_UNAPPROVED");
});

test("a worktree receipt without current rule proof does not open the merge gate", () => {
  const root = tempDir("nexus-rule-gate-");
  const repo = path.join(root, "proj");
  const home = path.join(root, "home");
  const previousHome = process.env.HOME;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  fs.mkdirSync(path.join(repo, ".nexus/rules"), { recursive: true });
  fs.mkdirSync(home);
  process.env.HOME = home;
  try {
    fs.writeFileSync(path.join(repo, ".nexus/rules/10-api.md"), API);
    git(repo, "init", "-q", "-b", "main");
    for (const [key, value] of [["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"], ["maintenance.auto", "false"]]) git(repo, "config", key, value);
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "init");
    setWorkspaceTrusted(repo, true);
    const made = runWorktreeCommand(["switch", "-c", "feat/r", "--no-copy"], { cwd: repo, home, readOnly: false });
    assert.equal(made.success, true, made.output);
    const dir = path.join(repo, ".nexus/worktrees/feat-r");
    fs.mkdirSync(path.join(dir, "src/api"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/api/a.js"), "1\n");
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "api");
    assert.equal(recordVerification(dir, "npm test", undefined, home), false, "a receipt that ignores the rules is not issued");

    const plan = planCandidateRuleChecks({ workspace: dir, homeDir: home, stage: "test", baseline: undefined, touched: { targets: [], complete: true } });
    assert.deepEqual(plan.checks.map((check) => check.command), ["node check-api.mjs"], "commits made before the session count");
    const binding = ruleReceiptBinding(plan, [{ checkId: plan.checks[0].checkId, outputSha256: "b".repeat(64) }]);
    assert.equal(recordVerification(dir, "npm test", captureVerificationState(dir), home, binding), true);
    assert.equal(inspectGate(dir, undefined, home).reason, "match");

    const common = path.join(repo, ".git");
    const { registry } = readRegistry(common);
    const signed = registry.verifications![0];
    writeRegistry(common, { ...registry, verifications: [{ ...signed, rules: undefined }] });
    assert.equal(inspectGate(dir, undefined, home).reason, "signature_invalid", "the statement cannot be removed from a signed receipt");
    writeRegistry(common, registry);

    fs.mkdirSync(path.join(home, ".nexus/rules"), { recursive: true });
    fs.writeFileSync(path.join(home, ".nexus/rules/global.md"), RELEASE);
    assert.equal(inspectGate(dir, undefined, home).reason, "rules_stale");
    assert.notEqual(checkoutRuleInventory(dir, home).digest, plan.inventoryDigest);
    assert.equal(runWorktreeCommand(["merge"], { cwd: dir, home, readOnly: false }).success, false);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the operator's command rules apply to rule checks in every approval mode", { timeout: 60_000 }, async () => {
  const commandRule = (decision: string) => [{ prefix: ["node", "check-api.mjs"], decision, match: ["node check-api.mjs"] }];
  const asked: string[] = [];
  const confirm = async (tool: string, args: any) => { if (tool === "verifier") asked.push(args.command); return true; };

  const forbidden = await complete([READ, EDIT("good\n"), DONE], { commandRules: commandRule("forbidden"), confirm });
  assert.match(forbidden.tools, /RULE_CHECK_UNAPPROVED[\s\S]*command rule 1 forbids it/);
  assert.deepEqual(forbidden.evidence?.ruleChecks?.checks.map((check) => check.status), ["UNAPPROVED"]);
  assert.deepEqual(asked, [], "a forbidden command is not offered for approval");

  const prompted = await complete([READ, EDIT("good\n"), DONE], { commandRules: commandRule("prompt"), confirm });
  assert.deepEqual(asked, ["node check-api.mjs"], "a full-access run still asks");
  assert.equal(prompted.evidence?.ruleChecks?.status, "PASSED");

  // The terminal in auto mode and the TUI after "always" answer yes themselves unless the operator must decide; this operator declines.
  const autoApproving = async (tool: string, _args: any, _signal?: AbortSignal, options?: { requireOperatorDecision?: boolean }) => tool !== "verifier" || options?.requireOperatorDecision !== true;
  const declined = await complete([READ, EDIT("good\n"), DONE], { commandRules: commandRule("prompt"), confirm: autoApproving });
  assert.equal(declined.evidence?.ruleChecks?.reason, "RULE_CHECK_UNAPPROVED", "a front end that approves everything does not answer for the operator");
  const ordinary = await complete([READ, EDIT("good\n"), DONE], { config: { approvalMode: "review", fullAccess: false }, confirm: autoApproving });
  assert.equal(ordinary.evidence?.ruleChecks?.status, "PASSED", "a check no command rule covers still accepts the front end's own approval");

  const unattended = await complete([READ, EDIT("good\n"), DONE], { commandRules: commandRule("prompt") });
  assert.equal(unattended.evidence?.ruleChecks?.reason, "RULE_CHECK_UNAPPROVED", "with nobody to ask it does not run");
});

test("a verifier pass whose output was not read to its end does not stand in for a rule's own run", { timeout: 60_000 }, async () => {
  const config = { authoritativeVerifierCommand: "node check-api.mjs" };
  const quiet = await complete([READ, EDIT("good\n"), DONE], { files: { "check-api.mjs": 'console.log("ok");\n' }, config });
  assert.deepEqual(quiet.evidence?.ruleChecks?.checks.map((check) => check.reused), [true], quiet.tools);
  // A process left behind keeps the output open, so it is never read to its end.
  const open = await complete([READ, EDIT("good\n"), DONE], {
    files: { "check-api.mjs": 'import { spawn } from "node:child_process"; console.log("ok"); spawn("sleep", ["20"], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref();\n' }, config,
  });
  assert.notEqual(open.evidence?.ruleChecks?.checks[0]?.reused, true);
  assert.notEqual(open.evidence?.ruleChecks?.status, "PASSED");
});

test("the stricter of managed policy and the operator's command rules decides a rule check", () => {
  const open = mergePolicies();
  const managed = (kind: "forbid" | "prompt") => ({ ...open, commands: { ...open.commands, [kind]: { values: ["npm run lint"], items: [{ value: "npm run lint", source: { tier: "system" as const, key: `commands.${kind}` } }] } } });
  const operator = (decision: string) => parseCommandRules({ version: 1, rules: [{ prefix: ["npm", "run"], decision, match: ["npm run lint"] }] });
  const gate = (policy: typeof open, decision: string) => commandGate(policy, operator(decision), "true && npm run lint").decision;
  assert.equal(gate(open, "allow"), "none");
  assert.equal(gate(open, "prompt"), "prompt");
  assert.equal(gate(open, "forbidden"), "forbidden");
  assert.equal(gate(managed("prompt"), "allow"), "prompt");
  assert.equal(gate(managed("prompt"), "forbidden"), "forbidden");
  assert.equal(gate(managed("forbid"), "allow"), "forbidden");
});
