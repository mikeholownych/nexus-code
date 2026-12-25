import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { FrameDecoder, frame } from "../src/contracts/framing.js";
import { requestSchema, responseSchema, operations, negotiate, LIMITS } from "../src/contracts/protocol.js";
import { workspaceUri, parseWorkspaceUri, nativeSegments } from "../src/contracts/uri.js";
import { RpcClient, RpcServer } from "../src/contracts/rpc.js";
import { StreamRegistry } from "../src/contracts/streams.js";

test("golden envelopes and bounded byte framing", async () => {
  const fixture = JSON.parse(await fs.readFile(new URL("./fixtures/rpc-v1.json", import.meta.url), "utf8"));
  for (const v of fixture.valid) {
    assert.ok(requestSchema.safeParse(v).success || responseSchema.safeParse(v).success);
    if ("method" in v) assert.ok(operations[v.method as keyof typeof operations].input.safeParse(v.params).success);
  }
  for (const v of fixture.invalid) assert.ok(!requestSchema.safeParse(v).success && !responseSchema.safeParse(v).success);
  const messages = [...fixture.valid, { text: "λ🌍" }];
  const bytes = Buffer.concat(messages.map(frame)), decoder = new FrameDecoder(), actual = [];
  for (const byte of bytes) actual.push(...decoder.push(Buffer.from([byte])));
  decoder.finish(); assert.deepEqual(actual, messages);
  assert.throws(() => new FrameDecoder().push(Buffer.from("Content-Length: 999999999\r\n\r\n")));
  assert.throws(() => new FrameDecoder().push(Buffer.from("garbage\r\n\r\n")));
  const partial = new FrameDecoder(); partial.push(frame({ x: 1 }).subarray(0, -1)); assert.throws(() => partial.finish());
  assert.throws(() => frame("x".repeat(LIMITS.frame)));
});

test("workspace URIs preserve case and Unicode and reject traversal and foreign scope", () => {
  const parts = ["Src", "a #?% λ.ts"];
  const uri = workspaceUri("w7", parts);
  assert.deepEqual(parseWorkspaceUri(uri, "w7"), parts);
  for (const bad of ["nexus-fs://w8/a", "nexus-fs://w7/%2e%2e", "nexus-fs://w7/a%2fb", "nexus-fs://w7/a%5cb", "nexus-fs://w7/%00", "nexus-fs://w7/%zz"])
    assert.throws(() => parseWorkspaceUri(bad, "w7"), bad);
  assert.throws(() => nativeSegments(["CON.txt"], "win32"));
  assert.throws(() => nativeSegments(["a:stream"], "win32"));
  assert.deepEqual(nativeSegments(["Case"], "linux"), ["Case"]);
});

test("RPC rejects invalid dispatch and cancels pending operations", async () => {
  const replies: unknown[] = []; let calls = 0;
  const server = new RpcServer(m => replies.push(m), { "fs.read": async () => { calls++; return {}; } });
  await server.receive({ jsonrpc: "2.0", id: "1", method: "unknown", params: {} });
  await server.receive({ jsonrpc: "2.0", id: "2", method: "fs.read", params: { uri: "bad" } });
  assert.equal(calls, 0); assert.equal(replies.length, 2);
  const sent: unknown[] = [], client = new RpcClient(m => sent.push(m)), abort = new AbortController();
  const p = client.request("fs.read", { workspaceId: "w", generation: "g", uri: "nexus-fs://w/a" }, abort.signal);
  abort.abort(); await assert.rejects(p, /Cancelled/);
  const id = (sent[0] as { id: string }).id;
  client.receive({ jsonrpc: "2.0", id, result: { uri: "nexus-fs://w/a", revision: "r", text: "x" } });
  assert.throws(() => client.receive({ jsonrpc: "2.0", id, result: {} }));
  assert.throws(() => negotiate({ major: 99 }));
  client.close(); server.close();
});

test("a stream returned after its request was cancelled is cancelled and drained", async () => {
  const sent: unknown[] = [], client = new RpcClient(message => sent.push(message)), abort = new AbortController();
  const request = client.request("pty.start", { workspaceId: "w", generation: "g", rows: 24, cols: 80 }, abort.signal);
  const id = (sent[0] as { id: string }).id;
  abort.abort();
  await assert.rejects(request, /Cancelled/);
  client.receive({ jsonrpc: "2.0", id, result: { stream: "late-stream" } });
  assert.ok(sent.some(message => (message as { method?: string }).method === "stream.cancel" &&
    (message as { params?: { stream?: string } }).params?.stream === "late-stream"));
  client.receive({ jsonrpc: "2.0", method: "stream.event", params: { workspaceId: "w", generation: "g", stream: "late-stream", seq: 0, data: "YQ==" } });
  client.receive({ jsonrpc: "2.0", method: "stream.event", params: { workspaceId: "w", generation: "g", stream: "late-stream", seq: 1, terminal: "cancelled" } });
  client.close();
});

test("stream ownership, sequence, credit, cancellation and bounded queues", async () => {
  const scope = { workspaceId: "w", generation: "g" };
  const client = new RpcClient(() => {});
  const received: (Buffer | null)[] = [];
  const registry = new StreamRegistry(m => client.receive(m));
  const stream = registry.open(scope);
  client.registerStream(stream.id, scope, data => received.push(data));
  assert.throws(() => registry.credit({ ...scope, generation: "other" }, stream.id, 1));
  assert.throws(() => client.receive({ jsonrpc: "2.0", method: "stream.event", params: { ...scope, stream: stream.id, seq: 1, data: "YQ==" } }));
  for (let i = 0; i < 5; i++) await stream.write(Buffer.alloc(LIMITS.chunk));
  const blocked = stream.write(Buffer.alloc(LIMITS.chunk));
  registry.cancel(scope, stream.id);
  await assert.rejects(blocked, /cancelled/);
  assert.equal(received.at(-1), null);
  assert.doesNotThrow(() => registry.credit(scope, stream.id, 1));
  const finishing = registry.open(scope);
  const finishingId = finishing.id;
  client.registerStream(finishingId, scope, () => {});
  await finishing.write(Buffer.from("final"));
  finishing.end("complete");
  assert.doesNotThrow(() => registry.credit(scope, finishingId, Buffer.byteLength("final")));
  const ended = registry.open(scope); const endedId = ended.id; client.registerStream(endedId, scope, () => {}); ended.end("complete");
  assert.doesNotThrow(() => registry.cancel(scope, endedId));
  registry.close(); client.close();
});
