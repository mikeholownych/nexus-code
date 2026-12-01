import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { startGateway } from "./helpers/fixtures.js";
import { startGateway as startProviderGateway } from "./helpers/provider_fixture.js";

test("the scripted gateway rejects non-chat routes without consuming a chat reply", async () => {
  const gateway = await startGateway(() => ({ kind: "text", content: "scripted reply" }));
  try {
    const metrics = await fetch(`${gateway.url.replace(/\/v1$/, "")}/metrics`);
    assert.equal(metrics.status, 404);
    assert.equal(gateway.requests.length, 0);

    const chat = await fetch(`${gateway.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(chat.status, 200);
    assert.equal((await chat.json()).choices[0].message.content, "scripted reply");
    assert.equal(gateway.requests.length, 1);
  } finally {
    await gateway.close();
  }
});

test("the provider recovery gateway rejects non-chat routes without consuming a chat reply", async () => {
  const gateway = await startProviderGateway(() => ({ kind: "text", content: "scripted reply" }));
  try {
    const metrics = await fetch(`${gateway.url.replace(/\/v1$/, "")}/metrics`);
    assert.equal(metrics.status, 404);
    assert.equal(gateway.requests.length, 0);

    const chat = await fetch(`${gateway.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(chat.status, 200);
    assert.equal((await chat.json()).choices[0].message.content, "scripted reply");
    assert.equal(gateway.requests.length, 1);
  } finally {
    await gateway.close();
  }
});
