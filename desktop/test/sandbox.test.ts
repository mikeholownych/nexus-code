import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SandboxAuthority, sandboxSpec, probe, linuxFacilities, type Policy, type Posture } from "../src/sandbox/adapter.js";

const exec = promisify(execFile);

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
    assert.throws(() => sandboxSpec({ ...policy, engine: "bubblewrap-landlock" }, "/bin/true", []), /Landlock helper required/);
    const landlock = sandboxSpec({ ...policy, engine: "bubblewrap-landlock", landlockHelper: "/nexus-landlock" }, "/bin/true", []);
    assert.ok(landlock.args.includes("/nexus-landlock"));
    assert.ok(landlock.args.includes("--read"));
    assert.ok(landlock.args.includes("--workspace"));
  }
});
test("enforcement probe reports only measured posture", { skip: process.platform !== "linux" }, async () => {
  const posture = await probe({ ...policy, readOnly: [process.execPath] }, process.execPath);
  assert.equal(posture.state, "sandboxed", "Linux qualification requires working Bubblewrap user namespaces");
  const helper = fileURLToPath(new URL("../dist/landlock-helper", import.meta.url));
  const facilities = await linuxFacilities(helper);
  const unavailable = await probe({ ...policy, engine: "bubblewrap-landlock", landlockHelper: helper + ".missing" }, process.execPath);
  assert.equal(unavailable.state, "blocked", "a missing Landlock helper must not grant sandbox posture");
  const landlock = await probe({ ...policy, engine: "bubblewrap-landlock", landlockHelper: helper, readOnly: [process.execPath] }, process.execPath);
  assert.equal(landlock.state, facilities.landlockAbi >= 3 ? "sandboxed" : "blocked");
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


test("Linux Landlock helper refuses malformed launches and denies writes outside its workspace", { skip: process.platform !== "linux", timeout: 10000 }, async () => {
  const helper = fileURLToPath(new URL("../dist/landlock-helper", import.meta.url));
  const root = await fs.mkdtemp(path.join(process.cwd(), ".nexus-landlock-test-"));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  const marker = path.join(root, "must-not-execute");
  try {
    await fs.mkdir(workspace);
    const malformed = await exec(helper, ["--workspace", workspace, "/usr/bin/touch", marker]).then(() => undefined, error => error);
    assert.ok(malformed, "a malformed invocation must fail");
    await assert.rejects(fs.access(marker), { code: "ENOENT" });

    const facilities = await linuxFacilities(helper);
    if (facilities.landlockAbi < 3) {
      const unavailable = await exec(helper, ["--workspace", workspace, "--", "/usr/bin/touch", marker]).then(() => undefined, error => error);
      assert.ok(unavailable, "an unavailable Landlock ABI must refuse before executing the target");
      await assert.rejects(fs.access(marker), { code: "ENOENT" });
      return;
    }

    const denied = await exec(helper, ["--workspace", workspace, "--", "/usr/bin/touch", outside]).then(() => undefined, error => error);
    assert.ok(denied, "Landlock must deny a direct write outside the authorized workspace");
    await assert.rejects(fs.access(outside), { code: "ENOENT" });
    const inside = path.join(workspace, "inside");
    await exec(helper, ["--workspace", workspace, "--", "/usr/bin/touch", inside]);
    assert.equal((await fs.stat(inside)).isFile(), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
