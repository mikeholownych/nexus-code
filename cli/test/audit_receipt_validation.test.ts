// Receipt field checks and protected attempt links. The unit coverage tier runs
// this file and not the CLI verify invocation in audit_export.test.ts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AuditExportError, exportAuditBundle, type AuditExportRequest } from "../src/audit_export.js";
import { verifyChain } from "../src/core/hash_chain.js";
import { DurableStateManager } from "../src/core/state.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { SecurityManager } from "../src/security.js";
import type { VerifyJsonResult } from "../src/verify_contract.js";
import { FIXED_NOW, bundleTexts, check, cleanTemp, exportChecked, savedSubject } from "./helpers/audit_fixture.js";

after(cleanTemp);

function blockedReceipt(): VerifyJsonResult {
  return {
    schema_version: 4, verdict: "BLOCKED", reason: "UNTRUSTED_CHECKOUT", outcome: "UNVERIFIED", exitCode: 3,
    changedFiles: [], changedFileCount: 0, deliverables: [], approvedVerificationEdits: [], runs: [],
    typecheck: { status: "NOT_RUN" }, guard: { status: "NOT_RUN", findings: [], complete: false },
    review: { status: "NOT_RUN" }, linkedDependencyDirs: [], limits: { timeoutSecs: 10, maxTreeFiles: 10, maxTreeBytes: 1000 },
    environment: [], nexusVersion: "1.4.2", startedAt: FIXED_NOW().toISOString(), durationMs: 1,
  };
}

function refused(request: AuditExportRequest, exit: "usage" | "subject_not_found" | "error", message?: RegExp): AuditExportError {
  let caught: unknown;
  try {
    exportAuditBundle(request);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof AuditExportError, `expected the export to be refused, got ${caught === undefined ? "a bundle" : String(caught)}`);
  assert.equal(caught.exit, exit, caught.message);
  if (message) assert.match(caught.message, message);
  return caught;
}

test("DR240 rejects an incomplete verify receipt and copies a complete one", () => {
  const subject = savedSubject({ flight: false });
  const receipt = path.join(subject.root, "verify-result.json");
  const request = () => subject.request({ receiptFiles: [receipt] });
  for (const value of [
    { verdict: "undecided" }, { ...blockedReceipt(), verdict: "undecided" },
    { ...blockedReceipt(), schema_version: undefined }, { ...blockedReceipt(), schema_version: 5 },
    { ...blockedReceipt(), schema_version: 3 }, { ...blockedReceipt(), guard: {} },
    { ...blockedReceipt(), exitCode: 0 }, { ...blockedReceipt(), reason: "unknown" },
    { ...blockedReceipt(), runs: [{}] },
    ...["VERIFIED", "BLOCKED", "REGRESSION_FREE", "UNVERIFIED"].map(verdict => ({ schema_version: 4, verdict })),
  ]) {
    fs.writeFileSync(receipt, JSON.stringify(value));
    refused(request(), "usage", /is not a `nexus verify` result document/);
  }
  const bytes = Buffer.from(`${JSON.stringify(blockedReceipt())}\n`);
  fs.writeFileSync(receipt, bytes);
  const exported = exportChecked(request());
  assert.deepEqual(fs.readFileSync(path.join(exported.written.dir, "receipts/verify-1.json")), bytes);
  assert.equal(check(exported.written.dir).exit, "intact_unsigned");
});

test("DR240 new attempt links survive two persistence and audit round trips", () => {
  const subject = savedSubject({ flight: false });
  const manager = new DurableStateManager({ baseDir: subject.storeDir, workspacePaths: [WorkspacePath.fromSelectedWorkspace(subject.workspace)] });
  const key = ["sk", "ant", "api03"].join("-") + "-" + "Cd34".repeat(8);
  let security = new SecurityManager(subject.workspace);
  security.recordVerificationAttempt("package.json", "test_config", "write_file", "blocked");
  security.recordVerificationAttempt("test/" + key + ".test.ts", "test_file", "write_file", "blocked");
  for (let i = 0; i < 2; i++) {
    const state = manager.loadTaskState(subject.id);
    state.verificationConfigAttempts = security.getVerificationAttempts();
    manager.saveTaskState(state);
    const attempts = manager.loadTaskState(subject.id).verificationConfigAttempts!;
    assert.equal(verifyChain(attempts).status, "intact");
    assert.equal(attempts.length, 2 + i);
    assert.ok(!JSON.stringify(attempts).includes(key));
    assert.match(attempts[1].path, /REDACTED/);
    const exported = exportChecked(subject.request());
    assert.ok(!Object.values(bundleTexts(exported.written.dir)).some(text => text.includes(key)));
    assert.equal(check(exported.written.dir).exit, "intact_unsigned");
    security = new SecurityManager(subject.workspace);
    security.restoreVerificationAttempts(attempts);
    security.recordVerificationAttempt("Makefile", "build", "write_file", "blocked");
  }
});

// The accepted vocabularies come from the verify contract's types (see `isVerifyReceipt`): each value the contract
// names is accepted, and a value it does not name is refused.
test("DR240 receipt enumerations accept every contract value and refuse any other", () => {
  const subject = savedSubject({ flight: false });
  const receipt = path.join(subject.root, "verify-result.json");
  const accepts = (value: unknown): boolean => {
    fs.writeFileSync(receipt, JSON.stringify(value));
    try {
      exportAuditBundle(subject.request({ receiptFiles: [receipt] }));
      return true;
    } catch (err) {
      assert.ok(err instanceof AuditExportError && /is not a `nexus verify` result document/.test(err.message), String(err));
      return false;
    }
  };
  const base = blockedReceipt();
  const cases: Array<[string, readonly string[], (v: string) => object]> = [
    ["outcome", ["VERIFIED", "REGRESSION_FREE", "UNVERIFIED", "NOT_ESTABLISHED"], outcome => ({ ...base, outcome })],
    ["typecheck", ["NOT_RUN", "PASSED", "FAILED", "TIMED_OUT", "ENVIRONMENT", "NOT_APPLICABLE", "PREEXISTING", "UNAVAILABLE"], status => ({ ...base, typecheck: { status } })],
    ["guard", ["NOT_RUN", "CLEAR", "BLOCKED"], status => ({ ...base, guard: { ...base.guard, status } })],
    ["review", ["ACCEPT", "REJECT"], verdict => ({ ...base, review: { status: "COMPLETE", verdict, verifiedObservations: [], suspectedDefects: [], unprovenCriteria: [], scopeViolations: [], reviewerConfidenceNote: "n" } })],
  ];
  for (const [name, values, build] of cases) {
    for (const value of values) assert.ok(accepts(build(value)), `${name} ${value} is accepted`);
    assert.ok(!accepts(build("NOT_A_VALUE")), `${name} outside the contract is refused`);
  }
});
