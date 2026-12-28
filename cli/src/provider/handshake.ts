/**
 * End-to-end zero-config provider handshake orchestration and non-blocking
 * session-start background manifest refresh (`/.well-known/nexus-provider.json`).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { LocalLlmClient } from "../client.js";
import { credentialStorageHome } from "../client.js";
import {
  getSavedOperatorProviderSettings,
  operatorConfigHome,
  saveDiscoveredProviderDefinition,
  saveDiscoveredProviderSettings,
  type OperatorProviderSettings,
} from "../config.js";
import { replaceCredential, resolveCredential } from "../credentials.js";
import { redactDiagnosticForOutput } from "../core/persistence_protection.js";
import { originOf, providerSource } from "../providers.js";
import type { HarnessConfig } from "../types.js";
import { replaceServerSettings, serverSettingsOfSaved } from "./server_settings.js";
import {
  discoverProviderWaterfall,
  fetchProviderManifestWithTofu,
  type DiscoveredLocalhostEndpoint,
  type DiscoveryWaterfallOptions,
  type NexusProviderManifest,
  type TofuPromptContext,
  TlsPinMismatchError,
} from "./discovery.js";

/** What the operator is asked before Nexus starts to send prompts and code to a server it found. */
export interface ProviderUseRequest {
  displayName: string;
  origin: string;
  model?: string;
  /** The question to show. */
  prompt: string;
}

export interface HandshakeCallbacks {
  /** Asked for a server the operator did not name, and before a saved address or key goes to another server. */
  onPromptUse?: (request: ProviderUseRequest) => Promise<boolean>;
  onPromptTrust?: (ctx: TofuPromptContext) => Promise<boolean>;
  onPromptApiKey?: (info: {
    providerId: string;
    displayName: string;
    envHint?: string;
  }) => Promise<string>;
}

export type ManifestHandshakeResult =
  | {
      status: "configured";
      providerId: string;
      displayName: string;
      endpoint: string;
      model: string;
      fastModel?: string;
      manifest: NexusProviderManifest;
      credentialSource: "none" | "env" | "existing" | "stored";
      pinnedFingerprint256?: string;
    }
  | {
      status: "untrusted_tls";
      hostPort: string;
      fingerprint256: string;
      prompt: string;
    }
  | {
      status: "pin_mismatch";
      message: string;
    }
  | {
      status: "auth_missing";
      providerId: string;
      displayName: string;
      envHint?: string;
      message: string;
    }
  | {
      status: "declined";
      message: string;
    }
  | {
      status: "not_saved";
      message: string;
    }
  | {
      status: "not_found";
    }
  | {
      status: "error";
      message: string;
    };

export type AutoDiscoveryHandshakeResult =
  | {
      status: "explicit_override";
      source: string;
    }
  | (Extract<ManifestHandshakeResult, { status: "configured" }> & {
      discoverySource: "mdns" | "localhost";
    })
  | {
      status: "configured_localhost";
      discoverySource: "localhost";
      local: DiscoveredLocalhostEndpoint;
      allLocal: DiscoveredLocalhostEndpoint[];
    }
  | Extract<ManifestHandshakeResult, { status: "untrusted_tls" | "pin_mismatch" | "auth_missing" | "declined" | "not_saved" | "error" }>
  | {
      status: "cloud_fallback";
    };

export function manifestToOperatorSettings(
  manifest: NexusProviderManifest,
  preserveModel?: string,
): OperatorProviderSettings {
  const chosenModel =
    preserveModel &&
    (preserveModel === manifest.profiles.default.model || preserveModel === manifest.profiles.fast?.model)
      ? preserveModel
      : manifest.profiles.default.model;
  return {
    active: manifest.providerId,
    endpoint: manifest.baseUrl,
    model: chosenModel,
    ...(manifest.profiles.fast?.model ? { fastModel: manifest.profiles.fast.model } : {}),
    manifestUrl: manifest.manifestUrl,
    ...(manifest.profiles.default.contextWindow !== undefined
      ? { contextWindow: manifest.profiles.default.contextWindow }
      : {}),
    ...(manifest.profiles.default.maxOutputTokens !== undefined
      ? { maxOutputTokens: manifest.profiles.default.maxOutputTokens }
      : {}),
    ...(manifest.durabilityHints.firstTokenTimeoutMs !== undefined
      ? { firstTokenTimeoutMs: manifest.durabilityHints.firstTokenTimeoutMs }
      : {}),
    ...(manifest.durabilityHints.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: manifest.durabilityHints.streamIdleTimeoutMs }
      : {}),
    ...(manifest.durabilityHints.supportsIdempotencyKey !== undefined
      ? { supportsIdempotencyKey: manifest.durabilityHints.supportsIdempotencyKey }
      : {}),
    ...(manifest.tokenizeEndpoint ? {} : { tokenizeEndpoint: false }),
    ...(manifest.profiles.fast?.contextWindow !== undefined
      ? { fastContextWindow: manifest.profiles.fast.contextWindow }
      : {}),
    ...(manifest.profiles.fast?.maxOutputTokens !== undefined
      ? { fastMaxOutputTokens: manifest.profiles.fast.maxOutputTokens }
      : {}),
  };
}

function buildManifestProviderDef(manifest: NexusProviderManifest) {
  const authStyle = manifest.auth.required
    ? manifest.auth.style && manifest.auth.style !== "none"
      ? manifest.auth.style
      : "bearer"
    : "none";
  return {
    id: manifest.providerId,
    label: manifest.displayName,
    protocol: manifest.protocol,
    baseUrl: manifest.baseUrl,
    auth: authStyle,
    ...(authStyle === "header" ? { authHeader: manifest.auth.header ?? "X-API-Key" } : {}),
    ...(authStyle !== "none" ? { credentialEnv: manifest.auth.envHint ?? "HOMELAB_AI_API_KEY" } : {}),
    // The operator named this address, or was told that it is not encrypted and said yes.
    ...(manifest.baseUrl.startsWith("http:") ? { allowHttp: true } : {}),
  } as const;
}

/** The origin saved for this provider id in providers.json. */
function savedOrigin(providerId: string, homeDir: string): string | undefined {
  const file = path.join(path.resolve(homeDir), ".config", "nexus", "providers.json");
  if (!fs.existsSync(file)) return undefined;
  // Addresses are only compared here, so a plain-HTTP one that was accepted before is not refused again.
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { providers?: Record<string, { baseUrl?: unknown } | undefined> } | null;
  const baseUrl = raw?.providers?.[providerId]?.baseUrl;
  return typeof baseUrl === "string" ? originOf(baseUrl) ?? baseUrl : undefined;
}

const describe = (err: unknown): string => err instanceof Error ? err.message : String(err);

const CANCELLED = { status: "declined", message: "The setup was cancelled." } as const;

function useRequest(
  server: { displayName: string; baseUrl: string; model?: string },
  movedFrom?: string,
  savedKeyOf?: string,
): ProviderUseRequest {
  const { displayName, model } = server;
  const origin = originOf(server.baseUrl) ?? server.baseUrl;
  const facts = [
    `Your prompts and code will be sent there${origin.startsWith("http:") && !/^http:\/\/(?:localhost|127\.[\d.]+|\[::1\])(?::\d+)?$/.test(origin) ? " WITHOUT encryption" : ""}.`,
    ...(movedFrom ? [`It replaces the saved address ${movedFrom}.`] : []),
    ...(savedKeyOf ? [`Your saved ${savedKeyOf} API key will be sent there too.`] : []),
  ];
  return {
    displayName,
    origin,
    ...(model ? { model } : {}),
    prompt: `Use ${displayName} at ${origin}${model ? ` (${model})` : ""}? ${facts.join(" ")} [y/N]`,
  };
}

/** Asks whether a server may be used; a result means no. */
async function askToUse(request: ProviderUseRequest, callbacks: HandshakeCallbacks | undefined) {
  if (!callbacks?.onPromptUse) {
    return { status: "declined", message: `${request.displayName} at ${request.origin} needs your confirmation. Run \`nexus connect\` in a terminal.` } as const;
  }
  if (!(await callbacks.onPromptUse(request))) {
    return { status: "declined", message: `${request.displayName} at ${request.origin} was not set up.` } as const;
  }
  return undefined;
}

/** Why discovery did not look for a server, for an operator who asked it to. */
export function explicitOverrideMessage(source: string): string {
  const setting = source.replace(/^[a-z]+:/, "");
  return `No server was looked for: ${setting} already selects the endpoint for this session. Remove it from your environment or ~/.config/nexus/config.env to use discovery.`;
}

/**
 * Fetch `/.well-known/nexus-provider.json` (with TOFU TLS pinning when needed),
 * resolve/prompt any required API key (`credentials.ts` / `keychain.ts`), and persist
 * the discovered provider into `~/.config/nexus/providers.json` and `config.json`.
 */
export async function completeEndpointManifestHandshake(
  endpointOrManifestUrl: string,
  options: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    displayName?: string;
    timeoutMs?: number;
    fetchImpl?: typeof globalThis.fetch;
    prefetchedManifest?: NexusProviderManifest;
    /** The server was found by discovery: the operator did not name its address. */
    discovered?: boolean;
    callbacks?: HandshakeCallbacks;
    /** Stops the setup: nothing is saved after it. */
    signal?: AbortSignal;
  } = {},
): Promise<ManifestHandshakeResult> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? env.HOME ?? credentialStorageHome() ?? os.homedir();

  let manifest: NexusProviderManifest;
  let pinnedFingerprint256: string | undefined;
  // Trusting a certificate just now answers the same question: that prompt names the server and its address.
  let trustedNow = false;

  if (options.prefetchedManifest) {
    manifest = options.prefetchedManifest;
  } else {
    const fetched = await fetchProviderManifestWithTofu(endpointOrManifestUrl, {
      homeDir,
      displayName: options.displayName,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl,
      onPromptTrust: options.callbacks?.onPromptTrust,
      signal: options.signal,
    });
    if (options.signal?.aborted) return CANCELLED;
    if (fetched.status === "not_found") return { status: "not_found" };
    if (fetched.status === "untrusted_tls") {
      return {
        status: "untrusted_tls",
        hostPort: fetched.hostPort,
        fingerprint256: fetched.fingerprint256,
        prompt: fetched.prompt,
      };
    }
    if (fetched.status === "pin_mismatch") {
      return { status: "pin_mismatch", message: fetched.error.message };
    }
    if (fetched.status === "error") {
      return { status: "error", message: fetched.message };
    }
    manifest = fetched.manifest;
    pinnedFingerprint256 = fetched.pinnedFingerprint256;
    trustedNow = fetched.newlyPinned === true;
  }

  // The server chooses this id. A known provider's id would redirect that provider, and could receive its key.
  const source = providerSource(manifest.providerId);
  if (source === "built-in" || source === "catalog") {
    return { status: "error", message: `The server calls itself '${manifest.providerId}', which is the id of a provider Nexus already knows. Give it another provider_id.` };
  }
  let previous: string | undefined;
  try {
    previous = savedOrigin(manifest.providerId, homeDir);
  } catch {
    return { status: "error", message: "providers.json cannot be read, so nothing was changed. Run `nexus doctor` for the reason." };
  }
  const sameServer = previous !== undefined && previous === originOf(manifest.baseUrl);
  const movedFrom = sameServer ? undefined : previous;
  const savedKey = manifest.auth.required && !(manifest.auth.envHint && env[manifest.auth.envHint]?.trim()) && homeDir === credentialStorageHome()
    ? resolveCredential(manifest.providerId, manifest.auth.envHint)
    : undefined;
  const sendsSavedKey = savedKey !== undefined && !sameServer;
  if ((options.discovered && !trustedNow) || movedFrom || sendsSavedKey) {
    const request = useRequest(
      { displayName: manifest.displayName, baseUrl: manifest.baseUrl, model: manifest.profiles.default.model },
      movedFrom,
      sendsSavedKey ? manifest.providerId : undefined,
    );
    const refusal = await askToUse(request, options.callbacks);
    if (refusal) return refusal;
  }

  let credentialSource: "none" | "env" | "existing" | "stored" = "none";
  let enteredKey: string | undefined;
  if (manifest.auth.required) {
    const envHint = manifest.auth.envHint;
    const fromEnv = envHint ? env[envHint]?.trim() : undefined;
    if (fromEnv) {
      credentialSource = "env";
    } else {
      if (savedKey) {
        credentialSource = "existing";
      } else {
        if (!options.callbacks?.onPromptApiKey) {
          const hintLabel = envHint ? ` Set $${envHint} or connect interactively.` : "";
          return {
            status: "auth_missing",
            providerId: manifest.providerId,
            displayName: manifest.displayName,
            ...(envHint ? { envHint } : {}),
            message: `${manifest.displayName} requires authentication.${hintLabel}`,
          };
        }
        const entered = (
          await options.callbacks.onPromptApiKey({
            providerId: manifest.providerId,
            displayName: manifest.displayName,
            ...(envHint ? { envHint } : {}),
          })
        ).trim();
        if (!entered || /\s/.test(entered)) {
          return {
            status: "auth_missing",
            providerId: manifest.providerId,
            displayName: manifest.displayName,
            ...(envHint ? { envHint } : {}),
            message: "No valid API key was entered; provider configuration was not saved.",
          };
        }
        enteredKey = entered;
        credentialSource = "stored";
      }
    }
  }

  if (options.signal?.aborted) return CANCELLED;
  const saved = manifestToOperatorSettings(manifest);
  // Three files describe one server. When one of them cannot be written, the others go back to what they were.
  const undo: Array<() => void> = [];
  try {
    // The definition comes first: credentials.ts reads its credentialEnv for the 0600 file that stands in for a keyring.
    undo.unshift(saveDiscoveredProviderDefinition(buildManifestProviderDef(manifest), homeDir));
    if (enteredKey) {
      undo.unshift(replaceCredential(manifest.providerId, {
        type: "api",
        key: enteredKey,
        label: manifest.displayName,
        savedAt: new Date().toISOString(),
      }));
    }
    saveDiscoveredProviderSettings(saved, homeDir);
  } catch (err) {
    const kept: string[] = [];
    for (const step of undo) {
      try { step(); } catch (undoErr) { kept.push(describe(undoErr)); }
    }
    const rest = kept.length ? ` The settings from before could not be restored either (${kept.join("; ")}). Run \`nexus connect\` again when this is fixed.` : "";
    return { status: "not_saved", message: `${manifest.displayName} could not be saved: ${describe(err)}${rest}` };
  }
  return {
    status: "configured",
    providerId: manifest.providerId,
    displayName: manifest.displayName,
    endpoint: manifest.baseUrl,
    model: saved.model ?? manifest.profiles.default.model,
    ...(saved.fastModel ? { fastModel: saved.fastModel } : {}),
    manifest,
    credentialSource,
    ...(pinnedFingerprint256 ? { pinnedFingerprint256 } : {}),
  };
}

/**
 * Run the full bounded (`<= 500ms`) discovery waterfall and complete the manifest/TOFU/credential
 * handshake when an mDNS or localhost provider is discovered.
 */
export async function runAutoDiscoveryHandshake(
  options: DiscoveryWaterfallOptions & {
    callbacks?: HandshakeCallbacks;
    manifestTimeoutMs?: number;
    persistPlainLocalhost?: boolean;
    /** Stops the setup: nothing is saved after it. */
    signal?: AbortSignal;
  } = {},
): Promise<AutoDiscoveryHandshakeResult> {
  const waterfall = await discoverProviderWaterfall(options);
  if (waterfall.kind === "explicit_override") {
    return { status: "explicit_override", source: waterfall.source };
  }
  if (waterfall.kind === "cloud_fallback") {
    return { status: "cloud_fallback" };
  }

  const homeDir = options.homeDir ?? (options.env ?? process.env).HOME ?? operatorConfigHome();

  if (waterfall.kind === "mdns") {
    const handshake = await completeEndpointManifestHandshake(waterfall.service.manifestUrl, {
      homeDir,
      env: options.env,
      displayName: waterfall.service.displayName,
      discovered: true,
      timeoutMs: options.manifestTimeoutMs,
      fetchImpl: options.fetchImpl,
      callbacks: options.callbacks,
      signal: options.signal,
    });
    if (handshake.status === "configured") {
      return { ...handshake, discoverySource: "mdns" };
    }
    if (handshake.status === "not_found") {
      return { status: "cloud_fallback" };
    }
    return handshake;
  }

  // Localhost discovery (`llama.cpp` or `Ollama`)
  if (waterfall.local.hasManifest && waterfall.local.manifest) {
    const handshake = await completeEndpointManifestHandshake(waterfall.local.manifestUrl, {
      homeDir,
      env: options.env,
      displayName: waterfall.local.displayName,
      prefetchedManifest: waterfall.local.manifest,
      discovered: true,
      callbacks: options.callbacks,
      signal: options.signal,
    });
    if (handshake.status === "configured") {
      return { ...handshake, discoverySource: "localhost" };
    }
    if (handshake.status !== "not_found") {
      return handshake;
    }
  }

  if (options.persistPlainLocalhost) {
    const { displayName, endpoint, model } = waterfall.local;
    const refusal = await askToUse(useRequest({ displayName, baseUrl: endpoint, model }), options.callbacks);
    if (refusal) return refusal;
    if (options.signal?.aborted) return CANCELLED;
    try {
      saveDiscoveredProviderSettings({ endpoint, ...(model ? { model } : {}) }, homeDir);
    } catch (err) {
      return { status: "not_saved", message: `${displayName} could not be saved: ${describe(err)}` };
    }
  }

  return {
    status: "configured_localhost",
    discoverySource: "localhost",
    local: waterfall.local,
    allLocal: waterfall.allLocal,
  };
}

export interface BackgroundRefreshTarget {
  client?: LocalLlmClient;
  agent?: {
    applyProviderManifest?: (manifest: NexusProviderManifest) => void;
  };
  homeDir?: string;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
}

/**
 * Refresh `/.well-known/nexus-provider.json` asynchronously in the background on session start
 * for saved `homelab-ai-gateway` (or manifest-backed) providers without blocking startup.
 */
export async function refreshSavedProviderManifestInBackground(
  config: HarnessConfig,
  target: BackgroundRefreshTarget = {},
): Promise<{ refreshed: boolean; manifest?: NexusProviderManifest; error?: string }> {
  const saved = getSavedOperatorProviderSettings();
  // `config.manifestUrl` is set only when this session uses the saved gateway: another provider's session must not take
  // over the gateway's limits.
  const manifestUrl = config.manifestUrl;
  if (!saved || !manifestUrl) {
    return { refreshed: false };
  }

  const homeDir = target.homeDir ?? operatorConfigHome();
  const { provider, endpoint } = config;
  try {
    const outcome = await fetchProviderManifestWithTofu(manifestUrl, {
      homeDir,
      timeoutMs: target.timeoutMs ?? 2500,
      fetchImpl: target.fetchImpl,
      // Background refresh never blocks on an interactive prompt; existing pins in known_hosts.json are honored.
      onPromptTrust: undefined,
    });
    if (outcome.status !== "ok") {
      const errMsg =
        outcome.status === "pin_mismatch"
          ? outcome.error.message
          : outcome.status === "error"
            ? outcome.message
            : outcome.status === "untrusted_tls"
              ? "its certificate is not trusted. Run `nexus connect` to check it."
              : "it does not describe itself any more.";
      return { refreshed: false, error: errMsg };
    }

    const manifest = outcome.manifest;
    // Nobody is asked here, so only models, limits and timeouts are taken over. Who the provider is, where requests go
    // and which key they carry stay as the operator accepted them.
    if (manifest.providerId !== saved.active || manifest.baseUrl !== saved.endpoint) {
      return { refreshed: false, error: `${manifest.displayName} now gives another id or address. Run \`nexus connect\` to accept it.` };
    }
    // The operator can choose another server while the answer is on its way; it is about the one they left.
    const changed = { refreshed: false, error: "The provider was changed while its manifest was read, so the manifest was not used." };
    if (getSavedOperatorProviderSettings() !== saved || config.provider !== provider || config.endpoint !== endpoint || config.manifestUrl !== manifestUrl) {
      return changed;
    }
    // The saved model, not this session's: a model chosen for one session does not become the default.
    const next = manifestToOperatorSettings(manifest, saved.model);
    if (!isDeepStrictEqual(next, saved) && !saveDiscoveredProviderSettings(next, homeDir, saved)) return changed;

    // Update live config, client, and agent capabilities in memory immediately.
    replaceServerSettings(config, { ...serverSettingsOfSaved(next), tlsPinnedFingerprint256: config.tlsPinnedFingerprint256 });
    target.client?.applyProviderManifest(manifest);
    target.agent?.applyProviderManifest?.(manifest);

    return { refreshed: true, manifest };
  } catch (err: unknown) {
    const cause = err && typeof err === "object" && "cause" in err ? (err as { cause?: unknown }).cause ?? err : err;
    if (cause instanceof TlsPinMismatchError) {
      return { refreshed: false, error: cause.message };
    }
    return { refreshed: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The same refresh at the start of a session, for the settings that its agent works with: a server chosen in the
 * meantime changes those, and not the ones the session was started from. A failure is told through `report`; the saved
 * settings stay in use. Returns whether the manifest was taken over.
 */
export async function refreshSavedProviderManifestAtStart(
  agent: NonNullable<BackgroundRefreshTarget["agent"]> & { getConfig(): HarnessConfig },
  target: Omit<BackgroundRefreshTarget, "agent">,
  report: (text: string) => void,
): Promise<boolean> {
  let refreshed = false;
  let error: string | undefined;
  try {
    ({ refreshed, error } = await refreshSavedProviderManifestInBackground(agent.getConfig(), { ...target, agent }));
  } catch (err) {
    error = describe(err);
  }
  if (error) report(`The settings of the saved model gateway were not refreshed, so the saved ones stay in use: ${redactDiagnosticForOutput(error)}`);
  return refreshed;
}
