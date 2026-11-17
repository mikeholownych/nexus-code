/**
 * Concurrent refreshes of one rotating refresh token share a single request (docs/INVARIANTS.md I-AUTH-5).
 * A rotating refresh token is consumed by its first use; a second concurrent refresh with the same token fails and, worse,
 * can leave the store holding the wrong rotation. Reproduced against a local issuer that rejects a reused token (EI-3).
 */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { refreshOAuth, setOAuthEndpoints } from "../src/oauth.js";

test("two concurrent refreshes with the same rotating token make one token request and agree", async (t) => {
  const used = new Set<string>();
  let posts = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      posts++;
      const refresh = new URLSearchParams(raw).get("refresh_token") ?? "";
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        if (used.has(refresh)) { res.statusCode = 400; res.end(JSON.stringify({ error: "invalid_grant" })); return; }
        used.add(refresh);
        res.end(JSON.stringify({ access_token: `access-${posts}`, refresh_token: `rotated-${posts}`, expires_in: 3600 }));
      }, 50);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  setOAuthEndpoints({ chatgptIssuer: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  t.after(async () => { setOAuthEndpoints(null); server.closeAllConnections?.(); await new Promise<void>((r) => server.close(() => r())); });
  const cred = { type: "oauth" as const, access: "old", refresh: "r0", expiresAt: 1, label: "x", savedAt: "t" } as any;
  const [a, b] = await Promise.all([refreshOAuth("chatgpt", cred), refreshOAuth("chatgpt", cred)]);
  assert.equal(posts, 1, "one token request for two concurrent refreshes");
  assert.equal((a as any).access, (b as any).access);
  assert.equal((a as any).refresh, "rotated-1");
});

test("a later refresh after the first completed is a new request", async (t) => {
  let posts = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => { posts++; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ access_token: `a${posts}`, refresh_token: `r${posts}`, expires_in: 3600 })); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  setOAuthEndpoints({ chatgptIssuer: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  t.after(async () => { setOAuthEndpoints(null); server.closeAllConnections?.(); await new Promise<void>((r) => server.close(() => r())); });
  const cred = { type: "oauth" as const, access: "old", refresh: "r0", expiresAt: 1, label: "x", savedAt: "t" } as any;
  await refreshOAuth("chatgpt", cred);
  await refreshOAuth("chatgpt", cred);
  assert.equal(posts, 2);
});
