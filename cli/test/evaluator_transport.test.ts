import "./helpers/leak_guard.js";
// Collect the Linux evaluator checks in the normal CLI and release shard matrix.
import "../../eval/worker_sandbox.test.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { evaluatorPipes, sandboxStartupRefusal } from "../src/sandbox.js";
import { RustCoreBridge } from "../src/tools.js";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

test("a forged evaluator environment cannot authorize a session or launch a local worker", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forged-worker-"));
  const previous = process.env.NEXUS_EVALUATOR_PIPES;
  const marker = path.join(dir, "ran");
  const binary = path.join(dir, "worker");
  fs.writeFileSync(binary, '#!/bin/sh\ntouch "$(dirname "$0")/ran"\n', { mode: 0o700 });
  process.env.NEXUS_EVALUATOR_PIPES = "1";
  const bridge = new RustCoreBridge(dir, "/bin/sh", binary, false, false, "bwrap");
  try {
    assert.equal(evaluatorPipes(), false);
    assert.ok(sandboxStartupRefusal("bwrap", false));
    const result = await bridge.executeTool("read_file", { path: "worker" });
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /Evaluator RPC requires/);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    bridge.shutdown();
    if (previous === undefined) delete process.env.NEXUS_EVALUATOR_PIPES;
    else process.env.NEXUS_EVALUATOR_PIPES = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
