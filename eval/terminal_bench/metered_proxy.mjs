// The one path from every benchmarked agent to the model. It exists so that a comparison is about the agents:
//   - same model, sampling, output limit and upstream provider: those request fields are overwritten here, whatever an
//     agent sent, and every overwrite is counted;
//   - same transient-failure handling: upstream retries happen here, before an answer starts, for every agent alike;
//   - same accounting: tokens and cost are read from the upstream's own usage report, per trial, not from the agents;
//   - a hard spending cap: a request that could take the total over the cap is refused before it is sent.
// The real API key stays in this process. Agents hold `<run token>.<trial name>`, which is worthless elsewhere.
// Prompts and answers are never written to disk.
import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);
/** Fields an agent may set freely: the conversation itself and how it wants the answer delivered. */
const AGENT_FIELDS = new Set(["messages", "tools", "tool_choice", "parallel_tool_calls", "stream", "stop", "response_format"]);
/** Only a lower bound is needed from the text we saw when an answer was cut before its usage report. */
const BYTES_PER_TOKEN = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The request every agent's request becomes. Returns the body and the names of the fields that had to change. */
export function normaliseRequest(input, { model, limits, sampling, upstreamBody, dropMessageFields = [] }) {
  const forced = { model, max_tokens: limits.output, ...sampling, ...upstreamBody };
  const body = {};
  const changed = [];
  for (const [key, value] of Object.entries(input)) {
    if (AGENT_FIELDS.has(key)) body[key] = value;
    else if (!(key in forced) && key !== "stream_options") changed.push(key);
  }
  for (const [key, value] of Object.entries(forced)) {
    if (JSON.stringify(input[key]) !== JSON.stringify(value)) changed.push(key);
    body[key] = value;
  }
  // Some servers refuse a whole request over a message field that only some agents send back.
  for (const field of dropMessageFields) {
    if (!body.messages?.some((m) => field in m)) continue;
    body.messages = body.messages.map(({ [field]: _, ...rest }) => rest);
    changed.push(`messages.${field}`);
  }
  if (body.stream) body.stream_options = { include_usage: true };
  return { body, changed };
}

/** Dollars for one request. The upstream's own figure wins; the configured prices are the fallback and the reservation. */
export function costOf(usage, prices) {
  if (typeof usage.cost === "number" && usage.cost >= 0) return usage.cost;
  const input = usage.prompt_tokens ?? 0;
  const cached = Math.min(input, usage.prompt_tokens_details?.cached_tokens ?? 0);
  return ((input - cached) * prices.input + cached * (prices.cachedInput ?? prices.input) + (usage.completion_tokens ?? 0) * prices.output) / 1e6;
}

/** Shared by every arm, so the cap covers the whole benchmark. `spentUsd` restores the total on resume. */
export class Ledger {
  constructor({ capUsd, spentUsd = 0, onChange = () => {} }) {
    if (!Number.isFinite(capUsd) || capUsd < 0) throw new Error("the spending cap must be a non-negative number of dollars");
    this.capUsd = capUsd;
    this.spentUsd = spentUsd;
    this.reservedUsd = 0;
    this.exhausted = false;
    this.onChange = onChange;
  }
  /** Holds the most this request could cost, or returns false when that does not fit under the cap. */
  reserve(usd) {
    if (this.exhausted || this.spentUsd + this.reservedUsd + usd > this.capUsd) {
      if (!this.exhausted) {
        this.exhausted = true;
        this.onChange(this);
      }
      return false;
    }
    this.reservedUsd += usd;
    return true;
  }
  settle(reserved, actual) {
    this.reservedUsd = Math.max(0, this.reservedUsd - reserved);
    this.spentUsd += actual;
    this.onChange(this);
  }
}

const emptyTrial = () => ({ requests: 0, answered: 0, upstreamFailures: 0, upstreamRetries: 0, rejected: 0, interrupted: 0, waitedMs: 0, refusedForBudget: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0, estimatedRequests: 0, providers: {}, overwritten: {} });

/** Pulls the last `usage` object (and the serving provider) out of a streamed or whole answer as it passes. */
function usageReader(streamed) {
  let pending = "";
  let bytes = 0;
  const seen = { usage: null, provider: null, error: false };
  const take = (text) => {
    try {
      const event = JSON.parse(text);
      if (event.error) seen.error = true;
      if (event.usage) seen.usage = event.usage;
      if (typeof event.provider === "string") seen.provider = event.provider;
    } catch { /* keep-alive comments, [DONE] */ }
  };
  return {
    seen,
    get bytes() { return bytes; },
    push(chunk) {
      bytes += chunk.length;
      pending += chunk.toString("latin1"); // usage and provider are ASCII; latin1 never splits a character
      if (!streamed) return;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.startsWith("data:")) take(line.slice(5));
    },
    end() {
      if (streamed && pending.startsWith("data:")) take(pending.slice(5));
      else if (!streamed) take(pending);
    },
  };
}

/**
 * Starts the proxy. `host` must be an address containers can reach (Docker's bridge address), never a public one.
 * `trials` in stats() is keyed by the trial name each agent appended to its token.
 */
export async function startMeteredProxy({ host = "127.0.0.1", port = 0, upstream, authToken, clientToken, ledger, model, limits, sampling = {}, upstreamBody = {}, dropMessageFields = [], prices, retries = 4, retryBaseMs = 1_000 }) {
  if (!clientToken) throw new Error("the metered proxy needs a client token");
  if (host === "0.0.0.0" || host === "::") throw new Error("the metered proxy must not listen on every interface");
  const target = new URL(upstream);
  const client = target.protocol === "https:" ? https : http;
  const trials = new Map();
  const trialStats = (name) => {
    if (!trials.has(name)) trials.set(name, emptyTrial());
    return trials.get(name);
  };
  const json = (res, status, body, headers = {}) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const authenticate = (req) => {
    const supplied = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? "";
    const token = Buffer.from(supplied.slice(0, clientToken.length));
    if (token.length !== clientToken.length || !timingSafeEqual(token, Buffer.from(clientToken))) return null;
    return supplied.slice(clientToken.length).replace(/^\./, "") || "unattributed";
  };

  const send = (payload, signal) => new Promise((resolve, reject) => {
    const out = client.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      method: "POST",
      path: `${target.pathname.replace(/\/$/, "")}/chat/completions`,
      headers: { host: target.host, "content-type": "application/json", "content-length": payload.length, ...(authToken ? { authorization: `Bearer ${authToken}` } : {}) },
      signal,
    }, resolve);
    out.once("error", reject);
    out.end(payload);
  });

  const server = http.createServer(async (req, res) => {
    const trial = authenticate(req);
    if (trial === null) {
      req.resume();
      return json(res, 401, { error: { type: "authentication_error", message: "benchmark proxy authentication failed" } });
    }
    const route = `${req.method} ${(req.url ?? "").split("?")[0].replace(/^\/v1(?=\/)/, "")}`;
    if (route === "GET /models") {
      req.resume();
      return json(res, 200, { object: "list", data: [{ id: model, object: "model", owned_by: "benchmark", context_length: limits.context, max_completion_tokens: limits.output }] });
    }
    if (route !== "POST /chat/completions") {
      req.resume();
      return json(res, 404, { error: { type: "not_found", message: "the benchmark proxy serves /models and /chat/completions only" } });
    }
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) return json(res, 413, { error: { type: "request_too_large", message: "request body too large" } });
        chunks.push(chunk);
      }
    } catch { return; }
    let input;
    try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { input = null; }
    if (!input || !Array.isArray(input.messages)) return json(res, 400, { error: { type: "invalid_request", message: "a JSON chat request with messages is required" } });

    const stats = trialStats(trial);
    stats.requests++;
    const { body, changed } = normaliseRequest(input, { model, limits, sampling, upstreamBody, dropMessageFields });
    for (const key of changed) stats.overwritten[key] = (stats.overwritten[key] ?? 0) + 1;
    const payload = Buffer.from(JSON.stringify(body));
    const estimatedInput = Math.ceil(payload.length / BYTES_PER_TOKEN);
    const reservation = costOf({ prompt_tokens: estimatedInput, completion_tokens: limits.output }, prices);
    if (!ledger.reserve(reservation)) {
      stats.refusedForBudget++;
      return json(res, 402, { error: { type: "benchmark_budget_exhausted", message: "the benchmark's spending cap is reached" } });
    }

    const abort = new AbortController();
    res.once("close", () => { if (!res.writableFinished) abort.abort(); });
    let settled = false;
    const settle = (usage, estimated) => {
      if (settled) return;
      settled = true;
      const cost = usage ? costOf(usage, prices) : 0;
      ledger.settle(reservation, cost);
      if (!usage) return;
      stats.inputTokens += usage.prompt_tokens ?? 0;
      stats.cachedInputTokens += usage.prompt_tokens_details?.cached_tokens ?? 0;
      stats.outputTokens += usage.completion_tokens ?? 0;
      stats.costUsd += cost;
      if (estimated) stats.estimatedRequests++;
    };

    let answer = null;
    let failure = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        answer = await send(payload, abort.signal);
        failure = null;
      } catch (error) {
        answer = null;
        failure = error;
      }
      if (abort.signal.aborted) {
        // The agent went away while the upstream may have been working on it: assume the prompt was billed.
        answer?.destroy();
        return settle({ prompt_tokens: estimatedInput, completion_tokens: 0 }, true);
      }
      const retryable = failure !== null || RETRYABLE.has(answer.statusCode);
      if (!retryable) break;
      stats.upstreamFailures++;
      if (attempt === retries) break;
      const advised = Number(answer?.headers["retry-after"]) * 1_000;
      answer?.resume();
      stats.upstreamRetries++;
      const wait = Math.min(60_000, Number.isFinite(advised) && advised > 0 ? advised : retryBaseMs * 2 ** attempt);
      stats.waitedMs += wait;
      await sleep(wait);
    }
    if (failure || RETRYABLE.has(answer.statusCode)) stats.interrupted++;
    if (failure) {
      settle(null, false);
      return json(res, 502, { error: { type: "upstream_unreachable", message: `model endpoint unreachable (${failure.code ?? "error"})` } });
    }
    const ok = answer.statusCode >= 200 && answer.statusCode < 300;
    if (ok) stats.answered++;
    else if (!RETRYABLE.has(answer.statusCode)) stats.rejected++;
    const reader = usageReader(/event-stream/.test(String(answer.headers["content-type"] ?? "")));
    const headers = {};
    for (const name of ["content-type", "retry-after"]) if (answer.headers[name]) headers[name] = answer.headers[name];
    if (!res.destroyed) res.writeHead(answer.statusCode, headers);
    let finished = false;
    let ended = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      reader.end();
      if (reader.seen.provider) stats.providers[reader.seen.provider] = (stats.providers[reader.seen.provider] ?? 0) + 1;
      if (!ok) return settle(null, false);
      // The server broke off its answer. An agent that hangs up aborts the request, and that is not the server's doing.
      if (reader.seen.error || (!ended && !abort.signal.aborted)) stats.interrupted++;
      if (reader.seen.usage) return settle(reader.seen.usage, false);
      settle({ prompt_tokens: estimatedInput, completion_tokens: Math.ceil(reader.bytes / BYTES_PER_TOKEN) }, true);
    };
    answer.on("data", (chunk) => {
      reader.push(chunk);
      if (!res.destroyed && !res.write(chunk)) {
        answer.pause();
        res.once("drain", () => answer.resume());
      }
    });
    answer.once("end", () => { ended = true; finish(); res.end(); });
    answer.once("error", () => { finish(); res.destroy(); });
    answer.once("close", finish);
  });
  server.requestTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  return {
    origin: `http://${host}:${server.address().port}`,
    stats: () => Object.fromEntries([...trials].map(([name, value]) => [name, structuredClone(value)])),
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
