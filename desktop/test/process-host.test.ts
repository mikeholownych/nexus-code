import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { Workspace } from "../src/host/workspace.js";
import { Files } from "../src/host/files.js";
import { Terminals } from "../src/host/terminals.js";
import { Tests } from "../src/host/tests.js";
import { StreamRegistry } from "../src/contracts/streams.js";
import type { Scope } from "../src/contracts/protocol.js";

type Event = { params: Scope & { stream: string; data?: string; terminal?: string } };
function capture() {
  const events = new Map<string, { chunks: Buffer[]; finish?: (s: string) => void }>();
  const streams = new StreamRegistry(raw => {
    const { params } = raw as Event;
    const item = events.get(params.stream) ?? { chunks: [] }; events.set(params.stream, item);
    if (params.data) {
      const chunk = Buffer.from(params.data, "base64"); item.chunks.push(chunk);
      streams.credit(params, params.stream, chunk.length);
    } else if (params.terminal) item.finish?.(params.terminal);
  });
  const wait = (id: string) => new Promise<{ status: string; text: string }>((resolve, reject) => {
    const item = events.get(id) ?? { chunks: [] }; events.set(id, item);
    const timer = setTimeout(() => reject(new Error("Process timed out")), 90000);
    item.finish = status => { clearTimeout(timer); resolve({ status, text: Buffer.concat(item.chunks).toString("utf8") }); };
  });
  return { streams, wait };
}
test("native PTY routes input and closes its owned process", { timeout: 15000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-pty-"));
  const workspace = await Workspace.open(dir, true);
  const { streams, wait } = capture();
  const terminals = new Terminals(workspace, streams);
  try {
    const first = terminals.open(24, 80), second = terminals.open(30, 100);
    const a = wait(first.stream), b = wait(second.stream);
    terminals.resize(first.stream, 40, 120);
    terminals.input(first.stream, "echo FIRST_MARKER\rexit\r");
    terminals.input(second.stream, "echo SECOND_MARKER\rexit\r");
    const [x,y] = await Promise.all([a,b]);
    assert.match(x.text, /FIRST_MARKER/); assert.doesNotMatch(x.text, /SECOND_MARKER/);
    assert.match(y.text, /SECOND_MARKER/); assert.doesNotMatch(y.text, /FIRST_MARKER/);
    assert.equal(x.status, "complete"); assert.equal(y.status, "complete");
  } finally { streams.close(); await fs.rm(dir, { recursive: true, force: true }); }
});
test("TypeScript and Rust discovery run passing and failing fixtures", { timeout: 120000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-tests-"));
  const workspace = await Workspace.open(dir, true);
  const { streams, wait } = capture();
  const tests = new Tests(workspace, new Files(workspace), streams);
  try {
    await fs.writeFile(path.join(dir, "pass.test.ts"), 'import { test } from "node:test"; test("pass", () => {});');
    await fs.writeFile(path.join(dir, "fail.test.ts"), 'import { test } from "node:test"; test("fail", () => { throw Error("expected"); });');
    const ts = await tests.discover("typescript");
    for (const [label, expected] of [["pass", "complete"], ["fail", "failed"]]) {
      const target = ts.targets.find(t => t.label.startsWith(label)); assert.ok(target);
      assert.equal((await wait(tests.run(target.id).stream)).status, expected);
    }
    await fs.mkdir(path.join(dir, "src"));
    await fs.writeFile(path.join(dir, "Cargo.toml"), '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n');
    await fs.writeFile(path.join(dir, "src/lib.rs"), '#[test] fn pass() {}\n#[test] fn fail() { panic!("expected"); }\n');
    const rust = await tests.discover("rust");
    for (const [label, expected] of [["pass", "complete"], ["fail", "failed"]]) {
      const target = rust.targets.find(t => t.label.endsWith(`:${label}`)); assert.ok(target);
      assert.equal((await wait(tests.run(target.id).stream)).status, expected);
    }
  } finally { streams.close(); await fs.rm(dir, { recursive: true, force: true }); }
});
