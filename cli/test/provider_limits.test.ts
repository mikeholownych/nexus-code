import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { UsageLedger, providerLimitsFromEnv, type InferenceReceipt } from "../src/usage.js";

// 302ai / MiniMax-M1 is priced in the models snapshot ($0.132 in, $1.254 out per million tokens); "no-such-model" is not.
const PRICED = { provider: "302ai", model: "MiniMax-M1" };

function receipt(providerId: string, model: string, usage: { inputTokens: number; outputTokens: number; costUsd?: number }, reported = false, requestId = `r${Math.random()}`): InferenceReceipt {
  return {
    at: new Date().toISOString(), requestId, role: "main", providerId, selectedModel: model, endpointOrigin: "https://x", protocol: "openai-chat",
    disclosure: "cloud", outcome: "completed", usage, usageConfidence: "provider", costConfidence: reported ? "provider-reported" : "unknown",
  } as InferenceReceipt;
}
const ledger = (limits: Record<string, any>): UsageLedger => {
  const l = new UsageLedger();
  l.limits = {};
  l.providerLimits = limits;
  return l;
};

describe("PR-10 per-provider limits", () => {
  test("a request limit applies to its own provider only", () => {
    const l = ledger({ groq: { maxRequests: 2 } });
    for (let i = 0; i < 2; i++) { assert.equal(l.admit(`a${i}`, 10, true, "groq", "m"), undefined); l.record(receipt("groq", "m", { inputTokens: 1, outputTokens: 1 }, true, `a${i}`)); }
    assert.match(l.admit("a3", 10, true, "groq", "m") ?? "", /groq request limit reached/);
    assert.equal(l.admit("b1", 10, true, "openrouter", "m"), undefined, "another provider is not limited");
  });

  test("another provider's recorded usage never counts against this provider's limits", () => {
    const l = ledger({ groq: { maxRequests: 2, maxTokens: 100, maxCostUsd: 1 } });
    for (let i = 0; i < 5; i++) l.record(receipt("openrouter", "m", { inputTokens: 500, outputTokens: 500, costUsd: 9 }, true, `o${i}`));
    assert.equal(l.admit("g1", 10, true, "groq", "m"), undefined);
    l.record(receipt("groq", "m", { inputTokens: 1, outputTokens: 1, costUsd: 0.1 }, true, "g1"));
    assert.equal(l.admit("g2", 10, true, "groq", "m"), undefined, "only groq's one request and 2 tokens count");
  });

  test("a token limit counts reservations of that provider", () => {
    const l = ledger({ groq: { maxTokens: 100 } });
    assert.equal(l.admit("a", 60, true, "groq", "m"), undefined);
    assert.match(l.admit("b", 60, true, "groq", "m") ?? "", /token limit would be exceeded/);
    assert.equal(l.admit("c", 60, true, "other", "m"), undefined);
  });

  test("a cost limit uses provider-reported cost", () => {
    const l = ledger({ openrouter: { maxCostUsd: 1 } });
    l.record(receipt("openrouter", "m", { inputTokens: 1, outputTokens: 1, costUsd: 1.5 }, true));
    assert.match(l.admit("x", 1, true, "openrouter", "m") ?? "", /openrouter cost limit reached/);
  });

  test("a provider that reports no cost is priced from the snapshot, and the refusal says so", () => {
    const l = ledger({ [PRICED.provider]: { maxCostUsd: 1 } });
    assert.equal(l.admit("a", 1, false, PRICED.provider, PRICED.model), undefined);
    l.record(receipt(PRICED.provider, PRICED.model, { inputTokens: 1_000_000, outputTokens: 1_000_000 }, false, "a"));
    // 0.132 + 1.254 = 1.386 USD
    const refusal = l.admit("b", 1, false, PRICED.provider, PRICED.model) ?? "";
    assert.match(refusal, /cost limit reached/);
    assert.match(refusal, /\$1\.3860 spent, 1 request\(s\) estimated from snapshot prices/);
  });

  test("unknown cost keeps the refusal: no reported cost and no snapshot price", () => {
    const l = ledger({ groq: { maxCostUsd: 5 } });
    assert.match(l.admit("a", 1, false, "groq", "no-such-model") ?? "", /cannot be enforced; use maxTokens instead/);
    assert.equal(ledger({ groq: { maxTokens: 5 } }).admit("a", 1, false, "groq", "no-such-model"), undefined, "other limits do not need a price");
  });

  test("an earlier unpriced request makes the cost limit unenforceable instead of ignoring it", () => {
    const l = ledger({ groq: { maxCostUsd: 5 } });
    l.record(receipt("groq", "no-such-model", { inputTokens: 5, outputTokens: 5 }));
    assert.match(l.admit("a", 1, true, "groq", "m") ?? "", /1 earlier groq request\(s\) have no known cost/);
  });

  test("NEXUS_CLOUD_LIMITS: valid JSON parses; anything else refuses every cloud request", () => {
    assert.deepEqual(providerLimitsFromEnv({ NEXUS_CLOUD_LIMITS: '{"groq":{"maxRequests":3,"maxCostUsd":1.5}}' }).limits, { groq: { maxRequests: 3, maxCostUsd: 1.5 } });
    assert.deepEqual(providerLimitsFromEnv({}).limits, {});
    for (const bad of ["{", "[]", '{"groq":5}', '{"groq":{"maxRequests":-1}}', '{"groq":{"max_requests":3}}', '{"groq":{"maxTokens":"9"}}']) {
      const parsed = providerLimitsFromEnv({ NEXUS_CLOUD_LIMITS: bad });
      assert.match(parsed.error ?? "", /NEXUS_CLOUD_LIMITS is not valid/, bad);
    }
    const prior = process.env.NEXUS_CLOUD_LIMITS;
    process.env.NEXUS_CLOUD_LIMITS = "{";
    try {
      assert.match(new UsageLedger().admit("a", 1, true, "groq", "m") ?? "", /NEXUS_CLOUD_LIMITS is not valid/);
    } finally {
      if (prior === undefined) delete process.env.NEXUS_CLOUD_LIMITS;
      else process.env.NEXUS_CLOUD_LIMITS = prior;
    }
  });

  test("global limits and the global totals are unchanged", () => {
    const l = new UsageLedger();
    l.limits = { maxRequests: 1 };
    l.providerLimits = {};
    assert.equal(l.admit("a", 1, true, "groq", "m"), undefined);
    assert.match(l.admit("b", 1, true, "groq", "m") ?? "", /cloud request limit reached/);
  });

  test("NEXUS_RECEIPTS=0 hides receipts without bypassing aggregate admission limits", () => {
    const prior = process.env.NEXUS_RECEIPTS;
    process.env.NEXUS_RECEIPTS = "0";
    try {
      const global = new UsageLedger();
      global.limits = { maxRequests: 1 };
      global.providerLimits = {};
      assert.equal(global.admit("g1", 10, true, "groq", "m"), undefined);
      global.record(receipt("groq", "m", { inputTokens: 3, outputTokens: 4 }, true, "g1"));
      assert.equal(global.all().length, 0, "the opt-out still hides request-level receipts");
      assert.equal(global.cloudTotals().requests, 0, "opted-out detail remains absent from visible totals");
      assert.match(global.admit("g2", 10, true, "groq", "m") ?? "", /cloud request limit reached/);

      const tokens = ledger({ groq: { maxTokens: 10 } });
      assert.equal(tokens.admit("t1", 10, true, "groq", "m"), undefined);
      tokens.record(receipt("groq", "m", { inputTokens: 6, outputTokens: 5 }, true, "t1"));
      assert.match(tokens.admit("t2", 1, true, "groq", "m") ?? "", /token limit would be exceeded/);

      const cost = ledger({ [PRICED.provider]: { maxCostUsd: 1 } });
      assert.equal(cost.admit("c1", 1, false, PRICED.provider, PRICED.model), undefined);
      cost.record(receipt(PRICED.provider, PRICED.model, { inputTokens: 1_000_000, outputTokens: 1_000_000 }, false, "c1"));
      assert.match(cost.admit("c2", 1, false, PRICED.provider, PRICED.model) ?? "", /cost limit reached/);
    } finally {
      if (prior === undefined) delete process.env.NEXUS_RECEIPTS;
      else process.env.NEXUS_RECEIPTS = prior;
    }
  });
});

// ---- DR06 D09/D10 ----------------------------------------------------------------------------------------------
type Scope = "global" | "provider";
const scoped = (scope: Scope, cap: Record<string, number>): UsageLedger => {
  const l = new UsageLedger();
  l.limits = scope === "global" ? cap : {};
  l.providerLimits = scope === "provider" ? { vendor: cap } : {};
  return l;
};
function proto(protocol: string, usage: InferenceReceipt["usage"], over: Partial<InferenceReceipt> = {}): InferenceReceipt {
  return {
    at: new Date().toISOString(), requestId: `r${Math.random()}`, role: "main", providerId: "vendor", selectedModel: "m", endpointOrigin: "https://x", protocol,
    disclosure: "cloud", outcome: "completed", usage, usageConfidence: "provider", costConfidence: usage?.costUsd !== undefined ? "provider-reported" : "unknown", ...over,
  } as InferenceReceipt;
}
const admitV = (l: UsageLedger, id: string, est: number, reported = true) => l.admit(id, est, reported, "vendor", "m");

describe("DR06 D09 charged input is computed once per protocol", () => {
  for (const scope of ["global", "provider"] as const) {
    for (const protocol of ["anthropic-messages", "bedrock-converse"]) {
      test(`${scope}: ${protocol} counts base + cache reads + cache writes (100+300+100+10 = 510)`, () => {
        const l = scoped(scope, { maxTokens: 500 });
        l.record(proto(protocol, { inputTokens: 100, outputTokens: 10, cachedInputTokens: 300, cacheWriteTokens: 100 }));
        const refusal = admitV(l, "x", 5) ?? "";
        assert.match(refusal, /token limit would be exceeded/);
        assert.match(refusal, /510 used/);
        assert.equal(l.cloudTotals().inputTokens + l.cloudTotals().outputTokens, 510);
      });
    }
    for (const protocol of ["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate-content", "bedrock-converse"]) {
      const summed = protocol === "anthropic-messages" || protocol === "bedrock-converse";
      test(`${scope}: ${protocol} ${summed ? "sums base, cache reads and cache writes" : "counts reported input once"} (100/300/100/10)`, () => {
        const l = scoped(scope, { maxTokens: 10_000 });
        l.record(proto(protocol, { inputTokens: 100, outputTokens: 10, cachedInputTokens: 300, cacheWriteTokens: 100 }));
        const t = l.cloudTotals();
        assert.equal(t.inputTokens + t.outputTokens, summed ? 510 : 110);
      });
    }
    test(`${scope}: a hostile negative cache write, negative input or non-finite count never reduces the total`, () => {
      for (const [usage, expected] of [
        [{ inputTokens: 100, outputTokens: 10, cachedInputTokens: 300, cacheWriteTokens: -1e9 }, 410],
        [{ inputTokens: -50, outputTokens: 10, cachedInputTokens: 300, cacheWriteTokens: 100 }, 410],
        [{ inputTokens: 100, outputTokens: -5, cachedInputTokens: 300, cacheWriteTokens: 100 }, 500],
        [{ inputTokens: 100, outputTokens: 10, cachedInputTokens: NaN, cacheWriteTokens: 100 }, 210],
        [{ inputTokens: 100, outputTokens: 10, cachedInputTokens: Infinity, cacheWriteTokens: 100 }, 210],
      ] as const) {
        const l = scoped(scope, { maxTokens: 500 });
        l.record(proto("anthropic-messages", { ...usage }));
        const t = l.cloudTotals();
        assert.equal(t.inputTokens + t.outputTokens, expected, JSON.stringify(usage));
        assert.ok(Number.isFinite(t.cachedTokens) && t.cachedTokens >= 0);
      }
      const l = scoped(scope, { maxTokens: 500 });
      l.record(proto("anthropic-messages", { inputTokens: 100, outputTokens: 10, cachedInputTokens: 300, cacheWriteTokens: -1e9 }));
      assert.match(admitV(l, "x", 91) ?? "", /410 used/, "the cap still trips");
    });
    test(`${scope}: fractional token counts are unknown`, () => {
      const l = scoped(scope, { maxTokens: 500 });
      l.record(proto("anthropic-messages", { inputTokens: 100.5, outputTokens: 10, cacheWriteTokens: 0.25 }));
      assert.equal(l.cloudTotals().inputTokens, 0);
    });
    test(`${scope}: cache writes count even when no cache reads were reported`, () => {
      const l = scoped(scope, { maxTokens: 500 });
      l.record(proto("anthropic-messages", { inputTokens: 100, outputTokens: 10, cacheWriteTokens: 100 }));
      assert.match(admitV(l, "x", 391) ?? "", /210 used/);
      assert.equal(admitV(l, "y", 290), undefined, "210 + 290 = 500 fits exactly");
    });
    test(`${scope}: cache reads count when no cache writes were reported`, () => {
      const l = scoped(scope, { maxTokens: 500 });
      l.record(proto("bedrock-converse", { inputTokens: 100, outputTokens: 10, cachedInputTokens: 300 }));
      assert.match(admitV(l, "x", 91) ?? "", /410 used/);
    });
    for (const protocol of ["openai-chat", "openai-responses", "gemini-generate-content"]) {
      test(`${scope}: ${protocol} input already includes cached tokens, so 500 inclusive + 10 = 510`, () => {
        const l = scoped(scope, { maxTokens: 500 });
        l.record(proto(protocol, { inputTokens: 500, outputTokens: 10, cachedInputTokens: 300, cacheWriteTokens: 100 }));
        assert.match(admitV(l, "x", 5) ?? "", /510 used/);
        assert.equal(l.cloudTotals().inputTokens, 500);
      });
    }
    test(`${scope}: exact-limit equality is admitted, one more is refused`, () => {
      const l = scoped(scope, { maxTokens: 520 });
      l.record(proto("anthropic-messages", { inputTokens: 100, outputTokens: 10, cachedInputTokens: 300, cacheWriteTokens: 100 }));
      assert.equal(admitV(l, "fits", 10), undefined, "510 + 10 = 520 is not over 520");
      l.release("fits");
      assert.match(admitV(l, "over", 11) ?? "", /token limit would be exceeded/);
    });
    test(`${scope}: reservations add to cache-inclusive usage and release frees them`, () => {
      const l = scoped(scope, { maxTokens: 520 });
      l.record(proto("anthropic-messages", { inputTokens: 100, outputTokens: 10, cachedInputTokens: 300, cacheWriteTokens: 100 }));
      assert.equal(admitV(l, "a", 6), undefined);
      assert.match(admitV(l, "b", 5) ?? "", /510 used, 6 reserved/);
      l.release("a");
      assert.equal(admitV(l, "b", 5), undefined);
      l.record(proto("anthropic-messages", { inputTokens: 1, outputTokens: 1 }, { requestId: "b" }));
      assert.equal(admitV(l, "c", 8), undefined, "512 + 8 = 520 fits exactly");
      l.release("c");
      assert.match(admitV(l, "d", 9) ?? "", /512 used/);
    });
    test(`${scope}: receipt opt-out keeps charged cache tokens in admission, not in visible receipts`, () => {
      const prior = process.env.NEXUS_RECEIPTS;
      process.env.NEXUS_RECEIPTS = "0";
      try {
        const l = scoped(scope, { maxTokens: 500 });
        l.record(proto("anthropic-messages", { inputTokens: 100, outputTokens: 10, cachedInputTokens: 300, cacheWriteTokens: 100 }));
        assert.equal(l.all().length, 0);
        assert.match(admitV(l, "x", 5) ?? "", /510 used/);
      } finally {
        if (prior === undefined) delete process.env.NEXUS_RECEIPTS;
        else process.env.NEXUS_RECEIPTS = prior;
      }
    });
  }
});

describe("DR06 D10 an unknown earlier cost makes a global USD cap unenforceable", () => {
  const cap = () => scoped("global", { maxCostUsd: 1 });
  const known = (usd: number, over: Partial<InferenceReceipt> = {}) => proto("openai-chat", { inputTokens: 1, outputTokens: 1, costUsd: usd }, { providerId: "openrouter", ...over });
  const ask = (l: UsageLedger, id = "next") => l.admit(id, 1, true, "openrouter", "m");
  const pending = (l: UsageLedger) => [(l as any).reserved.size, (l as any).reservedBy.size];

  test("completed request with usage but no cost refuses the next request, names the limit and count, not request data", () => {
    const l = cap();
    l.record(proto("openai-chat", { inputTokens: 7, outputTokens: 9 }, { providerId: "openrouter", requestId: "secret-request-id", selectedModel: "secret-model" }));
    const refusal = ask(l) ?? "";
    assert.match(refusal, /NEXUS_CLOUD_MAX_COST_USD/);
    assert.match(refusal, /cannot be enforced/);
    assert.match(refusal, /1 earlier cloud request\(s\) have no known cost/);
    assert.doesNotMatch(refusal, /secret|openrouter|\b7\b|\b9\b/, "no request data");
    assert.deepEqual(pending(l), [0, 0], "a refusal creates no reservation");
  });
  test("a receipt claiming provider-reported cost with no amount is unknown", () => {
    const l = cap();
    l.record(proto("openai-chat", { inputTokens: 1, outputTokens: 1 }, { providerId: "openrouter", costConfidence: "provider-reported" }));
    assert.match(ask(l) ?? "", /no known cost/);
    assert.equal(l.cloudTotals().unpricedRequests, 1);
  });
  test("interrupted request (aborted, no usage, uncertain) refuses the next request", () => {
    const l = cap();
    l.record(proto("openai-chat", undefined, { providerId: "openrouter", outcome: "aborted", usageConfidence: "uncertain", costConfidence: "unknown" }));
    assert.match(ask(l) ?? "", /1 earlier cloud request\(s\) have no known cost/);
    assert.deepEqual(pending(l), [0, 0]);
  });
  test("a reported zero is a known cost: next request is admitted", () => {
    const l = cap();
    l.record(known(0));
    assert.equal(ask(l), undefined);
    assert.equal(l.cloudTotals().unpricedRequests, 0);
  });
  test("known cost below the cap admits; at the cap refuses with the cost limit", () => {
    const below = cap();
    below.record(known(0.99));
    assert.equal(ask(below), undefined);
    const at = cap();
    at.record(known(1));
    assert.match(ask(at) ?? "", /cloud cost limit reached/);
    assert.deepEqual(pending(at), [0, 0]);
  });
  test("without a global cap an unknown cost does not refuse", () => {
    const l = scoped("global", { maxTokens: 1000 });
    l.record(proto("openai-chat", { inputTokens: 1, outputTokens: 1 }, { providerId: "openrouter" }));
    assert.equal(ask(l), undefined);
  });
  test("receipt suppression keeps the unknown-cost refusal", () => {
    const prior = process.env.NEXUS_RECEIPTS;
    process.env.NEXUS_RECEIPTS = "0";
    try {
      const l = cap();
      l.record(proto("openai-chat", { inputTokens: 1, outputTokens: 1 }, { providerId: "openrouter" }));
      assert.equal(l.all().length, 0);
      assert.match(ask(l) ?? "", /no known cost/);
    } finally {
      if (prior === undefined) delete process.env.NEXUS_RECEIPTS;
      else process.env.NEXUS_RECEIPTS = prior;
    }
  });
  test("local calls and pre-send refusals do not consume budget or make cost unknown", () => {
    const l = cap();
    l.record(proto("openai-chat", { inputTokens: 5, outputTokens: 5 }, { disclosure: "local" }));
    l.record(proto("openai-chat", { inputTokens: 5, outputTokens: 5 }, { providerId: "openrouter", outcome: "failed", failureKind: "policy_denied", usageConfidence: "none" }));
    l.record(proto("openai-chat", { inputTokens: 5, outputTokens: 5 }, { providerId: "openrouter", outcome: "failed", failureKind: "configuration_error", usageConfidence: "none" }));
    assert.equal(ask(l), undefined);
    assert.equal(l.cloudTotals().requests, 0);
  });
  test("a provider-only snapshot estimate is preserved and does not leak into the global total", () => {
    const l = new UsageLedger();
    l.limits = {};
    l.providerLimits = { [PRICED.provider]: { maxCostUsd: 1 } };
    l.record(receipt(PRICED.provider, PRICED.model, { inputTokens: 1_000_000, outputTokens: 1_000_000 }, false, "a"));
    assert.equal(l.cloudTotals(PRICED.provider).estimatedRequests, 1);
    assert.equal(l.cloudTotals().costUsd, 0, "no global price substitution");
    assert.equal(l.cloudTotals().unpricedRequests, 1);
    assert.match(l.admit("b", 1, false, PRICED.provider, PRICED.model) ?? "", /\$1\.3860 spent, 1 request\(s\) estimated/);
  });
});

describe("DR06 D10 which failed requests make cost unknown", () => {
  const cap = () => scoped("global", { maxCostUsd: 1 });
  const ask = (l: UsageLedger) => l.admit("next", 1, true, "openrouter", "m");
  const failed = (failureKind: string, usageConfidence: InferenceReceipt["usageConfidence"], outcome: InferenceReceipt["outcome"] = "failed") =>
    proto("openai-chat", undefined, { providerId: "openrouter", outcome, failureKind, usageConfidence });
  // usageConfidence "none" is what client.ts withReceipt records when the typed failure says execution NOT_EXECUTED.
  const classes: Array<[string, InferenceReceipt, boolean]> = [
    ["HTTP 401 (answered instead of executing)", failed("http_error", "none"), false],
    ["HTTP 429", failed("http_error", "none"), false],
    ["HTTP 400", failed("http_error", "none"), false],
    ["HTTP 408 (the client types it NOT_EXECUTED, so the receipt cannot tell it from a 4xx)", failed("http_error", "none"), false],
    ["network error before any byte (ECONNREFUSED)", failed("network_error", "none"), false],
    ["HTTP 500 (may have run)", failed("http_error", "uncertain"), true],
    ["timeout", failed("timeout", "uncertain"), true],
    ["abort mid-stream", failed("aborted", "uncertain", "aborted"), true],
    ["network error after bytes / stream interrupted", failed("stream_interrupted", "uncertain"), true],
    ["failed with provider usage but no cost", proto("openai-chat", { inputTokens: 1, outputTokens: 1 }, { providerId: "openrouter", outcome: "failed", failureKind: "stream_incomplete", usageConfidence: "provider" }), true],
  ];
  for (const [name, r, counted] of classes) {
    test(`${name}: ${counted ? "counts as unknown cost" : "does not count"}`, () => {
      const l = cap();
      l.record(r);
      const refusal = ask(l);
      if (counted) assert.match(refusal ?? "", /1 earlier cloud request\(s\) have no known cost/);
      else assert.equal(refusal, undefined);
      assert.equal(l.cloudTotals().requests, 1, "the request itself is still recorded");
    });
  }
  test("the refusal tells the operator how to recover, without request data", () => {
    const l = cap();
    l.record(failed("timeout", "uncertain"));
    assert.equal(ask(l), "NEXUS_CLOUD_MAX_COST_USD cannot be enforced: 1 earlier cloud request(s) have no known cost; restart the process or remove NEXUS_CLOUD_MAX_COST_USD, or use NEXUS_CLOUD_MAX_TOKENS");
  });
  test("negative, NaN and infinite costs are unknown, not a budget shift", () => {
    for (const bad of [-5, NaN, Infinity, -Infinity]) {
      const l = cap();
      l.record(proto("openai-chat", { inputTokens: 1, outputTokens: 1, costUsd: bad }, { providerId: "openrouter" }));
      assert.match(ask(l) ?? "", /1 earlier cloud request\(s\) have no known cost/, String(bad));
      assert.equal(l.cloudTotals().costUsd, 0, String(bad));
    }
  });
  test("a negative cost cannot offset a known one toward the cap", () => {
    const l = cap();
    l.record(proto("openai-chat", { inputTokens: 1, outputTokens: 1, costUsd: 1 }, { providerId: "openrouter" }));
    l.record(proto("openai-chat", { inputTokens: 1, outputTokens: 1, costUsd: -100 }, { providerId: "openrouter" }));
    assert.match(ask(l) ?? "", /no known cost|cost limit reached/);
    assert.equal(l.cloudTotals().costUsd, 1);
  });
  test("the provider-scoped message names the provider; the global message carries no request data", () => {
    const rec = proto("openai-chat", { inputTokens: 7, outputTokens: 9 }, { providerId: "vendor", requestId: "secret-id", selectedModel: "secret-model" });
    const g = cap();
    g.record(rec);
    const global = g.admit("n", 1, true, "vendor", "m") ?? "";
    assert.doesNotMatch(global, /vendor|secret|\b7\b|\b9\b/);
    const p = scoped("provider", { maxCostUsd: 1 });
    p.record(rec);
    const scopedMsg = p.admit("n", 1, true, "vendor", "m") ?? "";
    assert.match(scopedMsg, /vendor/);
    assert.doesNotMatch(scopedMsg, /secret|\b7\b|\b9\b/);
  });
});

test("global spending settings reject malformed limits and preserve fractional USD", async () => {
  const { spendingLimitsFromEnv } = await import("../src/usage.js");
  for (const [key, value] of [["NEXUS_CLOUD_MAX_REQUESTS", "ten"], ["NEXUS_CLOUD_MAX_TOKENS", "1_000"], ["NEXUS_CLOUD_MAX_COST_USD", "$1"], ["NEXUS_CLOUD_MAX_TOKENS", "1.5"]]) {
    assert.throws(() => spendingLimitsFromEnv({ [key]: value }), new RegExp(key));
  }
  assert.deepEqual(spendingLimitsFromEnv({ NEXUS_CLOUD_MAX_REQUESTS: "0", NEXUS_CLOUD_MAX_TOKENS: " ", NEXUS_CLOUD_MAX_COST_USD: "0.25" }), { maxRequests: undefined, maxTokens: undefined, maxCostUsd: 0.25 });
  for (const suppressed of [false, true]) {
    const previous = process.env.NEXUS_RECEIPTS;
    try {
      if (suppressed) process.env.NEXUS_RECEIPTS = "0"; else delete process.env.NEXUS_RECEIPTS;
      const l = ledger({ "302ai": { maxCostUsd: 1 } });
      l.record(receipt("302ai", "MiniMax-M1", { inputTokens: -100, outputTokens: 1, costUsd: -1 }, true));
      assert.match(l.admit("next", 1, true, "302ai", "MiniMax-M1") ?? "", /cannot be enforced/);
    } finally { if (previous === undefined) delete process.env.NEXUS_RECEIPTS; else process.env.NEXUS_RECEIPTS = previous; }
  }
});
