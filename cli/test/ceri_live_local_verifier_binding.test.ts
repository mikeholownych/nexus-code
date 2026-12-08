import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { snapshotVerifierDefinitionWithReason, verifierDefinitionMatchesSnapshot } from "../src/core/independent_check.js";

// eng-local-06 (live) lesson: a bare `node --test` verifier executes the source under test, so the harness snapshots it
// as part of the verifier definition. Without an operator-declared deliverable the candidate's legitimate edit looks
// like a changed verifier definition and completion is refused; declaring the deliverable keeps it bound.
test("a candidate edit to the declared deliverable does not change the verifier definition; undeclared it does", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-ceri-verifier-binding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  const source = join(dir, "src/schema_target.mjs");
  writeFileSync(source, "export function f(x) { return x; }\n");
  writeFileSync(join(dir, "test/schema_target.test.mjs"), 'import test from "node:test";\nimport { f } from "../src/schema_target.mjs";\ntest("a", () => { f(1); });\n');
  const command = "node --test test/schema_target.test.mjs";

  for (const [trusted, expectMatch] of [[[], false], [["src/schema_target.mjs"], true]] as const) {
    const snapshot = snapshotVerifierDefinitionWithReason(dir, command, trusted);
    assert.ok(snapshot.verifier, "the definition must be bindable");
    writeFileSync(source, "export function f(x) { return { ...x }; }\n");
    assert.equal(verifierDefinitionMatchesSnapshot(dir, command, snapshot.verifier, trusted), expectMatch, `trusted=${JSON.stringify(trusted)}`);
    writeFileSync(source, "export function f(x) { return x; }\n");
  }
});
