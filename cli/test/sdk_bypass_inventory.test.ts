import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const INVENTORY = path.resolve("../docs/protocol/sdk_bypass_inventory.json");

async function scanner() {
  return import("../src/sdk_bypass_inventory.js");
}

test("checked-in inventory maps every authoritative SDK.md §16.1 component exactly once", async () => {
  const parsed = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
  const { parseSdkInventorySpec } = await scanner();
  const spec = fs.readFileSync(path.resolve("../docs/v1.4.0/SDK.md"), "utf8");
  assert.deepEqual(
    parsed.components.map((component: { id: number; name: string; classification: string; source_paths: string[] }) => [component.id, component.name, component.classification, component.source_paths]),
    parseSdkInventorySpec(spec).map((component: { id: number; name: string; classification: string; source_paths: string[] }) => [component.id, component.name, component.classification, component.source_paths]),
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
  fs.writeFileSync(path.join(workflowDir, "assignment-substitution.yml"), `jobs:\n  s:\n    steps:\n      - run: |\n          version=$(nexus --version)\n`);
  fs.writeFileSync(path.join(workflowDir, "quoted-substitution.yml"), `jobs:\n  s:\n    steps:\n      - run: |\n          echo "$(nexus verify --json)"\n`);
  fs.writeFileSync(path.join(workflowDir, "backtick-substitution.yml"), `jobs:\n  s:\n    steps:\n      - run: |\n          version=\`nexus --version\`\n`);
  fs.writeFileSync(path.join(workflowDir, "npx-yes.yml"), `jobs:\n  s:\n    steps:\n      - run: npx --yes nexus verify --json\n`);
  fs.writeFileSync(path.join(workflowDir, "npm-exec.yml"), `jobs:\n  s:\n    steps:\n      - run: npm exec --yes -- nexus verify --json\n`);
  fs.writeFileSync(path.join(workflowDir, "npm-prefix-exec.yml"), `jobs:\n  s:\n    steps:\n      - run: npm --prefix . exec --yes -- nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "npm-silent-exec.yml"), `jobs:\n  s:\n    steps:\n      - run: npm --silent exec --yes -- nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "npm-workspace-exec.yml"), `jobs:\n  s:\n    steps:\n      - run: npm --workspace packages/cli exec --yes -- nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "npm-script-shell-exec.yml"), `jobs:\n  s:\n    steps:\n      - run: npm --script-shell /bin/bash exec --yes -- nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "node-cli-bin.yml"), `jobs:\n  s:\n    steps:\n      - run: node cli/bin/nexus.js run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "node-import-cli.yml"), `jobs:\n  s:\n    steps:\n      - run: node --import tsx cli/src/index.ts run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "node-require-cli.yml"), `jobs:\n  s:\n    steps:\n      - run: node --require ./loader.cjs cli/bin/nexus.js run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "direct-cli-bin.yml"), `jobs:\n  s:\n    steps:\n      - run: ./cli/bin/nexus.js run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "pnpm-exec.yml"), `jobs:\n  s:\n    steps:\n      - run: pnpm exec nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "pnpm-dlx.yml"), `jobs:\n  s:\n    steps:\n      - run: pnpm dlx nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "yarn-dlx.yml"), `jobs:\n  s:\n    steps:\n      - run: yarn dlx nexus run --json\n`);
  const actionDir = path.join(root, "custom-action");
  fs.mkdirSync(actionDir, { recursive: true });
  fs.writeFileSync(path.join(actionDir, "action.yaml"), `runs:\n  using: composite\n  steps:\n    - run: nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "yarn-run.yml"), `jobs:\n  s:\n    steps:\n      - run: yarn run nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "npm-start-cli.yml"), `jobs:\n  s:\n    steps:\n      - working-directory: cli\n        run: npm start -- run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "node-dist-cli.yml"), `jobs:\n  s:\n    steps:\n      - working-directory: cli\n        run: node dist/index.js run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "npm-exec-other.yml"), `jobs:\n  s:\n    steps:\n      - run: npm exec --yes -- echo harmless\n`);
  fs.writeFileSync(path.join(workflowDir, "single-quoted-literal.yml"), `jobs:\n  s:\n    steps:\n      - run: echo '$(nexus run --json)'\n`);
  fs.writeFileSync(path.join(workflowDir, "keep-chomp.yml"), `jobs:\n  s:\n    steps:\n      - run: |+\n          nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "strip-chomp.yml"), `jobs:\n  s:\n    steps:\n      - run: |-\n          nexus run --json\n`);
  fs.writeFileSync(path.join(workflowDir, "bash-c.yml"), `jobs:\n  s:\n    steps:\n      - run: bash -c 'nexus run --json'\n`);
  fs.writeFileSync(path.join(workflowDir, "bash-c-flags.yml"), `jobs:\n  s:\n    steps:\n      - run: bash -euo pipefail -c 'nexus run --json'\n`);
  fs.writeFileSync(path.join(workflowDir, "dynamic-shell-source.yml"), `jobs:\n  s:\n    steps:\n      - run: bash -c "$COMMAND"\n`);
  fs.writeFileSync(path.join(workflowDir, "dynamic-eval.yml"), `jobs:\n  s:\n    steps:\n      - run: sh -c 'eval "$COMMAND"'\n`);
  fs.writeFileSync(path.join(workflowDir, "busybox-shell.yml"), `jobs:\n  s:\n    steps:\n      - run: busybox sh -c 'nexus run --json'\n`);
  fs.writeFileSync(path.join(workflowDir, "sh-c.yml"), `jobs:\n  s:\n    steps:\n      - run: sh -c 'nexus verify --json'\n`);
  fs.writeFileSync(path.join(workflowDir, "shell-script.yml"), `jobs:\n  s:\n    steps:\n      - run: bash scripts/verify.sh\n`);
  fs.writeFileSync(path.join(workflowDir, "sourced-shell-script.yml"), `jobs:\n  s:\n    steps:\n      - run: bash scripts/entry.sh\n`);
  fs.writeFileSync(path.join(workflowDir, "unknown-shell-script.yml"), `jobs:\n  s:\n    steps:\n      - run: bash scripts/not-in-tree.sh\n`);
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, "scripts/verify.sh"), "#!/usr/bin/env bash\nnexus verify --json\n");
  fs.writeFileSync(path.join(root, "scripts/entry.sh"), "#!/usr/bin/env bash\nsource scripts/verify.sh\n");
  fs.writeFileSync(path.join(root, "scripts/harmless.sh"), "#!/usr/bin/env bash\necho harmless\n");
  fs.writeFileSync(path.join(workflowDir, "harmless-shell-script.yml"), `jobs:\n  s:\n    steps:\n      - run: bash scripts/harmless.sh\n`);

  const { findWorkflowCandidates } = await scanner();
  assert.deepEqual(findWorkflowCandidates(root), [
    ".github/workflows/assignment-substitution.yml",
    ".github/workflows/backtick-substitution.yml",
    ".github/workflows/bash-c-flags.yml",
    ".github/workflows/bash-c.yml",
    ".github/workflows/busybox-shell.yml",
    ".github/workflows/direct-cli-bin.yml",
    ".github/workflows/dynamic-eval.yml",
    ".github/workflows/dynamic-shell-source.yml",
    ".github/workflows/keep-chomp.yml",
    ".github/workflows/multiline.yml",
    ".github/workflows/node-cli-bin.yml",
    ".github/workflows/node-dist-cli.yml",
    ".github/workflows/node-import-cli.yml",
    ".github/workflows/node-require-cli.yml",
    ".github/workflows/npm-exec.yml",
    ".github/workflows/npm-prefix-exec.yml",
    ".github/workflows/npm-script-shell-exec.yml",
    ".github/workflows/npm-silent-exec.yml",
    ".github/workflows/npm-start-cli.yml",
    ".github/workflows/npm-workspace-exec.yml",
    ".github/workflows/npx-yes.yml",
    ".github/workflows/pnpm-dlx.yml",
    ".github/workflows/pnpm-exec.yml",
    ".github/workflows/quoted-substitution.yml",
    ".github/workflows/quoted.yml",
    ".github/workflows/sh-c.yml",
    ".github/workflows/shell-script.yml",
    ".github/workflows/sourced-shell-script.yml",
    ".github/workflows/strip-chomp.yml",
    ".github/workflows/unknown-shell-script.yml",
    ".github/workflows/variable.yml",
    ".github/workflows/yarn-dlx.yml",
    ".github/workflows/yarn-run.yml",
    "custom-action/action.yaml",
  ]);
});

test("flow-style workflow run commands and escaped run keys fail closed", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdk11-flow-workflow-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workflowDir = path.join(root, ".github/workflows");
  fs.mkdirSync(workflowDir, { recursive: true });
  const flowWorkflow = ".github/workflows/flow-run.yml";
  fs.writeFileSync(path.join(root, flowWorkflow), `jobs: { build: { runs-on: ubuntu-latest, steps: [{ run: "node cli/bin/nexus.js verify --json" }] } }\n`);
  const escapedFlowWorkflow = ".github/workflows/escaped-flow-run.yml";
  fs.writeFileSync(path.join(root, escapedFlowWorkflow), `jobs: { build: { steps: [{ "r\\u0075n": "node cli/bin/nexus.js verify --json" }] } }\n`);
  const escapedBlockWorkflow = ".github/workflows/escaped-block-run.yml";
  fs.writeFileSync(path.join(root, escapedBlockWorkflow), `jobs:\n  build:\n    steps:\n      - "r\\u0075n": "node cli/bin/nexus.js verify --json"\n`);
  const explicitFlowWorkflow = ".github/workflows/explicit-flow-run.yml";
  fs.writeFileSync(path.join(root, explicitFlowWorkflow), `jobs: { build: { steps: [{ ? run : "node cli/bin/nexus.js verify --json" }] } }\n`);
  const taggedFlowWorkflow = ".github/workflows/tagged-flow-run.yml";
  fs.writeFileSync(path.join(root, taggedFlowWorkflow), `jobs: { build: { steps: [{ !!str run: "node cli/bin/nexus.js verify --json" }] } }\n`);
  const anchoredTaggedSequenceWorkflow = ".github/workflows/anchored-tagged-sequence-run.yml";
  fs.writeFileSync(path.join(root, anchoredTaggedSequenceWorkflow), `jobs:\n  build:\n    steps:\n      - &options !!str run: "node cli/bin/nexus.js verify --json"\n`);
  const anchoredFlowWorkflow = ".github/workflows/anchored-flow-run.yml";
  fs.writeFileSync(path.join(root, anchoredFlowWorkflow), `jobs: { build: { steps: [{ &options run: "node cli/bin/nexus.js verify --json" }] } }\n`);
  const benignExplicitFlowWorkflow = ".github/workflows/benign-explicit-flow-key.yml";
  fs.writeFileSync(path.join(root, benignExplicitFlowWorkflow), `jobs: { build: { steps: [{ ? name : "step label", uses: actions/checkout@v4 }] } }\n`);
  const benignMultilinePreloadWorkflow = ".github/workflows/benign-multiline-node-options.yml";
  fs.writeFileSync(path.join(root, benignMultilinePreloadWorkflow), `env: {\n  NODE_OPTIONS: --max-old-space-size=4096\n}\njobs:\n  build:\n    steps:\n      - run: echo setup\n`);
  const benignTaggedNodeOptionsWorkflow = ".github/workflows/benign-tagged-node-options.yml";
  fs.writeFileSync(path.join(root, benignTaggedNodeOptionsWorkflow), `env: { !!str NODE_OPTIONS: --max-old-space-size=4096 }\njobs:\n  build:\n    steps:\n      - run: echo setup\n`);
  const benignAnchoredNodeOptionsWorkflow = ".github/workflows/benign-anchored-node-options.yml";
  fs.writeFileSync(path.join(root, benignAnchoredNodeOptionsWorkflow), `env:\n  &options NODE_OPTIONS: --max-old-space-size=4096\njobs:\n  build:\n    steps:\n      - run: echo setup\n`);
  const benignCombinedNodeOptionsWorkflow = ".github/workflows/benign-combined-node-options.yml";
  fs.writeFileSync(path.join(root, benignCombinedNodeOptionsWorkflow), `env: { &options !!str NODE_OPTIONS: --max-old-space-size=4096 }\njobs:\n  build:\n    steps:\n      - run: echo setup\n`);
  const splitFlowWorkflow = ".github/workflows/split-flow-run.yml";
  fs.writeFileSync(path.join(root, splitFlowWorkflow), `jobs: { build: { steps: [{ run\n: "node cli/bin/nexus.js verify --json" }] } }\n`);
  const explicitSplitFlowWorkflow = ".github/workflows/explicit-split-flow-run.yml";
  fs.writeFileSync(path.join(root, explicitSplitFlowWorkflow), `jobs: { build: { steps: [{ ? run\n: "node cli/bin/nexus.js verify --json" }] } }\n`);
  const explicitSequenceWorkflow = ".github/workflows/explicit-sequence-run.yml";
  fs.writeFileSync(path.join(root, explicitSequenceWorkflow), `jobs:\n  build:\n    steps:\n      - ? run\n        : "node cli/bin/nexus.js verify --json"\n`);
  const decoratedExplicitSequenceWorkflow = ".github/workflows/decorated-explicit-sequence-run.yml";
  fs.writeFileSync(path.join(root, decoratedExplicitSequenceWorkflow), `jobs:\n  build:\n    steps:\n      - ? !!str run\n        : "node cli/bin/nexus.js verify --json"\n`);
  const decoratedExplicitFlowWorkflow = ".github/workflows/decorated-explicit-flow-run.yml";
  fs.writeFileSync(path.join(root, decoratedExplicitFlowWorkflow), `jobs: { build: { steps: [{ ? !!str run : "node cli/bin/nexus.js verify --json" }] } }\n`);
  const benignDecoratedExplicitBlockWorkflow = ".github/workflows/benign-decorated-explicit-block.yml";
  fs.writeFileSync(path.join(root, benignDecoratedExplicitBlockWorkflow), `jobs:\n  build:\n    steps:\n      - ? !!str name\n        : "step label"\n`);
  const benignDecoratedExplicitFlowWorkflow = ".github/workflows/benign-decorated-explicit-flow.yml";
  fs.writeFileSync(path.join(root, benignDecoratedExplicitFlowWorkflow), `jobs: { build: { steps: [{ ? !!str name : "step label", uses: actions/checkout@v4 }] } }\n`);
  const escapedSplitFlowWorkflow = ".github/workflows/escaped-split-flow-run.yml";
  fs.writeFileSync(path.join(root, escapedSplitFlowWorkflow), `jobs: { build: { steps: [{ "r\\u0075n"\n: "node cli/bin/nexus.js verify --json" }] } }\n`);
  const hexFlowWorkflow = ".github/workflows/hex-flow-run.yml";
  fs.writeFileSync(path.join(root, hexFlowWorkflow), `jobs: { build: { steps: [{ "\\x72un": "node cli/bin/nexus.js verify --json" }] } }\n`);
  const hexBlockWorkflow = ".github/workflows/hex-block-run.yml";
  fs.writeFileSync(path.join(root, hexBlockWorkflow), `jobs:\n  build:\n    steps:\n      - "\\x72un": "node cli/bin/nexus.js verify --json"\n`);
  const benignQuotedWorkflow = ".github/workflows/benign-multiline-quote.yml";
  fs.writeFileSync(path.join(root, benignQuotedWorkflow), `jobs: { build: { name: "quoted\n  { run: text }", steps: [] } }\n`);
  const benignBlockScalarWorkflow = ".github/workflows/benign-block-scalar.yml";
  fs.writeFileSync(path.join(root, benignBlockScalarWorkflow), `jobs:\n  build:\n    steps:\n      - run: |\n          echo "quoted\n          { run: text }\n`);
  const sequenceAnchorWorkflow = ".github/workflows/sequence-anchor-run.yml";
  fs.writeFileSync(path.join(root, sequenceAnchorWorkflow), `jobs:\n  build:\n    steps:\n      - &options run: "node cli/bin/nexus.js verify --json"\n`);
  const sequenceTaggedWorkflow = ".github/workflows/sequence-tagged-run.yml";
  fs.writeFileSync(path.join(root, sequenceTaggedWorkflow), `jobs:\n  build:\n    steps:\n      - !!str run: "node cli/bin/nexus.js verify --json"\n`);
  const benignAnchorWorkflow = ".github/workflows/benign-sequence-anchor.yml";
  fs.writeFileSync(path.join(root, benignAnchorWorkflow), `jobs:\n  build:\n    steps:\n      - &checkout uses: actions/checkout@v4\n`);
  const benignTaggedWorkflow = ".github/workflows/benign-sequence-tag.yml";
  fs.writeFileSync(path.join(root, benignTaggedWorkflow), `jobs:\n  build:\n    steps:\n      - !!str uses: actions/checkout@v4\n`);
  const benignFlowAnchorWorkflow = ".github/workflows/benign-flow-anchor.yml";
  fs.writeFileSync(path.join(root, benignFlowAnchorWorkflow), `jobs: { build: { steps: [{ &checkout uses: actions/checkout@v4 }] } }\n`);
  const benignEscapedKeyWorkflow = ".github/workflows/benign-escaped-key.yml";
  fs.writeFileSync(path.join(root, benignEscapedKeyWorkflow), `jobs: { build: { steps: [{ "\\x61": "value" }] } }\n`);
  const indentedBlockScalarWorkflow = ".github/workflows/indented-block-scalar.yml";
  fs.writeFileSync(path.join(root, indentedBlockScalarWorkflow), `jobs:\n  build:\n    steps:\n      - run: |2\n          echo plain text\n          { run: text }\n`);

  const { assertWorkflowCandidatesInventoried, findWorkflowCandidates } = await scanner();
  assert.deepEqual(findWorkflowCandidates(root), [anchoredFlowWorkflow, anchoredTaggedSequenceWorkflow, decoratedExplicitFlowWorkflow, decoratedExplicitSequenceWorkflow, escapedBlockWorkflow, escapedFlowWorkflow, escapedSplitFlowWorkflow, explicitFlowWorkflow, explicitSequenceWorkflow, explicitSplitFlowWorkflow, flowWorkflow, hexBlockWorkflow, hexFlowWorkflow, sequenceAnchorWorkflow, sequenceTaggedWorkflow, splitFlowWorkflow, taggedFlowWorkflow]);
  assert.throws(() => assertWorkflowCandidatesInventoried(root, [flowWorkflow]), /flow-style workflow run/);
});

test("new in-process bypass candidates in unlisted source files are rejected", async () => {
  const { findUnlistedNewSourceBypasses } = await import("../scripts/sdk_bypass_source_scan.mjs");
  const candidates = findUnlistedNewSourceBypasses([
    { path: "cli/src/new_surface.ts", before: "", after: `import { AutonomousAgent } from "./agent.js";\nimport { createAdmittedApplicationCore } from "./core/app.js";\nimport { VerifyService } from "./core/verify_service.js";\nnew AutonomousAgent();\ncreateAdmittedApplicationCore();\nnew VerifyService();` },
  ], []);
  assert.deepEqual(candidates, [{ path: "cli/src/new_surface.ts", symbols: ["AutonomousAgent", "VerifyService", "createAdmittedApplicationCore"] }]);
  const importForms = findUnlistedNewSourceBypasses([
    { path: "cli/src/namespace_surface.ts", before: "", after: `import * as app from "./core/app.js";\nnew app.ApplicationCore({});` },
    { path: "cli/src/namespace_destructure.ts", before: "", after: `import * as app from "./core/app.js";\nconst { ApplicationCore: Core } = app;\nnew Core({});` },
    { path: "cli/src/dynamic_surface.ts", before: "", after: `const app = await import("./core/app.js");\nnew app.ApplicationCore({});` },
  ], []);
  assert.deepEqual(importForms, [
    { path: "cli/src/dynamic_surface.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/namespace_destructure.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/namespace_surface.ts", symbols: ["ApplicationCore"] },
  ]);
  const loaderForms = findUnlistedNewSourceBypasses([
    { path: "cli/src/destructured_dynamic.ts", before: "", after: `const { ApplicationCore: Core } = await import("./core/app.js");\nnew Core({});` },
    { path: "cli/src/local_alias.ts", before: "", after: `import * as app from "./core/app.js";\nconst Core = app.ApplicationCore;\nnew Core({});` },
    { path: "cli/src/commonjs_require.ts", before: "", after: `const { ApplicationCore: LocalCore } = require("./core/app.js");\nnew LocalCore({});` },
    { path: "cli/src/create_require.ts", before: "", after: `import { createRequire as makeRequire } from "node:module";\nconst req = makeRequire(import.meta.url);\nconst app = req("./core/app.js");\nnew app.ApplicationCore({});` },
    { path: "cli/src/commonjs_create_require.ts", before: "", after: `const { createRequire } = require("node:module");\nconst req = createRequire(import.meta.url);\nconst { ApplicationCore } = req("./core/app.js");\nnew ApplicationCore({});` },
    { path: "cli/src/direct_dynamic_member.ts", before: "", after: `new (await import("./core/app.js")).ApplicationCore({});` },
    { path: "cli/src/direct_require_member.ts", before: "", after: `new (require("./core/app.js").ApplicationCore)({});` },
    { path: "cli/src/dynamic_promise_alias.ts", before: "", after: `const p = import("./core/app.js");\nconst { ApplicationCore } = await p;\nnew ApplicationCore({});` },
    { path: "cli/src/dynamic_then_destructure.ts", before: "", after: `import("./core/app.js").then(({ ApplicationCore }) => new ApplicationCore({}));` },
    { path: "cli/src/import_equals.ts", before: "", after: `import app = require("./core/app.js");\nnew app.ApplicationCore({});` },
    { path: "cli/src/module_require.ts", before: "", after: `new (module.require("./core/app.js").ApplicationCore)({});` },
    { path: "cli/src/static_namespace_alias.ts", before: "", after: `import * as app from "./core/app.js";\nconst alias = app;\nnew alias.ApplicationCore({});` },
    { path: "cli/src/module_require_alias.ts", before: "", after: `const mod = module;\nnew (mod.require("./core/app.js").ApplicationCore)({});` },
    { path: "cli/src/dynamic_namespace_alias.ts", before: "", after: `const app = await import("./core/app.js");\nconst alias = app;\nnew alias.ApplicationCore({});` },
    { path: "cli/src/dynamic_create_require.ts", before: "", after: `const { createRequire } = await import("node:module");\nconst req = createRequire(import.meta.url);\nconst app = req("./core/app.js");\nnew app.ApplicationCore({});` },
  ], []);
  assert.deepEqual(loaderForms, [
    { path: "cli/src/commonjs_create_require.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/commonjs_require.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/create_require.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/destructured_dynamic.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/direct_dynamic_member.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/direct_require_member.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/dynamic_create_require.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/dynamic_namespace_alias.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/dynamic_promise_alias.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/dynamic_then_destructure.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/import_equals.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/local_alias.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/module_require_alias.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/module_require.ts", symbols: ["ApplicationCore"] },
    { path: "cli/src/static_namespace_alias.ts", symbols: ["ApplicationCore"] },
  ]);

  const contractPathCandidates = findUnlistedNewSourceBypasses([
    {
      path: "cli/src/acp_stdio.ts",
      before: `import { ApplicationCore } from "./core/app.js";\nnew ApplicationCore({});`,
      after: `import { ApplicationCore } from "./core/app.js";\nimport { AutonomousAgent } from "./agent.js";\nnew ApplicationCore({});\nnew ApplicationCore({});\nnew AutonomousAgent();`,
    },
  ], [{ classification: "contract", source_paths: ["cli/src/acp_stdio.ts"] }]);
  assert.deepEqual(contractPathCandidates, [
    { path: "cli/src/acp_stdio.ts", symbols: ["ApplicationCore", "AutonomousAgent"] },
  ]);
  const pathOnlyContractAllowlist = findUnlistedNewSourceBypasses([
    {
      path: "cli/src/acp_stdio.ts",
      before: "",
      after: `import { ApplicationCore } from "./core/app.js";\nimport { AutonomousAgent } from "./agent.js";\nnew ApplicationCore({});\nnew AutonomousAgent();`,
    },
  ], ["cli/src/acp_stdio.ts"]);
  assert.deepEqual(pathOnlyContractAllowlist, [
    { path: "cli/src/acp_stdio.ts", symbols: ["ApplicationCore", "AutonomousAgent"] },
  ]);
  const allowedProtocolDispatch = findUnlistedNewSourceBypasses([
    {
      path: "cli/src/acp_stdio.ts",
      before: "",
      after: `import { createAdmittedApplicationCore } from "./core/app.js";\nimport { SidecarServer } from "./sidecar.js";\nimport { VerifyService } from "./core/verify_service.js";\nnew SidecarServer({});\nnew VerifyService({});\ncreateAdmittedApplicationCore({});`,
    },
  ], [{ classification: "contract", source_paths: ["cli/src/acp_stdio.ts"] }]);
  assert.deepEqual(allowedProtocolDispatch, []);
});

test("unrelated imports with candidate names are not treated as Nexus bypasses", async () => {
  const { findUnlistedNewSourceBypasses } = await import("../scripts/sdk_bypass_source_scan.mjs");
  const candidates = findUnlistedNewSourceBypasses([
    {
      path: "cli/src/other_surface.ts",
      before: "",
      after: `import { ApplicationCore } from "./other.js";
import * as other from "./other.js";
const dynamic = await import("./other.js");
const { VerifyService } = require("./other.js");
new ApplicationCore();
new other.ApplicationCore();
new dynamic.ApplicationCore();
new VerifyService();`,
    },
  ], []);
  assert.deepEqual(candidates, []);
});

test("deleted source paths are read as empty current content instead of crashing the gate", async () => {
  const { readCurrentSource, sourceDiffEntries } = await import("../scripts/sdk_bypass_source_scan.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdk11-deleted-source-"));
  try {
    assert.equal(readCurrentSource(root, "cli/src/deleted.ts"), "");
    assert.deepEqual(sourceDiffEntries([
      ["D", "cli/src/deleted.ts"],
      ["R100", "cli/src/old_name.ts", "cli/src/new_name.ts"],
      ["R100", "cli/src/moved.ts", "docs/moved.md"],
    ]), [
      { path: "cli/src/deleted.ts", previousPath: "cli/src/deleted.ts" },
      { path: "cli/src/new_name.ts", previousPath: "cli/src/old_name.ts" },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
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

test("workflow NODE_OPTIONS preloads fail closed even when their workflow path is inventoried", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdk11-node-options-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workflowDir = path.join(root, ".github/workflows");
  const scriptDir = path.join(root, "scripts");
  fs.mkdirSync(workflowDir, { recursive: true });
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.writeFileSync(path.join(workflowDir, "require-preload.yml"), `env:\n  NODE_OPTIONS: --require ./scripts/require-preload.cjs\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "import-preload.yml"), `env:\n  NODE_OPTIONS: --import ./scripts/import-preload.mjs\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "run-assign-preload.yml"), `jobs:\n  check:\n    steps:\n      - run: NODE_OPTIONS='--require ./scripts/require-preload.cjs' node scripts/runner.js\n`);
  fs.writeFileSync(path.join(workflowDir, "run-export-preload.yml"), `jobs:\n  check:\n    steps:\n      - run: |\n          export NODE_OPTIONS='--import ./scripts/import-preload.mjs'\n          node scripts/runner.js\n`);
  fs.writeFileSync(path.join(workflowDir, "github-env-preload.yml"), `jobs:\n  check:\n    steps:\n      - run: echo "NODE_OPTIONS=--require ./scripts/require-preload.cjs" >> "$GITHUB_ENV"\n`);
  fs.writeFileSync(path.join(workflowDir, "alias-preload.yml"), `env:\n  PRELOAD: &loader --require ./scripts/require-preload.cjs\n  NODE_OPTIONS: *loader\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "quoted-key-preload.yml"), `env:\n  "NODE_OPTIONS": --require ./scripts/require-preload.cjs\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "escaped-key-preload.yml"), `env:\n  "\\u004EODE_OPTIONS": --require ./scripts/require-preload.cjs\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "hex-escaped-key-preload.yml"), `env:\n  "\\x4EODE_OPTIONS": --require ./scripts/require-preload.cjs\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "flow-map-preload.yml"), `env: { NODE_OPTIONS: --import ./scripts/import-preload.mjs }\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "flow-explicit-key-preload.yml"), `env: { ? NODE_OPTIONS : --require ./scripts/require-preload.cjs }\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "multiline-flow-preload.yml"), `env: {\n  NODE_OPTIONS:\n    --require ./scripts/require-preload.cjs\n}\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "flow-escaped-key-preload.yml"), `env: { "\\u004EODE_OPTIONS": --import ./scripts/import-preload.mjs }\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "flow-hex-escaped-key-preload.yml"), `env: { "\\x4EODE_OPTIONS": --import ./scripts/import-preload.mjs }\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "anchor-block-preload.yml"), `env:\n  NODE_OPTIONS: &loader >-\n    --require ./scripts/require-preload.cjs\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "explicit-key-preload.yml"), `env:\n  ? NODE_OPTIONS\n  : --require ./scripts/require-preload.cjs\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "tagged-key-preload.yml"), `env:\n  !!str NODE_OPTIONS: --require ./scripts/require-preload.cjs\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "anchored-key-preload.yml"), `env:\n  &options NODE_OPTIONS: --require ./scripts/require-preload.cjs\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "flow-anchored-key-preload.yml"), `env: { &options NODE_OPTIONS: --import ./scripts/import-preload.mjs }\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "alias-key-preload.yml"), `env:\n  KEY: &options NODE_OPTIONS\n  *options: --require ./scripts/require-preload.cjs\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(workflowDir, "benign-node-options.yml"), `env: { NODE_OPTIONS: --max-old-space-size=4096 }\njobs:\n  check:\n    steps:\n      - run: echo setup\n`);
  fs.writeFileSync(path.join(scriptDir, "require-preload.cjs"), `const { ApplicationCore } = require("../cli/src/core/app.js");\nnew ApplicationCore({});\n`);
  fs.writeFileSync(path.join(scriptDir, "import-preload.mjs"), `import { createAdmittedApplicationCore } from "../cli/src/core/app.js";\ncreateAdmittedApplicationCore({});\n`);

  const { assertWorkflowCandidatesInventoried, findWorkflowCandidates } = await scanner();
  const preloadWorkflows = [
    ".github/workflows/alias-key-preload.yml",
    ".github/workflows/alias-preload.yml",
    ".github/workflows/anchor-block-preload.yml",
    ".github/workflows/anchored-key-preload.yml",
    ".github/workflows/escaped-key-preload.yml",
    ".github/workflows/explicit-key-preload.yml",
    ".github/workflows/flow-anchored-key-preload.yml",
    ".github/workflows/flow-escaped-key-preload.yml",
    ".github/workflows/flow-explicit-key-preload.yml",
    ".github/workflows/flow-hex-escaped-key-preload.yml",
    ".github/workflows/flow-map-preload.yml",
    ".github/workflows/github-env-preload.yml",
    ".github/workflows/hex-escaped-key-preload.yml",
    ".github/workflows/import-preload.yml",
    ".github/workflows/multiline-flow-preload.yml",
    ".github/workflows/quoted-key-preload.yml",
    ".github/workflows/require-preload.yml",
    ".github/workflows/run-assign-preload.yml",
    ".github/workflows/run-export-preload.yml",
    ".github/workflows/tagged-key-preload.yml",
  ];
  assert.deepEqual(findWorkflowCandidates(root), preloadWorkflows);
  assert.throws(() => assertWorkflowCandidatesInventoried(root, preloadWorkflows), /NODE_OPTIONS|flow-style workflow run/);
});

test("a contract source path cannot be exempted by path alone", async () => {
  const { findUnlistedNewSourceBypasses } = await import("../scripts/sdk_bypass_source_scan.mjs");
  const candidates = findUnlistedNewSourceBypasses([
    {
      path: "cli/src/acp_stdio.ts",
      before: "",
      after: `import { ApplicationCore } from "./core/app.js";\nimport { AutonomousAgent } from "./agent.js";\nnew ApplicationCore({});\nnew AutonomousAgent();`,
    },
  ], ["cli/src/acp_stdio.ts"]);
  assert.deepEqual(candidates, [
    { path: "cli/src/acp_stdio.ts", symbols: ["ApplicationCore", "AutonomousAgent"] },
  ]);
});

test("repository workflow and action commands match the checked-in candidate list", async () => {
  const { assertWorkflowCandidatesInventoried, findWorkflowCandidates } = await scanner();
  const repo = path.resolve("..");
  const inventory = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
  assert.deepEqual(findWorkflowCandidates(repo), inventory.workflow_candidates);
  assert.doesNotThrow(() => assertWorkflowCandidatesInventoried(repo, inventory.workflow_candidates));
});

test("row 10 stays on the shared verification contract", () => {
  const inventory = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
  assert.equal(inventory.components.find((row: { id: number }) => row.id === 10)?.classification, "contract");
});
