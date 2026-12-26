/**
 * Optional provider capabilities: context capacity, output allowance and request token counting, discovered from the
 * selected connection where it advertises them, and clearly labelled estimates where it does not.
 *
 * None of this is a prerequisite. A connection that advertises nothing (LM Studio, plain llama.cpp, a cloud provider)
 * runs on the operator's configuration or the client defaults, and every number says which it is. A connection that
 * advertises capacity (the homelab-ai gateway's `/v1/models`: context_length, max_completion_tokens, limits_version,
 * serving workers; vLLM's max_model_len) has it used, refreshed when the model, the advertised limits version, the
 * serving workers or the observed capacity change. A stale client default never overrides valid advertised capacity;
 * an operator's explicit setting below it is kept (it is a choice), above it is capped (it is not physical capacity).
 *
 * Count sources, from strongest to weakest:
 * - `exact_admitted`: the gateway's own count of the request it admitted (inference response headers), after the fact;
 * - `exact_sampled_worker`: `/v1/tokenize` applied the chat template and tokenized the actual outbound request on one
 *   worker of the alias. The current gateway contract samples that worker without the routing and reasoning policy
 *   inference applies, so it is exact for that worker and template, not proven for the worker inference admits;
 * - `gateway_conservative`: the gateway could not tokenize and returned its conservative estimate;
 * - `client_estimate`: Nexus's own estimate (no counting capability, or it is unavailable).
 *
 * The tool-output headroom kept free for the next tool results is a scheduling policy, not a measurement; it is
 * reported separately from the measured prompt and the advertised output allowance.
 */

export type SizingSource = "advertised" | "operator" | "operator_capped_by_advertised" | "snapshot" | "client_default";
export type CountSource = "exact_admitted" | "exact_sampled_worker" | "gateway_conservative" | "client_estimate";
export type CapabilityState = "supported" | "unsupported" | "unavailable" | "unknown";

/** Built-in client defaults: used only when neither the provider nor the operator gives a value. */
export const CLIENT_DEFAULT_CONTEXT = 65_536;
export const CLIENT_DEFAULT_OUTPUT = 8_192;
/** Tool-output headroom policy: min(4096, context/8). A scheduling margin for the next tool results, not capacity. */
export function toolHeadroomPolicy(context: number, configured?: number): number {
  return configured ?? Math.min(4096, Math.floor(context / 8));
}

export type ServerKind = "gateway" | "vllm" | "llamacpp" | "lmstudio" | "ollama" | "unknown";

export interface Advertisement {
  /**
   * Who advertised: the homelab-ai gateway contract, a vLLM-style catalog, a server's own endpoint for its loaded
   * context (llama.cpp `/props`, LM Studio `/api/v0/models`, Ollama `/api/show`), or an OpenAI-style catalog with no limits.
   */
  via: "aihost_gateway" | "vllm" | "llamacpp" | "lmstudio" | "ollama" | "catalog";
  serverKind?: ServerKind;
  /** null: the provider says the capacity is currently unknown (e.g. no serving worker observed). */
  contextLength?: number | null;
  maxCompletionTokens?: number;
  limitsVersion?: string;
  reasoning?: { mode?: string; budget?: number };
  workers?: string[];
  /** The connection's contract includes a request-counting endpoint (/v1/tokenize). */
  tokenize: boolean;
}

export interface ProviderCapabilities {
  model: string;
  observedAt: string;
  discovery: CapabilityState;
  discoveryDetail?: string;
  advertised?: Advertisement;
  tokenCounting: CapabilityState;
  tokenCountingDetail?: string;
  contextLimit: number;
  contextSource: SizingSource;
  outputAllowance: number;
  outputSource: SizingSource;
}

const positiveInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined);

/**
 * Which server kind an entry positively identifies: gateway (limits_version), llama.cpp (owned_by llamacpp or
 * n_ctx_train meta), LM Studio (organization_owner), Ollama (library or ollama), or unknown. Generic context fields
 * describe capacity, not the server implementation; vLLM is identified separately with its /version response.
 */
export function serverKindOf(entry: Record<string, any> | undefined): ServerKind {
  if (!entry || typeof entry !== "object") return "unknown";
  if (typeof entry.limits_version === "string" && entry.limits_version.length > 0) return "gateway";
  const owner = typeof entry.owned_by === "string" ? entry.owned_by.toLowerCase() : "";
  if (owner === "llamacpp" || (entry.meta && typeof entry.meta === "object" && "n_ctx_train" in entry.meta)) return "llamacpp";
  if (owner === "organization_owner") return "lmstudio";
  if (owner === "library" || owner === "ollama") return "ollama";
  return "unknown";
}

/** The vLLM GET /version contract; capacity fields in a generic model catalog are not identity evidence. */
export function parseVllmVersion(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const version = (body as Record<string, unknown>).version;
  return typeof version === "string" && version.trim().length > 0 ? version.trim() : undefined;
}

/** The Ollama GET /api/version contract; malformed or empty versions do not identify the endpoint. */
export function parseOllamaVersion(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const version = (body as Record<string, unknown>).version;
  return typeof version === "string" && version.trim().length > 0 ? version.trim() : undefined;
}

export function serverKindOfAdvertisement(ad: Advertisement | undefined): ServerKind {
  if (!ad) return "unknown";
  if (ad.via === "aihost_gateway") return "gateway";
  if (ad.via === "vllm") return "vllm";
  if (ad.via === "llamacpp") return "llamacpp";
  if (ad.via === "lmstudio") return "lmstudio";
  if (ad.via === "ollama") return "ollama";
  return "unknown";
}

export interface ManifestCapabilitySource {
  tokenizeEndpoint?: boolean;
  profiles: {
    default: { model: string; contextWindow?: number; maxOutputTokens?: number };
    fast?: { model: string; contextWindow?: number; maxOutputTokens?: number };
  };
}

/**
 * Map a parsed `/.well-known/nexus-provider.json` manifest into Nexus's `Advertisement` contract
 * for `selectedModel` (matching `profiles.fast` when selected, otherwise `profiles.default`),
 * feeding context compaction thresholds (`contextLength`) and `max_output_tokens` (`maxCompletionTokens`).
 */
export function manifestToAdvertisement(
  manifest: ManifestCapabilitySource,
  selectedModel?: string,
): Advertisement {
  const profile =
    selectedModel && manifest.profiles.fast && manifest.profiles.fast.model === selectedModel
      ? {
          contextWindow: manifest.profiles.fast.contextWindow ?? manifest.profiles.default.contextWindow,
          maxOutputTokens: manifest.profiles.fast.maxOutputTokens ?? manifest.profiles.default.maxOutputTokens,
        }
      : manifest.profiles.default;
  return {
    via: "aihost_gateway",
    serverKind: "gateway",
    ...(positiveInt(profile.contextWindow) ? { contextLength: positiveInt(profile.contextWindow) } : {}),
    ...(positiveInt(profile.maxOutputTokens) ? { maxCompletionTokens: positiveInt(profile.maxOutputTokens) } : {}),
    tokenize: manifest.tokenizeEndpoint !== false,
  };
}

/** Reads one `/models` entry. Unknown shapes yield a catalog advertisement with no limits (never an error). */
export function parseAdvertisement(entry: Record<string, any> | undefined): Advertisement | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const gateway = typeof entry.limits_version === "string" && entry.limits_version.length > 0;
  const workers = Array.isArray(entry.serving)
    ? entry.serving.map((s: any) => (typeof s?.worker_id === "string" ? s.worker_id : undefined)).filter((w: string | undefined): w is string => Boolean(w)).sort()
    : undefined;
  const contextLength = entry.context_length === null ? null : positiveInt(entry.context_length) ?? positiveInt(entry.max_model_len);
  const reasoning = entry.reasoning && typeof entry.reasoning === "object"
    ? { ...(typeof entry.reasoning.mode === "string" ? { mode: entry.reasoning.mode } : {}), ...(positiveInt(entry.reasoning.budget) ? { budget: positiveInt(entry.reasoning.budget) } : {}) }
    : undefined;
  return {
    via: gateway ? "aihost_gateway" : "catalog",
    ...(contextLength !== undefined ? { contextLength } : {}),
    ...(positiveInt(entry.max_completion_tokens) ? { maxCompletionTokens: positiveInt(entry.max_completion_tokens) } : {}),
    ...(gateway ? { limitsVersion: entry.limits_version } : {}),
    ...(reasoning && Object.keys(reasoning).length ? { reasoning } : {}),
    ...(workers?.length ? { workers } : {}),
    tokenize: gateway,
  };
}

/**
 * The context a local server says it has loaded, from its own endpoint (REQ-PRV-101): llama.cpp `GET /props`
 * (default_generation_settings.n_ctx: the runtime window, not the model's training size), LM Studio `GET /api/v0/models`
 * (loaded_context_length, else max_context_length), Ollama `POST /api/show` (the num_ctx parameter, else the model's
 * <arch>.context_length). Returns undefined for any other shape.
 */
export function parseServerContext(kind: "llamacpp" | "lmstudio" | "ollama", body: unknown, model: string): Advertisement | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, any>;
  let contextLength: number | undefined;
  if (kind === "llamacpp") {
    contextLength = positiveInt(b.default_generation_settings?.n_ctx) ?? positiveInt(b.n_ctx);
  } else if (kind === "lmstudio") {
    const entry = Array.isArray(b.data) ? b.data.find((e: any) => e?.id === model) : undefined;
    contextLength = positiveInt(entry?.loaded_context_length) ?? positiveInt(entry?.max_context_length);
  } else {
    const fromParameters = typeof b.parameters === "string" ? /(?:^|\n)\s*num_ctx\s+(\d+)/.exec(b.parameters)?.[1] : undefined;
    const info = b.model_info && typeof b.model_info === "object" ? Object.entries(b.model_info).find(([k]) => k.endsWith(".context_length"))?.[1] : undefined;
    contextLength = positiveInt(fromParameters ? Number(fromParameters) : undefined) ?? positiveInt(info);
  }
  return contextLength ? { via: kind, contextLength, tokenize: false } : undefined;
}

/**
 * The context and output limits in effect, and where each came from. `operatorContext` / `operatorOutput` are values
 * the operator set explicitly (undefined otherwise).
 */
export function resolveLimits(
  advertised: Advertisement | undefined,
  operatorContext?: number,
  operatorOutput?: number,
  /** The bundled or refreshed model data (models.dev): below advertised capacity and the operator's setting, above the client default. */
  reference?: { context?: number; output?: number },
): Pick<ProviderCapabilities, "contextLimit" | "contextSource" | "outputAllowance" | "outputSource"> {
  const adCtx = typeof advertised?.contextLength === "number" ? advertised.contextLength : undefined;
  let contextLimit: number;
  let contextSource: SizingSource;
  if (adCtx !== undefined && operatorContext !== undefined) {
    contextLimit = Math.min(adCtx, operatorContext);
    contextSource = operatorContext <= adCtx ? "operator" : "operator_capped_by_advertised";
  } else if (adCtx !== undefined) {
    contextLimit = adCtx;
    contextSource = "advertised";
  } else if (operatorContext !== undefined) {
    contextLimit = operatorContext;
    contextSource = "operator";
  } else if (reference?.context && reference.context > 0) {
    contextLimit = reference.context;
    contextSource = "snapshot";
  } else {
    contextLimit = CLIENT_DEFAULT_CONTEXT;
    contextSource = "client_default";
  }
  const adOut = advertised?.maxCompletionTokens;
  let outputAllowance: number;
  let outputSource: SizingSource;
  if (adOut !== undefined && operatorOutput !== undefined) {
    outputAllowance = Math.min(adOut, operatorOutput);
    outputSource = operatorOutput <= adOut ? "operator" : "operator_capped_by_advertised";
  } else if (adOut !== undefined) {
    outputAllowance = adOut;
    outputSource = "advertised";
  } else if (operatorOutput !== undefined) {
    outputAllowance = operatorOutput;
    outputSource = "operator";
  } else if (reference?.output && reference.output > 0) {
    outputAllowance = reference.output;
    outputSource = "snapshot";
  } else {
    outputAllowance = Math.min(CLIENT_DEFAULT_OUTPUT, Math.floor(contextLimit / 4));
    outputSource = "client_default";
  }
  // An output allowance can never take the whole window.
  outputAllowance = Math.max(1, Math.min(outputAllowance, Math.floor(contextLimit / 2)));
  return { contextLimit, contextSource, outputAllowance, outputSource };
}

/** Whether a new advertisement changes what was in effect (model, limits version, workers or capacity). */
export function advertisementChanged(before: Advertisement | undefined, after: Advertisement | undefined): boolean {
  if (!before || !after) return before !== after;
  return (
    before.limitsVersion !== after.limitsVersion ||
    before.contextLength !== after.contextLength ||
    before.maxCompletionTokens !== after.maxCompletionTokens ||
    (before.workers ?? []).join(",") !== (after.workers ?? []).join(",")
  );
}

export interface RequestCount {
  promptTokens: number;
  source: CountSource;
  /** Worker the count was taken on, when the provider said. */
  workerId?: string;
  limitsVersion?: string;
  /** Context the provider reported with the count (the counted worker's). */
  contextLength?: number;
  /** Why a stronger source was not available. */
  detail?: string;
}

/**
 * Reads a `/v1/tokenize` answer. The gateway's "exact" is exact for the worker it sampled (see the module comment), so
 * it is labelled `exact_sampled_worker`; "estimated_conservative" is the gateway's estimate. Anything else is malformed.
 */
export function parseTokenizeResponse(body: unknown): RequestCount | { malformed: string } {
  if (!body || typeof body !== "object") return { malformed: "not a JSON object" };
  const b = body as Record<string, any>;
  if (b.prompt_tokens === undefined) {
    const vllmCount = positiveInt(b.count) ?? (b.count === 0 ? 0 : undefined);
    if (vllmCount !== undefined) {
      return {
        promptTokens: vllmCount,
        source: "exact_sampled_worker",
        ...(positiveInt(b.max_model_len) ? { contextLength: positiveInt(b.max_model_len) } : {}),
      };
    }
    if (Array.isArray(b.tokens) && b.tokens.every((t: unknown) => typeof t === "number")) {
      return {
        promptTokens: b.tokens.length,
        source: "exact_sampled_worker",
      };
    }
  }
  const tokens = positiveInt(b.prompt_tokens) ?? (b.prompt_tokens === 0 ? 0 : undefined);
  if (tokens === undefined) return { malformed: "no numeric prompt_tokens" };
  const source = b.source === "exact" ? "exact_sampled_worker" : b.source === "estimated_conservative" ? "gateway_conservative" : undefined;
  if (!source) return { malformed: `unknown count source ${JSON.stringify(b.source)?.slice(0, 40)}` };
  return {
    promptTokens: tokens,
    source,
    ...(typeof b.worker_id === "string" ? { workerId: b.worker_id } : {}),
    ...(typeof b.limits_version === "string" ? { limitsVersion: b.limits_version } : {}),
    ...(positiveInt(b.context_length) ? { contextLength: positiveInt(b.context_length) } : {}),
  };
}

/** What the gateway reported about the request it admitted (inference response headers); undefined when absent. */
export interface AdmissionReport {
  promptTokens?: number;
  source?: CountSource;
  contextLimit?: number;
  maxCompletion?: number;
  limitsVersion?: string;
  workerId?: string;
  pool?: string;
  clamped?: boolean;
}

export function parseAdmissionHeaders(get: (name: string) => string | null): AdmissionReport | undefined {
  const raw = get("x-aihost-prompt-tokens");
  const route = get("x-aihost-route") ?? "";
  const num = (name: string) => {
    const v = get(name);
    return v === null || v.trim() === "" ? NaN : Number(v);
  };
  const ctx = num("x-aihost-context-limit");
  const maxCompletion = num("x-aihost-max-completion");
  const limitsVersion = get("x-aihost-limits-version") ?? undefined;
  // A connection that sends none of these headers reports nothing about admission (not "an admission of 0").
  if (!raw && !route && !limitsVersion && !Number.isFinite(ctx)) return undefined;
  const estimated = raw?.trim().startsWith("~");
  const tokens = raw ? Number(raw.replace(/^~/, "").trim()) : NaN;
  const declared = (get("x-aihost-prompt-tokens-source") ?? "").toLowerCase();
  const source: CountSource | undefined = !raw ? undefined : !estimated && declared === "exact" ? "exact_admitted" : "gateway_conservative";
  const routeField = (name: string) => new RegExp(`(?:^|;)\\s*${name}=([^;]*)`).exec(route)?.[1]?.trim() || undefined;
  const clampedHeader = get("x-aihost-clamped");
  return {
    ...(Number.isFinite(tokens) ? { promptTokens: tokens } : {}),
    ...(source ? { source } : {}),
    ...(Number.isFinite(ctx) && ctx > 0 ? { contextLimit: ctx } : {}),
    ...(Number.isFinite(maxCompletion) && maxCompletion > 0 ? { maxCompletion } : {}),
    ...(limitsVersion ? { limitsVersion } : {}),
    ...(routeField("worker") ? { workerId: routeField("worker") } : {}),
    ...(routeField("pool") ? { pool: routeField("pool") } : {}),
    ...(clampedHeader ? { clamped: /^(1|true|yes)$/i.test(clampedHeader.trim()) } : {}),
  };
}

/** One line for logs and receipts. */
export function describeCapabilities(c: ProviderCapabilities): string {
  const ad = c.advertised;
  return [
    `context ${c.contextLimit} (${c.contextSource})`,
    `output allowance ${c.outputAllowance} (${c.outputSource})`,
    `discovery ${c.discovery}${c.discoveryDetail ? ` (${c.discoveryDetail})` : ""}`,
    `token counting ${c.tokenCounting}${c.tokenCountingDetail ? ` (${c.tokenCountingDetail})` : ""}`,
    ...(ad?.limitsVersion ? [`limits_version ${ad.limitsVersion}`] : []),
    ...(ad?.workers?.length ? [`workers ${ad.workers.join(",")}`] : []),
  ].join("; ");
}
