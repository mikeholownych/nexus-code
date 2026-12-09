import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const INVENTORY = path.resolve("../docs/protocol/sdk_bypass_inventory.json");

const AUTHORITATIVE_COMPONENTS = [
  [1, "Rust TUI", "contract", ["core/src/bin/nexus_tui/sidecar.rs", "core/src/bin/nexus_tui/protocol.rs"]],
  [2, "Node REPL / nexus run", "bypass", ["cli/src/repl.ts", "cli/src/index.ts"]],
  [3, "ACP server nexus acp", "partial", ["cli/src/acp_stdio.ts"]],
  [4, "GitHub Action, run", "bypass", ["action/action.yml"]],
  [5, "GitHub Action, verify", "bypass", ["action/verify/action.yml"]],
  [6, "nexus run --output stream-json", "bypass", ["cli/src/stream_json.ts"]],
  [7, "Batch and team", "bypass", ["cli/src/batch.ts", "cli/src/batch_plan_execution.ts", "cli/src/team.ts"]],
  [8, "Background runner / jobs", "bypass", ["cli/src/background_cli.ts", "cli/src/core/job_runner.ts", "cli/src/core/job_worker.ts"]],
  [9, "Schedules and triggers", "indirect", ["cli/src/schedule_cli.ts", "cli/src/triggers_cli.ts", "cli/src/core/scheduler.ts", "cli/src/core/trigger_firer.ts"]],
  [10, "MCP server serve-mcp", "bypass", ["cli/src/mcp.ts"]],
  [11, "Unix-socket attach", "contract", ["cli/src/session_socket.ts", "examples/attach/attach.mjs"]],
  [12, "Embedding example", "contract", ["examples/embed/embed.mjs"]],
  [13, "Audit export", "undetermined", ["cli/src/audit_cli.ts"]],
] as const;

async function scanner() {
  return import("../src/sdk_bypass_inventory.js");
}

test("checked-in inventory maps every authoritative SDK.md §16.1 component exactly once", () => {
  const parsed = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
  assert.deepEqual(
    parsed.components.map((component: { id: number; name: string; classification: string; source_paths: string[] }) => [component.id, component.name, component.classification, component.source_paths]),
    AUTHORITATIVE_COMPONENTS,
  );
  const repo = path.resolve("..");
  for (const component of parsed.components as Array<{ name: string; source_paths: string[] }>) {
    for (const source of component.source_paths) assert.ok(fs.existsSync(path.join(repo, source)), `${component.name}: missing ${source}`);
  }
});

test("workflow discovery recurses into nested directories", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdk11-workflows-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".github/workflows/nested"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github/workflows/nested/release.yml"), "jobs:\n  check:\n    steps:\n      - run: nexus run --json\n");

  const { findWorkflowCandidates } = await scanner();
  assert.deepEqual(findWorkflowCandidates(root), [".github/workflows/nested/release.yml"]);
});

test("workflow command parsing catches quoted, multiline, variable, and workspace Nexus commands", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdk11-workflow-commands-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workflowDir = path.join(root, ".github/workflows");
  fs.mkdirSync(workflowDir, { recursive: true });
  fs.writeFileSync(path.join(workflowDir, "quoted.yml"), `jobs:\n  q:\n    steps:\n      - run: 'nexus run --json'\n`);
  fs.writeFileSync(path.join(workflowDir, "not-a-command.yml"), `jobs:\n  safe:\n    steps:\n      - run: echo "nexus run --json"\n`);
  fs.writeFileSync(path.join(workflowDir, "multiline.yml"), `jobs:\n  m:\n    steps:\n      - run: |\n          echo start\n          ./node_modules/.bin/nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "variable.yml"), `jobs:\n  v:\n    steps:\n      - run: "$NEXUS run --json"\n`);

  const { findWorkflowCandidates } = await scanner();
  assert.deepEqual(findWorkflowCandidates(root), [
    ".github/workflows/multiline.yml",
    ".github/workflows/quoted.yml",
    ".github/workflows/variable.yml",
  ]);
});

test("an unlisted candidate workflow is rejected, while an explicitly inventoried path passes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdk11-unlisted-workflow-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github/workflows/new-consumer.yml"), "jobs:\n  run:\n    steps:\n      - run: nexus verify --json\n");

  const { assertWorkflowCandidatesInventoried } = await scanner();
  assert.throws(() => assertWorkflowCandidatesInventoried(root, []), /new-consumer\.yml/);
  assert.doesNotThrow(() => assertWorkflowCandidatesInventoried(root, [".github/workflows/new-consumer.yml"]));
});

test("repository workflow and action commands match the checked-in candidate list", async () => {
  const { assertWorkflowCandidatesInventoried, findWorkflowCandidates } = await scanner();
  const repo = path.resolve("..");
  const inventory = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
  assert.deepEqual(findWorkflowCandidates(repo), inventory.workflow_candidates);
  assert.doesNotThrow(() => assertWorkflowCandidatesInventoried(repo, inventory.workflow_candidates));
});
