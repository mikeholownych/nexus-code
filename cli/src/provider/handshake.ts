/**
 * End-to-end zero-config provider handshake orchestration and non-blocking
 * session-start background manifest refresh (`/.well-known/nexus-provider.json`).
 */
import * as os from "node:os";
import type { LocalLlmClient } from "../client.js";
import { credentialStorageHome } from "../client.js";
import {
  getSavedOperatorProviderSettings,
  operatorConfigHome,
  saveDiscoveredProviderSettings,
  type OperatorProviderSettings,
} from "../config.js";
import { resolveCredential, saveCredential } from "../credentials.js";
import { originOf } from "../providers.js";
import type { HarnessConfig } from "../types.js";
import {
  DEFAULT_GATEWAY_PROVIDER_ID,
  discoverProviderWaterfall,
  fetchProviderManifestWithTofu,
  WELL_KNOWN_MANIFEST_PATH,
  type DiscoveredLocalhostEndpoint,
  type DiscoveryWaterfallOptions,
  type NexusProviderManifest,
  type TofuPromptContext,
  TlsPinMismatchError,
} from "./discovery.js";

export interface HandshakeCallbacks {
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
  | Extract<ManifestHandshakeResult, { status: "untrusted_tls" | "pin_mismatch" | "auth_missing" | "error" }>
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
  } as const;
}

function persistManifestProvider(manifest: NexusProviderManifest, homeDir: string, preserveModel?: string): OperatorProviderSettings {
  const settings = manifestToOperatorSettings(manifest, preserveModel);
  saveDiscoveredProviderSettings(settings, buildManifestProviderDef(manifest), homeDir);
  return settings;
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
    callbacks?: HandshakeCallbacks;
  } = {},
): Promise<ManifestHandshakeResult> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? env.HOME ?? credentialStorageHome() ?? os.homedir();

  let manifest: NexusProviderManifest;
  let pinnedFingerprint256: string | undefined;

  if (options.prefetchedManifest) {
    manifest = options.prefetchedManifest;
  } else {
    const fetched = await fetchProviderManifestWithTofu(endpointOrManifestUrl, {
      homeDir,
      displayName: options.displayName,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl,
      onPromptTrust: options.callbacks?.onPromptTrust,
    });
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
  }

  let credentialSource: "none" | "env" | "existing" | "stored" = "none";
  if (manifest.auth.required) {
    const envHint = manifest.auth.envHint;
    const fromEnv = envHint ? env[envHint]?.trim() : undefined;
    if (fromEnv) {
      credentialSource = "env";
    } else {
      const existing =
        homeDir === credentialStorageHome()
          ? resolveCredential(manifest.providerId, envHint)
          : undefined;
      if (existing) {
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
        // Register the provider definition in providers.json before saveCredential() so
        // credentials.ts knows its credentialEnv for headless 0600 fallback when OS keyring is unavailable.
        saveDiscoveredProviderSettings({}, buildManifestProviderDef(manifest), homeDir);
        saveCredential(manifest.providerId, {
          type: "api",
          key: entered,
          label: manifest.displayName,
          savedAt: new Date().toISOString(),
        });
        credentialSource = "stored";
      }
    }
  }

  const saved = persistManifestProvider(manifest, homeDir);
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
      timeoutMs: options.manifestTimeoutMs,
      fetchImpl: options.fetchImpl,
      callbacks: options.callbacks,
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
      callbacks: options.callbacks,
    });
    if (handshake.status === "configured") {
      return { ...handshake, discoverySource: "localhost" };
    }
    if (handshake.status !== "not_found") {
      return handshake;
    }
  }

  if (options.persistPlainLocalhost) {
    saveDiscoveredProviderSettings(
      {
        endpoint: waterfall.local.endpoint,
        ...(waterfall.local.model ? { model: waterfall.local.model } : {}),
      },
      undefined,
      homeDir,
    );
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
    getClient?: () => LocalLlmClient;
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
  const isSavedGateway =
    config.provider === DEFAULT_GATEWAY_PROVIDER_ID ||
    Boolean(config.manifestUrl) ||
    saved?.active === DEFAULT_GATEWAY_PROVIDER_ID ||
    Boolean(saved?.manifestUrl);

  if (!isSavedGateway) {
    return { refreshed: false };
  }

  const endpointOrigin = originOf(config.endpoint) ?? originOf(saved?.endpoint);
  const manifestUrl =
    config.manifestUrl ??
    saved?.manifestUrl ??
    (endpointOrigin ? `${endpointOrigin}${WELL_KNOWN_MANIFEST_PATH}` : undefined);

  if (!manifestUrl) {
    return { refreshed: false };
  }

  const homeDir = target.homeDir ?? operatorConfigHome();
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
            : outcome.status;
      return { refreshed: false, error: errMsg };
    }

    const manifest = outcome.manifest;
    persistManifestProvider(manifest, homeDir, config.model);

    // Update live config, client, and agent capabilities in memory immediately.
    config.manifestUrl = manifest.manifestUrl;
    if (manifest.profiles.fast?.model) {
      config.fastModel = manifest.profiles.fast.model;
    }
    config.durabilityHints = { ...manifest.durabilityHints };
    config.manifestCapabilities = {
      ...(manifest.profiles.default.contextWindow !== undefined
        ? { contextWindow: manifest.profiles.default.contextWindow }
        : {}),
      ...(manifest.profiles.default.maxOutputTokens !== undefined
        ? { maxOutputTokens: manifest.profiles.default.maxOutputTokens }
        : {}),
      tokenize: manifest.tokenizeEndpoint,
    };

    const liveClient = target.client ?? target.agent?.getClient?.();
    liveClient?.applyProviderManifest(manifest);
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
