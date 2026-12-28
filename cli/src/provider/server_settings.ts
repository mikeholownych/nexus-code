/** The settings a provider's manifest gave for one server, and the connections they may be used for. */
import { createHash } from "node:crypto";
import { comparableEndpoint } from "../core/endpoint_identity.js";
import type { OperatorProviderSettings } from "../config.js";
import type { HarnessConfig, ModelRoute, ModelRoutingRole } from "../types.js";

export type ServerSettings = Pick<HarnessConfig, "fastModel" | "manifestUrl" | "manifestCapabilities" | "durabilityHints" | "tlsPinnedFingerprint256">;

const NO_SERVER_SETTINGS: ServerSettings = {
  fastModel: undefined,
  manifestUrl: undefined,
  manifestCapabilities: undefined,
  durabilityHints: undefined,
  tlsPinnedFingerprint256: undefined,
};

/** The roles that run on a gateway's fast model unless the operator routes them. */
const FAST_MODEL_ROLES: readonly ModelRoutingRole[] = ["search", "memory", "shell_summary"];

/** Whether two endpoint URLs name the same server and path. The legacy path appends `/v1`, so that is no difference. */
export function sameServer(a: string, b: string): boolean {
  const base = (endpoint: string) => comparableEndpoint(endpoint).replace(/\/v1$/, "");
  return base(a) === base(b);
}

/** The settings of the server `config` uses, for a connection to `endpoint`: all of them on that server, none on another. */
export function serverSettingsFor(config: HarnessConfig, endpoint: string): ServerSettings {
  if (!sameServer(config.endpoint, endpoint)) return NO_SERVER_SETTINGS;
  const { fastModel, manifestUrl, manifestCapabilities, durabilityHints, tlsPinnedFingerprint256 } = config;
  return { fastModel, manifestUrl, manifestCapabilities, durabilityHints, tlsPinnedFingerprint256 };
}

/** The session settings that a saved gateway stands for. */
export function serverSettingsOfSaved(saved: OperatorProviderSettings): ServerSettings {
  const limits = saved.contextWindow !== undefined || saved.maxOutputTokens !== undefined || saved.fastModel !== undefined || saved.tokenizeEndpoint !== undefined;
  const hints = saved.firstTokenTimeoutMs !== undefined || saved.streamIdleTimeoutMs !== undefined || saved.supportsIdempotencyKey !== undefined;
  return {
    ...(saved.fastModel ? { fastModel: saved.fastModel } : {}),
    ...(saved.manifestUrl ? { manifestUrl: saved.manifestUrl } : {}),
    ...(limits
      ? {
          manifestCapabilities: {
            ...(saved.contextWindow !== undefined ? { contextWindow: saved.contextWindow } : {}),
            ...(saved.maxOutputTokens !== undefined ? { maxOutputTokens: saved.maxOutputTokens } : {}),
            tokenize: saved.tokenizeEndpoint !== false,
            ...(saved.fastModel
              ? {
                  fast: {
                    model: saved.fastModel,
                    ...(saved.fastContextWindow !== undefined ? { contextWindow: saved.fastContextWindow } : {}),
                    ...(saved.fastMaxOutputTokens !== undefined ? { maxOutputTokens: saved.fastMaxOutputTokens } : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(hints
      ? {
          durabilityHints: {
            ...(saved.firstTokenTimeoutMs !== undefined ? { firstTokenTimeoutMs: saved.firstTokenTimeoutMs } : {}),
            ...(saved.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: saved.streamIdleTimeoutMs } : {}),
            ...(saved.supportsIdempotencyKey !== undefined ? { supportsIdempotencyKey: saved.supportsIdempotencyKey } : {}),
          },
        }
      : {}),
  };
}

/** Gives a running session the settings of a saved gateway in place of the ones it has. */
export function replaceServerSettings(config: HarnessConfig, settings: ServerSettings): void {
  Object.assign(config, NO_SERVER_SETTINGS, settings);
}

/** The operator's own role routes, with the roles they leave free on the gateway's fast model, if it has one. */
export function withFastModelRoutes(
  routes: HarnessConfig["roleRoutes"],
  connection: Pick<HarnessConfig, "provider" | "endpoint" | "apiKey" | "credentialOrigin">,
  fastModel: string | undefined,
): NonNullable<HarnessConfig["roleRoutes"]> {
  const next: Partial<Record<ModelRoutingRole, ModelRoute>> = {};
  for (const [role, route] of Object.entries(routes ?? {}) as Array<[ModelRoutingRole, ModelRoute]>) {
    if (!route.fromManifest) next[role] = route;
  }
  if (!fastModel) return next;
  const { provider, endpoint, apiKey, credentialOrigin } = connection;
  for (const role of FAST_MODEL_ROLES) {
    next[role] ??= {
      provider,
      endpoint,
      model: fastModel,
      revision: createHash("sha256").update(`${provider ?? "discovered"}\0${endpoint}\0${fastModel}`).digest("hex").slice(0, 16),
      // The key stays bound to the origin it was configured for.
      ...(apiKey && apiKey !== "local" ? { apiKey, credentialOrigin } : {}),
      fromManifest: true,
    };
  }
  return next;
}
