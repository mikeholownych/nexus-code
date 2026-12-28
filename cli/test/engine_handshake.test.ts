import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { RustCoreBridge, CORE_PROTOCOL_VERSION } from "../src/tools.js";
import { getBuildIdentity } from "../src/build_identity.js";

function makeMockEngine(scriptBody: string): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-mock-engine-"));
  const scriptPath = path.join(tmpDir, "mock-engine.cjs");
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return scriptPath;
}

describe("RustCoreBridge hello handshake (REQ-REL-103)", () => {
  const activeBridges: RustCoreBridge[] = [];
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const b of activeBridges) {
      b.shutdown();
    }
    activeBridges.length = 0;
    for (const d of cleanupDirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {}
    }
    cleanupDirs.length = 0;
  });

  test("handshake succeeds against real core engine and reports correct protocol and version", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-handshake-real-"));
    cleanupDirs.push(ws);
    const bridge = new RustCoreBridge(ws);
    activeBridges.push(bridge);

    const info = await bridge.ensureHandshake();
    assert.equal(info.protocol, CORE_PROTOCOL_VERSION);
    assert.equal(info.version, getBuildIdentity().version);

    // Repeated call should return cached resolution without error
    const info2 = await bridge.ensureHandshake();
    assert.deepEqual(info2, info);
  });

  function startupFixture(disconnectFirst: boolean) {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-startup-"));
    cleanupDirs.push(ws);
    const script = makeMockEngine(`
const fs = require("node:fs");
const root = ${JSON.stringify(ws)};
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({ id, result }));
  const log = root + "/requests";
  const first = !fs.existsSync(log);
  fs.appendFileSync(log, (params.path || method) + "\\n");
  if (method === "hello") {
    if (${disconnectFirst} && first) process.exit(1);
    const timer = setInterval(() => {
      if (!fs.existsSync(root + "/release")) return;
      clearInterval(timer);
      reply({ version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION} });
    }, 10);
  } else {
    fs.writeFileSync(root + "/" + params.path, params.content);
    reply("written");
  }
});
`);
    cleanupDirs.push(path.dirname(script));
    const bridge = new RustCoreBridge(ws, "bash", script);
    activeBridges.push(bridge);
    const log = path.join(ws, "requests");
    return {
      bridge, ws, log,
      release: () => fs.writeFileSync(path.join(ws, "release"), ""),
      write: (name: string) => bridge.executeTool("write_file", { path: name, content: "ok" }),
    };
  }

  test("aborting one caller during shared hello dispatches only its live sibling", async () => {
    const { bridge, ws, log, release, write } = startupFixture(false);
    const turn = new AbortController();
    bridge.setTurnSignal(turn.signal);
    const cancelled = write("cancelled.txt");
    const until = Date.now() + 5000;
    while (Date.now() < until && (!fs.existsSync(log) || !fs.readFileSync(log, "utf8").endsWith("\n"))) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(fs.readFileSync(log, "utf8"), "hello\n");
    bridge.setTurnSignal(undefined);
    const live = write("live.txt");
    turn.abort();
    release();
    const [first, second] = await Promise.all([cancelled, live]);
    assert.equal(first.cancelled, true);
    assert.equal(first.success, false);
    assert.ok(!first.outcomeUnknown);
    assert.equal(second.success, true);
    assert.equal(fs.existsSync(path.join(ws, "cancelled.txt")), false);
    assert.equal(fs.readFileSync(path.join(ws, "live.txt"), "utf8"), "ok");
    assert.equal(fs.readFileSync(log, "utf8"), "hello\nlive.txt\n");
  });

  test("a disconnected hello fails once and the next call starts a fresh worker without replay", async () => {
    const { release, write, log } = startupFixture(true);
    release();
    const failed = await write("first.txt");
    assert.equal(failed.success, false);
    assert.match(failed.error ?? "", /disconnected/);
    assert.equal(fs.readFileSync(log, "utf8"), "hello\n");
    assert.equal((await write("second.txt")).success, true);
    assert.equal((await write("third.txt")).success, true);
    assert.equal(fs.readFileSync(log, "utf8"), "hello\nhello\nsecond.txt\nthird.txt\n");
  });

  test("only an unambiguous worker reply can confirm a mutation", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-replies-"));
    cleanupDirs.push(ws);
    const script = makeMockEngine(`
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const payload = method === "hello"
    ? { result: { version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION} } }
    : JSON.parse(params.content);
  console.log(JSON.stringify({ id, ...payload }));
});
`);
    cleanupDirs.push(path.dirname(script));
    const bridge = new RustCoreBridge(ws, "bash", script);
    activeBridges.push(bridge);
    let index = 0;
    const request = (payload: object) =>
      bridge.executeTool("write_file", { path: `reply-${index++}.txt`, content: JSON.stringify(payload) });

    for (const payload of [{}, { result: "", error: "failed" }, { result: null, error: null }, { error: null }, { error: false }, { error: {} }]) {
      const reply = await request(payload);
      assert.equal(reply.success, false, JSON.stringify(payload));
      assert.equal(reply.outcomeUnknown, true);
      assert.match(reply.error ?? "", /Invalid RPC reply/);
    }
    for (const result of [null, "", false, 0, "written"]) {
      const reply = await request({ result });
      assert.equal(reply.success, true);
      assert.equal(reply.output, typeof result === "string" ? result : JSON.stringify(result));
    }
    for (const error of ["", "permission denied"]) {
      const reply = await request({ error });
      assert.equal(reply.success, false);
      assert.equal(reply.error, error);
      assert.ok(!reply.outcomeUnknown);
    }
  });

  for (const tool of ["write_file", "edit_file"] as const) {
    for (const mode of ["before", "after", "peer"] as const) {
      test(`DR148 reconciles ${tool} after disconnect (${mode}) without duplicate effects`, async () => {
        const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-handshake-outcome-"));
        cleanupDirs.push(ws);
        const mockScript = makeMockEngine(`
const fs = require("node:fs");
const root = ${JSON.stringify(ws)};
const mode = ${JSON.stringify(mode)};
const target = root + "/partial.txt";
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({ id, result }));
  if (method === "hello") return reply({ version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION} });
  const first = !fs.existsSync(root + "/requests");
  fs.appendFileSync(root + "/requests", "r");
  if (first && mode === "before") process.exit(0);
  const text = method === "write_file" ? params.content :
    fs.readFileSync(target, "utf8").replace(params.old_content, params.new_content);
  fs.writeFileSync(target, text);
  fs.appendFileSync(root + "/writes", "w");
  if (first) process.exit(0);
  reply({ path: params.path, content_sha256: require("node:crypto").createHash("sha256").update(text).digest("hex") });
});
`);
        cleanupDirs.push(path.dirname(mockScript));
        const bridge = new RustCoreBridge(ws, "bash", mockScript);
        activeBridges.push(bridge);
        const file = path.join(ws, "partial.txt");
        fs.writeFileSync(file, "peer");
        bridge.getConcurrencyCoordinator().recordRead("partial.txt"); // the caller has read the file it changes
        const args = tool === "write_file"
          ? { path: "partial.txt", content: "peer2", overwrite: true }
          : { path: "partial.txt", old_content: "peer", new_content: "peer2" };
        const first = await bridge.executeTool(tool, args);
        assert.equal(first.success, false);
        assert.equal(first.outcomeUnknown, true);
        assert.match(first.error || "", /RPC daemon disconnected/);
        assert.equal(fs.readFileSync(file, "utf8"), mode === "before" ? "peer" : "peer2");
        if (mode === "peer") fs.writeFileSync(file, "someone");
        const second = await bridge.executeTool(tool, args);
        assert.equal(second.success, mode !== "peer", second.error);
        if (mode === "after") assert.equal(JSON.parse(second.output).outcome, "ALREADY_APPLIED");
        if (mode === "peer") {
          if (tool === "edit_file") assert.equal(second.outcomeUnknown, true);
          else assert.equal(second.denialReason, "CONFLICT_STALE_READ");
        }
        assert.equal(fs.readFileSync(path.join(ws, "requests"), "utf8"), mode === "before" ? "rr" : "r");
        assert.equal(fs.readFileSync(path.join(ws, "writes"), "utf8"), "w");
        assert.equal(fs.readFileSync(file, "utf8"), mode === "peer" ? "someone" : "peer2");
      });
    }
  }

  test("handshake fails actionably when protocol mismatches", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-handshake-proto-"));
    cleanupDirs.push(ws);

    const mockScript = makeMockEngine(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'hello') {
    process.stdout.write(JSON.stringify({ id: req.id, result: { version: '${getBuildIdentity().version}', protocol: 99 } }) + '\\n');
  }
});
`);
    cleanupDirs.push(path.dirname(mockScript));

    const bridge = new RustCoreBridge(ws, "bash", mockScript);
    activeBridges.push(bridge);

    await assert.rejects(
      async () => bridge.ensureHandshake(),
      (err: Error) => {
        assert.match(err.message, /Engine protocol mismatch: core engine reports protocol 99, but CLI expects 1\./);
        assert.match(err.message, /Run 'make build' to update\./);
        return true;
      }
    );

    // executeTool should not fall through to execution; it must return the actionable error
    const toolRes = await bridge.executeTool("read_file", { path: "nonexistent.txt" });
    assert.equal(toolRes.success, false);
    assert.match(toolRes.error || "", /Engine protocol mismatch: core engine reports protocol 99, but CLI expects 1\./);
  });

  test("handshake fails actionably when version mismatches", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-handshake-ver-"));
    cleanupDirs.push(ws);

    const mockScript = makeMockEngine(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'hello') {
    process.stdout.write(JSON.stringify({ id: req.id, result: { version: '0.99.0-wrong', protocol: ${CORE_PROTOCOL_VERSION} } }) + '\\n');
  }
});
`);
    cleanupDirs.push(path.dirname(mockScript));

    const bridge = new RustCoreBridge(ws, "bash", mockScript);
    activeBridges.push(bridge);

    await assert.rejects(
      async () => bridge.ensureHandshake(),
      (err: Error) => {
        assert.match(err.message, /Engine version mismatch: core engine reports version 0\.99\.0-wrong, but CLI is/);
        assert.match(err.message, /Run 'make build' to update\./);
        return true;
      }
    );

    const toolRes = await bridge.executeTool("write_file", { path: "foo.txt", content: "hello" });
    assert.equal(toolRes.success, false);
    assert.match(toolRes.error || "", /Engine version mismatch: core engine reports version 0\.99\.0-wrong/);
  });

  test("handshake fails when hello RPC returns an error", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-handshake-err-"));
    cleanupDirs.push(ws);

    const mockScript = makeMockEngine(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'hello') {
    process.stdout.write(JSON.stringify({ id: req.id, error: 'Internal initialization failure' }) + '\\n');
  }
});
`);
    cleanupDirs.push(path.dirname(mockScript));

    const bridge = new RustCoreBridge(ws, "bash", mockScript);
    activeBridges.push(bridge);

    await assert.rejects(
      async () => bridge.ensureHandshake(),
      (err: Error) => {
        assert.match(err.message, /Core engine handshake failed: Internal initialization failure/);
        return true;
      }
    );
  });

  test("handshake fails when hello RPC returns non-JSON", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-handshake-nonjson-"));
    cleanupDirs.push(ws);

    const mockScript = makeMockEngine(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'hello') {
    process.stdout.write(JSON.stringify({ id: req.id, result: 'not-json-object' }) + '\\n');
  }
});
`);
    cleanupDirs.push(path.dirname(mockScript));

    const bridge = new RustCoreBridge(ws, "bash", mockScript);
    activeBridges.push(bridge);

    await assert.rejects(
      async () => bridge.ensureHandshake(),
      (err: Error) => {
        assert.match(err.message, /Invalid JSON in core engine hello handshake response/);
        return true;
      }
    );
  });
});
