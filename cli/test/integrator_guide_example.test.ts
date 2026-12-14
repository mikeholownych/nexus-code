import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ExecutionSpine } from "../src/core/spine.js";
import { HookRegistry } from "../src/core/hooks.js";
import { createContextAdmission, createEvidenceEmission, IntegratorClient } from "../src/core/context_admission.js";

// The integration guide (docs/INTEGRATION_GUIDE.md) ships this program. It must work as the guide describes.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "guide-"));
const previous = process.env.HOME;
process.env.HOME = path.join(root, "home");
const dir = path.join(process.env.HOME, ".config/nexus");
const workspace = path.join(root, "project");
const example = fileURLToPath(new URL("../../examples/integrator/guard_example.py", import.meta.url));
fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(workspace);
fs.writeFileSync(path.join(dir, "integrators.json"), JSON.stringify({ version: 1, integrators: [
  { name: "example-guard", command: ["python3", "-I", example, "example-guard"], required: true, events: true }] }), { mode: 0o600 });
after(() => {
  if (previous === undefined) delete process.env.HOME;
  else process.env.HOME = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

test("the guide's example integrator denies a destructive call before it runs and leaves other calls alone", async t => {
  const hooks = new HookRegistry({ workspace: () => workspace, readOnly: () => false, permissionMode: () => "review", sessionId: () => "guide" });
  const integrator = new IntegratorClient({ kind: "agent", sessionId: "guide", workspace: () => workspace, mode: () => "review", notify: () => {} });
  t.after(() => integrator.close());
  const spine = new ExecutionSpine({ hooks: { contextAdmission: createContextAdmission({ hooks, integrator }),
    evidenceEmission: createEvidenceEmission({ emit: hooks.postToolEmission, integrator }) } });
  const marker = path.join(root, "ran");
  spine.registerHandler("run_command", async () => { fs.writeFileSync(marker, "x"); return { success: true, output: "ok" }; });
  const run = (command: string) => spine.execute({ toolName: "run_command", args: { command } }, { workspaceRoot: workspace });

  const refused = await run("rm -rf build");
  assert.equal(refused.denialReason, "INTEGRATOR_DENIED");
  assert.equal(fs.existsSync(marker), false, "the denied call must not have taken effect");
  assert.match(refused.error!, /policy: destructive command/);

  const allowed = await run("ls");
  assert.ok(allowed.success);
  assert.equal(fs.existsSync(marker), true);
  assert.equal(allowed.integrator?.name, "example-guard");
  assert.equal(allowed.integratorAnnotations?.length, 1);
  assert.equal(allowed.integratorAnnotations![0].untrusted, true);
});
