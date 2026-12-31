import test from "node:test";
import assert from "node:assert/strict";
import { SandboxAuthority, sandboxSpec, probe, type Policy, type Posture } from "../src/sandbox/adapter.js";

const policy: Policy = { workspace: "/workspace", engine: "bubblewrap", helper: "/usr/bin/bwrap", readOnly: [], scope: { workspaceId: "w", generation: "g" }, network: false, revision: "1" };
test("sandbox refuses missing enforcement and invalid or reused authorization", () => {
  let posture: Posture = { state: "blocked", reason: "Unavailable" };
  const authority = new SandboxAuthority(() => policy, () => posture);
  const action = { workspaceId: "w", generation: "g", turnId: "t", requestId: "r", executable: "/bin/true", args: [], expiresAt: Date.now() + 10000 };
  assert.throws(() => authority.prepare(action), /unavailable/);
  assert.throws(() => authority.launch({}), /Authorization/);
  posture = { state: "sandboxed", engine: "bubblewrap", policyDigest: "bad" };
  assert.throws(() => authority.prepare(action), /unavailable/);
  if (process.platform === "linux") {
    const spec = sandboxSpec(policy, "/bin/true", ["a; b"]);
    assert.equal(spec.executable, "/usr/bin/bwrap");
    assert.ok(spec.args.includes("--unshare-all")); assert.equal(spec.args.at(-1), "a; b");
  }
});
test("enforcement probe reports only measured posture", { skip: process.platform !== "linux" }, async () => {
  const posture = await probe({ ...policy, readOnly: [process.execPath] }, process.execPath);
  assert.equal(posture.state, "sandboxed", "Linux qualification requires working Bubblewrap user namespaces");
});

test("prepared authority is single-use and bound to current policy and expiry", { skip: process.platform !== "linux" }, async () => {
  const { createHash } = await import("node:crypto");
  let current = { ...policy };
  const hash = () => createHash("sha256").update(JSON.stringify(current)).digest("hex");
  let posture: Posture = { state: "sandboxed", engine: "bubblewrap", policyDigest: hash() };
  const authority = new SandboxAuthority(() => current, () => posture);
  const action = { workspaceId: "w", generation: "g", turnId: "t", requestId: "r", executable: "/bin/true", args: [], expiresAt: Date.now() + 10000 };
  const handle = authority.prepare(action);
  current = { ...current, revision: "2" };
  assert.throws(() => authority.launch(handle), /policy changed/);
  posture = { state: "sandboxed", engine: "bubblewrap", policyDigest: hash() };
  assert.throws(() => authority.launch(handle), /Authorization/);
  assert.throws(() => authority.prepare({ ...action, expiresAt: 0 }), /unavailable/);
});
