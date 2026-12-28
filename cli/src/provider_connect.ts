/**
 * Connecting providers and switching the session's model; shared by the live TUI (through the sidecar) and the CLI.
 * A key is verified against the provider before it is saved; a sign-in is saved when the provider issues the
 * credential and then verified. Nothing here prints or returns a credential.
 */
import { InferenceError, LocalLlmClient, credentialStorageHome } from "./client.js";
import { commitLocalEndpointSetup, removeCredential, resolveCredential, saveCredential, type StoredCredential } from "./credentials.js";
import { APPLIANCE, SESSION_ENDPOINT, applianceConfig, chatModel, connectionOf, providerConfig, recordRecent, type ModelRef } from "./model_catalog.js";
import { openBrowser, startAuthFlow, type AuthPrompt } from "./oauth.js";
import { disclosureClass, originOf, providerDefinition } from "./providers.js";
import { activateApplianceEndpoint, applianceEndpointSelection, pendingApplianceEndpointKey, cancelApplianceEndpointOverride, saveLocalEndpointSettings } from "./config.js";
import type { HarnessConfig } from "./types.js";
import type { AutonomousAgent } from "./agent.js";
import { redactSecrets } from "./ui.js";
import { formatTofuPrompt, isTofuRecoverableTlsError, lookupKnownHostPin, probeTlsLeafCertificate, saveKnownHostPin, TlsPinMismatchError } from "./provider/known_hosts.js";
import type { TofuPromptContext } from "./provider/discovery.js";
import { serverSettingsFor } from "./provider/server_settings.js";

const describe = (err: unknown): string => {
  if (err instanceof InferenceError) {
    if (err.condition === "AUTH_FAILURE") return "the provider rejected the credential";
    return redactSecrets(err.message).slice(0, 300);
  }
  return redactSecrets(String((err as any)?.message ?? err)).slice(0, 300);
};

/** Lists the provider's models with `apiKey` (or its sign-in); proves the credential works without sending content. */
async function verify(base: HarnessConfig, providerId: string, apiKey?: string): Promise<number> {
  const cfg = providerConfig(base, providerId);
  const models = await new LocalLlmClient(apiKey ? { ...cfg, apiKey } : cfg).listModels();
  return models.length;
}

export async function connectWithKey(base: HarnessConfig, providerId: string, key: string): Promise<{ ok: boolean; message: string }> {
  const def = providerDefinition(providerId);
  const value = key.trim();
  if (!def || !def.methods.some((m) => m.kind === "key")) return { ok: false, message: `${providerId} does not take an API key.` };
  if (!value || /\s/.test(value)) return { ok: false, message: "That does not look like an API key." };
  try {
    const count = await verify(base, providerId, value);
    saveCredential(providerId, { type: "api", key: value, savedAt: new Date().toISOString() });
    const shadow = def.credentialEnv && process.env[def.credentialEnv]?.trim() ? ` Note: $${def.credentialEnv} is set and takes precedence over the saved key.` : "";
    return { ok: true, message: `${def.label} connected (${count} models available).${shadow}` };
  } catch (err) {
    return { ok: false, message: `${def.label} key not saved: ${describe(err)}.` };
  }
}

export interface LocalEndpointConnection {
  ok: boolean;
  message: string;
  models: string[];
}

export interface LocalEndpointPreparation {
  ok: boolean;
  message: string;
  cancelled?: boolean;
}

const localEndpointSetupRequests = new Map<string, { cancelled: boolean }>();
let provisionalLocalEndpointRequestId: string | undefined;
let provisionalModels = new Set<string>();
let setupGeneration = 0;
// A completed request ID cannot be reused for another verified setup. A late
// selection carrying that ID must never authorize a different endpoint.
const verifiedSetupIds = new Set<string>();
const localSetupIds = new Set<string>();

/** Cancel only the matching in-flight or already-completed local endpoint request. */
export function cancelLocalEndpointSetup(requestId: string): void {
  const request = localEndpointSetupRequests.get(requestId);
  if (request) {
    request.cancelled = true;
    localEndpointSetupRequests.delete(requestId);
  }
  clearLocalEndpointSetup(requestId);
}

/** Explicitly clear the matching completed setup when its model picker closes. */
export function clearLocalEndpointSetup(requestId: string): void {
  if (!requestId || provisionalLocalEndpointRequestId !== requestId) return;
  provisionalLocalEndpointRequestId = undefined;
  provisionalModels.clear();
  cancelApplianceEndpointOverride();
}

/** Clear provisional state after the operator's explicit local model selection could not be committed. */
export function clearLocalEndpointSetupAfterSelectionFailure(): void {
  if (provisionalLocalEndpointRequestId) clearLocalEndpointSetup(provisionalLocalEndpointRequestId);
}

function validatedEndpoint(input: string): { endpoint: string; origin: string } | undefined {
  const endpoint = input.trim().replace(/\/+$/, "");
  try {
    const url = new URL(endpoint);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash || /[\r\n\0]/.test(endpoint)) return undefined;
    return { endpoint, origin: url.origin };
  } catch {
    return undefined;
  }
}

function localEndpointConfig(base: HarnessConfig, endpoint: string, origin: string, key: string): HarnessConfig {
  return {
    ...base,
    ...serverSettingsFor(base, endpoint),
    provider: undefined,
    endpoint,
    model: "local-model",
    ...(key ? { apiKey: key, credentialOrigin: origin } : { apiKey: undefined, credentialOrigin: undefined }),
    pinEndpoint: true,
    fallbackEndpoints: undefined,
    authorizedDisclosureOrigins: [...new Set([...(base.authorizedDisclosureOrigins ?? []), origin])],
  };
}

function validatedKey(input: string): string | undefined {
  const key = input.trim();
  return /[\r\n\0]/.test(key) || (key && /\s/.test(key)) ? undefined : key;
}

async function listEndpointModelsWithTofu(
  cfg: HarnessConfig,
  endpoint: string,
  onPromptTrust?: (ctx: TofuPromptContext) => Promise<boolean>,
): Promise<
  | { status: "ok"; models: string[] }
  | { status: "untrusted_tls"; message: string }
  | { status: "pin_mismatch"; message: string }
  | { status: "pin_store"; message: string }
  | { status: "error" }
> {
  try {
    const models = await new LocalLlmClient(cfg, { allowCredentialReload: false }).listModels();
    return { status: "ok", models };
  } catch (err: unknown) {
    const cause = err && typeof err === "object" && "cause" in err ? (err as { cause?: unknown }).cause ?? err : err;
    const msg = err instanceof Error ? err.message : "";
    if (cause instanceof TlsPinMismatchError || msg.includes("ERR_TLS_CERT_PIN_MISMATCH") || msg.includes("fingerprint mismatch")) {
      return {
        status: "pin_mismatch",
        message: "TLS certificate fingerprint mismatch for this endpoint (known_hosts.json). Refusing connection.",
      };
    }
    if (!isTofuRecoverableTlsError(err, endpoint)) {
      return { status: "error" };
    }
  }

  let probed;
  try {
    probed = await probeTlsLeafCertificate(endpoint, 1500);
  } catch {
    return { status: "error" };
  }
  const homeDir = credentialStorageHome();
  let existingPin;
  try {
    existingPin = lookupKnownHostPin(endpoint, homeDir);
  } catch (err) {
    return { status: "pin_store", message: `The trusted certificates cannot be read, so nothing was connected: ${describe(err)}` };
  }
  if (existingPin && existingPin.fingerprint256 !== probed.fingerprint256) {
    return {
      status: "pin_mismatch",
      message: `TLS certificate fingerprint mismatch for ${probed.hostPort}. Refusing connection.`,
    };
  }
  if (!existingPin) {
    const displayName = probed.subjectCN || new URL(endpoint).hostname;
    const prompt = formatTofuPrompt(displayName, probed.hostPort, probed.fingerprint256);
    if (!onPromptTrust) {
      return { status: "untrusted_tls", message: `Untrusted self-signed TLS certificate. ${prompt}` };
    }
    const trusted = await onPromptTrust({
      displayName,
      hostPort: probed.hostPort,
      fingerprint256: probed.fingerprint256,
      prompt,
    });
    if (!trusted) {
      return { status: "untrusted_tls", message: `TLS certificate at ${probed.hostPort} was not trusted.` };
    }
    try {
      saveKnownHostPin(endpoint, probed.fingerprint256, displayName, homeDir);
    } catch (err) {
      return { status: "pin_store", message: `The certificate could not be saved as trusted, so nothing was connected: ${describe(err)}` };
    }
  }

  try {
    const models = await new LocalLlmClient(cfg, { allowCredentialReload: false }).listModels();
    return { status: "ok", models };
  } catch {
    return { status: "error" };
  }
}

/** Verify a local endpoint and keep its endpoint and optional key provisional for the live model picker. */
export async function prepareLocalEndpoint(
  base: HarnessConfig,
  endpointInput: string,
  keyInput = "",
  requestId?: string,
  onPromptTrust?: (ctx: TofuPromptContext) => Promise<boolean>,
): Promise<LocalEndpointPreparation> {
  if (requestId && verifiedSetupIds.has(requestId)) return { ok: false, message: "Start a new endpoint setup with a new request ID." };
  if (requestId) localSetupIds.add(requestId);
  const parsed = validatedEndpoint(endpointInput);
  if (!parsed) return { ok: false, message: "Use an http:// or https:// endpoint without embedded credentials, query, or fragment." };
  const key = validatedKey(keyInput);
  if (key === undefined) return { ok: false, message: "The API key must be a single value without whitespace." };
  const generation = ++setupGeneration;
  for (const request of localEndpointSetupRequests.values()) request.cancelled = true;
  if (provisionalLocalEndpointRequestId) clearLocalEndpointSetup(provisionalLocalEndpointRequestId);
  const request = { cancelled: false };
  if (requestId) localEndpointSetupRequests.set(requestId, request);
  try {
    const listed = await listEndpointModelsWithTofu(
      localEndpointConfig(base, parsed.endpoint, parsed.origin, key),
      parsed.endpoint,
      onPromptTrust,
    );
    if (request.cancelled || generation !== setupGeneration) return { ok: false, cancelled: true, message: "Local endpoint setup was cancelled." };
    if (listed.status === "pin_mismatch" || listed.status === "untrusted_tls" || listed.status === "pin_store") {
      return { ok: false, message: listed.message };
    }
    if (listed.status !== "ok") {
      return { ok: false, message: "Could not list models from that endpoint. Check the URL and API key, then try again." };
    }
    const models = listed.models;
    const available = models.filter((model) => chatModel(APPLIANCE, model) && /^[A-Za-z0-9._:/@+-]{1,160}$/.test(model));
    if (available.length === 0) return { ok: false, message: "That endpoint returned no usable chat models." };
    activateApplianceEndpoint(parsed.endpoint, undefined, true, key || undefined);
    provisionalLocalEndpointRequestId = requestId ?? "local-setup";
    if (requestId) verifiedSetupIds.add(requestId);
    provisionalModels = new Set(available);
    const disclosure = disclosureClass(parsed.endpoint, undefined, base.cloudRoutedOrigins);
    return {
      ok: true,
      message: disclosure === "cloud"
        ? `Cloud endpoint verified (${available.length} models found). Choosing a model will send task content to this endpoint.`
        : `Local endpoint verified (${available.length} models found). Choose a model to save setup.`,
    };
  } catch {
    if (request.cancelled || generation !== setupGeneration) return { ok: false, cancelled: true, message: "Local endpoint setup was cancelled." };
    return { ok: false, message: "Could not list models from that endpoint. Check the URL and API key, then try again." };
  } finally {
    if (requestId && localEndpointSetupRequests.get(requestId) === request) localEndpointSetupRequests.delete(requestId);
  }
}

/** Discover a local OpenAI-compatible endpoint, then persist only its selected URL/model and origin-scoped key. */
export async function connectLocalEndpoint(
  base: HarnessConfig,
  endpointInput: string,
  modelInput?: string,
  keyInput = "",
  onPromptTrust?: (ctx: TofuPromptContext) => Promise<boolean>,
): Promise<LocalEndpointConnection> {
  const parsed = validatedEndpoint(endpointInput);
  if (!parsed) {
    return { ok: false, message: "Use an http:// or https:// endpoint without embedded credentials, query, or fragment.", models: [] };
  }
  const { endpoint, origin } = parsed;
  const key = validatedKey(keyInput);
  if (key === undefined) {
    return { ok: false, message: "The API key must be a single value without whitespace.", models: [] };
  }
  const config = localEndpointConfig(base, endpoint, origin, key);
  const listed = await listEndpointModelsWithTofu(config, endpoint, onPromptTrust);
  if (listed.status === "pin_mismatch" || listed.status === "untrusted_tls" || listed.status === "pin_store") {
    return { ok: false, message: listed.message, models: [] };
  }
  if (listed.status !== "ok") {
    return { ok: false, message: "Could not list models from that endpoint. Check the URL and API key, then try again.", models: [] };
  }
  const models = listed.models;
  const available = models.filter((model) => chatModel(APPLIANCE, model) && /^[A-Za-z0-9._:/@+-]{1,160}$/.test(model));
  if (!modelInput?.trim()) {
    return { ok: available.length > 0, message: available.length > 0 ? "Model discovery succeeded." : "That endpoint returned no usable chat models.", models: available };
  }
  const model = modelInput.trim();
  if (!available.includes(model)) {
    return { ok: false, message: "Choose a model returned by the endpoint's model list.", models: available };
  }
  try {
    if (key) {
      if (!commitLocalEndpointSetup(endpoint, key, () => saveLocalEndpointSettings(endpoint, model))) {
        return { ok: false, message: "Nexus could not securely save the endpoint setup.", models: available };
      }
    } else {
      saveLocalEndpointSettings(endpoint, model);
    }
  } catch {
    return { ok: false, message: "Models were discovered, but Nexus could not securely save the endpoint setup.", models: available };
  }
  activateApplianceEndpoint(endpoint, model, false);
  provisionalLocalEndpointRequestId = undefined;
  const disclosure = disclosureClass(endpoint, undefined, base.cloudRoutedOrigins);
  return {
    ok: true,
    message: `${disclosure === "cloud" ? "Cloud" : "Local"} endpoint configured (${available.length} models available).${key ? " API key saved for this origin only." : " No API key was saved."}`,
    models: available,
  };
}

export interface SignIn {
  prompt: AuthPrompt;
  done: Promise<{ ok: boolean; message: string }>;
  cancel(): void;
}

export async function startSignIn(base: HarnessConfig, providerId: string, methodId: string): Promise<SignIn> {
  const def = providerDefinition(providerId);
  const method = def?.methods.find((m) => m.id === methodId);
  if (!def || !method || method.kind === "key") throw new Error(`${providerId} has no sign-in method '${methodId}'.`);
  const abort = new AbortController();
  const flow = await startAuthFlow(methodId, abort.signal);
  void openBrowser(flow.prompt.url);
  const done = flow.result.then(
    async (credential: StoredCredential) => {
      saveCredential(providerId, credential);
      try {
        const count = await verify(base, providerId);
        return { ok: true, message: `${def.label} connected (${count} models available).` };
      } catch (err) {
        return { ok: true, message: `${def.label} signed in, but listing its models failed: ${describe(err)}.` };
      }
    },
    (err) => ({ ok: false, message: `${def.label} sign-in failed: ${describe(err)}` }),
  );
  return { prompt: flow.prompt, done, cancel: () => { abort.abort(); flow.cancel(); } };
}

export function disconnect(providerId: string): { ok: boolean; message: string } {
  const def = providerDefinition(providerId);
  if (!def) return { ok: false, message: `Unknown provider '${providerId}'.` };
  let removed: boolean;
  try {
    removed = removeCredential(providerId);
  } catch (error) {
    const still = resolveCredential(providerId, def.credentialEnv);
    const stillConnected = still
      ? ` ${def.label} is still connected via ${still.source}; Nexus does not change ${still.kind === "env" ? "your environment" : "other clients' sign-ins"}.`
      : " Nexus could not confirm that no keychain copy remains; retry after the OS keychain is available.";
    return { ok: false, message: `Could not fully disconnect ${def.label}: ${describe(error)}.${stillConnected}` };
  }
  const still = resolveCredential(providerId, def.credentialEnv);
  if (still) {
    return {
      ok: removed,
      message: `${removed ? "Removed Nexus's saved credential. " : ""}${def.label} is still connected via ${still.source}; Nexus does not change ${still.kind === "env" ? "your environment" : "other clients' sign-ins"}.`,
    };
  }
  return { ok: removed, message: removed ? `${def.label} disconnected.` : `${def.label} had no credential saved by Nexus.` };
}

/**
 * Switches the agent to `ref` — the operator's explicit choice, which authorizes that destination for this session.
 * Returns the operator-facing outcome.
 */
export function selectModel(agent: AutonomousAgent, config: HarnessConfig, ref: ModelRef, requestId?: string): { ok: boolean; message: string } {
  if (requestId && ((localSetupIds.has(requestId) && provisionalLocalEndpointRequestId !== requestId)
    || (ref.provider === APPLIANCE && provisionalLocalEndpointRequestId && requestId !== provisionalLocalEndpointRequestId))) {
    return { ok: false, message: "This endpoint setup is no longer current. Open the model picker again." };
  }
  const model = ref.model.trim();
  if (!model) return { ok: false, message: "Choose a model." };
  if (ref.provider === APPLIANCE) {
    const a = applianceConfig(config);
    const pendingSelection = applianceEndpointSelection();
    if (pendingSelection?.persistModelOnSelection && !provisionalModels.has(model)) {
      return { ok: false, message: "Choose a model returned by the verified endpoint." };
    }
    if (pendingSelection?.persistModelOnSelection && a.endpoint === pendingSelection.endpoint) {
      try {
        const pendingKey = pendingApplianceEndpointKey(a.endpoint);
        if (pendingKey) {
          const committed = commitLocalEndpointSetup(a.endpoint, pendingKey, () => saveLocalEndpointSettings(a.endpoint, model));
          if (!committed) {
            clearLocalEndpointSetupAfterSelectionFailure();
            return { ok: false, message: "The endpoint was verified, but Nexus could not securely save the API key." };
          }
        } else {
          saveLocalEndpointSettings(a.endpoint, model);
        }
        activateApplianceEndpoint(a.endpoint, model, false, pendingKey);
        provisionalLocalEndpointRequestId = undefined;
        provisionalModels.clear();
      } catch {
        clearLocalEndpointSetupAfterSelectionFailure();
        return { ok: false, message: "The model is available for this session, but Nexus could not securely save the selection." };
      }
    }
    agent.setInferenceTarget({
      provider: undefined,
      endpoint: a.endpoint,
      model,
      apiKey: a.apiKey,
      credentialOrigin: a.credentialOrigin,
      authorizedDisclosureOrigins: [...new Set([...(config.authorizedDisclosureOrigins ?? []), ...(a.authorizedDisclosureOrigins ?? []), ...(originOf(a.endpoint) ? [originOf(a.endpoint)!] : [])])],
    });
    recordRecent({ provider: APPLIANCE, model }, a.endpoint);
    const disclosure = disclosureClass(a.endpoint, undefined, config.cloudRoutedOrigins);
    return {
      ok: true,
      message: disclosure === "cloud"
        ? `Model: ${model} via the configured endpoint. Task content will be sent there.`
        : `Model: ${model} on the local appliance.`,
    };
  }
  if (ref.provider === SESSION_ENDPOINT) {
    // The endpoint the session already runs on: only the model changes (endpoint, key and boundary stay as they are).
    if (config.provider) return { ok: false, message: "This session is not using a custom endpoint any more; choose a model from the list." };
    if (provisionalLocalEndpointRequestId) clearLocalEndpointSetup(provisionalLocalEndpointRequestId);
    agent.setInferenceTarget({
      provider: undefined,
      endpoint: config.endpoint,
      model,
      apiKey: config.apiKey,
      credentialOrigin: config.credentialOrigin,
      authorizedDisclosureOrigins: config.authorizedDisclosureOrigins,
    });
    recordRecent({ provider: SESSION_ENDPOINT, model }, config.endpoint);
    const disclosure = disclosureClass(config.endpoint, undefined, config.cloudRoutedOrigins);
    const where = originOf(config.endpoint)?.replace(/^https?:\/\//, "") ?? "the session endpoint";
    return { ok: true, message: disclosure === "cloud" ? `Model: ${model} via ${where}. Task content will be sent there.` : `Model: ${model} on ${where}.` };
  }
  const def = providerDefinition(ref.provider);
  if (!def) return { ok: false, message: `Unknown provider '${ref.provider}'.` };
  if (!connectionOf(def.id, config).connected) return { ok: false, message: `${def.label} is not connected. Open /model and press ctrl+p to connect it.` };
  let cfg: HarnessConfig;
  try {
    cfg = providerConfig(config, def.id, model);
  } catch (err) {
    return { ok: false, message: describe(err) };
  }
  if (provisionalLocalEndpointRequestId) clearLocalEndpointSetup(provisionalLocalEndpointRequestId);
  agent.setInferenceTarget({
    provider: def.id,
    endpoint: cfg.endpoint,
    model,
    apiKey: cfg.apiKey,
    credentialOrigin: cfg.credentialOrigin,
    authorizedDisclosureOrigins: cfg.authorizedDisclosureOrigins,
  });
  recordRecent({ provider: def.id, model }, cfg.endpoint);
  return { ok: true, message: `Model: ${model} via ${def.label} (${originOf(cfg.endpoint)}). Task content is sent to this provider.` };
}
