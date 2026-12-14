import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AutonomousAgent } from "../src/agent.js";
import { buildConfig } from "../src/config.js";
import { CLIENT_DEFAULT_CONTEXT } from "../src/core/provider_capabilities.js";

async function session(t: TestContext, options: {
  model?: string; envLimit?: string; flagLimit?: string; failure?: "timeout" | "500";
} = {}) {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization].join(" "));
    if (options.failure === "timeout") {
      res.writeHead(200);
      res.write('{"data":[');
      return;
    }
    if (options.failure === "500") res.writeHead(500);
    res.end(JSON.stringify({ data: [
      { id: "engineering/qwen4-loom", max_model_len: 1048576 },
      { id: "engineering/auto", context_length: 131072 },
    ] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "startup-context-"));
  const previous = process.env;
  process.env = { ...previous, LOCAL_LLM_ENDPOINT: `http://127.0.0.1:${address.port}/v1`,
    LOCAL_LLM_API_KEY: "fixture-key", LOCAL_LLM_MODEL: options.model ?? "engineering/auto" };
  if (options.envLimit) process.env.NEXUS_CONTEXT_LIMIT = options.envLimit;
  else delete process.env.NEXUS_CONTEXT_LIMIT;
  t.after(() => { process.env = previous; fs.rmSync(workspace, { recursive: true, force: true }); });
  const config = buildConfig({ workspace, contextLimit: options.flagLimit });
  const agent = new AutonomousAgent(config);
  t.after(() => agent.shutdown());
  return { agent, config, requests };
}

for (const [model, limit] of [["engineering/auto", 131072], ["engineering/qwen4-loom", 1048576]] as const) {
  test(`startup uses only the matching advertisement for ${model}`, async t => {
    const { agent, config, requests } = await session(t, { model });
    await agent.discoverStartupContext();
    assert.equal(agent.getContextBudget().contextLimit, limit);
    assert.equal(agent.getProviderCapabilities()?.contextSource, "advertised");
    assert.equal(config.contextLimit, undefined, "discovery must not become an operator cap");
    assert.deepEqual(requests, ["GET /v1/models Bearer fixture-key"]);
  });
}

for (const flagLimit of [undefined, "16384"]) {
  test(`explicit ${flagLimit ? "flag" : "environment"} limit skips discovery`, async t => {
    const { agent, requests } = await session(t, { envLimit: "32768", flagLimit });
    await agent.discoverStartupContext();
    assert.equal(agent.getContextBudget().contextLimit, flagLimit ? 16384 : 32768);
    assert.deepEqual(requests, []);
  });
}

for (const failure of ["timeout", "500", "unlisted"] as const) {
  test(`startup silently keeps the default on ${failure}`, { timeout: 8000 }, async t => {
    const { agent, requests } = await session(t, failure === "unlisted" ? { model: "other" } : { failure });
    const started = performance.now();
    await agent.discoverStartupContext();
    assert.ok(performance.now() - started < 3000, "two second deadline plus scheduling margin");
    assert.equal(agent.getContextBudget().contextLimit, CLIENT_DEFAULT_CONTEXT);
    assert.equal(requests.length, 1);
  });
}
