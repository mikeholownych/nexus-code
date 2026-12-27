/**
 * Inference usage ledger: one receipt per provider-connection request (main agent, planner/coder, subagents and
 * auxiliary calls all share the process-wide ledger), and the spending limits checked before each cloud request.
 *
 * Receipts never hold credentials, headers or request bodies. Usage is what the provider reported; cost is recorded
 * only when the provider reported it (OpenRouter) and is otherwise "unknown" — never estimated from a price table.
 * Limits are enforced on reported/reserved figures and are not a guarantee of the provider's final invoice.
 */
import { snapshotModel } from "./core/models_snapshot.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { ensurePrivateDir, appendPrivateFile } from "./core/durable_file.js";
import { ensureSelfIgnore } from "./core/git_exclude.js";

export interface UsageReport {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** Provider-reported cost in USD. */
  costUsd?: number;
}

export interface InferenceReceipt {
  at: string;
  requestId: string;
  role: string;
  providerId: string;
  /** The model the operator selected and the model the provider reports having used (may differ, e.g. OpenRouter routing). */
  selectedModel: string;
  effectiveModel?: string;
  endpointOrigin: string;
  protocol: string;
  disclosure: "local" | "cloud";
  origin_class?: "local" | "cloud" | string;
  /** Requests sent to the provider for this receipt, when not the one (or, for a refusal, none) its outcome implies. */
  executions?: number;
  outcome: "completed" | "failed" | "aborted";
  failureKind?: string;
  providerRequestId?: string;
  usage?: UsageReport;
  /** "provider": usage came from the provider; "uncertain": the request may have been billed but no usage arrived. */
  usageConfidence: "provider" | "uncertain" | "none";
  costConfidence: "provider-reported" | "unknown";
}

export interface SpendingLimits {
  maxRequests?: number;
  maxTokens?: number;
  maxCostUsd?: number;
}

export function spendingLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): SpendingLimits {
  const num = (k: string) => {
    const raw = env[k]?.trim();
    if (!raw) return undefined;
    const v = Number(raw);
    const decimal = /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw);
    if (decimal && v === 0) return undefined;
    if (!decimal || !Number.isFinite(v) || v <= 0 || (k !== "NEXUS_CLOUD_MAX_COST_USD" && !Number.isSafeInteger(v))) {
      throw new Error(`${k} must be a positive ${k === "NEXUS_CLOUD_MAX_COST_USD" ? "USD amount" : "whole number"} or zero to disable`);
    }
    return v;
  };
  return { maxRequests: num("NEXUS_CLOUD_MAX_REQUESTS"), maxTokens: num("NEXUS_CLOUD_MAX_TOKENS"), maxCostUsd: num("NEXUS_CLOUD_MAX_COST_USD") };
}

/**
 * Limits per provider id, from NEXUS_CLOUD_LIMITS, a JSON object such as
 * `{"openrouter":{"maxCostUsd":5,"maxTokens":2000000},"groq":{"maxRequests":200}}`. They apply on top of the global
 * NEXUS_CLOUD_MAX_* limits. A value that does not parse is returned as `error`, and every cloud request is then refused:
 * a limit that silently fails to apply is worse than none.
 */
export function providerLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): { limits: Record<string, SpendingLimits>; error?: string } {
  const raw = env.NEXUS_CLOUD_LIMITS;
  if (raw === undefined || raw.trim() === "") return { limits: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    const limits: Record<string, SpendingLimits> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${id}: not an object`);
      const out: SpendingLimits = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k !== "maxRequests" && k !== "maxTokens" && k !== "maxCostUsd") throw new Error(`${id}: unknown limit ${k}`);
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || (k !== "maxCostUsd" && !Number.isSafeInteger(v))) throw new Error(`${id}.${k}: must be a positive ${k === "maxCostUsd" ? "number" : "whole number"}`);
        out[k] = v;
      }
      limits[id] = out;
    }
    return { limits };
  } catch (err) {
    return { limits: {}, error: `NEXUS_CLOUD_LIMITS is not valid (${err instanceof Error ? err.message : "unparseable"})` };
  }
}

/** USD for one request at the snapshot's price (per million tokens) for the model it used; undefined when no price is known. */
function snapshotCost(providerId: string, model: string, usage: UsageReport | undefined): number | undefined {
  const price = snapshotModel(providerId, model)?.price;
  if (!price || !usage || !validCount(usage.inputTokens) || !validCount(usage.outputTokens)) return undefined;
  const cost = (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000;
  return Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

export interface UsageTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Requests whose cost the provider did not report. */
  unpricedRequests: number;
  /** Requests that may have been billed without reported usage (failed mid-stream, timed out). */
  uncertainRequests: number;
  /** Requests priced from the models snapshot instead of by the provider (per-provider totals only). */
  estimatedRequests: number;
  /** Prompt tokens served from the provider cache, and the prompt tokens of requests that reported cache usage (the share's denominator). */
  cachedTokens: number;
  cacheReportedPromptTokens: number;
}

function emptyUsageTotals(): UsageTotals {
  return { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, unpricedRequests: 0, uncertainRequests: 0, estimatedRequests: 0, cachedTokens: 0, cacheReportedPromptTokens: 0 };
}

/**
 * Input tokens the provider charged for one request, counted once. Anthropic and Bedrock report input apart from cache
 * reads and cache writes, so all three are summed (writes count even when no reads were reported); the other protocols
 * already include cached tokens in input.
 */
function chargedInputTokens(r: InferenceReceipt): number {
  const input = tokenCount(r.usage?.inputTokens);
  const apart = r.protocol === "anthropic-messages" || r.protocol === "bedrock-converse";
  return apart ? input + tokenCount(r.usage?.cachedInputTokens) + tokenCount(r.usage?.cacheWriteTokens) : input;
}

/** What the earlier, accepted sends of a request that is being sent again are known to have used. */
export interface EarlierSend {
  /** Tokens the provider reported for them; absent when it reported none (the request's own reservation then stands in). */
  tokens?: number;
  /** Cost the provider reported for them; absent when unknown, which a cost cap cannot enforce around. */
  costUsd?: number;
}

/** Tokens a report counts against a token limit, or undefined when it carries no token counts. */
export function reportedTokens(protocol: string | undefined, usage: UsageReport | undefined): number | undefined {
  if (usage?.inputTokens === undefined && usage?.outputTokens === undefined) return undefined;
  const apart = protocol === "anthropic-messages" || protocol === "bedrock-converse";
  return tokenCount(usage.inputTokens) + (apart ? tokenCount(usage.cachedInputTokens) + tokenCount(usage.cacheWriteTokens) : 0) + tokenCount(usage.outputTokens);
}

/** A provider-reported token count; a negative or non-finite value must never shift a budget, so it counts as 0. */
function validCount(n: number | undefined): n is number {
  return n !== undefined && Number.isSafeInteger(n) && n >= 0;
}

function tokenCount(n: number | undefined): number {
  return validCount(n) ? n : 0;
}

/** Add one cloud receipt to aggregate accounting without retaining its request-level details. */
function addReceiptToTotals(t: UsageTotals, r: InferenceReceipt, priceForProvider?: string): void {
  // Requests refused before sending (disclosure, limits, missing credential) cost nothing.
  const sent = r.executions ?? (r.failureKind === "policy_denied" || r.failureKind === "configuration_error" ? 0 : 1);
  if (r.disclosure !== "cloud" || sent === 0) return;
  t.requests += sent;
  const charged = chargedInputTokens(r);
  t.inputTokens += charged;
  t.outputTokens += tokenCount(r.usage?.outputTokens);
  // The cache share is claimed only when the provider reported cache counts (reads or writes).
  if (r.usage?.cachedInputTokens !== undefined || r.usage?.cacheWriteTokens !== undefined) {
    t.cachedTokens += tokenCount(r.usage.cachedInputTokens);
    t.cacheReportedPromptTokens += charged;
  }
  // A request that demonstrably did not run (the client typed it NOT_EXECUTED: HTTP 4xx answers, refused connections) has no cost to know.
  if (r.outcome === "failed" && r.usageConfidence === "none" && !r.usage) return;
  // A cost counts as known only when the provider reported a finite, non-negative amount (zero is an amount).
  const cost = r.costConfidence === "provider-reported" ? r.usage?.costUsd : undefined;
  const reportedCost = cost !== undefined && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
  if (reportedCost !== undefined) t.costUsd += reportedCost;
  else if (priceForProvider !== undefined) {
    // Per-provider limits count a request the provider did not price at the snapshot's price for the model that ran.
    const estimate = snapshotCost(r.providerId, r.effectiveModel ?? r.selectedModel, r.usage);
    // A partly reported receipt (a send that may have been billed with nothing reported) is not priced from what was reported.
    if (estimate === undefined || r.usageConfidence === "uncertain") t.unpricedRequests++;
    else {
      t.costUsd += estimate;
      t.estimatedRequests++;
    }
  } else t.unpricedRequests++;
  if (r.usageConfidence === "uncertain") t.uncertainRequests++;
}

function addTotals(target: UsageTotals, extra: UsageTotals | undefined): UsageTotals {
  if (!extra) return target;
  for (const key of Object.keys(target) as Array<keyof UsageTotals>) target[key] += extra[key];
  return target;
}

export type TurnUsageReceipt = Pick<InferenceReceipt, "usage" | "usageConfidence" | "costConfidence">;

export class UsageLedger {
  private readonly turnReceipts = new AsyncLocalStorage<TurnUsageReceipt[]>();
  /** Collect only requests descended from this turn, including delegated requests and receipt opt-outs. */
  async withTurnUsage<T>(work: () => Promise<T>): Promise<{ value: T; receipts: TurnUsageReceipt[] }> {
    const receipts: TurnUsageReceipt[] = [];
    const value = await this.turnReceipts.run(receipts, work);
    return { value, receipts };
  }
  private static instance?: UsageLedger;
  static global(): UsageLedger {
    return (UsageLedger.instance ??= new UsageLedger());
  }
  /** Tests isolate ledgers. */
  static resetGlobal(): void {
    UsageLedger.instance = undefined;
  }

  private receipts: InferenceReceipt[] = [];
  /** Aggregate-only accounting for cloud requests whose detailed receipts were opted out. */
  private readonly suppressedTotals = emptyUsageTotals();
  private readonly suppressedProviderTotals = new Map<string, UsageTotals>();
  private reserved = new Map<string, { tokens: number; requests: number; costUsd: number; unpriced: number }>();
  private reservedBy = new Map<string, string>();
  /** Workspaces whose `.nexus/.gitignore` has been verified by this process. */
  private readonly selfIgnored = new Set<string>();
  private globalLimitsError?: string;
  limits: SpendingLimits = (() => {
    try { return spendingLimitsFromEnv(); }
    catch (error) { this.globalLimitsError = (error as Error).message; return {}; }
  })();
  private providerLimitsConfig = providerLimitsFromEnv();
  get providerLimits(): Record<string, SpendingLimits> {
    return this.providerLimitsConfig.limits;
  }
  set providerLimits(limits: Record<string, SpendingLimits>) {
    this.providerLimitsConfig = { limits };
  }

  /**
   * Admit one cloud request under the limits, reserving `estimatedTokens` until it is recorded. Concurrent callers
   * (scheduled work units, subagents) see each other's reservations. Returns a refusal reason, or undefined.
   * A resend passes the number already `sent` under the same id: each still counts, beside the one asked for. When
   * those sends were accepted (`earlier`), their tokens and cost stay committed beside the new estimate, for this
   * request and for concurrent callers, until the request is recorded.
   */
  admit(requestId: string, estimatedTokens: number, costReported: boolean, providerId?: string, model?: string, sent = 0, earlier?: EarlierSend): string | undefined {
    if (this.globalLimitsError) return this.globalLimitsError;
    if (this.providerLimitsConfig.error) return this.providerLimitsConfig.error;
    const committed = this.committedBy(requestId, earlier);
    const own = providerId ? this.providerLimitsConfig.limits[providerId] : undefined;
    if (own && providerId) {
      const refusal = this.admitProvider(providerId, own, requestId, sent, estimatedTokens, costReported, model, committed);
      if (refusal) return refusal;
    }
    const t = this.admissionTotals();
    const { pendingTokens: heldTokens, inFlight, costUsd: heldCost, unpriced: heldUnpriced } = this.pendingFor(requestId, sent);
    const pendingTokens = heldTokens + committed.tokens;
    const { maxRequests, maxTokens, maxCostUsd } = this.limits;
    if (maxRequests !== undefined && t.requests + inFlight + 1 > maxRequests) {
      return `cloud request limit reached (NEXUS_CLOUD_MAX_REQUESTS=${maxRequests}; ${t.requests} recorded, ${inFlight} in flight)`;
    }
    if (maxTokens !== undefined && t.inputTokens + t.outputTokens + pendingTokens + estimatedTokens > maxTokens) {
      return `cloud token limit would be exceeded (NEXUS_CLOUD_MAX_TOKENS=${maxTokens}; ${t.inputTokens + t.outputTokens} used, ${pendingTokens} reserved, ~${estimatedTokens} requested)`;
    }
    if (maxCostUsd !== undefined) {
      if (!costReported) return `NEXUS_CLOUD_MAX_COST_USD is set but this provider does not report cost, so the limit cannot be enforced; use NEXUS_CLOUD_MAX_TOKENS instead`;
      const unpriced = t.unpricedRequests + heldUnpriced + committed.unpriced;
      if (unpriced > 0) return `NEXUS_CLOUD_MAX_COST_USD cannot be enforced: ${unpriced} earlier cloud request(s) have no known cost; restart the process or remove NEXUS_CLOUD_MAX_COST_USD, or use NEXUS_CLOUD_MAX_TOKENS`;
      const spent = t.costUsd + heldCost + committed.costUsd;
      if (spent >= maxCostUsd) return `cloud cost limit reached (NEXUS_CLOUD_MAX_COST_USD=${maxCostUsd}; $${spent.toFixed(4)} reported)`;
    }
    this.reserved.set(requestId, { tokens: committed.tokens + estimatedTokens, requests: sent + 1, costUsd: committed.costUsd, unpriced: committed.unpriced });
    if (providerId) this.reservedBy.set(requestId, providerId);
    return undefined;
  }

  /** Tokens and cost the accepted earlier sends of `requestId` keep committed; unreported tokens fall back to the estimate it held. */
  private committedBy(requestId: string, earlier?: EarlierSend): { tokens: number; costUsd: number; unpriced: number } {
    if (!earlier) return { tokens: 0, costUsd: 0, unpriced: 0 };
    const tokens = earlier.tokens ?? this.reserved.get(requestId)?.tokens ?? 0;
    const known = earlier.costUsd !== undefined && Number.isFinite(earlier.costUsd) && earlier.costUsd >= 0;
    return { tokens, costUsd: known ? earlier.costUsd! : 0, unpriced: known ? 0 : 1 };
  }

  /** What is reserved besides the next send of `requestId`: its own earlier sends count, their token estimate is superseded. */
  private pendingFor(requestId: string, sent: number, providerId?: string): { pendingTokens: number; inFlight: number; costUsd: number; unpriced: number } {
    let pendingTokens = 0;
    let inFlight = sent;
    let costUsd = 0;
    let unpriced = 0;
    for (const [id, held] of this.reserved) {
      if (id === requestId || (providerId !== undefined && this.reservedBy.get(id) !== providerId)) continue;
      pendingTokens += held.tokens;
      inFlight += held.requests;
      costUsd += held.costUsd;
      unpriced += held.unpriced;
    }
    return { pendingTokens, inFlight, costUsd, unpriced };
  }

  private admitProvider(providerId: string, limits: SpendingLimits, requestId: string, sent: number, estimatedTokens: number, costReported: boolean, model: string | undefined, committed: { tokens: number; costUsd: number; unpriced: number }): string | undefined {
    const t = this.admissionTotals(providerId);
    const { pendingTokens: heldTokens, inFlight, costUsd: heldCost, unpriced: heldUnpriced } = this.pendingFor(requestId, sent, providerId);
    const pendingTokens = heldTokens + committed.tokens;
    const name = `NEXUS_CLOUD_LIMITS[${providerId}]`;
    if (limits.maxRequests !== undefined && t.requests + inFlight + 1 > limits.maxRequests) {
      return `${providerId} request limit reached (${name}.maxRequests=${limits.maxRequests}; ${t.requests} recorded, ${inFlight} in flight)`;
    }
    if (limits.maxTokens !== undefined && t.inputTokens + t.outputTokens + pendingTokens + estimatedTokens > limits.maxTokens) {
      return `${providerId} token limit would be exceeded (${name}.maxTokens=${limits.maxTokens}; ${t.inputTokens + t.outputTokens} used, ${pendingTokens} reserved, ~${estimatedTokens} requested)`;
    }
    if (limits.maxCostUsd !== undefined) {
      const priced = costReported || (model !== undefined && snapshotModel(providerId, model)?.price !== undefined);
      if (!priced) return `${name}.maxCostUsd is set but ${providerId} does not report cost and the model snapshot has no price for ${model ?? "this model"}, so the limit cannot be enforced; use maxTokens instead`;
      const unpriced = t.unpricedRequests + heldUnpriced + committed.unpriced;
      if (unpriced > 0) return `${name}.maxCostUsd cannot be enforced: ${unpriced} earlier ${providerId} request(s) have no known cost`;
      const spent = t.costUsd + heldCost + committed.costUsd;
      if (spent >= limits.maxCostUsd) return `${providerId} cost limit reached (${name}.maxCostUsd=${limits.maxCostUsd}; $${spent.toFixed(4)} spent${t.estimatedRequests ? `, ${t.estimatedRequests} request(s) estimated from snapshot prices` : ""})`;
    }
    return undefined;
  }

  /** Drops a reservation whose request will not be recorded under that id. */
  release(requestId: string): void {
    this.reserved.delete(requestId);
    this.reservedBy.delete(requestId);
  }

  record(receipt: InferenceReceipt, workspace?: string): void {
    this.turnReceipts.getStore()?.push({
      usage: receipt.usage ? { ...receipt.usage } : undefined,
      usageConfidence: receipt.usageConfidence,
      costConfidence: receipt.costConfidence,
    });
    this.reserved.delete(receipt.requestId);
    this.reservedBy.delete(receipt.requestId);
    if (process.env.NEXUS_RECEIPTS === "0") {
      // Receipt opt-out keeps request-level details out of memory and disk, but must not reset admission limits.
      addReceiptToTotals(this.suppressedTotals, receipt);
      if (receipt.providerId) {
        let totals = this.suppressedProviderTotals.get(receipt.providerId);
        if (!totals) this.suppressedProviderTotals.set(receipt.providerId, totals = emptyUsageTotals());
        addReceiptToTotals(totals, receipt, receipt.providerId);
      }
      return;
    }
    this.receipts.push(receipt);
    if (!workspace) return;
    // Receipts land in the user's workspace: keep them out of the user's `git status` without touching Git metadata.
    // Verified once per workspace; done again only if the ignore file has since been removed.
    if (!this.selfIgnored.has(workspace) || !fs.existsSync(path.join(workspace, ".nexus", ".gitignore"))) {
      try {
        ensureSelfIgnore(workspace);
        this.selfIgnored.add(workspace);
      } catch {
        // Dirty counts exclude .nexus regardless (git.ts workspaceStatus); a refused ignore file must not lose the receipt.
      }
    }
    try {
      const dir = path.join(workspace, ".nexus");
      ensurePrivateDir(dir);
      appendPrivateFile(path.join(dir, "inference_receipts.jsonl"), JSON.stringify(receipt) + "\n");
    } catch {
      // Receipts are diagnostics; an unwritable workspace must not fail the inference that already happened.
    }
  }

  all(): readonly InferenceReceipt[] {
    return this.receipts;
  }

  cloudTotals(providerId?: string): UsageTotals {
    const t = emptyUsageTotals();
    for (const r of this.receipts) {
      if (providerId !== undefined && r.providerId !== providerId) continue;
      addReceiptToTotals(t, r, providerId);
    }
    return t;
  }

  /** Admission includes aggregate-only receipts hidden by NEXUS_RECEIPTS=0; user-visible totals do not. */
  private admissionTotals(providerId?: string): UsageTotals {
    const t = this.cloudTotals(providerId);
    return addTotals(t, providerId === undefined ? this.suppressedTotals : this.suppressedProviderTotals.get(providerId));
  }

  /** One line for /tokens and run summaries; undefined when no cloud request was made. */
  summary(): string | undefined {
    const t = this.cloudTotals();
    if (!t.requests) return undefined;
    const cost = t.unpricedRequests === t.requests
      ? "cost unknown (not reported by provider)"
      : `$${t.costUsd.toFixed(4)} provider-reported${t.unpricedRequests ? ` + ${t.unpricedRequests} request(s) with unknown cost` : ""}`;
    const uncertain = t.uncertainRequests ? `; ${t.uncertainRequests} request(s) may have been billed without reported usage` : "";
    const cache = t.cacheReportedPromptTokens > 0
      ? `, cached ${t.cachedTokens.toLocaleString()} of ${t.cacheReportedPromptTokens.toLocaleString()} input tokens (${Math.round((100 * t.cachedTokens) / t.cacheReportedPromptTokens)}%)`
      : "";
    return `Cloud usage: ${t.requests} request(s), ${t.inputTokens.toLocaleString()} input + ${t.outputTokens.toLocaleString()} output tokens${cache}, ${cost}${uncertain}`;
  }
}
