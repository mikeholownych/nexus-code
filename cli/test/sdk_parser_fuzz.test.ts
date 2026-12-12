import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { parseCommand, ProtocolError } from "../src/protocol.js";
import { parseMessage } from "../src/acp/jsonrpc.js";
import { readRegistry, registryFile, registryDir } from "../src/worktrunk/registry.js";
import { parsePolicyToml, PolicyParseError, renderPolicyTomlString } from "../src/core/managed_policy_toml.js";
import { WebhookListener, webhookSignature, type WebhookDelivery } from "../src/core/trigger_webhook.js";
import { trackResource } from "./helpers/leak_guard.js";

const FUZZ_SEED = 0x1400;
const FUZZ_RUNS = 80;
const generatedJsonText = fc.oneof(
  fc.string({ maxLength: 4096 }),
  fc.jsonValue().map((value) => JSON.stringify(value)),
);

function assertParserErrorOnly(parse: (input: string) => unknown, isExpected: (error: unknown) => boolean): void {
  fc.assert(fc.property(fc.string({ maxLength: 4096 }), (input) => {
    try {
      parse(input);
    } catch (error) {
      assert.ok(isExpected(error), `unexpected parser exception: ${String(error)}`);
    }
  }), { seed: FUZZ_SEED, numRuns: FUZZ_RUNS });
}

test("sidecar protocol parser accepts or rejects generated text with ProtocolError only", () => {
  const commandText = fc.record({
    v: fc.integer({ min: 0, max: 3 }),
    type: fc.constantFrom("initialize", "prompt.submit", "steer", "approve", "deny", "session.resume", "unknown"),
    id: fc.string({ minLength: 1, maxLength: 200 }),
    text: fc.string({ minLength: 1, maxLength: 512 }),
    session: fc.string({ maxLength: 200 }),
  }).map((message) => JSON.stringify(message));
  fc.assert(fc.property(fc.oneof(generatedJsonText, commandText), (input) => {
    try {
      parseCommand(input);
    } catch (error) {
      assert.ok(error instanceof ProtocolError, `unexpected parser exception: ${String(error)}`);
    }
  }), { seed: FUZZ_SEED, numRuns: FUZZ_RUNS });
});

test("ACP JSON-RPC parser classifies generated text without throwing", () => {
  const rpcText = fc.record({
    jsonrpc: fc.constantFrom("2.0", "1.0"),
    id: fc.oneof(fc.integer(), fc.string({ maxLength: 200 }), fc.constant(null)),
    method: fc.string({ minLength: 1, maxLength: 256 }),
    params: fc.jsonValue(),
  }).map((message) => JSON.stringify(message));
  fc.assert(fc.property(fc.oneof(generatedJsonText, rpcText), (input) => {
    const result = parseMessage(input);
    assert.ok(result.kind === "request" || result.kind === "notification" || result.kind === "response" || result.kind === "invalid");
  }), { seed: FUZZ_SEED + 1, numRuns: FUZZ_RUNS });
});

test("worktree registry reader contains generated JSON and corrupt text", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-registry-fuzz-"));
  const commonDir = path.join(root, "common");
  fs.mkdirSync(registryDir(commonDir), { recursive: true });
  const file = registryFile(commonDir);
  const registryText = fc.record({
    version: fc.integer({ min: -1, max: 2 }),
    worktrees: fc.array(fc.record({
      branch: fc.string({ maxLength: 80 }),
      path: fc.string({ maxLength: 160 }),
      base: fc.string({ maxLength: 80 }),
      createdAt: fc.string({ maxLength: 80 }),
      vars: fc.jsonValue(),
    }), { maxLength: 20 }),
  }).map((value) => JSON.stringify(value));
  const validRegistry = fc.record({
    version: fc.constant(1),
    worktrees: fc.array(fc.record({
      branch: fc.string({ minLength: 1, maxLength: 80 }),
      path: fc.string({ minLength: 1, maxLength: 160 }),
      base: fc.string({ minLength: 1, maxLength: 80 }),
      createdAt: fc.string({ minLength: 1, maxLength: 80 }),
      vars: fc.dictionary(fc.string({ maxLength: 80 }), fc.string({ maxLength: 256 }), { maxKeys: 10 }),
    }).map(({ vars, ...entry }) => ({ ...entry, vars: { ...vars } })), { maxLength: 20 }),
  });
  try {
    fc.assert(fc.property(fc.oneof(generatedJsonText, registryText), (input) => {
      fs.writeFileSync(file, input, { mode: 0o600 });
      const result = readRegistry(commonDir);
      assert.equal(result.registry.version, 1);
      assert.ok(Array.isArray(result.registry.worktrees));
      if (result.warning !== undefined) assert.equal(result.registry.worktrees.length, 0);
    }), { seed: FUZZ_SEED + 2, numRuns: FUZZ_RUNS });
    fc.assert(fc.property(validRegistry, (registry) => {
      fs.writeFileSync(file, JSON.stringify(registry), { mode: 0o600 });
      const result = readRegistry(commonDir);
      assert.equal(result.warning, undefined);
      assert.deepEqual(result.registry.worktrees, registry.worktrees);
    }), { seed: FUZZ_SEED + 5, numRuns: FUZZ_RUNS });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("managed policy TOML parser accepts generated text or throws only PolicyParseError", () => {
  assertParserErrorOnly(parsePolicyToml, (error) => error instanceof PolicyParseError);
  const stringChars = ["a", "Z", "0", " ", "\\", '"', "#", "[", "]", "=", "é", "🐈"];
  fc.assert(fc.property(fc.array(fc.constantFrom(...stringChars), { maxLength: 256 }).map((parts) => parts.join("")), (value) => {
    const parsed = parsePolicyToml(`value = ${renderPolicyTomlString(value)}`);
    assert.equal(parsed.root.get("value")?.value, value);
  }), { seed: FUZZ_SEED + 4, numRuns: FUZZ_RUNS });
});

function post(port: number, route: string, body: Buffer, headers: Record<string, string>): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: "127.0.0.1", port, path: route, method: "POST", headers: {
      ...headers,
      "content-length": String(body.byteLength),
    } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

test("webhook listener authenticates generated bounded payload bytes and preserves them unchanged", async () => {
  const workspaceKey = "0123456789ab";
  const triggerId = "fuzz";
  const route = `/hook/${workspaceKey}/${triggerId}`;
  const secret = Buffer.from("0123456789abcdef0123456789abcdef");
  const nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  const timestamp = String(Math.floor(nowMs / 1000));
  const deliveries: WebhookDelivery[] = [];
  const listener = new WebhookListener({
    host: "127.0.0.1",
    port: 0,
    maxBodyBytes: 2048,
    hasAuthentication: () => true,
    lookup: (key, id) => key === workspaceKey && id === triggerId ? { secret, allowedOrigins: [] } : undefined,
    onDelivery: (delivery) => { deliveries.push(delivery); return { accepted: true }; },
    now: () => nowMs,
  });
  const { port } = await listener.start();
  trackResource("webhook listener", `port ${port}`, () => listener.listening, () => listener.close());
  let sequence = 0;
  try {
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 2048 }), async (bytes) => {
      const body = Buffer.from(bytes);
      const deliveryId = `fuzz-${(sequence++).toString(36)}`;
      const signature = webhookSignature(secret, route, timestamp, deliveryId, body);
      const response = await post(port, route, body, {
        "x-nexus-timestamp": timestamp,
        "x-nexus-delivery": deliveryId,
        "x-nexus-signature": signature,
      });
      assert.equal(response.status, 202);
      const delivered = deliveries.at(-1);
      assert.ok(delivered);
      assert.deepEqual(delivered.body, body);
    }), { seed: FUZZ_SEED + 3, numRuns: 30 });
  } finally {
    await listener.close();
  }
});
