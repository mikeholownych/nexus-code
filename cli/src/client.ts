import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { parse as parseDotenv } from "dotenv";
import { CONTENT_CALL_NOTE, isContentCallReply } from "./core/content_tool_call.js";
import { acceptsToolChoice } from "./core/models_snapshot.js";
import { parseAdmissionHeaders, parseAdvertisement, parseOllamaVersion, parseServerContext, parseTokenizeResponse, parseVllmVersion, manifestToAdvertisement, serverKindOf, type AdmissionReport, type Advertisement, type ManifestCapabilitySource, type RequestCount, type ServerKind } from "./core/provider_capabilities.js";
import { hostPortKey, isTofuEligibleHost, lookupKnownHostPin, normalizeFingerprint256, pinnedHttpsFetch } from "./provider/known_hosts.js";
import type { NexusProviderDurabilityHints } from "./provider/discovery.js";
import { serverSettingsFor } from "./provider/server_settings.js";
import { adaptToolDefinitionsForServer, constrainTextModeToolCall, isGrammarRejection, toolGrammarEnabled, stableToolDefinitions } from "./core/tool_grammar_provider.js";
import { PromptPrefixTracker, type PrefixEvidence, type PrefixMeasurement } from "./core/stable_prompt_prefix.js";
import { isWorkspaceTrusted } from "./workspace_trust.js";
import { ChatMessage, ToolDefinition, HarnessConfig, ToolCall, ModelRoutingRole } from "./types.js";
import { InformationFlowBoundary, DestinationTrustBoundary } from "./core/egress.js";
import pc from "picocolors";
import type {
  ExecutionStatus,
  InferenceFailure,
  InferenceFailureKind,
  InferenceFailureOrigin,
  ProviderCondition,
  ProviderHints,
  TransportCause,
} from "./core/turn.js";
import {
  classifyHttpFailure,
  classifyTransportFailure,
  isTlsVerificationError,
  parseContextCeilingRejection,
  providerHints,
  SubmissionAdmissionDenied,
  TEMPORARY_CONDITIONS,
  type ProbeResult,
  type ProviderClassification,
} from "./core/provider_recovery.js";
import { redactSecrets } from "./ui.js";
import { keychainNotice, readApiKey } from "./keychain.js";
import { classifyLocality, setLocalityAuthorityResolver } from "./core/egress.js";
import { connectionFor, disclosureClass, promptCacheEnabled, operatorSettingKeyForAuth, type ResolvedConnection } from "./providers.js";
import { ProviderStreamError, readResponseBodyWithSignal, readSse, type NativeRequestInput, type NativeResult } from "./protocols/common.js";
import { serializedOutputTokenLimit, wireProtocol } from "./protocols/index.js";
import { GcpAuthError, gcpTokenSource, resolveVertexTarget, vertexPath } from "./protocols/gcp_adc.js";
import { buildChatRequest, chatStreamParser, chatUsage, ChatErrorFrame, parseChatResponse, readChatStream } from "./protocols/openai_chat.js";
import { UsageLedger, reportedTokens, type EarlierSend, type UsageReport } from "./usage.js";
import { hasAnyUnavailableLocalEndpointCredential, hasUnavailableLocalEndpointCredential, localEndpointCredential, localEndpointCredentials, resolveCredential, type StoredCredential } from "./credentials.js";
import { COPILOT_HEADERS, copilotToken } from "./oauth.js";
import { refreshStoredSignIn } from "./oauth_shared_refresh.js";
import { providerDefinition } from "./providers.js";
import { ServerKindCache } from "./core/server_kind_cache.js";
import { persistableEndpoint } from "./core/endpoint_identity.js";
import { beginCurrentInferenceSubmission, currentInferenceOutputTokenLimitRequired, InferenceAdmissionPersistenceError, markCurrentInferenceSubmissionDispatched, OperationInferenceAdmissionError, settleCurrentInferenceSubmission } from "./core/inference_admission.js";
import { printable } from "./core/printable.js";
import { AsyncLocalStorage } from "node:async_hooks";


/** Longest a request waits for an expired server identity to be re-read before proceeding without it. */
const REVERIFY_WAIT_MS = 1000;
/** How long an endpoint that rejected the tool-call grammar is sent requests without it. */
const GRAMMAR_REJECTION_TTL_MS = 10 * 60_000;

/**
 * Opaque per-process account markers for the server-kind cache key. No hash of the credential is computed: the
 * credential is compared by equality here and only a small integer enters the cache key (never logged or persisted).
 */
const accountMarkers = new Map<string, number>();
let nextAccountMarker = 1;
function accountMarker(credential: string): number {
  let marker = accountMarkers.get(credential);
  if (marker === undefined) {
    if (accountMarkers.size >= 64) accountMarkers.clear(); // bounded; a cleared marker only costs one re-discovery
    marker = nextAccountMarker++;
    accountMarkers.set(credential, marker);
  }
  return marker;
}

type OAuthCredential = Extract<StoredCredential, { type: "oauth" }>;

function originOf(url: string | undefined): string | undefined {
  if (!url?.trim()) return undefined;
  try {
    return new URL(url.trim()).origin;
  } catch {
    return undefined;
  }
}

/** The origin a credential configured for `endpoint` belongs to. */
export function credentialOriginOf(endpoint: string | undefined): string | undefined {
  return originOf(endpoint);
}

function readConfigEnv(): Record<string, string> {
  try {
    return parseDotenv(fs.readFileSync(path.join(credentialStorageHome(), ".config/nexus/config.env"), "utf-8"));
  } catch {}
  return {};
}

/**
 * The stored gateway token: the file named by the operator's NEXUS_GATEWAY_TOKEN_FILE (environment or config.env, never
 * a project .env), else ~/.config/nexus/gateway-token. It is sent only to the origin config.env names (see credentialOriginOf).
 */
function readGatewayTokenFile(): string | undefined {
  const configured = operatorSetting("NEXUS_GATEWAY_TOKEN_FILE");
  const file = configured
    ? path.resolve(credentialStorageHome(), configured.replace(/^~(?=\/)/, credentialStorageHome()))
    : path.join(credentialStorageHome(), ".config/nexus/gateway-token");
  try {
    return fs.readFileSync(file, "utf-8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Settings with authority over where credentials may be sent: the operator's process environment as it was before
 * any env file was loaded, overlaid by ~/.config/nexus/config.env. Project and installation .env files are excluded:
 * they may choose endpoints and carry their own keys, but they never decide where a stored credential goes.
 * Undefined until loadEnvironment() records it; until then nothing but the operator has written process.env.
 */
let credentialAuthority: Readonly<Record<string, string | undefined>> | undefined;
let credentialShellEnvironment: Readonly<Record<string, string | undefined>> | undefined;
/**
 * The operator's home directory as resolved when the authority was recorded: the stored credentials (config.env, the
 * gateway token file) are read from there, never from a HOME that an env file set later.
 */
let credentialHome: string | undefined;

export function setCredentialAuthority(
  settings: Record<string, string | undefined>,
  operatorHome: string = os.homedir(),
  shellSettings: Record<string, string | undefined> = settings,
): void {
  credentialAuthority = Object.freeze({ ...settings });
  credentialShellEnvironment = Object.freeze({ ...shellSettings });
  credentialHome = operatorHome;
}

/** Where the operator's stored credentials live (the live home only before any authority is recorded). */
export function credentialStorageHome(): string {
  return credentialHome ?? os.homedir();
}

function authoritySetting(key: string): string | undefined {
  return (credentialAuthority ? credentialAuthority[key] : process.env[key])?.trim() || undefined;
}

/** A setting as the operator configured it (operator environment + config.env; never a project or install .env). */
export function operatorSetting(key: string): string | undefined {
  return authoritySetting(key);
}

/**
 * A process credential supplied by the operator's shell before dotenv files were loaded.
 * Stored config.env values are resolved through the keychain-backed credential store instead.
 */
export function shellCredentialSetting(key: string): string | undefined {
  const value = (credentialShellEnvironment ? credentialShellEnvironment[key] : process.env[key])?.trim();
  return value || undefined;
}

setLocalityAuthorityResolver(operatorSetting);

/** Origins that stored credentials belong to, and the operator-environment key with its own origin. */
function storedCredentialHomes(): { gateway?: string; listed: Set<string>; envKey?: string; envKeyOrigin?: string; configuredKey?: string } {
  const file = readConfigEnv();
  // When a legacy config.env key was present before the endpoint changed, the setup writer records its original
  // origin explicitly. Apply that binding to the merged operator key too: loadEnvironment() intentionally combines
  // shell and config.env values, so deriving the key origin from the new endpoint would silently rebind the old key.
  const configuredCredentialOrigin = authoritySetting("LOCAL_LLM_CREDENTIAL_ORIGIN") ?? file.LOCAL_LLM_CREDENTIAL_ORIGIN;
  const invalidCredentialOrigin = Boolean(configuredCredentialOrigin && !originOf(configuredCredentialOrigin));
  const envKey = shellCredentialSetting("LOCAL_LLM_API_KEY");
  const configuredKey = readApiKey("LOCAL_LLM_API_KEY", { home: credentialStorageHome() })?.value;
  const shellKeyUsesSavedOrigin = Boolean(envKey && envKey === configuredKey);
  // A malformed explicit binding is not equivalent to an absent binding. Do not fall back to the currently
  // selected endpoint, which could silently attach a legacy key to a different gateway.
  const envKeyOrigin = invalidCredentialOrigin ? undefined : (shellKeyUsesSavedOrigin
    ? originOf(configuredCredentialOrigin) ?? originOf(shellCredentialSetting("LOCAL_LLM_ENDPOINT"))
    : originOf(shellCredentialSetting("LOCAL_LLM_ENDPOINT")) ?? originOf(configuredCredentialOrigin))
    ?? originOf(authoritySetting("LOCAL_LLM_ENDPOINT"));
  const gateway = invalidCredentialOrigin ? undefined : originOf(configuredCredentialOrigin)
    ?? originOf(file.LOCAL_LLM_ENDPOINT)
    ?? originOf(authoritySetting("LOCAL_LLM_ENDPOINT"));
  const listed = new Set(
    (authoritySetting("LOCAL_LLM_CREDENTIAL_ORIGINS") ?? "").split(",").map((o) => originOf(o)).filter((o): o is string => Boolean(o)),
  );
  return { gateway, listed, envKey, envKeyOrigin, configuredKey };
}

/**
 * The locally stored credential for `endpoint`, only if it belongs to that endpoint's gateway; null otherwise.
 *
 * Stored credentials are scoped to where they were configured: the gateway token file and the config.env key belong
 * to config.env's LOCAL_LLM_ENDPOINT (or, without one, the operator's $LOCAL_LLM_ENDPOINT) and to origins the operator
 * lists in LOCAL_LLM_CREDENTIAL_ORIGINS; the operator's $LOCAL_LLM_API_KEY belongs to the operator's
 * $LOCAL_LLM_ENDPOINT. Only the credential authority (see setCredentialAuthority) decides these bindings. A
 * credential is never attached to another provider merely because that provider has no key of its own.
 */
export function storedCredentialFor(endpoint: string): string | null {
  const target = originOf(endpoint);
  if (!target) return null;
  const homes = storedCredentialHomes();
  if (target === homes.gateway || homes.listed.has(target)) {
    const token = readGatewayTokenFile() || homes.configuredKey;
    if (token) return token;
  }
  const endpointCredential = localEndpointCredential(target);
  if (endpointCredential?.origin === target) return endpointCredential.key;
  if (target === homes.envKeyOrigin && homes.envKey) return homes.envKey;
  return null;
}

/**
 * Why the config.env key for `endpoint` was held back or is not in the keychain. Nothing when that key does not belong
 * to the endpoint, or when `sent` is another credential.
 */
function storedKeyNotice(endpoint: string, sent: string | undefined): string | undefined {
  const target = originOf(endpoint);
  const homes = storedCredentialHomes();
  if (!target || (target !== homes.gateway && !homes.listed.has(target))) return undefined;
  return sent === undefined || sent === homes.configuredKey ? keychainNotice("LOCAL_LLM_API_KEY") : undefined;
}

/** True when `value` is one of the locally stored credentials (token file, config.env key, operator env key). */
function isStoredCredential(value: string): boolean {
  const homes = storedCredentialHomes();
  return [readGatewayTokenFile(), homes.configuredKey, homes.envKey, ...localEndpointCredentials().map((credential) => credential.key)]
    .some((stored) => stored && stored === value);
}

/**
 * Whether `key`, supplied for `endpoint` by configuration other than the credential authority (an operation spec's
 * apiKeyEnv, for example), may be sent there. Keys of their own are; a stored credential only to where it belongs.
 */
export function mayBindCredential(key: string | undefined, endpoint: string): boolean {
  const value = key?.trim();
  if (!value) return true;
  const target = originOf(endpoint);
  if (!target) return false;
  if (hasUnavailableLocalEndpointCredential(target) || hasAnyUnavailableLocalEndpointCredential()) return false;
  if (!isStoredCredential(value)) return true;
  const homes = storedCredentialHomes();
  const endpointCredential = localEndpointCredentials().find((credential) => credential.key === value);
  const gatewayCredential = readGatewayTokenFile() === value || homes.configuredKey === value;
  return (target === homes.gateway && gatewayCredential) || homes.listed.has(target) ||
    (target === homes.envKeyOrigin && value === homes.envKey) || endpointCredential?.origin === target;
}

/**
 * An explicit shell `$LOCAL_LLM_API_KEY` and the origin it is bound to. The operator's shell key belongs to the
 * operator's endpoint (or, when the operator configured none, `operatorEndpoint`: the command-line endpoint or the
 * built-in default). A key in config.env is resolved separately through the keychain-backed stored-credential path.
 */
export function environmentCredential(operatorEndpoint: string): { apiKey: string; origin: string | undefined } | undefined {
  const apiKey = shellCredentialSetting("LOCAL_LLM_API_KEY");
  if (!apiKey) return undefined;
  const operatorKey = authoritySetting("LOCAL_LLM_API_KEY");
  const configuredCredentialOrigin = authoritySetting("LOCAL_LLM_CREDENTIAL_ORIGIN") ?? readConfigEnv().LOCAL_LLM_CREDENTIAL_ORIGIN;
  if (configuredCredentialOrigin && !originOf(configuredCredentialOrigin) && (operatorKey === apiKey || isStoredCredential(apiKey))) {
    return undefined;
  }
  if (operatorKey === apiKey) {
    const homes = storedCredentialHomes();
    const shellEndpoint = shellCredentialSetting("LOCAL_LLM_ENDPOINT");
    return {
      apiKey,
      origin: originOf(homes.configuredKey === apiKey
        ? configuredCredentialOrigin ?? shellEndpoint ?? authoritySetting("LOCAL_LLM_ENDPOINT") ?? operatorEndpoint
        : shellEndpoint ?? configuredCredentialOrigin ?? authoritySetting("LOCAL_LLM_ENDPOINT") ?? operatorEndpoint),
    };
  }
  if (isStoredCredential(apiKey)) return undefined;
  return { apiKey, origin: originOf(process.env.LOCAL_LLM_ENDPOINT ?? operatorEndpoint) };
}

export type StreamTokenCallback = (token: string) => void;

/** The output allowance when neither the operator nor the server gives one. */
const DEFAULT_OUTPUT_TOKENS = 8192;

const DEFAULT_CLASSIFICATION: Record<InferenceFailureKind, ProviderClassification> = {
  http_error: { condition: "PERMANENT_FAILURE", execution: "UNKNOWN" },
  network_error: { condition: "TEMPORARILY_UNAVAILABLE", execution: "UNKNOWN" },
  timeout: { condition: "TEMPORARILY_UNAVAILABLE", execution: "UNKNOWN" },
  stream_interrupted: { condition: "TEMPORARILY_UNAVAILABLE", execution: "UNKNOWN" },
  stream_incomplete: { condition: "TEMPORARILY_UNAVAILABLE", execution: "UNKNOWN" },
  provider_error_frame: { condition: "TEMPORARILY_UNAVAILABLE", execution: "UNKNOWN" },
  malformed_event: { condition: "PERMANENT_FAILURE", execution: "UNKNOWN" },
  output_truncated: { condition: "AVAILABLE", execution: "COMPLETED" },
  protocol_error: { condition: "PERMANENT_FAILURE", execution: "COMPLETED" },
  aborted: { condition: "AVAILABLE", execution: "UNKNOWN" },
  policy_denied: { condition: "REQUEST_REJECTED", execution: "NOT_EXECUTED" },
  configuration_error: { condition: "REQUEST_REJECTED", execution: "NOT_EXECUTED" },
};

/**
 * One receipt's usage over several sends. `latest` is what the last send reported; `lastUnreported` says that send
 * went out and reported nothing, so it may have been billed and no cost is known. A cost counts as known only when
 * every send that went out reported one.
 */
function receiptUsage(earlier: UsageReport | undefined, latest: UsageReport | undefined, lastUnreported: boolean): UsageReport | undefined {
  if (!earlier) return latest;
  if (!latest) {
    if (!lastUnreported) return earlier;
    const { costUsd: _unknown, ...tokens } = earlier;
    return tokens;
  }
  const total = sumUsage([earlier, latest]);
  if (total && (earlier.costUsd === undefined || latest.costUsd === undefined)) delete total.costUsd;
  return total;
}

/** The sum of what several requests of one logical call reported; a field none of them reported stays absent. */
function sumUsage(reports: ReadonlyArray<UsageReport | undefined>): UsageReport | undefined {
  const total: UsageReport = {};
  for (const report of reports) {
    if (!report) continue;
    for (const key of ["inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteTokens", "reasoningTokens", "costUsd"] as const) {
      if (report[key] !== undefined) total[key] = (total[key] ?? 0) + report[key]!;
    }
  }
  return Object.keys(total).length > 0 ? total : undefined;
}

/** What the provider reported about the request in progress (for its receipt). */
interface PendingRequest { usage?: UsageReport; providerRequestId?: string; effectiveModel?: string; endpoint?: string }

/**
 * State owned by one logical request, from admission to its receipt. Concurrent requests on one client share nothing
 * here, and the ledger key is ours: two callers may pass the same request id.
 */
interface RequestScope {
  readonly reservation: string;
  pending?: PendingRequest;
  /** POSTs sent so far, resends included. */
  submissions: number;
  /** A sent POST was accepted, so it may be billed whatever happens to the request afterwards. */
  billable: boolean;
  /** What an accepted earlier send reported (an empty stream), added to the answering send's usage on the receipt. */
  earlierUsage?: UsageReport;
  prefix?: PrefixAttempt;
}

interface PrefixAttempt { evidence: PrefixEvidence; started?: number; firstToken?: number }

/** Model ids from a `/models` answer: OpenAI-style `data[].id`, or the ChatGPT backend's listed `models[].slug`. */
type ModelListEntry = { id?: unknown; slug?: unknown; name?: unknown; visibility?: unknown; supportedGenerationMethods?: unknown };
function modelIds(body: any): string[] {
  if (!body || typeof body !== "object" || body.error) throw new Error("Invalid model list response");
  if (Array.isArray(body?.data)) {
    const ids = body.data.map((m: ModelListEntry | null | undefined) => m?.id).filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0);
    if (body.data.length && !ids.length) throw new Error("Invalid model list response: no valid model IDs");
    return ids;
  }
  if (Array.isArray(body?.models) && body.models.some((m: ModelListEntry | null | undefined) => typeof m?.name === "string" && m.name.startsWith("models/"))) {
    // Gemini: `models/<id>`; only models that can generate content are chat models.
    return body.models
      .filter((m: ModelListEntry | null | undefined) => typeof m?.name === "string" && (!Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent")))
      .map((m: ModelListEntry | null | undefined) => (m?.name as string).replace(/^models\//, ""));
  }
  if (Array.isArray(body?.models)) {
    if (body.models.length && !body.models.some((m: ModelListEntry | null | undefined) => typeof (m?.slug ?? m?.id) === "string")) throw new Error("Invalid model list response: no valid model IDs");
    return body.models.filter((m: ModelListEntry | null | undefined) => !m?.visibility || m.visibility === "list").map((m: ModelListEntry | null | undefined) => m?.slug ?? m?.id).filter((id: unknown): id is string => typeof id === "string");
  }
  throw new Error("Invalid model list response: expected data or models");
}

/** Optional request parameters a provider may reject; dropping one never changes what the request asks for. */
const DROPPABLE_PARAMS = new Set(["temperature", "top_p", "max_output_tokens", "max_tokens", "stream_options"]);
/** Local endpoints may drop only the optional parameters Nexus adds for them, never sampling settings. */
const LOCAL_DROPPABLE_PARAMS = new Set(["max_tokens", "stream_options"]);

/** The parameter a 400 answer names as unsupported ("Unsupported parameter: temperature", OpenAI `param`). */
export function unsupportedParameter(message: string): string | undefined {
  const canonical = (name: string | undefined) => name?.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  const named = /unsupported (?:parameter|value)[:\s'"`]+([a-zA-Z_]+)/i.exec(message)?.[1];
  if (named) return canonical(named);
  if (/unsupported_parameter|not supported/i.test(message)) return canonical(/"param"\s*:\s*"([a-zA-Z_]+)"/i.exec(message)?.[1]);
  return undefined;
}

function isOutputTokenLimitParameter(param: string | undefined): boolean {
  const normalized = param?.toLowerCase().replace(/[^a-z]/g, "");
  return normalized === "maxtokens" || normalized === "maxoutputtokens";
}

/** Cloud destinations announced in this process (the disclosure notice is shown once per origin). */
const announcedDestinations = new Set<string>();
/** Provider error bodies are bounded and redacted before they reach messages, logs or the UI. */
/** An information-flow denial: nothing was sent, and no other endpoint may be tried with the same content (PRV-12). */
function egressDenied(message: string): InferenceError {
  return new InferenceError("policy_denied", "client", message, { failoverEligible: false });
}

const MAX_PROVIDER_ERROR_CHARS = 2_000;
const CLASSIFIED_STREAM_ERRORS = new Set([
  "context_length_exceeded",
  "context_window_exceeded",
  "model_context_window_exceeded",
  "prompt_exceeds_context",
  "fallback_context_exceeded",
  "overloaded_error",
  "rate_limit_error",
  "rate_limit_exceeded",
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "billing_error",
  "insufficient_quota",
]);
/** Limit for requests that carry no task content (model lists, catalogs, embeddings): a silent server never hangs them. */
const METADATA_TIMEOUT_MS = 15_000;

/** Provider or endpoint error text as shown and stored: secrets redacted, at most MAX_PROVIDER_ERROR_CHARS (REQ-PRV-103). */
export function boundedProviderText(text: string): string {
  const clean = redactSecrets(text);
  if (clean.length <= MAX_PROVIDER_ERROR_CHARS) return clean;
  let omitted = clean.length - MAX_PROVIDER_ERROR_CHARS;
  while (true) {
    const suffix = `… [${omitted} more characters]`;
    const prefixLength = MAX_PROVIDER_ERROR_CHARS - suffix.length;
    if (omitted === clean.length - prefixLength) return `${clean.slice(0, prefixLength)}${suffix}`;
    omitted = clean.length - prefixLength;
  }
}

const metadataSignal = (signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)]) : AbortSignal.timeout(METADATA_TIMEOUT_MS);

/** Timers the stall notice runs on; a test passes its own clock instead of waiting. */
export interface StallScheduler {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
  now(): number;
}

/** The provider's stream went quiet (`stalled`, after `silentSecs` without a chunk) or sent data again. */
export interface StreamStallEvent {
  stalled: boolean;
  silentSecs: number;
}

const realScheduler: StallScheduler = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
  now: () => Date.now(),
};

/** Seconds of silence after which a stream is reported as stalled (LOCAL_LLM_STALL_NOTICE_MS; 0 turns it off). */
const DEFAULT_STALL_NOTICE_MS = 30_000;
/** Longest delay a Node timer takes; above it the timer fires at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** Whole-inference deadline, including streams that continue sending chunks and never become idle. */
export const DEFAULT_INFERENCE_TOTAL_TIMEOUT_MS = 900_000;
export const MAX_INFERENCE_TOTAL_TIMEOUT_MS = 3_600_000;

export function inferenceTotalTimeoutMs(raw: string | undefined = process.env.LOCAL_LLM_TIMEOUT_MS): number {
  const configured = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return Number.isFinite(configured) && configured > 0
    ? Math.min(configured, MAX_INFERENCE_TOTAL_TIMEOUT_MS)
    : DEFAULT_INFERENCE_TOTAL_TIMEOUT_MS;
}

/**
 * Watchdog for inference requests (first-byte, idle between chunks, and optional total timeout).
 * Reset on each streamed chunk (REQ-PRV-104).
 */
export class StreamWatchdog {
  private readonly ac = new AbortController();
  private timer?: NodeJS.Timeout;
  private totalTimer?: NodeJS.Timeout;
  private readonly callerAbortListener?: () => void;
  private stallTimer?: unknown;
  private stalled = false;
  private lastChunkAt: number;

  constructor(
    private readonly firstByteMs: number,
    private readonly idleMs: number,
    private readonly totalMs: number,
    private readonly callerSignal?: AbortSignal,
    /** Reports silence before the idle timeout would abort: `ms` without a chunk, once, and again when data returns. */
    private readonly stall?: { ms: number; notify: (event: StreamStallEvent) => void; scheduler?: StallScheduler },
  ) {
    this.lastChunkAt = this.clockNow();
    this.armStall();
    if (this.callerSignal) {
      if (this.callerSignal.aborted) {
        this.ac.abort(this.callerSignal.reason);
      } else {
        this.callerAbortListener = () => this.ac.abort(this.callerSignal!.reason);
        this.callerSignal.addEventListener("abort", this.callerAbortListener, { once: true });
      }
    }
    if (this.totalMs > 0) {
      this.totalTimer = setTimeout(() => {
        this.ac.abort(new DOMException(`Total inference timeout of ${this.totalMs / 1000}s exceeded`, "TimeoutError"));
      }, this.totalMs);
      this.totalTimer.unref?.();
    }
    this.arm(this.firstByteMs, "First-byte");
  }

  get signal(): AbortSignal {
    return this.ac.signal;
  }

  private arm(ms: number, phase: string): void {
    clearTimeout(this.timer);
    if (ms > 0) {
      this.timer = setTimeout(() => {
        this.ac.abort(new DOMException(`${phase} inference timeout of ${ms / 1000}s exceeded`, "TimeoutError"));
      }, ms);
      this.timer.unref?.();
    }
  }

  private clockNow(): number {
    return (this.stall?.scheduler ?? realScheduler).now();
  }

  private armStall(): void {
    const stall = this.stall;
    if (!stall || !(stall.ms > 0)) return;
    const scheduler = stall.scheduler ?? realScheduler;
    scheduler.clear(this.stallTimer);
    this.stallTimer = scheduler.set(() => {
      this.stalled = true;
      try {
        stall.notify({ stalled: true, silentSecs: Math.round(stall.ms / 1000) });
      } catch {}
    }, stall.ms);
  }

  onChunk(): void {
    this.arm(this.idleMs, "Idle");
    const stall = this.stall;
    if (!stall) return;
    if (this.stalled) {
      this.stalled = false;
      const silentSecs = Math.round((this.clockNow() - this.lastChunkAt) / 1000);
      try {
        stall.notify({ stalled: false, silentSecs });
      } catch {}
    }
    this.lastChunkAt = this.clockNow();
    this.armStall();
  }

  done(): void {
    if (this.stall) {
      (this.stall.scheduler ?? realScheduler).clear(this.stallTimer);
      // A request that ends while silent (idle timeout, abort, retry) must not leave the notice standing.
      if (this.stalled) {
        this.stalled = false;
        try {
          this.stall.notify({ stalled: false, silentSecs: Math.round((this.clockNow() - this.lastChunkAt) / 1000) });
        } catch {}
      }
    }
    clearTimeout(this.timer);
    clearTimeout(this.totalTimer);
    if (this.callerSignal && this.callerAbortListener) {
      this.callerSignal.removeEventListener("abort", this.callerAbortListener);
    }
  }
}

/**
 * Typed inference failure. `condition` is what the failure says about the provider; `execution` is what is known
 * about whether the provider ran the request. Another endpoint is tried immediately only when the request is
 * proven not executed and the condition is temporary; anything else is the agent loop's recovery decision.
 */
/** Request counting did not produce a count; `kind` says whether to expect it later (see countRequestTokens). */
export class TokenCountError extends Error {
  constructor(public readonly kind: "unsupported" | "unavailable" | "malformed" | "denied" | "aborted", message: string) {
    super(message);
    this.name = "TokenCountError";
  }
}

/** A tool call whose arguments were cut off by the output limit: its name, the target path when it parses, how much was written. */
export interface TruncatedCall {
  name: string;
  path?: string;
  argumentChars: number;
}

/** What each cut-off tool call was: the name, and the target path when the partial arguments already hold it whole. */
export function truncatedCalls(calls: Array<{ function: { name: string; arguments: unknown } }>): TruncatedCall[] {
  return calls.map((call) => {
    const args = typeof call.function.arguments === "string" ? call.function.arguments : JSON.stringify(call.function.arguments ?? "");
    const match = /"path"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(args);
    let path: string | undefined;
    if (match) {
      try {
        path = JSON.parse(`"${match[1]}"`);
      } catch {}
    }
    return { name: call.function.name, ...(path ? { path } : {}), argumentChars: args.length };
  });
}

export class InferenceError extends Error {
  readonly kind: InferenceFailureKind;
  readonly origin: InferenceFailureOrigin;
  readonly httpStatus?: number;
  readonly requestId?: string;
  readonly partialText: string;
  readonly failoverEligible: boolean;
  readonly transportCause: TransportCause[];
  readonly condition: ProviderCondition;
  readonly execution: ExecutionStatus;
  readonly hints: ProviderHints;
  /** output_truncated only: the tool calls the reply was writing when it was cut off (never run). */
  readonly truncatedCalls: TruncatedCall[];
  /** A capacity rejection only: the context window the server named, read from the complete response before it was bounded for display. Never serialized. */
  readonly contextWindow?: number;
  /** A capacity rejection from a heterogeneous routing pool: the fallback worker context ceiling reported by the gateway. Never serialized. */
  readonly availableFallbackContext?: number;
  /** A capacity rejection only: the prompt token count reported by the rejecting gateway/engine. Never serialized. */
  readonly rejectedPromptTokens?: number;

  constructor(
    kind: InferenceFailureKind,
    origin: InferenceFailureOrigin,
    message: string,
    opts: {
      httpStatus?: number;
      requestId?: string;
      partialText?: string;
      failoverEligible?: boolean;
      transportCause?: TransportCause[];
      condition?: ProviderCondition;
      execution?: ExecutionStatus;
      hints?: ProviderHints;
      truncatedCalls?: TruncatedCall[];
      contextWindow?: number;
      availableFallbackContext?: number;
      rejectedPromptTokens?: number;
    } = {},
  ) {
    super(message);
    this.name = "InferenceError";
    this.kind = kind;
    this.origin = origin;
    this.httpStatus = opts.httpStatus;
    this.requestId = opts.requestId;
    this.partialText = opts.partialText ?? "";
    this.transportCause = opts.transportCause ?? [];
    this.condition = opts.condition ?? DEFAULT_CLASSIFICATION[kind].condition;
    this.execution = opts.execution ?? DEFAULT_CLASSIFICATION[kind].execution;
    this.hints = opts.hints ?? {};
    this.truncatedCalls = opts.truncatedCalls ?? [];
    this.contextWindow = opts.contextWindow;
    this.availableFallbackContext = opts.availableFallbackContext;
    this.rejectedPromptTokens = opts.rejectedPromptTokens;
    this.failoverEligible = opts.failoverEligible ?? (this.execution === "NOT_EXECUTED" && TEMPORARY_CONDITIONS.has(this.condition));
  }

  toFailure(): InferenceFailure {
    return {
      kind: this.kind,
      origin: this.origin,
      message: this.message,
      httpStatus: this.httpStatus,
      requestId: this.requestId,
      partialTextChars: this.partialText.length || undefined,
      ...(this.transportCause.length ? { transportCause: this.transportCause } : {}),
      condition: this.condition,
      execution: this.execution,
      ...(Object.keys(this.hints).length ? { hints: this.hints } : {}),
    };
  }
}


function abortedError(requestId?: string, partialText?: string): InferenceError {
  return new InferenceError("aborted", "operator", "Inference request aborted by operator", { requestId, partialText, failoverEligible: false });
}

function guardedStreamTokenCallback(
  onToken: StreamTokenCallback | undefined,
  signal: AbortSignal | undefined,
  requestId: string,
  partialText?: () => string,
): StreamTokenCallback | undefined {
  if (!onToken) return undefined;
  return (token) => {
    if (signal?.aborted) throw abortedError(requestId, partialText?.());
    onToken(token);
    // A callback may synchronously cancel the request while a single network chunk is still being parsed.
    if (signal?.aborted) throw abortedError(requestId, partialText?.());
  };
}

/** Walk `err.cause` (and AggregateError members): fetch reports only "fetch failed"/"terminated" at the top. */
export function transportCauseChain(err: any): TransportCause[] {
  const out: TransportCause[] = [];
  const seen = new Set<unknown>();
  const visit = (e: any): void => {
    if (!e || typeof e !== "object" || seen.has(e) || out.length >= 8) return;
    seen.add(e);
    const c: TransportCause = {};
    if (typeof e.name === "string") c.name = e.name;
    if (typeof e.code === "string") c.code = e.code;
    if (typeof e.errno === "number") c.errno = e.errno;
    if (typeof e.syscall === "string") c.syscall = e.syscall;
    if (typeof e.address === "string") c.address = e.address;
    if (typeof e.port === "number") c.port = e.port;
    if (typeof e.socket?.bytesWritten === "number") c.bytesWritten = e.socket.bytesWritten;
    if (typeof e.socket?.bytesRead === "number") c.bytesRead = e.socket.bytesRead;
    if (typeof e.message === "string" && e.message) c.message = redactSecrets(e.message);
    out.push(c);
    if (Array.isArray(e.errors)) for (const sub of e.errors) visit(sub);
    visit(e.cause);
  };
  visit(err?.cause);
  return out;
}

function formatCause(chain: TransportCause[]): string {
  if (!chain.length) return "";
  return ` (cause: ${chain.map((c) => [c.code, c.message].filter(Boolean).join(": ") || c.name).join(" <- ")})`;
}

/** Classify a fetch/read rejection. `operatorSignal` distinguishes operator abort from the request timeout. */
function classifyTransportError(err: any, operatorSignal: AbortSignal | undefined, requestId: string, phase: "connect" | "stream", partialText = ""): InferenceError {
  if (err instanceof InferenceError) {
    if (err.kind === "aborted" && !err.partialText && partialText) {
      return abortedError(err.requestId ?? requestId, partialText);
    }
    return err;
  }
  if (operatorSignal?.aborted) return abortedError(requestId, partialText);
  const transportCause = transportCauseChain(err);
  const timedOut = err?.name === "TimeoutError";
  const classification = classifyTransportFailure(transportCause, phase, timedOut);
  if (timedOut) {
    return new InferenceError("timeout", "transport", `Inference request timed out: ${err.message}${formatCause(transportCause)}`, { requestId, partialText, transportCause, ...classification });
  }
  const tlsHint = isTlsVerificationError(transportCause)
    ? " — for a private or self-signed CA, set NODE_EXTRA_CA_CERTS=/path/to/ca.pem in ~/.config/nexus/config.env"
    : "";
  const msg = `${err?.message || String(err)}${formatCause(transportCause)}${tlsHint}`;
  return phase === "stream"
    ? new InferenceError("stream_interrupted", "transport", `Inference stream interrupted before completion: ${msg}`, { requestId, partialText, transportCause, ...classification })
    : new InferenceError("network_error", "transport", `Inference request failed: ${msg}`, { requestId, transportCause, ...classification });
}

/** Preserve the charged admission, but use typed transport evidence to avoid a false unknown outcome. */
function failureAdmissionOutcome(error: InferenceError, dispatchMarked: boolean): "unknown" | "not_dispatched" {
  return !dispatchMarked || error.execution === "NOT_EXECUTED" ? "not_dispatched" : "unknown";
}

/** A connection reset or closed this soon after the attempt began, on an endpoint that answered before, is a keep-alive race. */
const STALE_CONNECTION_WINDOW_MS = 2_000;
/** A server that idle-closes one pooled connection has usually closed its siblings too: each resend uses one up. */
const STALE_RESEND_BUDGET = 3;
const STALE_RESEND_WINDOW_MS = 60_000;
const CONNECTION_CLOSED_CODES = new Set(["UND_ERR_SOCKET", "ECONNRESET", "EPIPE"]);

export class LocalLlmClient {
  private readonly prefixTracker = new PromptPrefixTracker();
  private prefixWorkspace: string;
  private readonly prefixReadOnly: boolean;
  private readonly prefixRouteRevision?: string;
  private prefixSourceRevision?: string;

  public setPromptSourceRevision(revision: string, workspace?: string): void {
    this.prefixSourceRevision = revision;
    if (workspace !== undefined) this.prefixWorkspace = workspace;
  }
  public getPromptPrefixMeasurement(): PrefixMeasurement | undefined { return this.prefixTracker.snapshot(); }

  private serializePrefix(body: Record<string, unknown>, messages: ChatMessage[], tools: ToolDefinition[], endpoint: string): string {
    const credential = this.credentialFor(endpoint);
    const principal = JSON.stringify([process.getuid?.() ?? os.userInfo().username, credential ? accountMarker(credential) : null, this.oauthAccountId ? accountMarker(this.oauthAccountId) : null]);
    const prepared = this.prefixTracker.prepare(body, messages, {
      host: os.hostname(), workspace: this.prefixWorkspace, principal, endpoint,
      adapter: `${this.conn.providerId ?? "local"}:${this.conn.protocol}`, model: this.model,
      trusted: isWorkspaceTrusted(this.prefixWorkspace, this.prefixReadOnly),
      sourceRevision: this.prefixSourceRevision,
      routeRevision: this.prefixRouteRevision,
    }, tools);
    this.prefixAttempt = { evidence: prepared.evidence };
    return prepared.payload;
  }

  private startPrefixAttempt(): void {
    if (this.prefixAttempt) this.prefixAttempt.started = performance.now();
  }

  private completePrefixAttempt(attempt: PrefixAttempt | undefined, usage?: UsageReport): void {
    if (attempt?.started !== undefined) {
      this.prefixTracker.complete(attempt.evidence, performance.now() - attempt.started,
        attempt.firstToken === undefined ? undefined : attempt.firstToken - attempt.started, usage);
    }
  }

  private measuredTokenCallback(callback?: StreamTokenCallback): StreamTokenCallback {
    return (token) => {
      if (token && this.prefixAttempt && this.prefixAttempt.firstToken === undefined) this.prefixAttempt.firstToken = performance.now();
      callback?.(token);
    };
  }
  private endpoints: string[] = [];
  private activeEndpointIndex: number = 0;
  /** Endpoints that have answered HTTP 2xx at least once in this session (REQ-TUI-105). */
  private readonly everSucceededEndpoints = new Set<string>();
  /** Explicitly configured key and the origin it belongs to (config.credentialOrigin, else the primary endpoint). */
  private explicitKey?: string;
  private explicitOrigin?: string;
  /** Stored credentials resolved per origin; an origin whose stored credential rotated in supersedes its explicit key. */
  private storedKeys = new Map<string, string | null>();
  private rotated = new Set<string>();
  private model: string;
  private temperature: number;
  private boundary: InformationFlowBoundary;
  private taskId?: string;
  private sessionId?: string;
  private taskClass?: string;
  /** The connection's provider, protocol, auth style and disclosure behaviour (legacy endpoint path when no provider). */
  private conn: ResolvedConnection;
  /** ChatGPT account the signed-in token belongs to (sent as chatgpt-account-id). */
  private oauthAccountId?: string;
  /**
   * Parameters this connection does not send: those its provider never accepts, plus any the provider rejected as
   * unsupported during this session (learned once, then omitted from every later request).
   */
  private unsupportedParams = new Set<string>();

  /**
   * Parameters a connection never sends. Besides the provider's own, an operator can choose text-mode tool calling for a
   * local endpoint with NEXUS_NATIVE_TOOLS=off: no native `tools` field is sent and tool calls travel as `<tool_call>`
   * text. That is the one production way into the text mode the llama.cpp tool-call grammar constrains.
   */
  private initialUnsupportedParams(): Set<string> {
    const omitted = new Set(this.conn.omitParams);
    if (!this.conn.providerId && /^(off|0|false|no|disabled)$/i.test((operatorSetting("NEXUS_NATIVE_TOOLS") ?? "").trim())) omitted.add("tools");
    return omitted;
  }
  /** Copilot API token exchanged from another client's GitHub token; held in memory only. */
  private exchangedToken?: OAuthCredential;
  private readonly authorizedOrigins: Set<string>;
  private readonly cloudRoutedOrigins: string[];
  private readonly allowCredentialReload: boolean;
  private readonly workspace?: string;
  private readonly role: string;
  /** Output allowance sent as max_tokens on local endpoints; resized from provider capabilities (setOutputAllowance). */
  private maxOutputTokens: number;
  /** What the gateway reported about the most recent admitted inference request (response headers), if anything. */
  private lastAdmission?: AdmissionReport;
  private readonly reasoningEffort?: string;
  private readonly thinkingBudget?: number;
  private readonly diagnosticHandler?: (level: "error" | "warn", message: string) => void;
  /** Usage the provider reported for the most recent completed request on this client (provider connections only). */
  private lastUsageReport?: UsageReport;
  /** Replies already asked about, so a credential-reload re-entry never asks twice for one reply. */
  private readonly askedAgain = new WeakSet<ChatMessage>();
  /** A bounded warning when this connection keeps returning tool-call-shaped text after a required-call request. */
  private warnedToolCallTextOnly = false;
  private readonly scope = new AsyncLocalStorage<RequestScope>();
  /** What the request running in this async context has learned from the provider. */
  private get pending(): PendingRequest | undefined {
    return this.scope.getStore()?.pending;
  }
  private set pending(value: PendingRequest | undefined) {
    const scope = this.scope.getStore();
    if (scope) scope.pending = value;
  }
  private get prefixAttempt(): PrefixAttempt | undefined {
    return this.scope.getStore()?.prefix;
  }
  private set prefixAttempt(value: PrefixAttempt | undefined) {
    const scope = this.scope.getStore();
    if (scope) scope.prefix = value;
  }
  private lastEffectiveModel?: string;
  private durabilityHints: NexusProviderDurabilityHints = {};
  /** What the gateway's manifest says about its models, and what that means for the model in use. */
  private manifest?: ManifestCapabilitySource;
  private manifestAdvertisement?: Advertisement;
  /** The operator's own output limit; a manifest can lower it, not raise it. */
  private readonly operatorOutputTokens?: number;
  private readonly explicitTlsPins = new Map<string, string>();
  private readonly idempotencyScope = new AsyncLocalStorage<{ key: string; bodies: Map<string, string>; externalRetryOwner: boolean }>();

  constructor(
    config: HarnessConfig,
    options?: {
      boundary?: InformationFlowBoundary;
      taskId?: string;
      sessionId?: string;
      taskClass?: string;
      /** Receipt label: main, planner, coder, subagent, work-unit. */
      role?: string;
      /** Optional diagnostic sink for bounded command surfaces that must sanitize provider-controlled labels. */
      diagnosticHandler?: (level: "error" | "warn", message: string) => void;
      /** Disable 401 fallback to stored credentials while explicitly verifying a replacement local endpoint key. */
      allowCredentialReload?: boolean;
    }
  ) {
    this.prefixWorkspace = config.workspace;
    this.prefixReadOnly = Boolean(config.readOnly);
    this.prefixRouteRevision = config.roleRoutes?.[options?.role as ModelRoutingRole]?.revision;
    this.conn = connectionFor(config.provider, config.model);
    this.unsupportedParams = this.initialUnsupportedParams();
    // A provider's base URL already carries its API path and version; only the legacy endpoint path appends /v1.
    const normalizeEp = (urlStr: string) => {
      let ep = urlStr.trim();
      while (ep.length > 0 && ep.endsWith("/")) ep = ep.slice(0, -1);
      if (!this.conn.providerId && !ep.endsWith("/v1")) {
        ep = `${ep}/v1`;
      }
      return ep;
    };

    const endpointList: string[] = [normalizeEp(config.endpoint)];
    if (!config.pinEndpoint && !this.conn.providerId && config.fallbackEndpoints && Array.isArray(config.fallbackEndpoints)) {
      for (const fb of config.fallbackEndpoints) {
        if (fb && typeof fb === "string") {
          endpointList.push(normalizeEp(fb));
        }
      }
    }
    if (!config.pinEndpoint && !this.conn.providerId && process.env.LOCAL_LLM_FALLBACK_ENDPOINTS) {
      for (const fb of process.env.LOCAL_LLM_FALLBACK_ENDPOINTS.split(",")) {
        if (fb.trim()) {
          endpointList.push(normalizeEp(fb));
        }
      }
    }
    this.endpoints = Array.from(new Set(endpointList));
    this.activeEndpointIndex = 0;

    if (config.apiKey && config.apiKey !== "local" && config.apiKey !== "not-needed") {
      this.explicitKey = config.apiKey;
      this.explicitOrigin = originOf(config.credentialOrigin ?? normalizeEp(config.endpoint));
    }
    this.model = config.model;
    this.temperature = config.temperature ?? 0.2;
    this.boundary = options?.boundary || InformationFlowBoundary.getGlobalInstance();
    this.diagnosticHandler = options?.diagnosticHandler;
    this.taskId = options?.taskId;
    this.sessionId = options?.sessionId;
    this.taskClass = options?.taskClass ?? config.taskClass;
    // Configurations built by buildConfig carry the operator's authorization; programmatic configurations authorize
    // the destinations they name directly (never their fallbacks).
    this.authorizedOrigins = new Set(
      (config.authorizedDisclosureOrigins ?? [config.endpoint, config.plannerEndpoint, config.coderEndpoint].map((e) => (e ? originOf(normalizeEp(e)) : undefined)))
        .filter((o): o is string => Boolean(o)),
    );
    this.cloudRoutedOrigins = config.cloudRoutedOrigins ?? [];
    this.allowCredentialReload = options?.allowCredentialReload !== false;
    // Receipts go to <workspace>/.nexus; a --read-only session writes nothing into the workspace (USER_MANUAL).
    this.workspace = config.readOnly ? undefined : config.workspace;
    this.role = options?.role ?? (config.taskClass === "subagent" ? "subagent" : "main");
    this.operatorOutputTokens = config.completionReserveTokens;
    this.maxOutputTokens = config.completionReserveTokens ?? DEFAULT_OUTPUT_TOKENS;
    if (config.manifestCapabilities) {
      const { fast, tokenize, ...limits } = config.manifestCapabilities;
      this.manifest = { tokenizeEndpoint: tokenize, profiles: { default: limits, ...(fast ? { fast } : {}) } };
      this.useManifestLimits();
    }
    this.reasoningEffort = config.reasoningEffort;
    this.thinkingBudget = config.anthropicThinkingBudget;
    if (config.durabilityHints) {
      this.durabilityHints = { ...config.durabilityHints };
    }
    if (config.tlsPinnedFingerprint256) {
      const normalizedPin = normalizeFingerprint256(config.tlsPinnedFingerprint256);
      const pinKey = hostPortKey(this.endpoints[0]);
      if (normalizedPin && pinKey) {
        this.explicitTlsPins.set(pinKey, normalizedPin);
      }
    }
  }

  /** Configure or update durability hints (`firstTokenTimeoutMs`, `streamIdleTimeoutMs`, `supportsIdempotencyKey`). */
  public setDurabilityHints(hints: NexusProviderDurabilityHints | undefined): void {
    this.durabilityHints = hints ? { ...hints } : {};
  }

  public getDurabilityHints(): Readonly<NexusProviderDurabilityHints> {
    return { ...this.durabilityHints };
  }

  /** Effective first-token and stream-idle watchdog timeouts in milliseconds. */
  public getEffectiveTimeouts(): { firstTokenTimeoutMs: number; streamIdleTimeoutMs: number } {
    const parseNum = (k: string) => {
      const raw = process.env[k];
      if (raw === undefined || raw === "") return undefined;
      const v = Number(raw);
      return Number.isFinite(v) && v >= 0 ? v : undefined;
    };
    return {
      firstTokenTimeoutMs: parseNum("LOCAL_LLM_FIRST_BYTE_TIMEOUT_MS") ?? this.durabilityHints.firstTokenTimeoutMs ?? 120_000,
      streamIdleTimeoutMs: parseNum("LOCAL_LLM_IDLE_TIMEOUT_MS") ?? this.durabilityHints.streamIdleTimeoutMs ?? 120_000,
    };
  }

  /** Pin an exact leaf certificate SHA-256 fingerprint for a local/LAN `<host>:<port>` on this client instance. */
  public setPinnedTlsFingerprint(urlOrHostPort: string, fingerprint256: string): void {
    const key = hostPortKey(urlOrHostPort);
    const normalized = normalizeFingerprint256(fingerprint256);
    if (!key || !normalized) throw new Error("Invalid host:port or SHA-256 fingerprint for TLS pin.");
    this.explicitTlsPins.set(key, normalized);
  }

  /** Apply a parsed `/.well-known/nexus-provider.json` manifest to this live client instance. */
  public applyProviderManifest(
    manifest: ManifestCapabilitySource & { durabilityHints?: NexusProviderDurabilityHints },
  ): Advertisement | undefined {
    if (manifest.durabilityHints) {
      this.setDurabilityHints(manifest.durabilityHints);
    }
    this.manifest = manifest;
    const ad = this.useManifestLimits();
    LocalLlmClient.serverKindCache.set(this.kindKey(), "gateway");
    return ad;
  }

  /** The limits of the model in use, from the manifest: the fast model has its own. */
  private useManifestLimits(): Advertisement | undefined {
    if (!this.manifest) return undefined;
    const ad = manifestToAdvertisement(this.manifest, this.model);
    this.manifestAdvertisement = ad;
    this.maxOutputTokens = Math.min(ad.maxCompletionTokens ?? Infinity, this.operatorOutputTokens ?? ad.maxCompletionTokens ?? DEFAULT_OUTPUT_TOKENS);
    return ad;
  }

  /**
   * Bind a UUIDv4 `Idempotency-Key` across all inference attempts and transient retries belonging to one logical
   * inference turn when `supportsIdempotencyKey === true`. A request with another body in the same turn (a correction,
   * an amended recovery request) gets its own key: a server may refuse a reused key, or repeat the earlier answer.
   */
  public withTurnIdempotencyKey<T>(
    run: () => Promise<T>,
    key: string = randomUUID(),
    options?: { externalRetryOwner?: boolean },
  ): Promise<T> {
    const current = this.idempotencyScope.getStore();
    if (current) {
      if (options?.externalRetryOwner && !current.externalRetryOwner) {
        return this.idempotencyScope.run({ ...current, externalRetryOwner: true }, run);
      }
      return run();
    }
    return this.idempotencyScope.run(
      { key, bodies: new Map(), externalRetryOwner: Boolean(options?.externalRetryOwner) },
      run,
    );
  }

  private idempotencyHeaders(body: string): Record<string, string> {
    if (this.durabilityHints.supportsIdempotencyKey !== true) return {};
    const store = this.idempotencyScope.getStore();
    if (!store) return {};
    const digest = createHash("sha256").update(body).digest("hex");
    const key = store.bodies.get(digest) ?? (store.bodies.size === 0 ? store.key : randomUUID());
    store.bodies.set(digest, key);
    return { "Idempotency-Key": key };
  }

  private async withIdempotentTransientRetry<T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
    /** False once output was handed on: a second attempt would show it twice. */
    mayRepeat: () => boolean = () => true,
  ): Promise<T> {
    return this.withTurnIdempotencyKey(async () => {
      const store = this.idempotencyScope.getStore();
      if (
        this.durabilityHints.supportsIdempotencyKey !== true ||
        store?.externalRetryOwner ||
        currentInferenceOutputTokenLimitRequired()
      ) {
        return run();
      }
      try {
        return await run();
      } catch (err: unknown) {
        if (signal?.aborted || !mayRepeat()) throw err;
        const isTransient =
          err instanceof InferenceError &&
          err.kind !== "aborted" &&
          err.kind !== "policy_denied" &&
          err.kind !== "configuration_error" &&
          err.kind !== "output_truncated" &&
          (err.kind === "stream_interrupted" ||
            err.kind === "stream_incomplete" ||
            err.kind === "timeout" ||
            (err.condition !== undefined && TEMPORARY_CONDITIONS.has(err.condition)));
        if (!isTransient) throw err;
        return run();
      }
    });
  }

  /**
   * Perform an HTTP(S) request using the host-scoped SHA-256 leaf fingerprint verifier when
   * `url` targets a pinned local/LAN HTTPS host (either explicitly pinned on this client or in
   * `~/.config/nexus/known_hosts.json`), falling back to standard verified `fetch` otherwise.
   */
  private async transportFetch(url: string, init: RequestInit): Promise<Response> {
    if (new URL(url).protocol === "https:") {
      const key = hostPortKey(url);
      const explicitPin = key ? this.explicitTlsPins.get(key) : undefined;
      const storedPin =
        !explicitPin && isTofuEligibleHost(url)
          ? lookupKnownHostPin(url, credentialStorageHome())?.fingerprint256
          : undefined;
      const pin = explicitPin ?? storedPin;
      if (pin) {
        return pinnedHttpsFetch(url, init, pin);
      }
    }
    return fetch(url, init);
  }

  /** Provider id of this connection; undefined on the legacy appliance/endpoint path. */
  public getProviderId(): string | undefined {
    return this.conn.providerId;
  }

  /** Usage the provider or local server reported for the last completed request (undefined when unreported). */
  public getLastUsage(): UsageReport | undefined {
    return this.lastUsageReport;
  }

  /** Model identifier reported by the provider for the most recent request, when supplied. */
  public getLastEffectiveModel(): string | undefined {
    return this.lastEffectiveModel;
  }

  /** Whether the connection supports native tool calling (Responses, Anthropic, or OpenAI-compatible accepting tools). */
  public supportsNativeTools(): boolean {
    if (wireProtocol(this.conn.protocol).nativeTools) return true;
    return !this.unsupportedParams.has("tools");
  }

  /** "cloud" when `url` (default: the active endpoint) receives content outside the operator's machines/network. */
  public disclosureOf(url: string = this.endpoint): "local" | "cloud" {
    return disclosureClass(url, this.conn.providerId, this.cloudRoutedOrigins);
  }

  private emitDiagnostic(level: "error" | "warn", message: string): void {
    if (this.diagnosticHandler) {
      this.diagnosticHandler(level, message);
    } else if (level === "warn") {
      console.warn(message);
    } else {
      console.error(message);
    }
  }

  /** Why task content may not be sent to `url`, or undefined when it may. */
  private disclosureDenial(url: string, requestId?: string): InferenceError | undefined {
    if (this.disclosureOf(url) !== "cloud") return undefined;
    const origin = originOf(url);
    if (origin && this.authorizedOrigins.has(origin)) return undefined;
    return new InferenceError(
      "policy_denied",
      "client",
      `Refusing to send task content to ${origin ?? url}: it is a cloud destination the operator has not authorized. ` +
        `Select it explicitly (--provider / --endpoint, or ~/.config/nexus/config.env) or list it in NEXUS_CLOUD_DISCLOSURE_ORIGINS.`,
      { requestId, failoverEligible: false },
    );
  }

  /**
   * Checks made before a content-bearing request leaves: model and credential present (provider connections), and the
   * shared cloud spending limits. Shows the disclosure notice the first time a cloud origin is used in this process.
   * Without `payloadChars` the request is no inference (a token count): it has no receipt, so it reserves no spending.
   */
  private preflight(url: string, requestId: string, payloadChars?: number): void {
    if (this.conn.providerId) {
      if (!this.model) {
        throw new InferenceError("configuration_error", "client", `Provider '${this.conn.providerId}' needs an explicit model: pass --model or set NEXUS_MODEL.`, { requestId, failoverEligible: false });
      }
      if (this.conn.auth !== "none" && this.conn.auth !== "sigv4" && !this.credentialFor(url) && !this.declaredAuthless()) {
        const variable = operatorSettingKeyForAuth(this.conn.providerId);
        const withheld = keychainNotice(variable);
        throw new InferenceError("configuration_error", "client", `No credential for provider '${this.conn.providerId}': set ${variable}. Nexus never substitutes another provider's or the appliance's credential.${withheld ? ` ${withheld}` : ""}`, {
          requestId,
          failoverEligible: false,
          condition: "AUTH_FAILURE",
        });
      }
    }
    if (this.disclosureOf(url) !== "cloud") return;
    // Spending limits cover provider connections, whose requests are recorded; the legacy endpoint path has no receipts.
    if (this.conn.providerId && payloadChars !== undefined) {
      const scope = this.scope.getStore();
      // An accepted earlier send (an empty stream) stays committed beside this send's estimate.
      const earlier: EarlierSend | undefined = scope?.earlierUsage
        ? { tokens: reportedTokens(this.conn.protocol, scope.earlierUsage), costUsd: scope.earlierUsage.costUsd }
        : undefined;
      const reason = UsageLedger.global().admit(scope?.reservation ?? requestId, Math.ceil(payloadChars / 4) + this.maxOutputTokens, this.conn.usage === "openrouter", this.conn.providerId, this.model, scope?.submissions, earlier);
      if (reason) throw new InferenceError("policy_denied", "client", `Cloud spending limit: ${reason}.`, { requestId, failoverEligible: false });
    }
    const origin = originOf(url) ?? url;
    if (!announcedDestinations.has(origin)) {
      announcedDestinations.add(origin);
      const locality = classifyLocality(url);
      this.emitDiagnostic("error", pc.dim(`[nexus] Cloud inference: ${this.conn.label} (${origin}, locality: ${locality.reason}), model ${this.model || "(unset)"}. Task content — prompts, tool results and file excerpts — is sent to this provider.`));
    }
  }

  /** `compatible` connections may run without a key only when the operator declares it (NEXUS_COMPATIBLE_AUTH=none). */
  private declaredAuthless(): boolean {
    return this.conn.providerId === "compatible" && authoritySetting("NEXUS_COMPATIBLE_AUTH") === "none";
  }

  /** Counts a POST as it leaves: each one is a request to the provider, whatever its outcome. */
  private countSubmission(): void {
    const scope = this.scope.getStore();
    if (scope) scope.submissions++;
  }

  /** Records a receipt for an inference request (local endpoint or provider connection). */
  private async withReceipt<T>(requestId: string, purpose: string | undefined, run: () => Promise<T>): Promise<T> {
    const scope: RequestScope = { reservation: randomUUID(), submissions: 0, billable: false };
    const pending = (): PendingRequest | undefined => scope.pending;
    const refused = (err: unknown) => err instanceof InferenceError && (err.kind === "policy_denied" || err.kind === "configuration_error");
    let reported = false;
    const base = (afterRefusal = false) => {
      this.lastEffectiveModel = pending()?.effectiveModel;
      const p = pending();
      // After a failed re-request `pending` still holds the first send's report: only another report is the second's.
      const latest = p?.usage !== scope.earlierUsage ? p?.usage : undefined;
      const lastUnreported = scope.earlierUsage !== undefined && scope.submissions > 1 && latest === undefined;
      const usage = receiptUsage(scope.earlierUsage, latest, lastUnreported);
      reported = latest !== undefined || (scope.earlierUsage !== undefined && !lastUnreported);
      const ep = p?.endpoint ?? this.endpoint;
      const disclosure = this.disclosureOf(ep);
      return {
        at: new Date().toISOString(),
        requestId,
        role: purpose ?? this.role,
        providerId: this.conn.providerId ?? "local",
        selectedModel: this.model,
        ...(p?.effectiveModel ? { effectiveModel: p.effectiveModel } : {}),
        endpointOrigin: originOf(ep) ?? "",
        protocol: this.conn.protocol,
        disclosure,
        origin_class: (disclosure === "cloud" ? "cloud" : "local") as "local" | "cloud",
        // Recorded when one send is not what the outcome implies: resends, or a refusal that followed a send.
        ...(scope.submissions > 1 || (afterRefusal && scope.submissions) ? { executions: scope.submissions } : {}),
        ...(p?.providerRequestId ? { providerRequestId: p.providerRequestId } : {}),
        ...(usage ? { usage } : {}),
        costConfidence: usage?.costUsd !== undefined ? ("provider-reported" as const) : ("unknown" as const),
      };
    };
    const releaseAll = () => UsageLedger.global().release(scope.reservation);
    try {
      const result = await this.scope.run(scope, run);
      releaseAll();
      this.markSucceeded(pending()?.endpoint ?? this.endpoint);
      this.lastUsageReport = pending()?.usage;
      this.completePrefixAttempt(scope.prefix, pending()?.usage);
      UsageLedger.global().record({ ...base(), outcome: "completed", usageConfidence: reported ? "provider" : "uncertain" }, this.workspace);
      return result;
    } catch (err: any) {
      releaseAll();
      // A refusal of a later attempt does not unsend the earlier ones.
      const notSent = refused(err) && scope.submissions === 0;
      const maybeBilled = !(err instanceof InferenceError) || err.execution !== "NOT_EXECUTED";
      UsageLedger.global().record({
        ...base(refused(err)),
        outcome: err instanceof InferenceError && err.kind === "aborted" ? "aborted" : "failed",
        failureKind: err instanceof InferenceError ? err.kind : "error",
        usageConfidence: reported ? "provider" : scope.billable || (!notSent && maybeBilled) ? "uncertain" : "none",
      }, notSent ? undefined : this.workspace);
      throw err;
    }
  }

  /**
   * `fetch` that resends safe read requests when a reused keep-alive connection closes under them (TUI audit D-20).
   * A healthy server's idle timeout can race a request and produce `UND_ERR_SOCKET` or ECONNRESET. Retry only GET,
   * HEAD, or OPTIONS: a POST may already have reached the provider, and replaying it can duplicate inference work while
   * consuming only one durable operation reservation. Retrying is also limited to a configured endpoint that has
   * answered before, within moments of the attempt, and not after abort or timeout. Resend failures are budgeted per
   * endpoint and method; a successful request without a resend clears that method's budget.
   */
  private async fetchResendingStale(url: string, init: RequestInit): Promise<Response> {
    const started = Date.now();
    const method = (init.method ?? "GET").toUpperCase();
    const replaySafe = method === "GET" || method === "HEAD" || method === "OPTIONS";
    const endpoint = this.endpoints.find((ep) => url === ep || url.startsWith(`${ep}/`));
    const key = replaySafe && endpoint && `${endpoint} ${method}`;
    for (let resends = 0; ; resends++) {
      try {
        const response = await this.transportFetch(url, init);
        // Only an answer that is not a server error hands the budget back: a 5xx means the server was reached and unhealthy.
        if (key && resends === 0 && response.status < 500) this.staleResends.delete(key);
        return response;
      } catch (err: any) {
        if (!replaySafe) throw err;
        const closed = err?.name !== "TimeoutError" && err?.name !== "AbortError" && transportCauseChain(err).some((c) => c.code !== undefined && CONNECTION_CLOSED_CODES.has(c.code));
        if (!closed || init.signal?.aborted || Date.now() - started > STALE_CONNECTION_WINDOW_MS || !endpoint || !key || !this.hasEverSucceeded(endpoint)) throw err;
        if (!this.mayResend(key, resends > 0) || resends >= STALE_RESEND_BUDGET) throw err;
      }
    }
  }

  /** Whether `key` may be resent now; `failedResend` records that the previous resend failed too. */
  private mayResend(key: string, failedResend: boolean): boolean {
    const now = this.resendClock();
    let budget = this.staleResends.get(key);
    if (!budget || now - budget.since > STALE_RESEND_WINDOW_MS) budget = { used: 0, since: now };
    if (failedResend) budget.used++;
    this.staleResends.set(key, budget);
    return budget.used < STALE_RESEND_BUDGET;
  }

  /** True once `ep` has completed a request or healthy probe in this session (REQ-TUI-105). */
  public hasEverSucceeded(ep: string = this.endpoint): boolean {
    return this.everSucceededEndpoints.has(ep);
  }

  public markSucceeded(ep: string = this.endpoint): void {
    this.everSucceededEndpoints.add(ep);
  }

  /** Hint the gateway's route table (sent as X-Task-Class); undefined sends none. */
  public setTaskClass(taskClass?: string): void {
    this.taskClass = taskClass;
  }

  /**
   * Tool-call arguments must be a JSON string on the wire: servers such as llama.cpp parse the history
   * and reject the whole request (HTTP 500) when any earlier assistant tool call has malformed arguments.
   * Malformed arguments are wrapped so the history stays valid and the original text is preserved.
   */
  private sanitizeHistory(messages: ChatMessage[]): ChatMessage[] {
    let changed = false;
    const out = messages.map((m) => {
      if (m.role !== "assistant" || !m.tool_calls?.length) return m;
      const calls = m.tool_calls.map((tc) => {
        const a = tc.function?.arguments;
        if (typeof a !== "string") return tc;
        try {
          JSON.parse(a || "{}");
          return tc;
        } catch {
          changed = true;
          return { ...tc, function: { ...tc.function, arguments: JSON.stringify({ raw: a }) } };
        }
      });
      return { ...m, tool_calls: calls };
    });
    return changed ? out : messages;
  }

  /** Headers for a request sent to `ep` (the endpoint actually used, which differs from the active one during failover). */
  private routingHeaders(ep: string = this.endpoint): Record<string, string> {
    if (!this.conn.sendTaskClass) return {};
    const kind = LocalLlmClient.serverKindCache.get(this.kindKey(ep));
    const operatorOverride = operatorSetting("NEXUS_TASK_CLASS") || operatorSetting("LOCAL_LLM_TASK_CLASS");
    if (!operatorOverride && kind !== "gateway") {
      return {};
    }
    return this.taskClass && /^[A-Za-z0-9_.-]{1,64}$/.test(this.taskClass) ? { "X-Task-Class": this.taskClass } : {};
  }

  /** Switch the model in place so session, task, boundary and routing state survive the change. */
  public setModel(model: string): void {
    this.model = model;
    // Some providers serve a model over a different protocol (Copilot gpt-5 via Responses).
    this.conn = connectionFor(this.conn.providerId, model);
    // Learned rejections belong to the previous model.
    this.unsupportedParams = this.initialUnsupportedParams();
    this.useManifestLimits();
  }

  /** Endpoints that rejected the tool-call grammar, and until when they are sent requests without it. */
  private readonly grammarRejectedUntil = new Map<string, number>();
  /** Per request id: the endpoint a request carrying the grammar was sent to (bounded). */
  private readonly grammarSentTo = new Map<string, string>();
  private grammarRejected(endpoint: string): boolean {
    return (this.grammarRejectedUntil.get(endpoint) ?? 0) > Date.now();
  }

  /**
   * Adds the text-mode tool-call grammar for the endpoint this body is sent to (see constrainTextModeToolCall). Built
   * from `tools` as sanitized by the egress boundary, never the raw set.
   */
  private applyToolGrammar(currentEp: string, requestId: string, payload: Record<string, unknown>, sanitizedTools: ToolDefinition[]): void {
    const applied = !this.grammarRejected(currentEp) && !this.conn.providerId && constrainTextModeToolCall(
      LocalLlmClient.serverKindCache.get(this.kindKey(currentEp)) ?? "unknown",
      payload,
      sanitizedTools,
      toolGrammarEnabled(operatorSetting("NEXUS_TOOL_GRAMMAR")),
    );
    if (!applied) return;
    if (this.grammarSentTo.size >= 64) this.grammarSentTo.delete(this.grammarSentTo.keys().next().value as string);
    this.grammarSentTo.set(requestId, currentEp);
  }

  /** Removes parameters this connection was found not to accept. */
  private omitUnsupported(body: Record<string, unknown>): void {
    for (const p of this.unsupportedParams) delete body[p];
    // tool_choice only means something beside tools.
    if (this.unsupportedParams.has("tools")) delete body.tool_choice;
  }

  /**
   * When a provider or local server answers 400 naming an optional parameter as unsupported, the request was not
   * executed: drop that parameter for this connection and resend once. Bounded by the small set of droppable parameters.
   */
  private async withParameterRetry<T>(run: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await run();
      } catch (err) {
        if (!(err instanceof InferenceError) || err.httpStatus !== 400) throw err;
        // A server that refused our grammar (the error says so) is sent requests without it for a while. Attribution is
        // per request (by request id), so concurrent requests cannot blame each other's endpoint; any other 400 is not
        // evidence about the grammar.
        const grammarEndpoint = err.requestId ? this.grammarSentTo.get(err.requestId) : undefined;
        if (grammarEndpoint && isGrammarRejection(err.message)) {
          if (!this.grammarRejected(grammarEndpoint)) {
            this.emitDiagnostic("error", pc.dim(`[nexus] ${this.conn.label} rejected the tool-call grammar; resending without it.`));
          }
          this.grammarRejectedUntil.set(grammarEndpoint, Date.now() + GRAMMAR_REJECTION_TTL_MS);
          this.grammarSentTo.delete(err.requestId!);
          continue;
        }
        const param = unsupportedParameter(err.message);
        if (currentInferenceOutputTokenLimitRequired() && isOutputTokenLimitParameter(param)) {
          throw new OperationInferenceAdmissionError(
            "output_limit_unsupported",
            `Provider '${this.conn.label}' rejected its required output-token limit parameter '${param}'; Nexus did not retry without the cap.`,
          );
        }
        const droppable = this.conn.providerId ? DROPPABLE_PARAMS : LOCAL_DROPPABLE_PARAMS;
        if (!param || !droppable.has(param) || this.unsupportedParams.has(param)) throw err;
        this.unsupportedParams.add(param);
        this.emitDiagnostic("error", pc.dim(`[nexus] ${this.conn.label} rejected '${param}' for ${this.model}; resending without it.`));
      }
    }
  }

  /**
   * Resolves a sign-in provider's token for this request: Nexus's own sign-in is refreshed when it is about to expire
   * (one attempt) and saved; a token owned by another client is re-read from that client and never refreshed
   * (refresh tokens rotate; refreshing would sign that client out). A Copilot GitHub token from another client is
   * exchanged for a Copilot API token in memory, which rotates nothing.
   */
  private async prepareCredential(url: string, requestId?: string, force = false): Promise<void> {
    if (this.conn.auth === "gcp-adc" && this.conn.providerId) {
      // Google ADC: a cached bearer token, refreshed shortly before it expires; the token is held like an explicit key.
      try {
        this.explicitKey = await gcpTokenSource().token();
      } catch (err: any) {
        throw new InferenceError("configuration_error", "client", `Cannot authenticate to ${this.conn.label}: ${err instanceof GcpAuthError ? err.message : "Google credential lookup failed"}`, { requestId, failoverEligible: false, condition: "AUTH_FAILURE" });
      }
      this.explicitOrigin = originOf(url);
      this.rotated.delete(this.explicitOrigin ?? "");
      return;
    }
    if (this.conn.auth !== "oauth" || !this.conn.providerId) return;
    const id = this.conn.providerId;
    const label = providerDefinition(id)?.label ?? id;
    const found = resolveCredential(id);
    const fail = (message: string) =>
      new InferenceError("configuration_error", "client", message, { requestId, failoverEligible: false, condition: "AUTH_FAILURE" });
    if (!found || found.credential.type !== "oauth") {
      this.explicitKey = undefined;
      return; // preflight reports the missing sign-in
    }
    let cred: OAuthCredential = found.credential;
    const fresh = (c?: OAuthCredential) => Boolean(c?.access) && (c!.expiresAt === undefined || c!.expiresAt - Date.now() > 60_000);
    if (!fresh(cred) || force) {
      try {
        if (found.refreshable) {
          cred = await refreshStoredSignIn(id, cred, cred.access);
        } else if (id === "copilot" && cred.refresh) {
          if (force || !fresh(this.exchangedToken) || this.exchangedToken?.refresh !== cred.refresh) {
            this.exchangedToken = (await copilotToken(cred.refresh)) as OAuthCredential;
          }
          cred = this.exchangedToken!;
        } else if (!fresh(cred)) {
          throw new Error(`the ${label} sign-in read from ${found.source} has expired. Use ${found.source} once to refresh it, or sign in from Nexus (/model, then ctrl+p).`);
        }
      } catch (err: any) {
        throw fail(`Cannot use ${label}: ${redactSecrets(err?.message ?? String(err))}`);
      }
    }
    this.explicitKey = cred.access;
    this.explicitOrigin = originOf(url);
    this.rotated.delete(this.explicitOrigin ?? "");
    this.oauthAccountId = cred.accountId;
  }

  /** One forced refresh-and-retry when a signed-in provider answers 401 (its token was revoked or rotated). */
  private async retryProviderRequestAfter401<T>(url: string, requestId: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (this.conn.auth !== "oauth" || !(err instanceof InferenceError) || err.httpStatus !== 401) throw err;
      await this.prepareCredential(url, requestId, true);
      return run();
    }
  }

  /** Headers a provider requires that depend on the request (sign-in account, Copilot editor identity). */
  private providerHeaders(messages: ChatMessage[]): Record<string, string> {
    if (this.conn.providerId === "chatgpt") return this.oauthAccountId ? { "chatgpt-account-id": this.oauthAccountId } : {};
    if (this.conn.providerId === "copilot") {
      return { ...COPILOT_HEADERS, "X-Initiator": messages.some((m) => m.role === "assistant") ? "agent" : "user" };
    }
    return {};
  }

  /** Told when the provider's stream goes quiet for the stall interval and when it speaks again (the operator's status). */
  public onStreamStall?: (event: StreamStallEvent) => void;
  /** Test seam: the clock the stall notice runs on. */
  public stallScheduler?: StallScheduler;
  /** Failed resends per endpoint and request kind in the current window (see `fetchResendingStale`). */
  private readonly staleResends = new Map<string, { used: number; since: number }>();
  /** The clock of the resend budget; a test replaces it. */
  public resendClock: () => number = Date.now;

  private createWatchdog(operatorSignal?: AbortSignal, _currentEp?: string, streaming = false): StreamWatchdog {
    const parseNum = (k: string) => {
      const raw = process.env[k];
      if (raw === undefined || raw === "") return undefined;
      const v = Number(raw);
      return Number.isFinite(v) && v >= 0 ? v : undefined;
    };
    const { firstTokenTimeoutMs: firstByteMs, streamIdleTimeoutMs: idleMs } = this.getEffectiveTimeouts();
    // A zero or invalid setting cannot disable the whole-request deadline. Keep the first-byte and idle
    // watchdogs independent; clamp operator overrides below Node's maximum timer and the documented hard ceiling.
    const totalMs = inferenceTotalTimeoutMs();
    const notify = this.onStreamStall;
    const stallMs = parseNum("LOCAL_LLM_STALL_NOTICE_MS") ?? DEFAULT_STALL_NOTICE_MS;
    return new StreamWatchdog(
      firstByteMs,
      idleMs,
      totalMs,
      operatorSignal,
      streaming && notify ? { ms: Math.min(stallMs, MAX_TIMER_MS), notify, ...(this.stallScheduler ? { scheduler: this.stallScheduler } : {}) } : undefined,
    );
  }

  public setTaskId(taskId?: string): void {
    this.taskId = taskId;
  }

  public getTaskId(): string | undefined {
    return this.taskId;
  }

  public setSessionId(sessionId?: string): void {
    this.sessionId = sessionId;
  }

  public getSessionId(): string | undefined {
    return this.sessionId;
  }

  public getBoundary(): InformationFlowBoundary {
    return this.boundary;
  }

  public setBoundary(boundary: InformationFlowBoundary): void {
    this.boundary = boundary;
  }

  public get endpoint(): string {
    return this.endpoints[this.activeEndpointIndex] || this.endpoints[0];
  }

  public getActiveEndpoint(): string {
    return this.endpoint;
  }

  public getEndpoints(): string[] {
    return [...this.endpoints];
  }

  public addFallbackEndpoint(endpoint: string): void {
    // A provider connection is pinned to its own endpoint: task content never fails over elsewhere (PRV-13).
    if (this.conn.providerId) return;
    let ep = endpoint.trim().replace(/\/+$/, "");
    if (!ep.endsWith("/v1")) {
      ep = `${ep}/v1`;
    }
    if (!this.endpoints.includes(ep)) {
      this.endpoints.push(ep);
    }
  }

  /** Sets the key for the active endpoint's origin. */
  public setApiKey(key: string): void {
    this.explicitKey = key;
    this.explicitOrigin = originOf(this.endpoints[this.activeEndpointIndex]);
    if (this.explicitOrigin) this.rotated.delete(this.explicitOrigin);
  }

  /** The credential sent to `url`: its own explicit key, else its gateway's stored credential, else none. */
  private credentialFor(url: string): string | undefined {
    const origin = originOf(url);
    if (!origin) return undefined;
    if (this.explicitKey && this.explicitOrigin === origin && !this.rotated.has(origin)) return this.explicitKey;
    // A provider connection uses only its own key: never the appliance's stored token or any other credential.
    if (this.conn.providerId) return undefined;
    if (!this.storedKeys.has(origin)) this.storedKeys.set(origin, storedCredentialFor(url));
    return this.storedKeys.get(origin) ?? undefined;
  }

  private authorization(url: string): Record<string, string> {
    if (!this.conn.providerId) return { Authorization: `Bearer ${this.credentialFor(url) ?? "not-needed"}` };
    const key = this.credentialFor(url);
    const auth: Record<string, string> = !key ? {} : this.conn.auth === "x-api-key" ? { "x-api-key": key } : this.conn.auth === "header" && this.conn.authHeader ? { [this.conn.authHeader]: key } : { Authorization: `Bearer ${key}` };
    if (this.conn.providerId === "copilot") Object.assign(auth, COPILOT_HEADERS);
    return { ...this.conn.staticHeaders, ...auth };
  }

  /** Requests stay on the explicitly configured destination; fetch must never forward credentials across redirects. */
  private fetchPolicy(): { redirect?: "error" } {
    return { redirect: "error" };
  }

  /** After a 401 from `url`: re-read that gateway's stored credential (rotation). Never borrows another provider's. */
  public reloadAuthToken(url: string = this.endpoints[this.activeEndpointIndex]): boolean {
    if (!this.allowCredentialReload) return false;
    const origin = originOf(url);
    if (!origin || this.conn.providerId) return false;
    const fresh = storedCredentialFor(url);
    if (!fresh || fresh === this.credentialFor(url)) return false;
    this.storedKeys.set(origin, fresh);
    this.rotated.add(origin);
    return true;
  }

  private async executeWithFailover<T>(
    operationName: string,
    operation: (endpoint: string) => Promise<T>
  ): Promise<T> {
    const total = this.endpoints.length;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < total; attempt++) {
      const idx = (this.activeEndpointIndex + attempt) % total;
      const currentEp = this.endpoints[idx];
      // An endpoint not authorized for cloud disclosure is never tried; a fallback never widens disclosure.
      const denial = this.disclosureDenial(currentEp);
      if (denial) {
        lastError = lastError ?? denial;
        continue;
      }

      try {
        const result = await operation(currentEp);
        if (idx !== this.activeEndpointIndex) {
          this.emitDiagnostic("warn",
            pc.yellow(`\n⚡ Failover: Active inference endpoint switched to ${persistableEndpoint(currentEp)}`)
          );
          this.activeEndpointIndex = idx;
        }
        return result;
      } catch (err: any) {
        lastError = err;
        if (err instanceof SubmissionAdmissionDenied) throw err;
        if (err instanceof InferenceAdmissionPersistenceError) throw err;
        if (err instanceof InferenceError && !err.failoverEligible) throw err;
        if (total > 1 && attempt < total - 1) {
          const nextIdx = (idx + 1) % total;
          this.emitDiagnostic("warn",
            pc.dim(
              `⚠️ [Failover] ${operationName} failed on ${persistableEndpoint(currentEp)} (${err.message}). Trying backup endpoint ${persistableEndpoint(this.endpoints[nextIdx])}...`
            )
          );
        }
      }
    }

    throw (
      lastError ||
      new Error(
        `All inference endpoints failed for ${operationName} (attempted: ${this.endpoints.map((e) => persistableEndpoint(e)).join(", ")})`
      )
    );
  }

  /** An operation URL on an endpoint, carrying the provider's fixed query parameters (such as Azure's `api-version`). */
  private endpointUrl(endpoint: string, pathAndQuery: string): string {
    const entries = Object.entries(this.conn.query);
    if (!entries.length) return `${endpoint}${pathAndQuery}`;
    const url = new URL(`${endpoint}${pathAndQuery}`);
    for (const [k, v] of entries) if (!url.searchParams.has(k)) url.searchParams.set(k, v);
    return url.toString();
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    return this.executeWithFailover("listModels", async (currentEp) => {
      await this.prepareCredential(currentEp);
      const query = this.conn.protocol === "anthropic-messages" ? "?limit=1000" : this.conn.protocol === "gemini-generate-content" ? "?pageSize=1000" : this.conn.providerId === "chatgpt" ? "?client_version=1.0.0" : "";
      const url = this.endpointUrl(currentEp, `/models${query}`);
      const reqSignal = metadataSignal(signal);
      const res = await this.transportFetch(url, {
        headers: this.authorization(url),
        signal: reqSignal,
        ...this.fetchPolicy(),
      });

      if (res.status === 401 && this.reloadAuthToken(url)) {
        const retrySignal = metadataSignal(signal);
        const retryRes = await this.transportFetch(url, {
          headers: this.authorization(url),
          signal: retrySignal,
          ...this.fetchPolicy(),
        });
        if (retryRes.ok) return modelIds(await readResponseBodyWithSignal(retryRes, "json", retrySignal));
      }

      if (!res.ok) {
        const text = await readResponseBodyWithSignal(res, "text", reqSignal).catch(() => "");
        throw new Error(`Server returned HTTP ${res.status}: ${boundedProviderText(text || res.statusText)}`);
      }

      return modelIds(await readResponseBodyWithSignal(res, "json", reqSignal));
    });
  }

  /** Raw `/models` entries. Providers that publish capability metadata let the scheduler qualify resources. */
  async listModelCatalog(signal?: AbortSignal): Promise<Array<Record<string, any>>> {
    return this.executeWithFailover("listModelCatalog", async (currentEp) => {
      const reqSignal = metadataSignal(signal);
      const res = await this.transportFetch(this.endpointUrl(currentEp, "/models"), { headers: this.authorization(currentEp), signal: reqSignal, ...this.fetchPolicy() });
      if (!res.ok) {
        const text = await readResponseBodyWithSignal(res, "text", reqSignal).catch(() => "");
        throw new Error(`Server returned HTTP ${res.status}: ${boundedProviderText(text || res.statusText)}`);
      }
      const data = (await readResponseBodyWithSignal(res, "json", reqSignal)) as { data?: Awaited<ReturnType<LocalLlmClient["listModelCatalog"]>> };
      return Array.isArray(data.data) ? data.data : [];
    });
  }

  /** Sets the output allowance (max_tokens on local endpoints) from the connection's capabilities. */
  public setOutputAllowance(tokens: number): void {
    if (Number.isFinite(tokens) && tokens > 0) this.maxOutputTokens = Math.floor(tokens);
  }

  /** Input-character estimate used with the requested output allowance for durable operation token admission. */
  private estimatedInferenceInputTokens(payloadChars: number): number {
    return Math.ceil(payloadChars / 4);
  }

  /** Persist prompt estimate and return the maximum output allowance that fits the durable operation's remaining cap. */
  private admitInferenceOutputTokens(payloadChars: number): { required: boolean; maxOutputTokens: number; lease: ReturnType<typeof beginCurrentInferenceSubmission>["lease"] } {
    const required = currentInferenceOutputTokenLimitRequired();
    const admitted = beginCurrentInferenceSubmission(this.estimatedInferenceInputTokens(payloadChars), this.maxOutputTokens);
    if (required && (!Number.isSafeInteger(admitted.outputTokenLimit) || admitted.outputTokenLimit! < 1)) {
      if (!admitted.lease.settled) settleCurrentInferenceSubmission(admitted.lease, "not_dispatched");
      throw new OperationInferenceAdmissionError("output_limit_unsupported", "A configured durable token budget did not produce a provider output-token limit; no provider request was sent.");
    }
    return { required, maxOutputTokens: admitted.outputTokenLimit ?? this.maxOutputTokens, lease: admitted.lease };
  }

  private requireSerializedOutputTokenLimit(body: Record<string, unknown>, requestId: string, required: boolean, maxOutputTokens: number): void {
    if (!required) return;
    const serialized = serializedOutputTokenLimit(this.conn.protocol, body);
    if (serialized === undefined || serialized > maxOutputTokens) {
      throw new OperationInferenceAdmissionError(
        "output_limit_unsupported",
        `Provider '${this.conn.label}' cannot serialize the admitted output-token limit for ${this.conn.protocol}; no request was sent (request ${requestId}).`,
      );
    }
  }

  public getOutputAllowance(): number {
    return this.maxOutputTokens;
  }

  /** The gateway's report on the most recent admitted inference request (headers), when it sent one. */
  public getLastAdmission(): AdmissionReport | undefined {
    return this.lastAdmission;
  }

  /**
   * This connection's `/models` entry for the selected model, read from the active endpoint only (never a fallback or
   * another provider: capability discovery is scoped to the connection in use). Not content-bearing.
   * `unsupported`: the provider has no catalog or does not list the model; `unavailable`: it could not be read now.
   */
  async discoverAdvertisement(signal?: AbortSignal): Promise<{ state: "supported" | "unsupported" | "unavailable"; advertised?: Advertisement; detail?: string }> {
    const ep = this.endpoint;
    const previousKind = LocalLlmClient.serverKindCache.get(this.kindKey(ep));
    // A catalog that cannot speak for itself (404, model unlisted) keeps a verified server identity, except a gateway:
    // the gateway-only task-class header must follow positive evidence, not a replaced server's silence (REQ-PRV-109).
    const retainedKind = previousKind === "gateway" ? undefined : previousKind;
    this.everDiscovered = true;
    let retained = false;
    const remember = (kind: ServerKind): void => {
      if (retained && kind === previousKind) return; // retained without new evidence: do not extend the TTL
      LocalLlmClient.serverKindCache.set(this.kindKey(ep), kind);
    };
    if (this.conn.protocol !== "openai-chat") {
      if (this.manifestAdvertisement) {
        return { state: "supported", advertised: this.manifestAdvertisement };
      }
      return { state: "unsupported", detail: `${this.conn.protocol} connection` };
    }
    const url = this.endpointUrl(ep, "/models");
    try {
      await this.prepareCredential(ep);
      const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
      const res = await this.transportFetch(url, {
        // Marked so providers (and their logs) can tell a capability read from an availability probe.
        headers: { ...this.authorization(url), "X-Nexus-Purpose": "capabilities" },
        signal: reqSignal,
        ...this.fetchPolicy(),
      });
      if (res.status === 404) {
        if (this.manifestAdvertisement) {
          remember("gateway");
          return { state: "supported", advertised: this.manifestAdvertisement };
        }
        // A catalog-less response does not contradict an identity verified earlier on this same endpoint.
        // A retained identity keeps its original expiry: silence is not re-verification.
        if (!retainedKind) LocalLlmClient.serverKindCache.set(this.kindKey(ep), "unknown"); // negative result, kept for the TTL
        return { state: "unsupported", detail: "no /models catalog" };
      }
      if (!res.ok) {
        if (this.manifestAdvertisement) {
          remember("gateway");
          return { state: "supported", advertised: this.manifestAdvertisement };
        }
        return { state: "unavailable", detail: `HTTP ${res.status}` };
      }
      const data = (await readResponseBodyWithSignal(res, "json", reqSignal)) as { data?: Array<Record<string, any>> };
      const entry = Array.isArray(data?.data) ? data.data.find((e) => e?.id === this.model) : undefined;
      // A catalog that cannot identify this model provides no contradictory identity evidence.
      if (!entry) {
        if (this.manifestAdvertisement) {
          remember("gateway");
          return { state: "supported", advertised: this.manifestAdvertisement };
        }
        // A retained identity keeps its original expiry: silence is not re-verification.
        if (!retainedKind) LocalLlmClient.serverKindCache.set(this.kindKey(ep), "unknown"); // negative result, kept for the TTL
        return { state: "unsupported", detail: `model ${this.model} not listed` };
      }
      let advertised = parseAdvertisement(entry);
      let entryKind = advertised?.serverKind ?? serverKindOf(entry);
      const vllmCatalogMarker = typeof entry.owned_by === "string" && entry.owned_by.toLowerCase() === "vllm";
      if (!this.conn.providerId) {
        if (entryKind === "llamacpp" && (process.env.NEXUS_SERVER_PROBE === "0" || !(await this.discoverServerContext(entry, signal))) ) {
          entryKind = "unknown";
        } else if (entryKind === "ollama" && (process.env.NEXUS_SERVER_PROBE === "0" || !(await this.discoverOllamaIdentity(signal))) ) {
          // A failed identity probe on an endpoint already verified as Ollama is not contradictory evidence.
          retained = previousKind === "ollama" && process.env.NEXUS_SERVER_PROBE !== "0";
          entryKind = retained ? "ollama" : "unknown";
        } else if (vllmCatalogMarker && entryKind === "unknown" && process.env.NEXUS_SERVER_PROBE !== "0") {
          const version = await this.discoverVllmVersion(signal);
          if (version) {
            entryKind = "vllm";
            if (advertised) advertised = { ...advertised, via: "vllm" };
          } else if (previousKind === "vllm") {
            // Keep strict mode and the /tokenize fallback through a transient version-route outage.
            entryKind = "vllm";
            retained = true;
            if (advertised) advertised = { ...advertised, via: "vllm" };
          }
        }
      }
      // A readable generic entry clears a stale identity; only unavailable discovery, an absent model, or the
      // specifically verified vLLM identity above may retain the previous kind.
      if (!advertised || (advertised.contextLength === undefined && advertised.maxCompletionTokens === undefined)) {
        // An OpenAI-style catalog without limits (llama.cpp, LM Studio, Ollama): ask the server itself what it loaded.
        // Only for a plain endpoint: cloud provider connections have no such endpoints.
        const local = this.conn.providerId || entryKind === "unknown" ? undefined : await this.discoverServerContext(entry, signal);
        if (local) {
          remember(local.serverKind ?? entryKind);
          return { state: "supported", advertised: local };
        }
        remember(entryKind);
        if (this.manifestAdvertisement) {
          remember("gateway");
          return { state: "supported", advertised: this.manifestAdvertisement };
        }
        return { state: "unsupported", advertised, detail: "catalog lists no limits" };
      }
      const manifest = this.manifestAdvertisement;
      if (!manifest) {
        remember(entryKind);
        return { state: "supported", advertised };
      }
      // The catalog may know less than the gateway's own description; what it leaves out still holds.
      remember(entryKind === "unknown" ? "gateway" : entryKind);
      const contextLength = advertised.contextLength === undefined ? manifest.contextLength : advertised.contextLength;
      const maxCompletionTokens = advertised.maxCompletionTokens ?? manifest.maxCompletionTokens;
      return {
        state: "supported",
        advertised: {
          ...advertised,
          ...(contextLength !== undefined ? { contextLength } : {}),
          ...(maxCompletionTokens !== undefined ? { maxCompletionTokens } : {}),
          tokenize: advertised.tokenize || manifest.tokenize,
        },
      };
    } catch (err: any) {
      if (signal?.aborted) throw abortedError(randomUUID());
      return { state: "unavailable", detail: redactSecrets(String(err?.message ?? err)).slice(0, 160) };
    }
  }

  private static serverContextCache = new Map<string, Advertisement>();
  private static serverKindCache = new ServerKindCache();

  private everDiscovered = false;
  private reverifying: Promise<void> | undefined;
  private lastReverifyAt = 0;

  /**
   * An identity this client discovered earlier (or one under a credential that changed since) has no live entry: re-read
   * the catalog (at most once a minute) so a long-running agent keeps the gateway routing hint and the /tokenize
   * fallback instead of losing them at the TTL or after a credential rotation. The request waits at most
   * REVERIFY_WAIT_MS for it; a slower probe finishes in the background and the request proceeds with the unknown kind
   * (no gateway hint, no strict adaptation: fail closed). Only the active endpoint is re-verified; a failover endpoint
   * keeps whatever identity it was discovered with, or none.
   */
  private async reverifyExpiredKind(signal?: AbortSignal): Promise<void> {
    if (this.conn.providerId || this.conn.protocol !== "openai-chat" || !this.everDiscovered) return;
    if (LocalLlmClient.serverKindCache.get(this.kindKey()) !== undefined) return;
    const now = Date.now();
    if (!this.reverifying && now - this.lastReverifyAt >= 60_000) {
      this.lastReverifyAt = now;
      this.reverifying = this.discoverAdvertisement(signal).then(() => undefined, () => undefined).finally(() => { this.reverifying = undefined; });
    }
    if (!this.reverifying) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.reverifying, new Promise<void>((resolve) => { timer = setTimeout(resolve, REVERIFY_WAIT_MS); })]);
    clearTimeout(timer);
  }

  /** Identity key: provider, endpoint and an opaque per-process account marker, so no switch inherits another server's kind. */
  private kindKey(ep: string = this.endpoint): string {
    const credential = this.credentialFor(ep);
    const account = credential ? String(accountMarker(credential)) : "-";
    return `${this.conn.providerId ?? ""}\u0000${ep}\u0000${account}`;
  }
  private static serverShowCache = new Map<string, unknown>();

  /** Provider identity detected for the active endpoint after capability discovery; unknown until a positive handshake. */
  getDetectedServerKind(): ServerKind {
    return LocalLlmClient.serverKindCache.get(this.kindKey()) ?? "unknown";
  }

  private async discoverVllmVersion(signal?: AbortSignal): Promise<string | undefined> {
    const root = this.endpoint.replace(/\/v1\/?$/, "");
    const url = `${root}/version`;
    try {
      await this.prepareCredential(this.endpoint);
      const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(2_000)]) : AbortSignal.timeout(2_000);
      const res = await this.transportFetch(url, {
        headers: { ...this.authorization(url), "X-Nexus-Purpose": "capabilities" },
        signal: reqSignal,
        ...this.fetchPolicy(),
      });
      if (!res.ok) return undefined;
      return parseVllmVersion(await readResponseBodyWithSignal(res, "json", reqSignal));
    } catch (err: any) {
      if (signal?.aborted) throw abortedError(randomUUID());
      return undefined;
    }
  }

  private async discoverOllamaIdentity(signal?: AbortSignal): Promise<boolean> {
    const root = this.endpoint.replace(/\/v1\/?$/, "");
    const versionUrl = `${root}/api/version`;
    const showUrl = `${root}/api/show`;
    const cacheKey = `${this.endpoint}::${this.model}`;
    try {
      await this.prepareCredential(this.endpoint);
      const versionSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(2_000)]) : AbortSignal.timeout(2_000);
      const versionResponse = await this.transportFetch(versionUrl, {
        headers: { ...this.authorization(versionUrl), "X-Nexus-Purpose": "capabilities" },
        signal: versionSignal,
        ...this.fetchPolicy(),
      });
      if (!versionResponse.ok || !parseOllamaVersion(await readResponseBodyWithSignal(versionResponse, "json", versionSignal))) return false;
      const showSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(2_000)]) : AbortSignal.timeout(2_000);
      const showResponse = await this.transportFetch(showUrl, {
        method: "POST",
        headers: { ...this.authorization(showUrl), "content-type": "application/json", "X-Nexus-Purpose": "capabilities" },
        body: JSON.stringify({ model: this.model }),
        signal: showSignal,
        ...this.fetchPolicy(),
      });
      if (!showResponse.ok) return false;
      const show = await readResponseBodyWithSignal(showResponse, "json", showSignal);
      if (!show || typeof show !== "object" || Array.isArray(show)) return false;
      const showRecord = show as Record<string, unknown>;
      if (typeof showRecord.model === "string" && showRecord.model !== this.model) return false;
      LocalLlmClient.serverShowCache.set(cacheKey, show);
      return true;
    } catch (err: any) {
      if (signal?.aborted) throw abortedError(randomUUID());
      return false;
    }
  }

  /**
   * The loaded context of a local server that lists no limits in its catalog, from that server's own endpoint (llama.cpp
   * `/props`, LM Studio `/api/v0/models`, Ollama `/api/show`) on the endpoint's origin with the same credential and a 2 s
   * limit. The server is recognised from its catalog entry first, so an unrecognised server is never probed. Not
   * content-bearing. Undefined when the server is not recognised or does not answer with a context size.
   */
  private async discoverServerContext(entry: Record<string, any>, signal?: AbortSignal): Promise<Advertisement | undefined> {
    const kind = serverKindOf(entry);
    if (kind !== "llamacpp" && kind !== "lmstudio" && kind !== "ollama") return undefined;
    const cacheKey = `${this.endpoint}::${this.model}`;
    const cached = LocalLlmClient.serverContextCache.get(cacheKey);
    if (cached) return cached;
    if (kind === "ollama" && LocalLlmClient.serverShowCache.has(cacheKey)) {
      const found = parseServerContext(kind, LocalLlmClient.serverShowCache.get(cacheKey), this.model);
      if (found) LocalLlmClient.serverContextCache.set(cacheKey, found);
      return found;
    }
    const root = this.endpoint.replace(/\/v1\/?$/, "");
    const probes: Array<{ kind: "llamacpp" | "lmstudio" | "ollama"; url: string; init?: RequestInit }> = [
      { kind: "llamacpp" as const, url: `${root}/props` },
      { kind: "lmstudio" as const, url: `${root}/api/v0/models` },
      { kind: "ollama" as const, url: `${root}/api/show`, init: { method: "POST", body: JSON.stringify({ model: this.model }), headers: { "content-type": "application/json" } } },
    ].filter((p) => p.kind === kind);
    for (const probe of probes) {
      try {
        const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(2_000)]) : AbortSignal.timeout(2_000);
        const res = await this.transportFetch(probe.url, {
          ...probe.init,
          headers: { ...(probe.init?.headers as Record<string, string> | undefined), ...this.authorization(probe.url), "X-Nexus-Purpose": "capabilities" },
          signal: reqSignal,
          ...this.fetchPolicy(),
        });
        if (!res.ok) continue;
        const found = parseServerContext(probe.kind, await readResponseBodyWithSignal(res, "json", reqSignal), this.model);
        if (found) {
          LocalLlmClient.serverContextCache.set(cacheKey, found);
          return found;
        }
      } catch {
        if (signal?.aborted) throw abortedError(randomUUID());
      }
    }
    return undefined;
  }

  /**
   * Counts the prompt tokens of the request inference would send now, through the connection's `/v1/tokenize`
   * (advertised by the homelab-ai gateway contract). The body is `outboundChatBody` — the actual outbound messages,
   * tools, tool_choice and settings, after the same egress quarantine and sanitization — sent to the active endpoint
   * only, with the same credential scoping, disclosure checks and cancellation as inference. No failover: a counting
   * failure belongs to this connection and capability, and never moves task content elsewhere.
   * Throws TokenCountError: `unsupported` (no such endpoint or model), `unavailable` (temporary), `malformed`,
   * `denied` (credential or disclosure), `aborted`.
   */
  async countRequestTokens(messages: ChatMessage[], tools: ToolDefinition[], requestId: string, signal?: AbortSignal): Promise<RequestCount> {
    // Of the named providers, only a gateway whose own description says so has this endpoint.
    const describedGateway = this.conn.providerId !== undefined && this.manifestAdvertisement?.tokenize === true;
    if ((this.conn.providerId && !describedGateway) || this.conn.protocol !== "openai-chat") throw new TokenCountError("unsupported", "provider connections have no request-counting endpoint");
    const ep = this.endpoint;
    const denial = this.disclosureDenial(ep, requestId);
    if (denial) throw new TokenCountError("denied", denial.message);
    if (signal?.aborted) throw new TokenCountError("aborted", "cancelled");
    await this.reverifyExpiredKind(signal);
    const kind = describedGateway ? "gateway" : LocalLlmClient.serverKindCache.get(this.kindKey(ep));
    // An identity this client had, now unresolved: counting would try the wrong routes and report "unsupported", which
    // the agent latches for good. Say "unavailable" so the next step retries once discovery has recovered.
    if (kind === undefined && this.everDiscovered) throw new TokenCountError("unavailable", "server identity is being re-verified");
    const root = ep.replace(/\/v1\/?$/, "");
    const urls = (kind === "llamacpp" || kind === "vllm") && root !== ep ? [`${ep}/tokenize`, `${root}/tokenize`] : [`${ep}/tokenize`];
    let body: any;
    try {
      await this.prepareCredential(ep, requestId);
      this.preflight(ep, requestId);
      body = this.outboundChatBody(ep, requestId, messages, tools).payload;
    } catch (err: any) {
      throw new TokenCountError("denied", boundedProviderText(String(err?.message ?? err)).slice(0, 200));
    }
    let res: Response | undefined;
    let text = "";
    const requestSignal = metadataSignal(signal);
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      const reqBody = kind === "llamacpp" && url === `${root}/tokenize`
        ? { content: JSON.stringify({ messages: body.messages, ...(body.tools ? { tools: body.tools } : {}) }), ...body }
        : body;
      try {
        res = await this.fetchResendingStale(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...this.authorization(url), "X-Request-ID": requestId, ...this.routingHeaders(ep) },
          body: JSON.stringify(reqBody),
          signal: requestSignal,
          ...this.fetchPolicy(),
        });
      } catch (err: any) {
        if (signal?.aborted) throw new TokenCountError("aborted", "cancelled");
        throw new TokenCountError("unavailable", boundedProviderText(String(err?.message ?? err)).slice(0, 160));
      }
      try {
        text = await readResponseBodyWithSignal(res, "text", requestSignal);
      } catch (err: any) {
        if (signal?.aborted) throw new TokenCountError("aborted", "cancelled");
        throw new TokenCountError("unavailable", boundedProviderText(String(err?.message ?? err)).slice(0, 160));
      }
      if ((res.status === 404 || res.status === 405) && i + 1 < urls.length && !/blocked|capacity/i.test(text)) {
        continue;
      }
      break;
    }
    if (!res) throw new TokenCountError("unsupported", "no tokenize endpoint");
    if (res.status === 401 || res.status === 403) throw new TokenCountError("denied", `HTTP ${res.status}`);
    // The gateway answers 404 both for an unknown model and when every worker of the alias is blocked.
    if (res.status === 404) throw new TokenCountError(/blocked|capacity/i.test(text) ? "unavailable" : "unsupported", `HTTP 404 ${boundedProviderText(text).slice(0, 120)}`);
    if (res.status === 405 || res.status === 501) throw new TokenCountError("unsupported", `HTTP ${res.status}`);
    if (!res.ok) throw new TokenCountError("unavailable", `HTTP ${res.status} ${boundedProviderText(text).slice(0, 120)}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new TokenCountError("malformed", "response is not JSON");
    }
    const count = parseTokenizeResponse(parsed);
    if ("malformed" in count) throw new TokenCountError("malformed", count.malformed);
    return count;
  }

  /**
   * Side-effect-free reachability check (GET /models) used while waiting out a provider failure. Any answer other
   * than 408/429/5xx shows the server is serving again; the first endpoint that answers becomes active.
   * `preferAlternate` starts with the next endpoint, so a request of unknown status is resubmitted elsewhere
   * when another endpoint is available.
   */
  async probeAvailability(signal?: AbortSignal, opts: { timeoutMs?: number; preferAlternate?: boolean } = {}): Promise<ProbeResult> {
    const total = this.endpoints.length;
    const start = opts.preferAlternate && total > 1 ? (this.activeEndpointIndex + 1) % total : this.activeEndpointIndex;
    let last: ProbeResult = { available: false, condition: "TEMPORARILY_UNAVAILABLE" };
    for (let i = 0; i < total; i++) {
      const idx = (start + i) % total;
      last = await this.probeEndpointAt(idx, signal, opts.timeoutMs);
      if (last.available) {
        this.activeEndpointIndex = idx;
        return last;
      }
      // A transport failure that is not a temporary condition ends the walk; an HTTP error moves on to the next endpoint.
      if (last.httpStatus === undefined && !TEMPORARY_CONDITIONS.has(last.condition)) return last;
    }
    return last;
  }

  /**
   * Probes every endpoint of this connection (the primary and each failover) at once and keeps each result under its own
   * endpoint (endpoints `skip` names are not sent anything and are left out): one endpoint's failure never replaces another's answer. No side effects (the active endpoint stays).
   */
  async probeEachEndpoint(signal?: AbortSignal, opts: { timeoutMs?: number; skip?: (endpoint: string) => boolean } = {}): Promise<Array<{ endpoint: string; probe: ProbeResult }>> {
    const all = [...this.endpoints].map((endpoint, idx) => ({ endpoint, idx })).filter(({ endpoint }) => !opts.skip?.(endpoint));
    return Promise.all(all.map(async ({ endpoint, idx }) => ({ endpoint, probe: await this.probeEndpointAt(idx, signal, opts.timeoutMs) })));
  }

  private async probeEndpointAt(idx: number, signal: AbortSignal | undefined, timeoutMs: number | undefined): Promise<ProbeResult> {
    const timeout = AbortSignal.timeout(timeoutMs ?? 5_000);
    const reqSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    try {
      const res = await this.fetchResendingStale(this.endpointUrl(this.endpoints[idx], "/models"), {
        headers: this.authorization(this.endpoints[idx]),
        signal: reqSignal,
        ...this.fetchPolicy(),
      });
      const body = await readResponseBodyWithSignal(res, "text", reqSignal);
      if (res.status < 500 && res.status !== 429 && res.status !== 408) {
        return { available: true, condition: "AVAILABLE", httpStatus: res.status };
      }
      const hints = providerHints(res.headers, body);
      return { ...classifyHttpFailure(res.status, hints, body), available: false, httpStatus: res.status, hints, detail: `HTTP ${res.status}` };
    } catch (err: any) {
      if (signal?.aborted) throw err;
      const chain = transportCauseChain(err);
      const { condition } = classifyTransportFailure(chain, "connect", err?.name === "TimeoutError");
      return { available: false, condition, detail: `${err?.message ?? err}${formatCause(chain)}`, ...(err?.name === "TimeoutError" ? { timedOut: true } : {}), codes: chain.flatMap((c) => (c.code ? [c.code] : [])) };
    }
  }

  async chatCompletion(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    requestId: string = randomUUID(),
    signal?: AbortSignal,
    /** Receipt role override for auxiliary calls (e.g. "compaction"). */
    purpose?: string,
  ): Promise<ChatMessage> {
    await this.reverifyExpiredKind(signal);
    const response = await this.withIdempotentTransientRetry(signal, () =>
      this.withReceipt(requestId, purpose, () =>
        this.retryProviderRequestAfter401(this.endpoint, requestId, () =>
          this.withParameterRetry(() => this.chatCompletionOnce(messages, tools, requestId, signal)),
        ),
      ),
    );
    return this.askAgainForNativeCall(response, messages, tools, signal);
  }

  /**
   * A server that answered a tool request with the call as reply text (never executed, REQ-AGT-112) is asked again, at
   * most twice, and only a native call from an answer is used:
   * 1. with the reply and a note that text is not a call, `tool_choice` unchanged: a model that was only quoting JSON
   *    just answers, one that meant a call makes it natively;
   * 2. only if it wrote the call as text again after that note, with `tool_choice: required`.
   * The retry turns exist only in these requests, never in the returned history. The original reply stands whenever a
   * retry fails (an operator abort still propagates) or yields no native call; a prose answer to the note replaces it.
   * Token usage and cost of every request are summed into the last-usage report.
   */
  private async askAgainForNativeCall(response: ChatMessage, messages: ChatMessage[], tools: ToolDefinition[], signal?: AbortSignal, onToken?: StreamTokenCallback): Promise<ChatMessage> {
    if (wireProtocol(this.conn.protocol).native || this.conn.streamOnly || this.askedAgain.has(response) || !isContentCallReply(response, tools, messages)) return response;
    this.askedAgain.add(response);
    const corrected: ChatMessage[] = [...messages, { role: "assistant", content: response.content }, { role: "user", content: CONTENT_CALL_NOTE }];
    const usages = [this.lastUsageReport];
    const ask = async (toolChoice: "auto" | "required"): Promise<ChatMessage | undefined> => {
      const requestId = randomUUID();
      try {
        const answer = await this.withReceipt(requestId, "tool-call-retry", () =>
          this.retryProviderRequestAfter401(this.endpoint, requestId, () => this.withParameterRetry(() => this.chatCompletionOnce(corrected, tools, requestId, signal, toolChoice))),
        );
        usages.push(this.lastUsageReport);
        return answer;
      } catch (err) {
        if (signal?.aborted || (err instanceof InferenceError && err.kind === "aborted")) throw err;
        this.emitDiagnostic("error", pc.dim(`[nexus] Asking ${this.conn.label} again for a native tool call failed (${err instanceof Error ? err.message : String(err)}); keeping its first reply.`));
        return undefined;
      }
    };
    const finish = (message: ChatMessage): ChatMessage => {
      this.lastUsageReport = sumUsage(usages);
      return message;
    };
    this.emitDiagnostic("error", pc.dim(`[nexus] ${this.conn.label} answered a tool request with the call as text; telling it so and asking again.`));
    const noted = await ask("auto");
    if (!noted) return finish(response);
    if (noted.tool_calls?.length) return finish({ ...noted, toolCallSource: "feedback" });
    if (!isContentCallReply(noted, tools, messages)) {
      if (typeof noted.content !== "string" || !noted.content.trim()) return finish(response);
      onToken?.(`\n\n${noted.content}`);
      return finish(noted);
    }
    // A model whose listed tool-choice modes exclude `required` would answer a forced request with an error: the
    // corrective note above was the only re-ask it can take. "unknown" (no data) keeps the forced request.
    if (this.conn.providerId && acceptsToolChoice(this.conn.providerId, this.model, "required") === false) {
      this.emitDiagnostic("error", pc.dim(`[nexus] ${this.conn.label} lists no tool_choice=required for ${this.model}; keeping its reply.`));
      return finish(response);
    }
    this.emitDiagnostic("error", pc.dim(`[nexus] ${this.conn.label} wrote the call as text again; asking once more with tool_choice=required.`));
    const forced = await ask("required");
    if (forced && !forced.tool_calls?.length && !this.warnedToolCallTextOnly) {
      this.warnedToolCallTextOnly = true;
      this.emitDiagnostic("warn", pc.yellow(`[nexus] ${this.conn.label} (${this.model}) did not return a native tool call even when one was required; call-like text is never executed. Check that the selected model or server supports tool calls.`));
    }
    return finish(forced?.tool_calls?.length ? { ...forced, toolCallSource: "required" } : response);
  }

  private async chatCompletionOnce(messages: ChatMessage[], tools: ToolDefinition[], requestId: string, signal?: AbortSignal, toolChoice: "auto" | "required" = "auto"): Promise<ChatMessage> {
    if (wireProtocol(this.conn.protocol).native) return this.nativeCompletion(messages, tools, undefined, requestId, signal, this.conn.streamOnly);
    if (this.conn.streamOnly) return this.chatCompletionStreamOnce(messages, tools, undefined, requestId, signal);
    return this.executeWithFailover("chatCompletion", async (currentEp) => {
      if (signal?.aborted) throw abortedError(requestId);
      const outputLimit = this.admitInferenceOutputTokens(JSON.stringify(messages).length + JSON.stringify(tools).length);
      let leaseSettled = false;
      let dispatchMarked = false;
      const settleLease = (outcome: "response_received" | "unknown" | "not_dispatched"): void => {
        if (leaseSettled) return;
        leaseSettled = true;
        settleCurrentInferenceSubmission(outputLimit.lease, outcome);
      };
      try {
        const url = this.endpointUrl(currentEp, "/chat/completions");
        await this.prepareCredential(currentEp, requestId);
        this.preflight(currentEp, requestId, JSON.stringify(messages).length + JSON.stringify(tools).length);

        // 1. Egress Interception & Quarantine (DISC-001..003, CTX-006, FAIL-003)
        const egressEvaluation = this.boundary.evaluateEgress(
          messages,
          currentEp,
          {
            taskId: this.taskId,
            sessionId: this.sessionId,
            sourceBoundary: "HOST_LOCAL",
          }
        );

        if (!egressEvaluation.allowed) {
          throw egressDenied(
            egressEvaluation.reason || `Egress to endpoint '${currentEp}' denied by InformationFlowBoundary [FAIL-003].`
          );
        }

        const outboundMessages: ChatMessage[] = this.sanitizeHistory(egressEvaluation.sanitizedPayload || messages);

        let outboundTools = tools;
        if (tools.length > 0) {
          const toolsEgress = this.boundary.evaluateEgress(
            tools,
            currentEp,
            {
              taskId: this.taskId,
              sessionId: this.sessionId,
              sourceBoundary: "HOST_LOCAL",
            }
          );
          if (!toolsEgress.allowed) {
            throw egressDenied(
              toolsEgress.reason || `Egress of tools to endpoint '${currentEp}' denied by InformationFlowBoundary [FAIL-003].`
            );
          }
          outboundTools = toolsEgress.sanitizedPayload || tools;
        }
        outboundTools = adaptToolDefinitionsForServer(LocalLlmClient.serverKindCache.get(this.kindKey(currentEp)) ?? "unknown", stableToolDefinitions(outboundTools));

        const payload: any = this.chatBody(
          false,
          outboundMessages,
          outboundTools,
          toolChoice,
          outputLimit.maxOutputTokens,
          outputLimit.required || !this.conn.providerId,
        ).body;
        this.omitUnsupported(payload);
        this.requireSerializedOutputTokenLimit(payload, requestId, outputLimit.required, outputLimit.maxOutputTokens);
        this.applyToolGrammar(currentEp, requestId, payload, outboundTools);

        let watchdog: StreamWatchdog | undefined;
        let res: Response;
        let data: any;
        let responseHeadersReceived = false;
        let parsingSuccessfulJsonBody = false;
        let requestFailure: InferenceError | undefined;
        let retryAfter401 = false;
        try {
          markCurrentInferenceSubmissionDispatched(outputLimit.lease);
          dispatchMarked = true;
          this.countSubmission();
          // The dispatch marker is a durability barrier and may be slow on a loaded filesystem. Start the
          // provider request deadline only after it is saved, so checkpoint latency cannot expire an unsent request.
          watchdog = this.createWatchdog(signal, currentEp);
          const wirePayload = this.serializePrefix(payload, outboundMessages, outboundTools, currentEp);
          this.startPrefixAttempt();
          res = await this.fetchResendingStale(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...this.authorization(url),
              ...this.providerHeaders(messages),
              "X-Request-ID": requestId,
              ...this.idempotencyHeaders(wirePayload),
              ...this.routingHeaders(currentEp),
            },
            body: wirePayload,
            signal: watchdog.signal,
            ...this.fetchPolicy(),
          });
          responseHeadersReceived = true;

          if (res.status === 401 && this.reloadAuthToken(url)) {
            settleLease("response_received");
            watchdog.done();
            retryAfter401 = true;
          } else if (!res.ok) {
            const errText = await readResponseBodyWithSignal(res, "text", watchdog.signal);
            throw this.httpError(url, res.status, errText, requestId, res.headers);
          } else {
            parsingSuccessfulJsonBody = true;
            data = await readResponseBodyWithSignal(res, "json", watchdog.signal);
            parsingSuccessfulJsonBody = false;
          }
        } catch (err: any) {
          watchdog?.done();
          if (err instanceof InferenceAdmissionPersistenceError) throw err;
          requestFailure = parsingSuccessfulJsonBody && err?.name === "SyntaxError"
            ? new InferenceError("malformed_event", "provider", "Provider returned a non-JSON response body.", { requestId, failoverEligible: false })
            : classifyTransportError(err, signal, requestId, "connect");
          throw requestFailure;
        } finally {
          watchdog?.done();
          settleLease(
            requestFailure ? failureAdmissionOutcome(requestFailure, dispatchMarked) : responseHeadersReceived ? "response_received" : dispatchMarked ? "unknown" : "not_dispatched",
          );
        }
        if (retryAfter401) {
          await this.reverifyExpiredKind(signal);
          return this.chatCompletionOnce(messages, tools, requestId, signal, toolChoice);
        }
        this.pending = {
          usage: chatUsage(data.usage),
          providerRequestId: data.id,
          effectiveModel: (data as any).model,
          endpoint: currentEp,
        };
        if (!data.choices || data.choices.length === 0) {
          throw new InferenceError("protocol_error", "provider", "Model returned empty choices array", { requestId, failoverEligible: false });
        }

        const result = parseChatResponse(data);
        this.refuseChatFinish(result, requestId);
        return result.message;
      } finally {
        if (!leaseSettled) settleLease(dispatchMarked ? "unknown" : "not_dispatched");
      }
    });
  }

  /** A chat answer that is not complete: provider refusal/filter, provider error, stream gap or output-limit cutoff. */
  private refuseChatFinish(result: NativeResult, requestId: string, streamed = false): void {
    if (result.finishReason === "error") {
      throw new InferenceError("provider_error_frame", "provider", `Provider ended the ${streamed ? "stream" : "response"} with finish_reason=error.`, { requestId, partialText: result.text });
    }
    // The provider withheld or cut the answer; remaining text is not a complete response. Do not retry or fail over:
    // filtering is not an outage, and another endpoint would be asked the same question.
    if (result.finishReason === "content_filter") {
      throw new InferenceError("protocol_error", "provider", `Provider withheld the ${streamed ? "stream" : "response"} (finish_reason=content_filter); refusing to treat it as a complete answer.`, { requestId, partialText: result.text, failoverEligible: false });
    }
    if (streamed && result.finish === "incomplete") {
      throw new InferenceError("stream_incomplete", "transport", "Inference stream ended without a finish_reason or [DONE]; response is incomplete.", { requestId, partialText: result.text });
    }
    if (result.finish === "length") {
      throw new InferenceError(
        "output_truncated",
        "client",
        result.message.tool_calls?.length
          ? "Model output was truncated (finish_reason=length) inside a tool call; refusing to run partial arguments."
          : "Model output was truncated (finish_reason=length); refusing to treat it as a complete answer.",
        { requestId, partialText: result.text, failoverEligible: false, truncatedCalls: truncatedCalls(result.message.tool_calls ?? []) },
      );
    }
  }

  /** The chat request body for already egress-checked messages and tools (client-side params applied by the caller). */
  private chatBody(stream: boolean, messages: ChatMessage[], tools: ToolDefinition[], toolChoice: "auto" | "required", maxOutputTokens = this.maxOutputTokens, capOutput = !this.conn.providerId) {
    return buildChatRequest({
      model: this.model,
      messages,
      tools,
      temperature: this.temperature,
      maxOutputTokens,
      stream,
      owner: `${this.conn.providerId}:${this.model}`,
      chat: { toolChoice, capOutput, usage: this.conn.usage },
    });
  }

  /**
   * Real-time SSE token streaming for typewriter terminal output (matching Codex / Claude Code)
   */
  async chatCompletionStream(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    onToken?: StreamTokenCallback,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
  ): Promise<ChatMessage> {
    await this.reverifyExpiredKind(signal);
    let emitted = false;
    const emit: StreamTokenCallback | undefined = onToken && ((token) => {
      emitted = true;
      onToken(token);
    });
    const response = await this.withIdempotentTransientRetry(
      signal,
      () =>
        this.withReceipt(requestId, undefined, () =>
          this.retryProviderRequestAfter401(this.endpoint, requestId, () =>
            this.withParameterRetry(() => this.chatCompletionStreamOnce(messages, tools, emit, requestId, signal)),
          ),
        ),
      () => !emitted,
    );
    return this.askAgainForNativeCall(response, messages, tools, signal, onToken);
  }

  /**
   * The chat request body exactly as it leaves for `currentEp` (openai-chat protocol): egress quarantine and history
   * sanitization applied to messages and tools, model, temperature, tools and tool_choice, the output allowance
   * (max_tokens on local endpoints) and streaming options. Inference and request counting both send this body, so a
   * count is of the request that is actually sent. Throws when the information-flow boundary denies the egress.
   */
  private outboundChatBody(currentEp: string, requestId: string, messages: ChatMessage[], tools: ToolDefinition[], outputLimit?: { required: boolean; maxOutputTokens: number }): { payload: Record<string, unknown>; messages: ChatMessage[]; tools: ToolDefinition[] } {
    // 1. Egress Interception & Quarantine (DISC-001..003, CTX-006, FAIL-003)
    const egressEvaluation = this.boundary.evaluateEgress(
      messages,
      currentEp,
      {
        taskId: this.taskId,
        sessionId: this.sessionId,
        sourceBoundary: "HOST_LOCAL",
      }
    );

    if (!egressEvaluation.allowed) {
      throw egressDenied(
        egressEvaluation.reason || `Egress to endpoint '${currentEp}' denied by InformationFlowBoundary [FAIL-003].`
      );
    }

    const outboundMessages: ChatMessage[] = this.sanitizeHistory(egressEvaluation.sanitizedPayload || messages);

    let outboundTools = tools;
    if (tools.length > 0) {
      const toolsEgress = this.boundary.evaluateEgress(
        tools,
        currentEp,
        {
          taskId: this.taskId,
          sessionId: this.sessionId,
          sourceBoundary: "HOST_LOCAL",
        }
      );
      if (!toolsEgress.allowed) {
        throw egressDenied(
          toolsEgress.reason || `Egress of tools to endpoint '${currentEp}' denied by InformationFlowBoundary [FAIL-003].`
        );
      }
      outboundTools = toolsEgress.sanitizedPayload || tools;
    }
    outboundTools = adaptToolDefinitionsForServer(LocalLlmClient.serverKindCache.get(this.kindKey(currentEp)) ?? "unknown", stableToolDefinitions(outboundTools));

    const payload: any = this.chatBody(
      true,
      outboundMessages,
      outboundTools,
      "auto",
      outputLimit?.maxOutputTokens ?? this.maxOutputTokens,
      outputLimit?.required || !this.conn.providerId,
    ).body;
    this.omitUnsupported(payload);
    if (outputLimit) this.requireSerializedOutputTokenLimit(payload, requestId, outputLimit.required, outputLimit.maxOutputTokens);
    this.applyToolGrammar(currentEp, requestId, payload, outboundTools);
    return { payload, messages: outboundMessages, tools: outboundTools };
  }

  private async chatCompletionStreamOnce(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    onToken: StreamTokenCallback | undefined,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ChatMessage> {
    if (wireProtocol(this.conn.protocol).native) return this.nativeCompletion(messages, tools, onToken, requestId, signal, true);
    return this.executeWithFailover("chatCompletionStream", async (currentEp) => {
      if (signal?.aborted) throw abortedError(requestId);
      const outputLimit = this.admitInferenceOutputTokens(JSON.stringify(messages).length + JSON.stringify(tools).length);
      let leaseSettled = false;
      let dispatchMarked = false;
      const settleLease = (outcome: "response_received" | "unknown" | "not_dispatched"): void => {
        if (leaseSettled) return;
        leaseSettled = true;
        settleCurrentInferenceSubmission(outputLimit.lease, outcome);
      };
      try {
        const url = this.endpointUrl(currentEp, "/chat/completions");
        await this.prepareCredential(currentEp, requestId);
        this.preflight(currentEp, requestId, JSON.stringify(messages).length + JSON.stringify(tools).length);

        const outbound = this.outboundChatBody(currentEp, requestId, messages, tools, outputLimit);
        const payload = outbound.payload;

        let watchdog: StreamWatchdog | undefined;
        let res: Response;
        try {
          markCurrentInferenceSubmissionDispatched(outputLimit.lease);
          dispatchMarked = true;
          this.countSubmission();
          // Do not charge the durable dispatch-marker write against the provider's response deadline.
          watchdog = this.createWatchdog(signal, currentEp, true);
          const wirePayload = this.serializePrefix(payload, outbound.messages, outbound.tools, currentEp);
          this.startPrefixAttempt();
          res = await this.fetchResendingStale(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...this.authorization(url),
              ...this.providerHeaders(messages),
              "X-Request-ID": requestId,
              ...this.idempotencyHeaders(wirePayload),
              ...this.routingHeaders(currentEp),
            },
            body: wirePayload,
            signal: watchdog.signal,
            ...this.fetchPolicy(),
          });
        } catch (err: any) {
          watchdog?.done();
          if (err instanceof InferenceAdmissionPersistenceError) {
            settleLease(dispatchMarked ? "unknown" : "not_dispatched");
            throw err;
          }
          const classified = classifyTransportError(err, signal, requestId, "connect");
          settleLease(failureAdmissionOutcome(classified, dispatchMarked));
          // A resend happens only inside fetchResendingStale (stale keep-alive, before any response byte); any other
          // rejection goes to the agent loop.
          throw classified;
        }

        const requestWatchdog = watchdog!;
        if (res.status === 401 && this.reloadAuthToken(url)) {
          settleLease("response_received");
          requestWatchdog.done();
          await this.reverifyExpiredKind(signal);
          return this.chatCompletionStreamOnce(messages, tools, onToken, requestId, signal);
        }

        if (!res.ok || !res.body) {
          try {
            const errText = await readResponseBodyWithSignal(res, "text", requestWatchdog.signal);
            const failure = this.httpError(url, res.status, errText, requestId, res.headers);
            settleLease(failureAdmissionOutcome(failure, dispatchMarked));
            throw failure;
          } catch (err: unknown) {
            if (err instanceof InferenceAdmissionPersistenceError || err instanceof InferenceError) throw err;
            const classified = classifyTransportError(err, signal, requestId, "stream");
            settleLease(failureAdmissionOutcome(classified, dispatchMarked));
            throw classified;
          } finally {
            requestWatchdog.done();
          }
        }

        this.lastAdmission = parseAdmissionHeaders((name) => res.headers.get(name));
        this.pending = { endpoint: currentEp };
        let parser!: ReturnType<typeof chatStreamParser>;
        parser = chatStreamParser(guardedStreamTokenCallback(this.measuredTokenCallback(onToken), signal, requestId, () => parser.text()));
        const syncReported = () => {
          const r = parser.reported();
          if (this.pending) {
            if (r.usage) this.pending.usage = r.usage;
            if (r.id) this.pending.providerRequestId ??= r.id;
            if (r.model) this.pending.effectiveModel ??= r.model;
          }
        };

        try {
          await readChatStream(res.body, parser, () => requestWatchdog.onChunk(), requestWatchdog.signal);
        } catch (streamErr: any) {
          syncReported();
          if (streamErr instanceof ChatErrorFrame) {
            const failure = this.fromChatErrorFrame(streamErr, requestId);
            settleLease(failureAdmissionOutcome(failure, dispatchMarked));
            throw failure;
          }
          if (streamErr instanceof ProviderStreamError) {
            const failure = this.fromStreamError(streamErr, requestId);
            settleLease(failureAdmissionOutcome(failure, dispatchMarked));
            throw failure;
          }
          const classified = classifyTransportError(streamErr, signal, requestId, "stream", parser.text());
          // A transport error after the terminal event cannot change the (already complete) response.
          const postCompletionTransportError = parser.complete() && !(streamErr instanceof InferenceError) && classified.kind !== "aborted";
          if (!postCompletionTransportError) {
            settleLease("unknown");
            throw classified;
          }
        } finally {
          requestWatchdog.done();
        }
        settleLease("response_received");
        syncReported();

        const result = parser.result();
        this.refuseChatFinish(result, requestId, true);

        // The stream completed with nothing in it; the non-streaming re-request is a new operation with its own
        // X-Request-ID so the provider's records never show two executions under one request ID.
        if (!result.text && !(result.message as any).reasoning_content && !result.message.tool_calls?.length) {
          const attempt = this.scope.getStore();
          if (attempt) {
            attempt.billable = true;
            attempt.earlierUsage = result.usage ?? {};
          }
          this.emitDiagnostic("error", pc.dim(`[nexus] Empty stream from ${this.conn.label}; re-requesting non-streaming completion (executions: 2).`));
          return await this.chatCompletionOnce(messages, tools, randomUUID(), signal);
        }

        return result.message;
      } finally {
        if (!leaseSettled) settleLease(dispatchMarked ? "unknown" : "not_dispatched");
      }
    });
  }

  /** A `{error}` chunk inside a chat stream: only an explicit pre-generation code proves the model never ran the request. */
  private fromChatErrorFrame(e: ChatErrorFrame, requestId: string): InferenceError {
    const rawBody = JSON.stringify({ error: e.error });
    const hints = providerHints(undefined, rawBody);
    if (hints.errorCode === "pre_generation") {
      return new InferenceError("provider_error_frame", "provider", `Provider error frame mid-stream: ${boundedProviderText(e.message)}`, {
        requestId,
        partialText: e.partialText,
        hints,
        condition: "TEMPORARILY_UNAVAILABLE",
        execution: e.hasOutput ? "UNKNOWN" : "NOT_EXECUTED",
      });
    }
    const classifiedCode = hints.errorCode && CLASSIFIED_STREAM_ERRORS.has(hints.errorCode);
    return this.fromStreamError(
      new ProviderStreamError(e.message, classifiedCode ? hints.errorCode : hints.errorType ?? hints.errorCode, e.partialText),
      requestId,
      hints,
      e.hasOutput,
      rawBody,
    );
  }

  /** Egress interception (DISC-001..003, CTX-006, FAIL-003) of messages and tools bound for `currentEp`. */
  private egress(messages: ChatMessage[], tools: ToolDefinition[], currentEp: string): { messages: ChatMessage[]; tools: ToolDefinition[] } {
    const ctx = { taskId: this.taskId, sessionId: this.sessionId, sourceBoundary: "HOST_LOCAL" as const };
    const m = this.boundary.evaluateEgress(messages, currentEp, ctx);
    if (!m.allowed) throw egressDenied(m.reason || `Egress to endpoint '${currentEp}' denied by InformationFlowBoundary [FAIL-003].`);
    let outTools = tools;
    if (tools.length > 0) {
      const t = this.boundary.evaluateEgress(tools, currentEp, ctx);
      if (!t.allowed) throw egressDenied(t.reason || `Egress of tools to endpoint '${currentEp}' denied by InformationFlowBoundary [FAIL-003].`);
      outTools = t.sanitizedPayload || tools;
    }
    return { messages: this.sanitizeHistory(m.sanitizedPayload || messages), tools: outTools };
  }

  /** A provider-reported stream error, typed by what it says about the provider. Partial output is not a completed response. */
  private fromStreamError(
    e: ProviderStreamError,
    requestId: string,
    hints: ProviderHints = {},
    hasOutput = Boolean(e.partialText),
    rawBody?: string,
  ): InferenceError {
    if (e.malformed) return new InferenceError("malformed_event", "provider", e.message, { requestId, partialText: e.partialText, failoverEligible: false });
    const t = e.errorType ?? "";
    const isStreamCapacityError =
      t === "context_length_exceeded"
      || t === "context_window_exceeded"
      || t === "model_context_window_exceeded"
      || t === "prompt_exceeds_context"
      || t === "fallback_context_exceeded";
    const classification: ProviderClassification =
      isStreamCapacityError ? { condition: "CAPACITY_REJECTED", execution: hasOutput ? "UNKNOWN" : "NOT_EXECUTED" }
      : t === "overloaded_error" ? { condition: "OVERLOADED", execution: "UNKNOWN" }
      : t === "rate_limit_error" || t === "rate_limit_exceeded" ? { condition: "RATE_LIMITED", execution: "UNKNOWN" }
      : t === "invalid_request_error" ? { condition: "REQUEST_REJECTED", execution: "UNKNOWN" }
      : t === "authentication_error" || t === "permission_error" ? { condition: "AUTH_FAILURE", execution: "UNKNOWN" }
      : t === "billing_error" || t === "insufficient_quota" ? { condition: "QUOTA_EXHAUSTED", execution: "UNKNOWN" }
      : { condition: "TEMPORARILY_UNAVAILABLE", execution: "UNKNOWN" };
    const ceiling = classification.condition === "CAPACITY_REJECTED"
      ? parseContextCeilingRejection(rawBody ?? e.message)
      : undefined;
    return new InferenceError("provider_error_frame", "provider", boundedProviderText(e.message), {
      requestId,
      partialText: e.partialText,
      hints: { ...(t ? { errorType: t } : {}), ...hints },
      ...classification,
      ...(ceiling ? {
        contextWindow: ceiling.contextWindow,
        availableFallbackContext: ceiling.availableFallbackContext,
        rejectedPromptTokens: ceiling.rejectedPromptTokens,
      } : {}),
    });
  }

  /**
   * Anthropic Messages / OpenAI Responses request. The result is used only when the provider's terminal event arrived:
   * an incomplete stream, a truncated output or a provider error yields a typed failure and no tool call runs.
   */
  private async nativeCompletion(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    onToken: StreamTokenCallback | undefined,
    requestId: string,
    signal: AbortSignal | undefined,
    stream: boolean,
  ): Promise<ChatMessage> {
    return this.executeWithFailover(stream ? "chatCompletionStream" : "chatCompletion", async (currentEp) => {
      if (signal?.aborted) throw abortedError(requestId);
      const outputLimit = this.admitInferenceOutputTokens(JSON.stringify(messages).length + JSON.stringify(tools).length);
      let leaseSettled = false;
      let dispatchMarked = false;
      const settleLease = (outcome: "response_received" | "unknown" | "not_dispatched"): void => {
        if (leaseSettled) return;
        leaseSettled = true;
        settleCurrentInferenceSubmission(outputLimit.lease, outcome);
      };
      try {
        await this.prepareCredential(currentEp, requestId);
        this.preflight(currentEp, requestId, JSON.stringify(messages).length + JSON.stringify(tools).length);
        const outbound = this.egress(messages, tools, currentEp);
        const wire = wireProtocol(this.conn.protocol);
        const owner = `${this.conn.providerId}:${this.model}`;
        const input: NativeRequestInput = {
          model: this.model,
          messages: outbound.messages,
          tools: stableToolDefinitions(outbound.tools),
          temperature: this.temperature,
          maxOutputTokens: outputLimit.maxOutputTokens,
          stream,
          owner,
          reasoningEffort: this.reasoningEffort,
          thinkingBudget: this.thinkingBudget,
          ...(promptCacheEnabled(this.conn) ? { cacheHints: true } : {}),
        };
        const req = wire.build(input);
        this.omitUnsupported(req.body);
        this.requireSerializedOutputTokenLimit(req.body, requestId, outputLimit.required, outputLimit.maxOutputTokens);
        if (req.droppedState) {
          this.emitDiagnostic("error", pc.dim(`[nexus] ${req.droppedState} earlier assistant turn(s) carry reasoning state owned by another provider/model or altered since capture; it is not replayed to ${owner} (visible text and tool calls are kept).`));
        }
        if (this.conn.auth === "gcp-adc") {
          try {
            req.path = vertexPath(req.path, resolveVertexTarget(process.env));
          } catch (err: any) {
            throw new InferenceError("configuration_error", "client", `Cannot build the ${this.conn.label} URL: ${err?.message ?? "invalid project or location"}`, { requestId, failoverEligible: false });
          }
        }
        const url = this.endpointUrl(currentEp, req.path);
        this.pending = { endpoint: currentEp };
        let watchdog: StreamWatchdog | undefined;
        let res: Response;
        const payload = this.serializePrefix(req.body, outbound.messages, outbound.tools, currentEp);
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...this.authorization(url),
          ...this.providerHeaders(outbound.messages),
          "X-Request-ID": requestId,
          ...this.idempotencyHeaders(payload),
        };
        if (wire.sign) {
          try {
            Object.assign(headers, wire.sign({ url, method: "POST", headers, body: payload }, process.env));
          } catch (err: any) {
            throw new InferenceError("configuration_error", "client", `Cannot sign the request for provider '${this.conn.providerId}': ${err?.message ?? "signing failed"}`, { requestId, failoverEligible: false, condition: "AUTH_FAILURE" });
          }
        }
        try {
          markCurrentInferenceSubmissionDispatched(outputLimit.lease);
          dispatchMarked = true;
          this.countSubmission();
          // The durable dispatch marker must be saved before starting the per-request deadline.
          watchdog = this.createWatchdog(signal, currentEp, stream);
          this.startPrefixAttempt();
          res = await this.fetchResendingStale(url, {
            method: "POST",
            headers,
            body: payload,
            signal: watchdog.signal,
            ...this.fetchPolicy(),
          });
        } catch (err: any) {
          watchdog?.done();
          if (err instanceof InferenceAdmissionPersistenceError) {
            settleLease(dispatchMarked ? "unknown" : "not_dispatched");
            throw err;
          }
          const classified = classifyTransportError(err, signal, requestId, "connect");
          settleLease(failureAdmissionOutcome(classified, dispatchMarked));
          throw classified;
        }
        const requestWatchdog = watchdog!;
        if (!res.ok || (stream && !res.body)) {
          try {
            const errText = await readResponseBodyWithSignal(res, "text", requestWatchdog.signal);
            const failure = this.httpError(url, res.status, errText, requestId, res.headers);
            settleLease(failureAdmissionOutcome(failure, dispatchMarked));
            throw failure;
          } catch (err: any) {
            if (err instanceof InferenceAdmissionPersistenceError || err instanceof InferenceError) throw err;
            const classified = classifyTransportError(err, signal, requestId, "stream");
            settleLease(failureAdmissionOutcome(classified, dispatchMarked));
            throw classified;
          } finally {
            requestWatchdog.done();
          }
        }
        const keepReasoning = Boolean(this.reasoningEffort);
        let result: NativeResult;
        if (!stream) {
          let data: any;
          try {
            data = await readResponseBodyWithSignal(res, "json", requestWatchdog.signal);
            settleLease("response_received");
          } catch (err: any) {
            if (err instanceof InferenceAdmissionPersistenceError) throw err;
            settleLease("unknown");
            if (err?.name === "SyntaxError") throw new InferenceError("malformed_event", "provider", "Provider returned a non-JSON response body.", { requestId, failoverEligible: false });
            throw classifyTransportError(err, signal, requestId, "stream");
          } finally {
            watchdog.done();
          }
          try {
            result = wire.parse(data, owner, keepReasoning);
          } catch (e) {
            throw e instanceof ProviderStreamError ? this.fromStreamError(e, requestId) : e;
          }
        } else {
          let parser!: ReturnType<typeof wire.stream>;
          parser = wire.stream(owner, keepReasoning, guardedStreamTokenCallback(this.measuredTokenCallback(onToken), signal, requestId, () => parser.text()));
          try {
            await (wire.readStream ?? readSse)(
              res.body!,
              (name, raw) => {
                let data: any;
                try {
                  data = JSON.parse(raw);
                } catch {
                  throw new ProviderStreamError(`Malformed stream event: ${raw.slice(0, 120)}`, undefined, parser.text(), true);
                }
                parser.event(name, data);
              },
              () => requestWatchdog.onChunk(),
              requestWatchdog.signal,
            );
          } catch (err: any) {
            if (err instanceof InferenceAdmissionPersistenceError) throw err;
            const failure = err instanceof ProviderStreamError
              ? this.fromStreamError(err, requestId)
              : classifyTransportError(err, signal, requestId, "stream", parser.text());
            settleLease(failureAdmissionOutcome(failure, dispatchMarked));
            throw failure;
          } finally {
            requestWatchdog.done();
          }
          settleLease("response_received");
          try {
            result = parser.result();
          } catch (e) {
            throw e instanceof ProviderStreamError ? this.fromStreamError(e, requestId) : e;
          }
        }
        this.pending = { endpoint: currentEp, usage: result.usage, providerRequestId: result.providerRequestId, effectiveModel: result.effectiveModel };
        if (result.finish === "incomplete") {
          throw new InferenceError("stream_incomplete", "transport", "Inference stream ended without a completed response from the provider (no terminal event, or an unfinished status); response is incomplete and no tool call from it runs.", {
            requestId,
            partialText: redactSecrets(result.text),
          });
        }
        if (result.finish === "length") {
          throw new InferenceError(
            "output_truncated",
            "client",
            result.message.tool_calls?.length
              ? "Model output was truncated (max output tokens) inside a tool call; refusing to run partial arguments."
              : "Model output was truncated (max output tokens); refusing to treat it as a complete answer.",
            { requestId, partialText: redactSecrets(result.text), failoverEligible: false, truncatedCalls: truncatedCalls(result.message.tool_calls ?? []) },
          );
        }
        if (result.finish === "refusal") {
          // As finish_reason=content_filter on Chat Completions: not a complete answer, and asking again or elsewhere
          // would only repeat the question. No tool call from it runs; its text is shown redacted, bounded and escaped.
          const refusal = redactSecrets(result.text);
          throw new InferenceError(
            "protocol_error",
            "provider",
            `Provider refused the request or withheld the answer; refusing to treat it as a complete answer.${refusal ? ` Provider text: ${printable(refusal, 500)}` : ""}`,
            { requestId, partialText: refusal, failoverEligible: false },
          );
        }
        return result.message;
      } finally {
        if (!leaseSettled) settleLease(dispatchMarked ? "unknown" : "not_dispatched");
      }
    });
  }

  private combinedSignal(operatorSignal?: AbortSignal): AbortSignal {
    return this.createWatchdog(operatorSignal).signal;
  }

  /** HTTP 5xx/429/408 are provider-side; other 4xx are request faults (client origin). */
  private httpError(url: string, status: number, body: string, requestId: string, headers?: Headers): InferenceError {
    const providerSide = status >= 500 || status === 429 || status === 408;
    const hints = providerHints(headers, body);
    const shown = boundedProviderText(body);
    const classification = classifyHttpFailure(status, hints, body);
    const ceiling = classification.condition === "CAPACITY_REJECTED"
      ? parseContextCeilingRejection(body, headers)
      : undefined;
    // A rejected credential may be one the keychain kept back; the user sees only this message.
    const withheld = (status === 401 || status === 403) && !this.conn.providerId ? storedKeyNotice(url, this.credentialFor(url)) : undefined;
    return new InferenceError("http_error", providerSide ? "provider" : "client", `Inference error (HTTP ${status}): ${shown}${withheld ? ` ${withheld}` : ""}`, {
      httpStatus: status,
      requestId,
      hints,
      ...classification,
      ...(ceiling ? {
        contextWindow: ceiling.contextWindow,
        availableFallbackContext: ceiling.availableFallbackContext,
        rejectedPromptTokens: ceiling.rejectedPromptTokens,
      } : {}),
    });
  }

  public getModel(): string {
    return this.model;
  }

  /** Set when the endpoint answered that it has no embeddings: later calls fail at once instead of per chunk. */
  private embeddingsUnsupported?: string;

  async generateEmbedding(text: string, model?: string): Promise<number[]> {
    // Bulk repository indexing is not a disclosure any provider selection authorizes; search stays lexical instead.
    if (this.conn.providerId && this.disclosureOf() === "cloud") {
      throw new Error(`Embeddings are not sent to cloud provider '${this.conn.providerId}'.`);
    }
    if (this.embeddingsUnsupported) throw new Error(this.embeddingsUnsupported);
    return this.executeWithFailover("generateEmbedding", async (currentEp) => {
      const url = this.endpointUrl(currentEp, "/embeddings");
      const requestSignal = metadataSignal();

      // 1. Egress Interception & Quarantine (DISC-001..003, CTX-006, FAIL-003)
      const egressEvaluation = this.boundary.evaluateEgress(
        text,
        currentEp,
        {
          taskId: this.taskId,
          sessionId: this.sessionId,
          sourceBoundary: "HOST_LOCAL",
        }
      );

      if (!egressEvaluation.allowed) {
        throw egressDenied(
          egressEvaluation.reason || `Egress to endpoint '${currentEp}' denied by InformationFlowBoundary [FAIL-003].`
        );
      }

      const outboundText = egressEvaluation.sanitizedText || text;

      const res = await this.fetchResendingStale(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...this.authorization(url),
        },
        body: JSON.stringify({
          model: model || this.model,
          input: outboundText,
        }),
        signal: requestSignal,
        ...this.fetchPolicy(),
      });

      if (!res.ok) {
        const responseText = await readResponseBodyWithSignal(res, "text", requestSignal);
        const message = `Embedding request failed (${res.status}): ${boundedProviderText(responseText)}`;
        if (res.status === 404 || res.status === 501) this.embeddingsUnsupported = `${message} (embeddings are off for this session)`;
        throw new Error(message);
      }

      const data = (await readResponseBodyWithSignal(res, "json", requestSignal)) as { data?: Array<{ embedding?: number[] }> };
      if (data.data && Array.isArray(data.data) && data.data[0]?.embedding) {
        return data.data[0].embedding;
      }
      throw new Error("Invalid embedding response format");
    });
  }
}

/** Build an isolated client for one explicitly configured operator route. It has no fallback endpoints. */
export function createRoleClient(config: HarnessConfig, role: ModelRoutingRole): LocalLlmClient | undefined {
  const route = config.roleRoutes?.[role];
  if (!route) return undefined;
  return new LocalLlmClient({
    ...config,
    provider: route.provider,
    endpoint: route.endpoint,
    model: route.model,
    apiKey: route.apiKey,
    credentialOrigin: route.credentialOrigin,
    fallbackEndpoints: undefined,
    pinEndpoint: true,
    ...serverSettingsFor(config, route.endpoint),
  }, { role });
}
