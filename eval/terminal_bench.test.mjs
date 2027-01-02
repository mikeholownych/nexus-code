import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { costOf, Ledger, normaliseRequest, startMeteredProxy } from "./terminal_bench/metered_proxy.mjs";
import { checkArtifact, estimate, harborEnv, harborJob, schedule, selectTasks, validateConfig } from "./terminal_bench/run.mjs";
import { bootstrapMean, mergeProxyStats, renderMarkdown, summarise, trialRow } from "./terminal_bench/score.mjs";
import { scriptedReply, startScriptedModel } from "./terminal_bench/scripted_model.mjs";

const HERE = path.join(path.dirname(fileURLToPath(import.meta.url)), "terminal_bench");
const prices = { input: 1, cachedInput: 0.1, output: 2 };
const settings = { model: "m", limits: { context: 1000, output: 100 }, sampling: { temperature: 0, seed: 7 }, upstreamBody: { provider: { only: ["p"] } }, prices, clientToken: "tok", retryBaseMs: 1 };
const config = (name) => JSON.parse(fs.readFileSync(path.join(HERE, "configs", `${name}.json`), "utf8"));
const chat = (origin, body, key = "tok.trial-1") => fetch(`${origin}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }) });

/** An upstream whose answers the test chooses; it records what it was sent. */
async function upstream(t, answer) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
    answer(res, seen.length);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/v1`, seen };
}
const okJson = (usage) => (res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [], provider: "p", usage })); };
async function proxyFor(t, up, capUsd = 100, extra = {}) {
  const ledger = new Ledger({ capUsd });
  const proxy = await startMeteredProxy({ ...settings, upstream: up.url, authToken: "real-key", ledger, ...extra });
  t.after(() => proxy.close());
  return { proxy, ledger };
}

test("both agents' requests become the same request, and each overwritten field is counted", () => {
  const messages = [{ role: "user", content: "x" }];
  const a = normaliseRequest({ model: "other", messages, temperature: 0.7, top_p: 0.5, max_completion_tokens: 9, stream: true }, settings);
  const b = normaliseRequest({ messages, stream: true, stream_options: { include_usage: false } }, settings);
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(a.body, { messages, stream: true, model: "m", max_tokens: 100, temperature: 0, seed: 7, provider: { only: ["p"] }, stream_options: { include_usage: true } });
  assert.deepEqual(a.changed.sort(), ["max_completion_tokens", "max_tokens", "model", "provider", "seed", "temperature", "top_p"]);
});

test("a message field the server refuses is dropped for every agent and counted", () => {
  const history = [{ role: "user", content: "hi" }, { role: "assistant", content: "a", reasoning_content: "why" }];
  const on = { ...settings, dropMessageFields: ["reasoning_content"] };
  const { body, changed } = normaliseRequest({ messages: history }, on);
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }, { role: "assistant", content: "a" }]);
  assert.ok(changed.includes("messages.reasoning_content"));
  assert.ok(!normaliseRequest({ messages: history.slice(0, 1) }, on).changed.includes("messages.reasoning_content"));
  assert.deepEqual(normaliseRequest({ messages: history }, settings).body.messages, history);
});

test("cost uses the upstream's figure, else the prices with cached input discounted", () => {
  assert.equal(costOf({ cost: 0.5, prompt_tokens: 1e6 }, prices), 0.5);
  assert.equal(costOf({ prompt_tokens: 1e6, prompt_tokens_details: { cached_tokens: 5e5 }, completion_tokens: 1e6 }, prices), 0.5 + 0.05 + 2);
});

test("the proxy keeps the real key to itself and attributes usage to the trial in the token", async (t) => {
  const up = await upstream(t, okJson({ prompt_tokens: 10, completion_tokens: 5, cost: 0.25 }));
  const { proxy, ledger } = await proxyFor(t, up);
  assert.equal((await chat(proxy.origin, {})).status, 200);
  assert.equal((await chat(proxy.origin, {}, "wrong.trial-1")).status, 401);
  assert.equal(up.seen.length, 1);
  assert.equal(up.seen[0].auth, "Bearer real-key");
  const stats = proxy.stats()["trial-1"];
  assert.deepEqual([stats.requests, stats.answered, stats.inputTokens, stats.outputTokens, stats.costUsd, stats.providers], [1, 1, 10, 5, 0.25, { p: 1 }]);
  assert.equal(ledger.spentUsd, 0.25);
  assert.equal(ledger.reservedUsd, 0);
});

test("a streamed answer passes through unchanged and its usage report is read", async (t) => {
  const events = `data: {"choices":[{"delta":{"content":"né"}}]}\n\ndata: {"choices":[],"provider":"p","usage":{"prompt_tokens":3,"completion_tokens":4,"cost":0.1}}\n\ndata: [DONE]\n\n`;
  const up = await upstream(t, (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const bytes = Buffer.from(events);
    res.write(bytes.subarray(0, 37));
    setTimeout(() => res.end(bytes.subarray(37)), 5);
  });
  const { proxy } = await proxyFor(t, up);
  assert.equal(await (await chat(proxy.origin, { stream: true })).text(), events);
  assert.equal(proxy.stats()["trial-1"].costUsd, 0.1);
  assert.equal(proxy.stats()["trial-1"].providers.p, 1);
});

test("a request that could pass the spending cap is refused before it is sent", async (t) => {
  const up = await upstream(t, okJson({ prompt_tokens: 1, completion_tokens: 1, cost: 0.0002 }));
  const { proxy, ledger } = await proxyFor(t, up, 0.0004);
  assert.equal((await chat(proxy.origin, {})).status, 200);
  const refused = await chat(proxy.origin, {});
  assert.equal(refused.status, 402);
  assert.equal(up.seen.length, 1);
  assert.equal(ledger.exhausted, true);
  assert.ok(ledger.spentUsd <= ledger.capUsd);
  assert.equal(proxy.stats()["trial-1"].refusedForBudget, 1);
});

test("transient upstream failures are retried for the agent and an unusable request is not", async (t) => {
  const up = await upstream(t, (res, n) => {
    if (n < 3) { res.writeHead(n === 1 ? 503 : 429); return res.end(); }
    okJson({ prompt_tokens: 1, completion_tokens: 1, cost: 0.01 })(res);
  });
  const { proxy, ledger } = await proxyFor(t, up);
  assert.equal((await chat(proxy.origin, {})).status, 200);
  const stats = proxy.stats()["trial-1"];
  assert.deepEqual([stats.requests, stats.upstreamFailures, stats.upstreamRetries, stats.answered], [1, 2, 2, 1]);
  assert.equal(ledger.spentUsd, 0.01);
  const bad = await upstream(t, (res) => { res.writeHead(400); res.end("{}"); });
  const second = await proxyFor(t, bad);
  assert.equal((await chat(second.proxy.origin, {})).status, 400);
  assert.equal(bad.seen.length, 1);
  assert.equal(second.ledger.reservedUsd, 0);
  assert.deepEqual([stats.rejected, second.proxy.stats()["trial-1"].rejected], [0, 1]);
});

test("an answer cut before its usage report is charged by estimate, not for free", async (t) => {
  const up = await upstream(t, (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: {"choices":[{"delta":{"content":"${"x".repeat(300)}"}}]}\n\n`);
    setTimeout(() => res.destroy(), 5);
  });
  const { proxy, ledger } = await proxyFor(t, up);
  await assert.rejects((await chat(proxy.origin, { stream: true })).text(), { name: "TypeError", message: "terminated" });
  assert.equal(proxy.stats()["trial-1"].estimatedRequests, 1);
  assert.ok(ledger.spentUsd > 0);
  assert.equal(ledger.reservedUsd, 0);
});

test("a model server that breaks off or stays away is noted on the trial, an agent that hangs up is not", async (t) => {
  const sse = (res, text) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(text); };
  const interrupted = async (answer, call = async (origin) => { await (await chat(origin, { stream: true })).text(); }) => {
    const { proxy } = await proxyFor(t, await upstream(t, answer), 100, { retries: 1 });
    await call(proxy.origin).catch((error) => assert.equal(error.message, "terminated"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    return proxy.stats()["trial-1"].interrupted;
  };
  const partial = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n';
  assert.equal(await interrupted((res) => { sse(res, `${partial}data: {"error":{"message":"provider"}}\n\n`); res.end(); }), 1);
  assert.equal(await interrupted((res) => { sse(res, partial); setTimeout(() => res.destroy(), 10); }), 1);
  assert.equal(await interrupted((res) => { res.writeHead(503); res.end(); }), 1);
  assert.equal(await interrupted((res) => { sse(res, partial); res.end("data: [DONE]\n\n"); }), 0);
  assert.equal(await interrupted((res) => sse(res, partial), async (origin) => {
    const hangUp = new AbortController();
    const res = await fetch(`${origin}/v1/chat/completions`, { method: "POST", signal: hangUp.signal, headers: { authorization: "Bearer tok.trial-1" }, body: '{"messages":[],"stream":true}' });
    await res.body.getReader().read();
    hangUp.abort();
  }), 0);
});

test("the proxy refuses to listen on every interface", async () => {
  await assert.rejects(startMeteredProxy({ ...settings, host: "0.0.0.0", upstream: "http://127.0.0.1:1/v1", ledger: new Ledger({ capUsd: 1 }) }), /every interface/);
});

test("the committed configurations are valid, pinned and give both agents the same limits", () => {
  for (const name of ["terminal-bench-2.1", "terminal-bench-2.1-local", "terminal-bench-4.1", "selftest"]) {
    const c = validateConfig(config(name));
    const jobs = Object.fromEntries(["nexus", "goose"].map((agent) => [agent, harborJob({ config: c, agent, sample: 1, origin: "http://10.0.0.1:1", runToken: "tok", files: { nexus: "/n", node: "/d", goose: "/g" }, tasks: ["a"], jobsDir: "/j" })]));
    const { agents: [n], job_name: _a, ...nexusRest } = jobs.nexus;
    const { agents: [g], job_name: _b, ...gooseRest } = jobs.goose;
    assert.deepEqual(nexusRest, gooseRest);
    for (const key of ["max_turns", "context_limit", "temperature", "run_token"]) assert.equal(n.kwargs[key], g.kwargs[key], key);
    assert.equal(g.model_name, `openai/${n.kwargs.model}`);
  }
  const broken = config("terminal-bench-2.1");
  broken.dataset.ref = "latest";
  delete broken.agents.nexus.sandbox;
  assert.throws(() => validateConfig(broken), /sha256 ref[\s\S]*sandbox must be stated/);
});

test("Harbor gets neither the real key nor a key whose value is in a job's settings, which it would blank and then not resume", () => {
  const c = validateConfig(config("terminal-bench-2.1-local"));
  const env = harborEnv({ PATH: "/bin", [c.model.apiKeyEnv]: "real-key" }, c.model.apiKeyEnv);
  assert.equal(env.PATH, "/bin");
  assert.ok(!Object.values(env).includes("real-key"));
  assert.ok(env.OPENAI_API_KEY);
  for (const agent of ["nexus", "goose"]) {
    const job = harborJob({ config: c, agent, sample: 1, origin: "http://10.0.0.1:1", runToken: "tok", files: { nexus: "/n", node: "/d", goose: "/g" }, tasks: ["a"], jobsDir: "/j" });
    assert.ok(!JSON.stringify(job).includes(env.OPENAI_API_KEY), agent);
  }
});

test("a self-hosted model is refused unless exactly the pinned weights answer to its name", async (t) => {
  let digests = ["sha256:aa"];
  const server = http.createServer((req, res) => {
    res.writeHead(req.headers.authorization === "Bearer k" ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "m", serving: digests.map((d) => ({ artifact_digest: d })) }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const check = (over = {}) => checkArtifact({ upstream: `http://127.0.0.1:${server.address().port}/v1`, authToken: "k", model: "m", sha256: "aa", ...over });
  await check();
  digests = ["sha256:aa", "sha256:aa"];
  await check();
  digests = ["sha256:aa", "sha256:bb"];
  await assert.rejects(check(), /served by sha256:aa, sha256:bb/);
  await assert.rejects(check({ model: "other" }), (e) => /served by nothing/.test(e.message) && e.away === true);
  await assert.rejects(check({ sha256: "cc" }), (e) => !e.away);
  await assert.rejects(check({ authToken: "x" }), /HTTP 401/);
});

test("a free model runs under a cap of zero and a priced one does not", () => {
  const free = new Ledger({ capUsd: 0 });
  assert.equal(free.reserve(costOf({ prompt_tokens: 9, completion_tokens: 9 }, { input: 0, output: 0 })), true);
  assert.equal(new Ledger({ capUsd: 0 }).reserve(costOf({ prompt_tokens: 9, completion_tokens: 9 }, prices)), false);
});

test("the agents take turns going first, and the estimate covers both of them", () => {
  assert.deepEqual(schedule(["a", "b"], 2).map((j) => `${j.sample}${j.agent}`), ["1a", "1b", "2b", "2a"]);
  const c = config("terminal-bench-2.1");
  const plan = estimate(c, 10, 2);
  assert.equal(plan.trials, 40);
  assert.equal(plan.usd.expected, 40 * c.costPerTrialUsd.expected);
});

const usage = { requests: 2, answered: 2, upstreamFailures: 0, upstreamRetries: 0, rejected: 0, interrupted: 0, waitedMs: 0, refusedForBudget: 0, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, costUsd: 0.1, estimatedRequests: 0, providers: { p: 2 }, overwritten: {} };
const phase = { started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:01:00Z" };
const result = (over = {}) => ({ task_name: "org/t", trial_name: "t__1", task_checksum: "c", agent_info: { version: "1" }, agent_setup: phase, agent_execution: phase, verifier_result: { rewards: { reward: 1 } }, exception_info: null, ...over });
const rowOf = (over, model = usage) => trialRow(result(over), { agent: "nexus", sample: 1, proxy: model ? { t__1: model } : {} });

test("a trial is invalid for the same reasons whichever agent ran it", () => {
  assert.deepEqual([rowOf().passed, rowOf().invalid, rowOf().agentSeconds], [true, null, 60]);
  const timeout = rowOf({ exception_info: { exception_type: "AgentTimeoutError" }, verifier_result: { rewards: { reward: 0 } } });
  assert.deepEqual([timeout.passed, timeout.invalid, timeout.timedOut], [false, null, true]);
  assert.equal(rowOf({ verifier_result: null }).invalid, "no verdict from the verifier");
  assert.equal(rowOf({}, null).invalid, "agent never called the model");
  assert.equal(rowOf({}, { ...usage, interrupted: 1 }).invalid, "model server failed during the trial");
  assert.equal(rowOf({}, { ...usage, waitedMs: 61_000 }).invalid, "model server failed during the trial");
  assert.equal(rowOf({}, { ...usage, waitedMs: 15_000, upstreamFailures: 2 }).invalid, null);
  assert.equal(rowOf({}, { ...usage, refusedForBudget: 1 }).invalid, "spending cap reached");
  assert.equal(rowOf({ agent_execution: null, verifier_result: null, exception_info: { exception_type: "X" } }).invalid, "agent could not be installed");
  assert.equal(rowOf({ agent_setup: null, agent_execution: null, verifier_result: null, exception_info: { exception_type: "X" } }).invalid, "environment did not start");
});

/** `outcomes`: per task, [nexus passes, goose passes] out of `n`. */
const rowsFor = (outcomes, n = 3) => outcomes.flatMap((pair, i) => ["nexus", "goose"].flatMap((agent, a) => Array.from({ length: n }, (_, s) => ({ agent, sample: s + 1, task: `t${i}`, agentVersion: "1", passed: s < pair[a], invalid: null, timedOut: false, agentSeconds: 1, claim: agent === "nexus" ? "VERIFIED" : null, model: usage }))));
const summary = (rows, over = {}) => summarise(rows, { agents: ["nexus", "goose"], expectedTrials: rows.length / 2, spentUsd: 1, ...over });

test("the verdict follows the interval in both directions, and a loss is reported as a loss", () => {
  assert.equal(summary(rowsFor(Array(20).fill([0, 3]))).verdict, "nexus behind");
  assert.equal(summary(rowsFor(Array(20).fill([3, 0]))).verdict, "nexus ahead");
  assert.equal(summary(rowsFor([[3, 0], [0, 3], [3, 3], [0, 0]])).verdict, "too close to call");
  const s = summary(rowsFor([[0, 3], [3, 3]]));
  assert.equal(s.arms.nexus.falselyClaimedVerified.length, 3);
  assert.match(renderMarkdown(s, config("selftest")), /did worse\n\n- t0: nexus 0\/3, goose 3\/3/);
});

test("a request the model server refuses is reported and the trial still counts", () => {
  const rows = rowsFor([[1, 1]], 1).map((r) => (r.agent === "goose" ? { ...r, model: { ...usage, rejected: 2 } } : r));
  const s = summary(rows);
  assert.deepEqual([s.arms.nexus.rejected.length, s.arms.goose.passed], [0, 1]);
  assert.match(renderMarkdown(s, config("selftest")), /goose, t0, sample 1: 2 refused, passed/);
});

test("no comparison is claimed from an incomplete, scripted or broken run", () => {
  const rows = rowsFor(Array(20).fill([3, 0]));
  assert.match(summary(rows, { expectedTrials: 61 }).verdict, /incomplete/);
  assert.match(summary(rows, { stopped: "budget" }).verdict, /incomplete/);
  assert.match(summary(rows, { scripted: true }).verdict, /scripted/);
  const broken = rows.map((r) => (r.agent === "goose" ? { ...r, invalid: "agent never called the model" } : r));
  assert.match(summary(broken).verdict, /too many invalid/);
});

test("a paid run covers exactly the tasks whose reference solution works here, and names the rest", () => {
  const dataset = { name: "d", tasks: 3 };
  const oracle = { dataset, working: ["a", "b"], failing: [{ task: "c", reward: 0 }] };
  assert.deepEqual(selectTasks({ dataset, tasks: null, oracle }), { tasks: ["a", "b"], excluded: ["c"] });
  assert.deepEqual(selectTasks({ dataset, tasks: ["b"], oracle }), { tasks: ["b"], excluded: [] });
  assert.throws(() => selectTasks({ dataset, tasks: ["x"], oracle }), /does not cover/);
  assert.throws(() => selectTasks({ dataset, tasks: null, oracle: { ...oracle, failing: [] } }), /does not cover/);
  assert.throws(() => selectTasks({ dataset: { name: "other", tasks: 3 }, tasks: null, oracle }), /different dataset/);
  assert.throws(() => selectTasks({ dataset, tasks: ["c"], oracle }), /no task/);
  assert.match(renderMarkdown(summary(rowsFor([[3, 3]]), { excluded: ["c"] }), config("selftest")), /Left out before the run[^\n]*\n\n- c/);
});

test("intervals are repeatable and widen when tasks disagree", () => {
  const mixed = [1, 0, 1, 0, 1, 1];
  assert.deepEqual(bootstrapMean(mixed), bootstrapMean(mixed));
  assert.deepEqual(bootstrapMean([1, 1, 1]), [1, 1]);
  const [low, high] = bootstrapMean(mixed);
  assert.ok(low < 4 / 6 && high > 4 / 6);
  assert.deepEqual(bootstrapMean([]), [null, null]);
});

test("accounts from a resumed job add up", () => {
  const twice = mergeProxyStats(mergeProxyStats({}, { a: usage }), { a: usage, b: usage });
  assert.deepEqual([twice.a.requests, twice.a.providers.p, twice.b.requests], [4, 4, 2]);
});

test("the scripted model drives whichever shell tool an agent offers, once", async (t) => {
  const messages = [{ role: "user", content: [{ type: "text", text: "Do it.\n\nSCRIPTED-COMMAND: echo 1\n" }] }];
  for (const name of ["run_command", "shell", "developer__shell"]) {
    const call = scriptedReply({ messages, tools: [{ function: { name: "read_file" } }, { function: { name } }] }).tool_calls[0];
    assert.deepEqual([call.function.name, JSON.parse(call.function.arguments)], [name, { command: "echo 1" }]);
  }
  assert.deepEqual(scriptedReply({ messages: [...messages, { role: "tool", content: "1" }], tools: [{ function: { name: "shell" } }] }), { content: "Done." });
  const model = await startScriptedModel();
  t.after(() => model.close());
  const { proxy } = await proxyFor(t, { url: model.url });
  const body = await (await chat(proxy.origin, {})).json();
  assert.equal(body.choices[0].message.content, "Done.");
  assert.equal(proxy.stats()["trial-1"].inputTokens, 1000);
});
