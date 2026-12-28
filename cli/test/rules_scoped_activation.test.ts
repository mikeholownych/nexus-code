/** RULES2: path-scoped rules reach the model when a file they cover is read or about to be edited. */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { ScopedRules, ruleTarget } from "../src/core/scoped_rules.js";
import { parseWorkflowStage } from "../src/rules/scope.js";
import { DEFAULT_CONTINUATION } from "../src/types.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { makeRepo, startGateway, type Reply } from "./helpers/fixtures.js";

const API_RULE = '---\npaths: ["src/api/**"]\n---\nPreserve the API error format.\n';
const TEST_RULE = "---\nstage: test\n---\nKeep test output quiet.\n";
const FILES = {
  "AGENTS.md": "Root guidance for everyone.\n",
  ".nexus/rules/20-api.md": API_RULE,
  ".nexus/rules/30-test.md": TEST_RULE,
  "src/api/router.js": "export const route = 1;\n",
  "docs/readme.md": "hello\n",
};

const read = (file: string): Reply => ({ kind: "tools", calls: [{ name: "read_file", args: { path: file } }] });
const write = (file: string, content: string): Reply => ({ kind: "tools", calls: [{ name: "write_file", args: { path: file, content, overwrite: true } }] });
const done: Reply = { kind: "text", content: "done" };

async function run(script: Reply[], extra: Record<string, unknown> = {}, files: Record<string, string> = FILES) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-scoped-rules-"));
  const previousHome = process.env.HOME;
  process.env.HOME = base;
  const repo = makeRepo(files);
  setWorkspaceTrusted(repo, true);
  const requests: any[] = [];
  const gateway = await startGateway((n, body) => { requests.push(structuredClone(body)); return script[n - 1] ?? done; });
  const agent = new AutonomousAgent({
    endpoint: gateway.url, model: "fixture", maxSteps: 8, temperature: 0, workspace: repo, shell: "bash",
    approvalMode: "auto", fullAccess: true, continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 }, ...extra,
  } as any);
  (agent as any).ui = new Proxy({}, { get: () => () => {} });
  try {
    await agent.runTurn("Please help.");
    const files = new Map(["notes.txt", "src/api/new.js"].filter((file) => fs.existsSync(path.join(repo, file))).map((file) => [file, fs.readFileSync(path.join(repo, file), "utf8")]));
    return { requests, stored: JSON.stringify(agent.getMessages()), files };
  } finally {
    agent.shutdown();
    await gateway.close();
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
}

const systemText = (request: any): string => request.messages.filter((m: any) => m.role === "system").map((m: any) => m.content).join("\n");
const toolResults = (request: any): string => request.messages.filter((m: any) => m.role === "tool").map((m: any) => m.content).join("\n");

test("a successful read of a covered file adds its rule to the next request only, and never to stored history", async () => {
  const { requests, stored } = await run([read("docs/readme.md"), read("src/api/router.js"), done]);
  assert.match(systemText(requests[0]), /Root guidance/);
  assert.doesNotMatch(systemText(requests[0]), /API error format/);
  assert.doesNotMatch(systemText(requests[1]), /API error format/, "an unrelated file does not activate the rule");
  assert.match(systemText(requests[2]), /API error format/);
  assert.ok(requests[2].messages[0].content.startsWith(requests[0].messages[0].content), "the startup prompt keeps its bytes");
  assert.doesNotMatch(stored, /API error format/);
});

test("a failed read does not activate a rule", async () => {
  const { requests } = await run([read("src/api/missing.js"), done]);
  assert.doesNotMatch(systemText(requests[1]), /API error format/);
});

test("an edit proposed before its rule was visible is held; the fresh proposal runs", async () => {
  const { requests, files } = await run([write("src/api/new.js", "first\n"), write("src/api/new.js", "second\n"), done]);
  assert.match(toolResults(requests[1]), /RULES_CONTEXT_UPDATED: write_file was not run/);
  assert.match(toolResults(requests[1]), /20-api\.md/);
  assert.match(systemText(requests[1]), /API error format/);
  assert.equal(files.get("src/api/new.js"), "second\n", "the stale proposal never ran");
});

test("an edit no scoped rule covers is not held", async () => {
  const { requests, files } = await run([write("notes.txt", "x\n"), done]);
  assert.doesNotMatch(toolResults(requests[1]), /RULES_CONTEXT_UPDATED/);
  assert.equal(files.has("notes.txt"), true);
});

test("a file a command changed activates the rule that covers it", async () => {
  const { requests } = await run([
    write("notes.txt", "x\n"),
    { kind: "tools", calls: [{ name: "run_command", args: { command: "printf 'y' > src/api/generated.js" } }] },
    done,
  ]);
  assert.doesNotMatch(systemText(requests[1]), /API error format/);
  assert.match(systemText(requests[2]), /API error format/);
});

test("the stage selects stage-scoped rules at startup", async () => {
  assert.doesNotMatch(systemText((await run([done])).requests[0]), /Keep test output quiet/);
  assert.match(systemText((await run([done], { rulesStage: "test" })).requests[0]), /Keep test output quiet/);
  assert.match(systemText((await run([done], { rulesStage: "release" })).requests[0]), /Keep test output quiet/);
  assert.throws(() => parseWorkflowStage("prod"), /--stage must be dev, test or release/);
});

test("a nested AGENTS.md applies once a file below it is read", async () => {
  const { requests } = await run([read("src/api/router.js"), done], {}, { ...FILES, "src/AGENTS.md": "Source tree guidance.\n" });
  assert.doesNotMatch(systemText(requests[0]), /Source tree guidance/);
  assert.match(systemText(requests[1]), /Source tree guidance/);
});

test("a rule that cannot fit holds an edit once, then lets it run with a warning", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-scoped-rules-"));
  try {
    fs.mkdirSync(path.join(base, ".nexus/rules"), { recursive: true });
    fs.writeFileSync(path.join(base, ".nexus/rules/big.md"), `---\npaths: ["a.txt"]\n---\n${"word ".repeat(9_000)}`);
    const rules = new ScopedRules();
    const input = { workspace: base, homeDir: path.join(base, "home"), trusted: true, availableInputTokens: 500 };
    rules.project(input);
    rules.admitted();
    assert.match(rules.holdEdit("write_file", { path: "a.txt" }, base, () => input) ?? "", /RULES_CONTEXT_UPDATED/);
    const section = rules.project(input);
    rules.admitted();
    assert.match(section.text ?? "", /big\.md applies here but was (left out|shortened)/);
    assert.equal(rules.holdEdit("write_file", { path: "a.txt" }, base, () => input), undefined);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("targets stay inside the workspace", () => {
  const root = path.resolve("workspace");
  assert.equal(ruleTarget(root, path.join("src", "a.ts")), "src/a.ts");
  assert.equal(ruleTarget(root, ".."), undefined);
  assert.equal(ruleTarget(root, path.join("..", "other")), undefined);
  assert.equal(ruleTarget(root, "..notes.md"), "..notes.md");
});

test("a rule edited after it was shown holds the next edit once and is shown again, startup rules included", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-scoped-rules-"));
  try {
    const file = path.join(base, ".nexus/rules/10-all.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "First version.\n");
    const input = { workspace: base, homeDir: path.join(base, "home"), trusted: true };
    const hold = (rules: ScopedRules) => rules.holdEdit("write_file", { path: "a.txt" }, base, () => input);
    const show = (rules: ScopedRules) => { const { text } = rules.project(input); rules.admitted(); return text ?? ""; };
    const scoped = new ScopedRules();
    show(scoped);
    assert.match(hold(scoped) ?? "", /RULES_CONTEXT_UPDATED/);
    assert.match(show(scoped), /First version/);
    const startup = new ScopedRules();
    startup.setStartup(new Map(scoped.project(input).resolution!.entries.map((entry) => [entry.id, entry.digest])));
    show(startup);
    for (const rules of [scoped, startup]) assert.equal(hold(rules), undefined);
    assert.doesNotMatch(show(startup), /First version/, "the startup prompt already holds it");
    fs.writeFileSync(file, "Second version.\n");
    for (const rules of [scoped, startup]) {
      assert.match(hold(rules) ?? "", /RULES_CONTEXT_UPDATED/);
      assert.match(show(rules), /Second version/);
      assert.equal(hold(rules), undefined);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
