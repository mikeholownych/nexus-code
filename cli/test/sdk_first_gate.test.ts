import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

async function sdkFirstChecker() {
  return import("../scripts/check_sdk_first.mjs");
}

const PARITY_ARTIFACTS = [
  "cli/src/protocol.ts",
  "docs/protocol/sidecar-v1.schema.json",
  "docs/protocol/VERSIONS.json",
  "cli/test/protocol_schema.test.ts",
  "cli/test/protocol_parity.test.ts",
];

test("SDK-first check ignores unrelated source changes", async () => {
  const { sdkFirstRequirements } = await sdkFirstChecker();
  assert.deepEqual(sdkFirstRequirements(["cli/src/agent.ts"], []), { required: false, missing: [] });
  assert.deepEqual(sdkFirstRequirements(["docs/protocol/audit-bundle-v1.schema.json"], []), { required: false, missing: [] });
});

test("protocol source changes require TypeScript types, schema, ledger and parity tests", async () => {
  const { sdkFirstRequirements } = await sdkFirstChecker();
  assert.deepEqual(sdkFirstRequirements(["cli/src/protocol.ts"], PARITY_ARTIFACTS), { required: true, missing: [] });
  assert.deepEqual(sdkFirstRequirements(["core/src/bin/nexus_tui/protocol.rs"], PARITY_ARTIFACTS), { required: true, missing: [] });
});

test("a protocol surface change reports every missing SDK parity artifact", async () => {
  const { sdkFirstRequirements } = await sdkFirstChecker();
  assert.deepEqual(sdkFirstRequirements(["core/src/bin/nexus_tui/protocol.rs"], ["cli/test/protocol_schema.test.ts"]), {
    required: true,
    missing: [
      "cli/src/protocol.ts",
      "docs/protocol/sidecar-v1.schema.json",
      "docs/protocol/VERSIONS.json",
      "cli/test/protocol_parity.test.ts",
    ],
  });
});

test("schema and version-ledger edits trigger parity even without source edits", async () => {
  const { sdkFirstRequirements } = await sdkFirstChecker();
  assert.deepEqual(sdkFirstRequirements(["docs/protocol/VERSIONS.json"], PARITY_ARTIFACTS), { required: true, missing: [] });
  assert.deepEqual(sdkFirstRequirements(["docs/protocol/sidecar-v2.schema.json"], PARITY_ARTIFACTS), { required: true, missing: [] });
});

test("CI runs the SDK-first gate after resolving the changed-file base", () => {
  const workflow = fs.readFileSync(path.resolve("../.github/workflows/ci.yml"), "utf8");
  const base = workflow.indexOf("name: Resolve the base of the changed-file gates");
  const gate = workflow.indexOf("node cli/scripts/check_sdk_first.mjs --base");
  const staticGates = workflow.indexOf("name: Static gates");
  assert.ok(base >= 0 && gate > base && staticGates > gate, "SDK-first must run with the resolved base before other static checks");
  const checker = fs.readFileSync(path.resolve("../cli/scripts/check_sdk_first.mjs"), "utf8");
  assert.match(checker, /sdk_bypass_source_scan\.mjs/);
});
