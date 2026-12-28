import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMutation, classify, applyMutation } from "./engine.mjs";

const expected = { name: "invariant", marker: "CHECK-1" };
const pass = { exit: 0, events: [{ type: "pass", name: "invariant" }] };
const fail = { exit: 1, events: [{ type: "fail", name: "invariant", code: "ERR_ASSERTION", message: "CHECK-1" }] };

test("classification requires a passing baseline and the intended assertion", () => {
  assert.equal(classify(pass, fail, pass, expected), "KILLED");
  assert.equal(classify(fail, fail, pass, expected), "BLOCKED");
  assert.equal(classify(pass, pass, pass, expected), "SURVIVED");
  assert.equal(classify(pass, { ...fail, events: [{ ...fail.events[0], message: "other" }] }, pass, expected), "ERROR");
  assert.equal(classify(pass, { exit: 1, events: [{ type: "fail", name: "invariant", code: "SyntaxError" }] }, pass, expected), "ERROR");
  assert.equal(classify(pass, { exit: null, timeout: true, events: [] }, pass, expected), "BLOCKED");
  assert.equal(classify(pass, { exit: 0, events: [] }, pass, expected), "BLOCKED");
  assert.equal(classify(pass, fail, fail, expected), "ERROR");
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mutation-fixture-"));
  fs.writeFileSync(path.join(root, "subject.mjs"), "export const allowed = false;\n");
  fs.writeFileSync(path.join(root, "subject.test.mjs"), `
import test from "node:test";
import assert from "node:assert/strict";
import { allowed } from "./subject.mjs";
test("invariant", () => assert.equal(allowed, false, "CHECK-1"));
`);
  return root;
}
const mutation = { id: "CHECK-1", file: "subject.mjs", before: "allowed = false", after: "allowed = true",
  test: "subject.test.mjs", name: "invariant", marker: "CHECK-1" };

test("disposable execution kills only a real behavioural defect", async () => {
  const root = fixture();
  try {
    assert.equal((await runMutation(root, mutation, { files: ["subject.mjs", "subject.test.mjs"] })).classification, "KILLED");
    assert.match(fs.readFileSync(path.join(root, "subject.mjs"), "utf8"), /allowed = false/);
    assert.equal((await runMutation(root, { ...mutation, before: "absent" }, { files: ["subject.mjs", "subject.test.mjs"] })).classification, "INVALID");
    assert.equal((await runMutation(root, { ...mutation, after: "allowed = false /* no effect */" }, { files: ["subject.mjs", "subject.test.mjs"] })).classification, "SURVIVED");
    assert.equal((await runMutation(root, { ...mutation, after: "allowed = ;" }, { files: ["subject.mjs", "subject.test.mjs"] })).classification, "ERROR");
    assert.equal((await runMutation(root, { ...mutation, name: "missing" }, { files: ["subject.mjs", "subject.test.mjs"] })).classification, "BLOCKED");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("concurrent executions cannot mutate the source or observe host files", async () => {
  const root = fixture();
  const secret = path.join(root, "private-marker");
  fs.writeFileSync(secret, "private");
  fs.writeFileSync(path.join(root, "subject.test.mjs"), `
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { allowed } from "./subject.mjs";
test("invariant", () => {
  assert.equal(fs.existsSync(${JSON.stringify(secret)}), false);
  assert.equal(fs.existsSync("/workspace/private-marker"), false);
  assert.throws(() => fs.writeFileSync(${JSON.stringify(path.join(root, "subject.mjs"))}, "bad"));
  assert.throws(() => fs.writeFileSync("/workspace/subject.mjs", "bad"));
  assert.equal(allowed, false, "CHECK-1");
});
`);
  try {
    const results = await Promise.all([runMutation(root, mutation, { files: ["subject.mjs", "subject.test.mjs"] }), runMutation(root, mutation, { files: ["subject.mjs", "subject.test.mjs"] })]);
    assert.deepEqual(results.map(r => r.classification), ["KILLED", "KILLED"]);
    assert.equal(fs.readFileSync(path.join(root, "subject.mjs"), "utf8"), "export const allowed = false;\n");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("missing dependencies, timeouts and cleanup failures cannot count as kills", async () => {
  const root = fixture();
  try {
    fs.appendFileSync(path.join(root, "subject.test.mjs"), '\nimport "./missing.mjs";\n');
    assert.notEqual((await runMutation(root, mutation, { files: ["subject.mjs", "subject.test.mjs"] })).classification, "KILLED");
    fs.writeFileSync(path.join(root, "subject.test.mjs"), 'import test from "node:test"; test("invariant", async () => { await new Promise(() => { setInterval(() => {}, 1000); }); });');
    assert.equal((await runMutation(root, mutation, { files: ["subject.mjs", "subject.test.mjs"], timeoutMs: 100 })).classification, "BLOCKED");
    fs.writeFileSync(path.join(root, "subject.test.mjs"), 'import test from "node:test"; test("invariant", () => {});');
    assert.equal((await runMutation(root, mutation, { files: ["subject.mjs", "subject.test.mjs"], cleanup: p => { fs.rmSync(p, { recursive: true, force: true }); throw new Error("cleanup failed"); } })).classification, "ERROR");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("interrupted executions are blocked and cleaned up", async () => {
  const root = fixture();
  const controller = new AbortController();
  try {
    const pending = runMutation(root, mutation, { files: ["subject.mjs", "subject.test.mjs"], signal: controller.signal });
    controller.abort();
    assert.equal((await pending).classification, "BLOCKED");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("replacement text is literal", () => {
  assert.equal(applyMutation("abc", "b", "$&"), "a$&c");
});

test("equivalence requires a reviewed disposition bound to the exact mutation", async () => {
  const { reviewEquivalent } = await import("./engine.mjs");
  const survived = { id: "CHECK-1", classification: "SURVIVED", mutationDigest: "a".repeat(64) };
  assert.equal(reviewEquivalent(survived, { mutationDigest: "b".repeat(64), review: "review-1", rationale: "same behavior" }).classification, "SURVIVED");
  assert.equal(reviewEquivalent(survived, { mutationDigest: "a".repeat(64), review: "review-1", rationale: "same behavior" }).classification, "EQUIVALENT");
  assert.equal(reviewEquivalent({ ...survived, classification: "ERROR" }, { mutationDigest: "a".repeat(64), review: "review-1", rationale: "same behavior" }).classification, "ERROR");
});
