import "./helpers/leak_guard.js";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CORE_PROTOCOL_VERSION, RustCoreBridge } from "../src/tools.js";
import { getBuildIdentity } from "../src/build_identity.js";

let root = "";
let workspace = "";
let fakeCore = "";

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rpc-utf8-"));
  workspace = path.join(root, "workspace");
  fakeCore = path.join(root, "harness-core");
  fs.mkdirSync(workspace);
  fs.writeFileSync(fakeCore, `#!/usr/bin/env node
const readline = require("node:readline");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.method === "hello") {
    process.stdout.write(JSON.stringify({ id: request.id, result: { version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION}, files_only: false } }) + "\\n");
  } else if (request.method === "file_tree") {
    const response = Buffer.from(JSON.stringify({ id: request.id, result: { tree: "├── file.txt" } }) + "\\n");
    const glyph = response.indexOf(Buffer.from("├"));
    process.stdout.write(response.subarray(0, glyph + 1));
    setTimeout(() => process.stdout.write(response.subarray(glyph + 1)), 10);
  }
});
`, { mode: 0o755 });
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

test("RPC stdout preserves a UTF-8 character split across data chunks", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  try {
    const result = await (bridge as any).executeViaRpc("file_tree", { path: "." });
    assert.equal(result.success, true);
    assert.deepEqual(JSON.parse(result.output), { tree: "├── file.txt" });
  } finally {
    await bridge.shutdown();
  }
});
