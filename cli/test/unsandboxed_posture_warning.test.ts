import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function runTransition(transition: "sandbox-none" | "read-write") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-unsandbox-warning-"));
  const script = `
    import { RustCoreBridge } from "./src/tools.ts";
    const warnings = [];
    console.error = (...args) => warnings.push(args.join(" "));
    const bridge = process.env.TRANSITION === "sandbox-none"
      ? new RustCoreBridge(process.cwd(), "bash", undefined, true, false, "bwrap", false)
      : new RustCoreBridge(process.cwd(), "bash", undefined, true, true, false, false);
    if (process.env.TRANSITION === "sandbox-none") bridge.setSandbox("none");
    else bridge.setReadOnly(false);
    const transitionWarnings = [...warnings];
    // A later eligible worker shares the once-per-process warning guard.
    new RustCoreBridge(process.cwd(), "bash", undefined, false, false, "none", false);
    process.stdout.write(JSON.stringify({ transitionWarnings, warnings }));
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, HOME: home, TRANSITION: transition },
    });
    assert.equal(result.status, 0, result.stderr);
    const { transitionWarnings, warnings } = JSON.parse(result.stdout) as { transitionWarnings: string[]; warnings: string[] };
    assert.equal(transitionWarnings.length, 1, "the posture transition itself emits the warning");
    assert.match(transitionWarnings[0]!, /command execution is not sandboxed/);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /command execution is not sandboxed/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("switching a command worker to sandbox none emits the unsandboxed warning", () => {
  runTransition("sandbox-none");
});

test("turning off read-only mode for an unconfined worker emits the unsandboxed warning", () => {
  runTransition("read-write");
});
