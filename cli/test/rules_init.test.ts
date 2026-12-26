import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { executeInitCommand, planInit } from "../src/rules/init.js";
import { executeRulesCommand } from "../src/rules/command.js";
import { matchRulePath, parseRuleHeader } from "../src/rules/scope.js";
import { readRuleInventory } from "../src/rules/check_plan.js";
import { readOnlySlashAllowed } from "../src/sidecar.js";

function workspace(files: Record<string, string>, body: (root: string) => void): void {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-init-")));
  try {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    body(root);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const run = (root: string, args = "", patch: { trusted?: boolean; readOnly?: boolean } = {}) =>
  executeInitCommand(args, { workspace: root, trusted: true, readOnly: false, ...patch });
const tree = (root: string) => fs.readdirSync(root, { recursive: true }).map(String).sort();

const PROJECT = {
  "core/Cargo.toml": "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n",
  "core/build.rs": "fn main() { panic!(\"must not run\") }\n",
  "cli/package.json": JSON.stringify({ scripts: { test: "node --test", build: "tsc", deploy: "touch /deployed", lint: "eslint ." } }),
  "cli/package-lock.json": "{}",
  ".github/workflows/ci.yml": "jobs:\n  t:\n    steps:\n      - run: cargo test --manifest-path core/Cargo.toml\n      - run: echo ${{ secrets.TOKEN }}\n",
};

test("RULES4: the preview names each command's sources and writes nothing", () => workspace(PROJECT, (root) => {
  const before = tree(root);
  const result = run(root, "--preview", { trusted: false, readOnly: true });
  assert.equal(result.success, true);
  assert.deepEqual(tree(root), before);
  assert.match(result.output, /cargo test --manifest-path core\/Cargo\.toml {2}\(core\/Cargo\.toml, \.github\/workflows\/ci\.yml\)/);
  assert.match(result.output, /npm --prefix cli run lint {2}\(cli\/package\.json\)/);
  assert.doesNotMatch(result.output, /deploy|secrets\.TOKEN/);
  assert.match(result.output, /AGENTS\.local\.md/);
  assert.equal(run(root, "--preview").output, result.output, "the preview is the same every time");
}));

test("RULES4: --rules creates the files, requires no check, and a second run changes nothing", () => workspace({ ...PROJECT, "AGENTS.md": "mine\n" }, (root) => {
  const planned = planInit(root).files;
  assert.match(run(root, "--rules").output, /kept {5}AGENTS\.md.*\ncreated {2}\.nexus\/rules\/10-development\.md\ncreated {2}\.nexus\/rules\/20-tests\.md/);
  assert.equal(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8"), "mine\n");
  for (const file of planned.slice(1)) {
    assert.equal(fs.readFileSync(path.join(root, file.path), "utf8"), file.content, "what was previewed is what was written");
    const parsed = parseRuleHeader(file.content, file.path);
    assert.ok(parsed.ok && parsed.header.paths?.some((glob) => matchRulePath(glob, "core/src/lib.rs")) && parsed.header.paths.some((glob) => matchRulePath(glob, "cli/src/a.ts")));
  }
  const inventory = readRuleInventory({ workspace: root, homeDir: root, trusted: true });
  assert.deepEqual([inventory.requirements, inventory.problems], [[], []]);
  const before = tree(root).map((file) => [file, fs.statSync(path.join(root, file)).mtimeMs]);
  assert.equal(run(root, "--rules").success, true);
  assert.deepEqual(tree(root).map((file) => [file, fs.statSync(path.join(root, file)).mtimeMs]), before);
}));

test("RULES4: plain /init creates only a missing AGENTS.md and points at the rule files", () => workspace({}, (root) => {
  const result = run(root);
  assert.match(result.output, /created {2}AGENTS\.md[\s\S]*\/init --rules/);
  assert.match(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8"), /make build/);
  assert.equal(fs.existsSync(path.join(root, ".nexus")), false);
}));

test("RULES4: untrusted and read-only sessions create nothing, and an unknown option is refused", () => workspace({}, (root) => {
  for (const patch of [{ trusted: false }, { readOnly: true }]) assert.equal(run(root, "--rules", patch).success, false);
  assert.equal(run(root, "--force").success, false);
  assert.deepEqual(tree(root), []);
  assert.deepEqual(["--preview", "", "--rules"].map((args) => readOnlySlashAllowed("/init", args)), [true, false, false]);
}));

test("RULES4: a linked rules directory or file is never written through", () => workspace({ "outside/keep.txt": "x" }, (root) => {
  fs.symlinkSync(path.join(root, "outside"), path.join(root, ".nexus"));
  fs.symlinkSync(path.join(root, "outside", "new.md"), path.join(root, "AGENTS.md"));
  const result = run(root, "--rules");
  assert.equal(result.success, false);
  assert.match(result.output, /failed {3}\.nexus\/rules\/10-development\.md/);
  assert.deepEqual(fs.readdirSync(path.join(root, "outside")), ["keep.txt"]);
}));

test("RULES4: broken, linked and oversized manifests are reported and never guessed at", () => workspace({ "package.json": "{", "a/Cargo.toml": "[package", "b/package.json": "x".repeat(300_000) }, (root) => {
  fs.mkdirSync(path.join(root, "c"));
  fs.symlinkSync("/etc/hostname", path.join(root, "c", "package.json"));
  const plan = planInit(root);
  assert.deepEqual(plan.checks, []);
  assert.equal(plan.warnings.length, 4, plan.warnings.join("\n"));
}));

test("DX2: /rules list shows proposed checks with their sources until a rule requires them", () => workspace(PROJECT, (root) => {
  const list = () => executeRulesCommand("list", { workspace: root, homeDir: path.join(root, "home"), trusted: true }).output;
  assert.match(list(), /Proposed checks · not required[\s\S]*npm --prefix cli run test {2}from cli\/package\.json/);
  fs.mkdirSync(path.join(root, ".nexus/rules"), { recursive: true });
  fs.writeFileSync(path.join(root, ".nexus/rules/20-tests.md"), "---\nstage: test\nverify: [\"npm --prefix cli run test\"]\n---\nTest.\n");
  assert.doesNotMatch(list(), /npm --prefix cli run test {2}from/);
}));

test("RULES4: a linked workflows directory is reported and never read", () => {
  for (const linked of [".github", ".github/workflows"]) workspace({ "outside/workflows/ci.yml": PROJECT[".github/workflows/ci.yml"], "outside/ci.yml": PROJECT[".github/workflows/ci.yml"] }, (root) => {
    fs.mkdirSync(path.dirname(path.join(root, linked)), { recursive: true });
    fs.symlinkSync(path.join(root, "outside"), path.join(root, linked));
    const plan = planInit(root);
    assert.deepEqual(plan.checks, []);
    assert.deepEqual(plan.warnings, [`${linked}: not read, because it is a link or not a directory`]);
  });
});

test("RULES4: more checks than one header may hold are proposed as several valid headers", () => {
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`p${i}/package.json`, JSON.stringify({ scripts: { test: "t", lint: "l", typecheck: "c" } })]));
  workspace(files, (root) => {
    const content = planInit(root).files.find((file) => file.path === ".nexus/rules/20-tests.md")!.content;
    const lines = content.split("\n").filter((line) => line.startsWith("    verify: ")).map((line) => line.trim());
    assert.equal(lines.length, 2);
    const commands = lines.flatMap((line) => {
      const parsed = parseRuleHeader(`---\nstage: test\n${line}\n---\nTest.\n`, "20-tests.md");
      assert.ok(parsed.ok, line);
      return parsed.header.verify ?? [];
    });
    assert.equal(new Set(commands).size, 18);
  });
});
