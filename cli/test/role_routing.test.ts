import { test } from "node:test";
import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import http, { type AddressInfo } from "node:http";
import os from "node:os";
import { createRoleClient } from "../src/client.js";
import { parseProvidersDocument } from "../src/provider_file.js";
import { setOperatorProviders } from "../src/providers.js";
import { AutonomousAgent } from "../src/agent.js";
import type { HarnessConfig, ModelRoutingRole } from "../src/types.js";

const roles: ModelRoutingRole[] = ["planning", "coding", "search", "memory", "shell_summary", "goal_review"];

test("each configured role sends only to its own endpoint with its own credential and headers", async () => {
  const seen: Array<{ role: string; url: string; headers: http.IncomingHttpHeaders; model: string }> = [];
  const servers: http.Server[] = [];
  const endpoints: string[] = [];
  try {
    for (const role of roles) {
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          seen.push({ role, url: req.url ?? "", headers: req.headers, model: body.model });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: role, choices: [{ index: 0, message: { role: "assistant", content: role }, finish_reason: "stop" }] }));
        });
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      endpoints.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
    }
    const providerDefs = parseProvidersDocument({ providers: Object.fromEntries(roles.map((role, index) => [`route-${role.replaceAll("_", "-")}`, {
      label: role, protocol: "openai-chat", baseUrl: endpoints[index], auth: "header", authHeader: `X-Role-Auth-${role.replaceAll("_", "-")}`,
      credentialEnv: `ROLE_${role.toUpperCase()}_KEY`, headers: { "X-Role-Name": role },
    }])) });
    setOperatorProviders(providerDefs);
    const roleRoutes = Object.fromEntries(roles.map((role, index) => [role, {
      provider: `route-${role.replaceAll("_", "-")}`, endpoint: endpoints[index], model: `model-${index}`, apiKey: `synthetic-${role}`,
      credentialOrigin: new URL(endpoints[index]).origin, revision: `revision-${index}`,
    }])) as NonNullable<HarnessConfig["roleRoutes"]>;
    const config: HarnessConfig = {
      provider: "compatible", endpoint: endpoints[0], model: "base", roleRoutes,
      authorizedDisclosureOrigins: endpoints.map((endpoint) => new URL(endpoint).origin),
      fallbackEndpoints: ["http://127.0.0.1:1/fallback"], workspace: os.tmpdir(), shell: "bash", maxSteps: 1, temperature: 0.1,
    };
    for (const role of roles) {
      const client = createRoleClient(config, role);
      assert.ok(client, `${role} route should create a client`);
      const result = await client.chatCompletion([{ role: "user", content: "synthetic fixture" }], []);
      assert.equal(result.content, role);
    }
    assert.equal(seen.length, roles.length);
    for (const [index, role] of roles.entries()) {
      assert.equal(seen[index].role, role);
      assert.equal(seen[index].url, "/v1/chat/completions");
      assert.equal(seen[index].model, `model-${index}`);
      assert.equal(seen[index].headers[`x-role-auth-${role.replaceAll("_", "-")}`], `synthetic-${role}`);
      assert.equal(seen[index].headers["x-role-name"], role);
      assert.equal(seen[index].headers.authorization, undefined);
      for (const other of roles.filter((candidate) => candidate !== role)) {
        assert.equal(seen[index].headers[`x-role-auth-${other.replaceAll("_", "-")}`], undefined, `${role} must not receive ${other}'s credential header`);
      }
    }
  } finally {
    setOperatorProviders([]);
    for (const server of servers) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test("a failed configured route does not transfer its request to the main or fallback endpoint", async () => {
  let fallbackCalls = 0;
  const fallback = http.createServer((_req, res) => { fallbackCalls++; res.writeHead(200); res.end("{}"); });
  await new Promise<void>((resolve) => fallback.listen(0, "127.0.0.1", resolve));
  const fallbackEndpoint = `http://127.0.0.1:${(fallback.address() as AddressInfo).port}/v1`;
  const unavailable = `http://127.0.0.1:1/role/v1`;
  try {
    const config: HarnessConfig = {
      endpoint: fallbackEndpoint, model: "main-model", fallbackEndpoints: [fallbackEndpoint],
      roleRoutes: { goal_review: { provider: "compatible", endpoint: unavailable, model: "review-model", apiKey: "review-secret", credentialOrigin: new URL(unavailable).origin } },
      authorizedDisclosureOrigins: [new URL(fallbackEndpoint).origin, new URL(unavailable).origin],
      workspace: os.tmpdir(), shell: "bash", maxSteps: 1, temperature: 0.1,
    };
    const client = createRoleClient(config, "goal_review");
    assert.ok(client);
    await assert.rejects(() => client.chatCompletion([{ role: "user", content: "must stay bound" }], []), /Inference request failed: fetch failed \(cause: bad port\)/);
    assert.equal(fallbackCalls, 0);
  } finally {
    fallback.closeAllConnections?.();
    await new Promise<void>((resolve) => fallback.close(() => resolve()));
  }
});

test("reviewer agents bind to goal_review and status routes omit credentials", () => {
  const roleRoutes = { goal_review: { provider: "compatible", endpoint: "https://review.example.test/v1", model: "review-v1", apiKey: "never-surface", credentialOrigin: "https://review.example.test", revision: "rev-1" } };
  const config: HarnessConfig = {
    endpoint: "http://127.0.0.1:1234/v1", model: "main", role: "reviewer", roleRoutes,
    authorizedDisclosureOrigins: ["https://review.example.test"], workspace: os.tmpdir(), shell: "bash", maxSteps: 1, temperature: 0.1,
  };
  const agent = new AutonomousAgent(config, 0, { durable: false });
  try {
    assert.equal((agent as any).client, agent.getRoleClient("goal_review"));
    assert.deepEqual(agent.getEffectiveRoleRoutes(), [{ role: "goal_review", provider: "compatible", model: "review-v1", revision: "rev-1" }]);
    assert.equal(JSON.stringify(agent.getEffectiveRoleRoutes()).includes("never-surface"), false);
  } finally {
    agent.shutdown();
  }
});

test("capacity admission is recomputed per role route while explicit limits remain in force", async () => {
  const config: HarnessConfig = {
    endpoint: "http://127.0.0.1:1234/v1", model: "main", contextLimit: 10_000, completionReserveTokens: 800,
    roleRoutes: {
      planning: { provider: "compatible", endpoint: "https://planning.example.test/v1", model: "planning-v1", revision: "p1" },
      coding: { provider: "compatible", endpoint: "https://coding.example.test/v1", model: "coding-v1", revision: "c1" },
    },
    authorizedDisclosureOrigins: ["https://planning.example.test", "https://coding.example.test"],
    workspace: os.tmpdir(), shell: "bash", maxSteps: 1, temperature: 0.1,
  };
  const agent = new AutonomousAgent(config, 0, { durable: false });
  try {
    const planning = agent.getRoleClient("planning")! as any;
    const coding = agent.getRoleClient("coding")! as any;
    planning.discoverAdvertisement = async () => ({ state: "supported", advertised: { via: "catalog", contextLength: 32_000, maxCompletionTokens: 12_000, tokenize: false } });
    coding.discoverAdvertisement = async () => ({ state: "supported", advertised: { via: "catalog", contextLength: 6_000, maxCompletionTokens: 2_000, tokenize: false } });
    await (agent as any).refreshCapabilities(planning, "planning role", true);
    assert.equal((agent as any).effectiveLimits().contextLimit, 10_000, "operator context limit caps the planning endpoint");
    assert.equal((agent as any).effectiveLimits().outputAllowance, 800, "operator usage limit remains in force");
    await (agent as any).refreshCapabilities(coding, "coding role", true);
    assert.equal((agent as any).effectiveLimits().contextLimit, 6_000, "coding route capacity replaces planning route capacity");
    assert.equal((agent as any).effectiveLimits().outputAllowance, 800, "route switch must not loosen the explicit output limit");
  } finally {
    agent.shutdown();
  }
});

test("an auxiliary role's limits apply to its own request only, also when that request fails", async () => {
  const config: HarnessConfig = {
    endpoint: "http://127.0.0.1:1234/v1", model: "main",
    roleRoutes: { search: { provider: "compatible", endpoint: "https://search.example.test/v1", model: "search-v1" } },
    authorizedDisclosureOrigins: ["https://search.example.test"],
    workspace: os.tmpdir(), shell: "bash", maxSteps: 1, temperature: 0.1,
  };
  const agent = new AutonomousAgent(config, 0, { durable: false }) as any;
  try {
    const search = agent.getRoleClient("search");
    const advertise = (contextLength: number) => async () => ({ state: "supported", advertised: { via: "catalog", contextLength, maxCompletionTokens: 1_000, tokenize: false } });
    agent.client.discoverAdvertisement = advertise(64_000);
    search.discoverAdvertisement = advertise(8_000);
    await agent.refreshCapabilities(agent.client, "main", true);
    assert.equal(agent.effectiveLimits().contextLimit, 64_000);
    const inside = await agent.withRoleCapabilities(search, "search role", undefined, async () => agent.effectiveLimits().contextLimit);
    assert.equal(inside, 8_000);
    assert.equal(agent.effectiveLimits().contextLimit, 64_000);
    await assert.rejects(agent.withRoleCapabilities(search, "search role", undefined, async () => { throw new Error("route down"); }), /route down/);
    assert.equal(agent.effectiveLimits().contextLimit, 64_000);
  } finally {
    agent.shutdown();
  }
});
