/**
 * Zero-config first-run provider auto-detection and interactive picker.
 *
 * Probes ONLY loopback local LLM servers with a short bounded timeout and checks
 * presence (never values) of cloud API key environment variables. Writes
 * `~/.config/nexus/config.env` atomically with strict 0700/0600 permissions and
 * never persists raw cloud API keys that already live in the environment.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { parse as parseDotenv } from "dotenv";
import { checkExplicitProviderOverride, type DiscoveryWaterfallOptions, type TofuPromptContext } from "./provider/discovery.js";
import { runAutoDiscoveryHandshake } from "./provider/handshake.js";
import { readSecret } from "./secret_prompt.js";
import { formatDiagnosticForOutput } from "./ui.js";

export interface LocalProviderProbeSpec {
  id: string;
  label: string;
  endpoint: string;
}

export interface DetectedLocalProvider {
  kind: "local";
  id: string;
  label: string;
  endpoint: string;
  model?: string;
  models: string[];
}

export interface DetectedCloudProvider {
  kind: "cloud";
  id: string;
  providerId: "anthropic" | "openai" | "gemini";
  label: string;
  credentialEnv: "ANTHROPIC_API_KEY" | "OPENAI_API_KEY" | "GEMINI_API_KEY";
  model?: string;
}

export interface DetectedGatewayProvider {
  kind: "gateway";
  id: string;
  providerId: string;
  label: string;
  endpoint: string;
  model: string;
  fastModel?: string;
}

export type DetectedProvider = DetectedLocalProvider | DetectedCloudProvider | DetectedGatewayProvider;

export const DEFAULT_LOCAL_CANDIDATES: readonly LocalProviderProbeSpec[] = Object.freeze([
  { id: "llamacpp", label: "llama.cpp", endpoint: "http://127.0.0.1:8080/v1" },
  { id: "ollama", label: "Ollama", endpoint: "http://127.0.0.1:11434/v1" },
  { id: "lm-studio", label: "LM Studio", endpoint: "http://127.0.0.1:1234/v1" },
  { id: "vllm", label: "vLLM", endpoint: "http://127.0.0.1:8000/v1" },
]);

const CLOUD_ENV_PROVIDERS: ReadonlyArray<{
  id: string;
  providerId: DetectedCloudProvider["providerId"];
  label: string;
  credentialEnv: DetectedCloudProvider["credentialEnv"];
}> = Object.freeze([
  { id: "anthropic", providerId: "anthropic", label: "Anthropic", credentialEnv: "ANTHROPIC_API_KEY" },
  { id: "openai", providerId: "openai", label: "OpenAI", credentialEnv: "OPENAI_API_KEY" },
  { id: "gemini", providerId: "gemini", label: "Google Gemini", credentialEnv: "GEMINI_API_KEY" },
]);

export const DEFAULT_PROBE_TIMEOUT_MS = 600;
const MAX_MODELS_RESPONSE_BYTES = 256 * 1024;
const MAX_PROMPT_ATTEMPTS = 5;

export interface DetectProvidersOptions {
  /** Injectable local loopback endpoints for deterministic tests. Non-loopback URLs are ignored. */
  localCandidates?: readonly LocalProviderProbeSpec[];
  /** Per-probe timeout in milliseconds (default: 600ms). */
  timeoutMs?: number;
  /** Environment map to inspect for cloud API key presence (default: process.env). */
  env?: NodeJS.ProcessEnv;
}

export function isLoopbackEndpoint(endpoint: string): boolean {
  const trimmed = endpoint.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost";
  } catch {
    return false;
  }
}

function isSafeSingleLine(value: string): boolean {
  return value.length > 0 && !/[\r\n\0]/.test(value);
}

function extractModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const rawList = Array.isArray(root.data)
    ? root.data
    : Array.isArray(root.models)
      ? root.models
      : Array.isArray(payload)
        ? payload
        : [];
  const ids: string[] = [];
  for (const item of rawList) {
    if (typeof item === "string") {
      const id = item.trim();
      if (isSafeSingleLine(id)) ids.push(id);
      continue;
    }
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const raw = typeof record.id === "string"
        ? record.id
        : typeof record.name === "string"
          ? record.name
          : "";
      const id = raw.trim();
      if (isSafeSingleLine(id)) ids.push(id);
    }
  }
  return ids;
}

async function probeLocalCandidate(
  spec: LocalProviderProbeSpec,
  timeoutMs: number,
): Promise<DetectedLocalProvider | null> {
  const endpoint = spec.endpoint.trim().replace(/\/+$/, "");
  if (!isLoopbackEndpoint(endpoint)) return null;
  const modelsUrl = `${endpoint}/models`;
  try {
    const response = await fetch(modelsUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_MODELS_RESPONSE_BYTES) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    const models = extractModelIds(parsed);
    return {
      kind: "local",
      id: spec.id,
      label: spec.label,
      endpoint,
      ...(models[0] ? { model: models[0] } : {}),
      models,
    };
  } catch {
    return null;
  }
}

/**
 * Detect available local loopback LLM servers and cloud provider environment keys.
 * Never logs, returns, or exposes any API key values.
 */
export async function detectAvailableProviders(
  options: DetectProvidersOptions = {},
): Promise<DetectedProvider[]> {
  const localSpecs = options.localCandidates ?? DEFAULT_LOCAL_CANDIDATES;
  const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs)
    : DEFAULT_PROBE_TIMEOUT_MS;
  const env = options.env ?? process.env;

  const probed = await Promise.all(localSpecs.map((spec) => probeLocalCandidate(spec, timeoutMs)));
  const localDetected: DetectedProvider[] = probed.filter((entry): entry is DetectedLocalProvider => entry !== null);

  const cloudDetected: DetectedProvider[] = [];
  for (const cloud of CLOUD_ENV_PROVIDERS) {
    const raw = env[cloud.credentialEnv];
    if (typeof raw === "string" && raw.trim().length > 0) {
      cloudDetected.push({
        kind: "cloud",
        id: cloud.id,
        providerId: cloud.providerId,
        label: cloud.label,
        credentialEnv: cloud.credentialEnv,
      });
    }
  }

  return [...localDetected, ...cloudDetected];
}

function ensureSafeDirectory(dir: string): void {
  const parent = path.dirname(dir);
  if (parent !== dir && !fs.existsSync(parent)) {
    ensureSafeDirectory(parent);
  }
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Configuration directory is not a safe directory: ${dir}`);
    }
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
}

/**
 * Atomically write onboarding configuration to `configPath` (typically `~/.config/nexus/config.env`)
 * with directory mode 0700 and file mode 0600, refusing symlinks and never writing raw cloud API keys.
 */
export function writeOnboardingConfig(configPath: string, candidate: DetectedProvider): void {
  const resolvedPath = path.resolve(configPath);
  const configDir = path.dirname(resolvedPath);
  ensureSafeDirectory(configDir);

  let existing = "";
  try {
    const stat = fs.lstatSync(resolvedPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Configuration file is not a regular file: ${resolvedPath}`);
    }
    existing = fs.readFileSync(resolvedPath, "utf8");
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }

  // Validate candidate fields before writing to prevent env-file injection.
  if (candidate.kind === "local") {
    if (!isSafeSingleLine(candidate.endpoint) || !isLoopbackEndpoint(candidate.endpoint)) {
      throw new Error("Local onboarding endpoint must be a valid single-line loopback URL.");
    }
    if (candidate.model !== undefined && !isSafeSingleLine(candidate.model)) {
      throw new Error("Local onboarding model must be a non-empty single-line identifier.");
    }
  } else {
    if (!isSafeSingleLine(candidate.providerId)) {
      throw new Error("Onboarding provider id must be a non-empty single-line identifier.");
    }
    if (candidate.model !== undefined && !isSafeSingleLine(candidate.model)) {
      throw new Error("Onboarding model must be a non-empty single-line identifier.");
    }
  }

  // Ensure existing dotenv is parseable if present, and strip keys we are replacing.
  parseDotenv(existing);
  const keysToReplace = candidate.kind === "local"
    ? new Set(["LOCAL_LLM_ENDPOINT", "LOCAL_LLM_MODEL", "LOCAL_LLM_API_KEY", "NEXUS_PROVIDER", "NEXUS_MODEL"])
    : new Set(["NEXUS_PROVIDER", "NEXUS_MODEL"]);

  const retained = existing
    .split(/\r?\n/)
    .filter((line) => {
      const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=/.exec(line);
      return !match || !keysToReplace.has(match[1]);
    })
    .filter((line, index, lines) => line !== "" || index < lines.length - 1);

  const additions: string[] = [];
  if (retained.length === 0) {
    additions.push("# Nexus Code configuration (generated by nexus setup)");
  }

  if (candidate.kind === "local") {
    additions.push(`LOCAL_LLM_ENDPOINT=${JSON.stringify(candidate.endpoint)}`);
    if (candidate.model) {
      additions.push(`LOCAL_LLM_MODEL=${JSON.stringify(candidate.model)}`);
    }
    additions.push("LOCAL_LLM_API_KEY=local");
  } else if (candidate.kind === "gateway") {
    additions.push(`NEXUS_PROVIDER=${JSON.stringify(candidate.providerId)}`);
    additions.push(`NEXUS_MODEL=${JSON.stringify(candidate.model)}`);
  } else {
    additions.push(`NEXUS_PROVIDER=${JSON.stringify(candidate.providerId)}`);
    if (candidate.model) {
      additions.push(`NEXUS_MODEL=${JSON.stringify(candidate.model)}`);
    }
    additions.push(`# Uses $${candidate.credentialEnv} from your environment`);
  }

  const contents = [...retained, ...additions].join("\n").replace(/\n*$/, "\n");
  const temporary = `${resolvedPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, contents, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, resolvedPath);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {}
    throw error;
  }
}

export interface OnboardingInputStream extends NodeJS.ReadableStream {
  isTTY?: boolean;
}

export interface OnboardingOutputStream extends NodeJS.WritableStream {
  isTTY?: boolean;
}

export interface ShouldAutoRunOnboardingOptions {
  homeDir?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  cliOptions?: Record<string, unknown>;
  input?: OnboardingInputStream;
  output?: OnboardingOutputStream;
}

export function defaultConfigEnvPath(homeDir: string = process.env.HOME || os.homedir()): string {
  return path.join(homeDir, ".config", "nexus", "config.env");
}

function hasExplicitProviderOrEndpointOverride(
  env: NodeJS.ProcessEnv,
  cliOptions?: Record<string, unknown>,
  homeDir?: string,
): boolean {
  if (
    env.NEXUS_BASE_URL?.trim() ||
    env.OPENAI_BASE_URL?.trim() ||
    env.LOCAL_LLM_ENDPOINT?.trim() ||
    env.NEXUS_PROVIDER?.trim() ||
    env.PLANNER_LLM_ENDPOINT?.trim() ||
    env.CODER_LLM_ENDPOINT?.trim()
  ) {
    return true;
  }
  if (checkExplicitProviderOverride({ homeDir, env, cliOptions })) {
    return true;
  }
  if (!cliOptions) return false;
  const flagKeys = [
    "endpoint",
    "provider",
    "baseUrl",
    "plannerEndpoint",
    "plannerProvider",
    "coderEndpoint",
    "coderProvider",
  ];
  return flagKeys.some((key) => {
    const value = cliOptions[key];
    return typeof value === "string" && value.trim().length > 0;
  });
}

/**
 * Guard for automatic first-run onboarding on interactive `nexus` launch.
 * Returns true ONLY when no config.env exists, no explicit endpoint/provider override is set,
 * stdin/stdout are both TTYs, NEXUS_NO_AUTODETECT !== "1", and NODE_TEST_CONTEXT is unset.
 */
export function shouldAutoRunFirstRunOnboarding(options: ShouldAutoRunOnboardingOptions = {}): boolean {
  const env = options.env ?? process.env;
  if (env.NEXUS_NO_AUTODETECT === "1") return false;
  if (env.NODE_TEST_CONTEXT) return false;
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  if (!input.isTTY || !output.isTTY) return false;
  const homeDir = options.homeDir ?? env.HOME ?? os.homedir();
  const configPath = options.configPath ?? defaultConfigEnvPath(homeDir);
  if (fs.existsSync(configPath)) return false;
  if (hasExplicitProviderOrEndpointOverride(env, options.cliOptions, homeDir)) return false;
  return true;
}

export interface RunFirstRunOnboardingOptions extends DetectProvidersOptions {
  /** When true (e.g. `nexus setup`), run even if config.env or env overrides already exist. */
  explicit?: boolean;
  homeDir?: string;
  configPath?: string;
  cliOptions?: Record<string, unknown>;
  input?: OnboardingInputStream;
  output?: OnboardingOutputStream;
  /** Optional discovery waterfall overrides (mDNS socket/options, disableMdns) for deterministic testing. */
  discovery?: Pick<DiscoveryWaterfallOptions, "mdns" | "disableMdns" | "totalTimeoutMs" | "mdnsTimeoutMs" | "localhostTimeoutMs" | "fetchImpl">;
}

export type FirstRunOnboardingResult =
  | {
      status: "configured";
      selected: DetectedProvider;
      configPath: string;
      candidates: DetectedProvider[];
    }
  | {
      status: "skipped";
      reason: "disabled" | "test_context" | "non_tty" | "already_configured" | "user_skipped" | "eof";
      candidates: DetectedProvider[];
    }
  | {
      status: "none_found";
      candidates: DetectedProvider[];
    };

function formatCandidateLine(candidate: DetectedProvider, index: number): string {
  const defaultSuffix = index === 0 ? " [default]" : "";
  if (candidate.kind === "local") {
    const modelLabel = candidate.model ? `model: ${candidate.model}` : "no model loaded yet";
    return `  ${index + 1}) ${candidate.label} (local) — ${candidate.endpoint} · ${modelLabel}${defaultSuffix}`;
  }
  if (candidate.kind === "gateway") {
    return `  ${index + 1}) ${candidate.label} (LAN gateway) — ${candidate.endpoint} · model: ${candidate.model}${defaultSuffix}`;
  }
  return `  ${index + 1}) ${candidate.label} (cloud) — $${candidate.credentialEnv} detected in environment${defaultSuffix}`;
}

const isYes = (answer: string | null): boolean => answer !== null && /^y(?:es)?$/i.test(answer.trim());

function createLineReader(
  input: OnboardingInputStream,
  output: OnboardingOutputStream,
): { nextLine: (promptText: string) => Promise<string | null>; close: () => void } {
  const rl = readline.createInterface({
    input,
    output,
    terminal: false,
  });
  const buffered: string[] = [];
  let closed = false;
  let waiter: ((value: string | null) => void) | undefined;

  rl.on("line", (line) => {
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(line);
    } else {
      buffered.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(null);
    }
  });

  return {
    nextLine(promptText: string): Promise<string | null> {
      output.write(promptText);
      if (buffered.length > 0) {
        return Promise.resolve(buffered.shift()!);
      }
      if (closed) {
        return Promise.resolve(null);
      }
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
    close() {
      rl.close();
    },
  };
}

/**
 * Run interactive first-run provider detection and numbered picker.
 * In automatic mode (`explicit: false`), strictly respects all non-TTY/test/config guards.
 * In explicit mode (`nexus setup`, `explicit: true`), probes and prompts even if config.env exists.
 */
export async function runFirstRunOnboarding(
  options: RunFirstRunOnboardingOptions = {},
): Promise<FirstRunOnboardingResult> {
  const env = options.env ?? process.env;
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const explicit = Boolean(options.explicit);
  const homeDir = options.homeDir ?? env.HOME ?? os.homedir();
  const configPath = options.configPath ?? defaultConfigEnvPath(homeDir);

  if (!explicit) {
    if (env.NEXUS_NO_AUTODETECT === "1") {
      return { status: "skipped", reason: "disabled", candidates: [] };
    }
    if (env.NODE_TEST_CONTEXT) {
      return { status: "skipped", reason: "test_context", candidates: [] };
    }
    if (!input.isTTY || !output.isTTY) {
      return { status: "skipped", reason: "non_tty", candidates: [] };
    }
    if (fs.existsSync(configPath) || hasExplicitProviderOrEndpointOverride(env, options.cliOptions, homeDir)) {
      return { status: "skipped", reason: "already_configured", candidates: [] };
    }
  } else {
    if (!input.isTTY || !output.isTTY) {
      output.write("nexus setup requires an interactive terminal (TTY).\n");
      return { status: "skipped", reason: "non_tty", candidates: [] };
    }
  }

  // Run the bounded <=500ms zero-config mDNS / manifest waterfall first unless explicit loopback test candidates were supplied.
  if (options.localCandidates === undefined) {
    let readerForHandshake: ReturnType<typeof createLineReader> | undefined;
    const ensureReader = () => {
      readerForHandshake ??= createLineReader(input, output);
      return readerForHandshake;
    };
    try {
      const handshake = await runAutoDiscoveryHandshake({
        homeDir,
        env,
        cliOptions: options.cliOptions,
        ignoreSavedConfig: explicit,
        ...(options.discovery ?? {}),
        callbacks: {
          onPromptTrust: async (ctx: TofuPromptContext) => {
            return isYes(await ensureReader().nextLine(`${formatDiagnosticForOutput(ctx.prompt)} `));
          },
          onPromptUse: async (request) => isYes(await ensureReader().nextLine(`${formatDiagnosticForOutput(request.prompt)} `)),
          onPromptApiKey: async (info) => {
            const question = `${info.displayName} API key${info.envHint ? ` ($${info.envHint})` : ""}: `;
            if (input !== process.stdin) return (await ensureReader().nextLine(question)) ?? "";
            // At the terminal the key is typed without echo, by a reader of its own.
            readerForHandshake?.close();
            readerForHandshake = undefined;
            return readSecret(question);
          },
        },
      });
      if (handshake.status === "configured") {
        const selected: DetectedGatewayProvider = {
          kind: "gateway",
          id: handshake.providerId,
          providerId: handshake.providerId,
          label: handshake.displayName,
          endpoint: handshake.endpoint,
          model: handshake.model,
          ...(handshake.fastModel ? { fastModel: handshake.fastModel } : {}),
        };
        output.write(
          `Discovered and configured ${handshake.displayName} (${handshake.endpoint} · ${handshake.model})\n`,
        );
        return {
          status: "configured",
          selected,
          configPath: path.join(homeDir, ".config", "nexus", "config.json"),
          candidates: [selected],
        };
      }
      if (handshake.status === "pin_mismatch") {
        output.write(`${handshake.message}\n`);
      } else if (handshake.status === "untrusted_tls") {
        output.write(`Skipped untrusted TLS endpoint ${handshake.hostPort}.\n`);
      } else if (handshake.status === "declined" || handshake.status === "auth_missing" || handshake.status === "not_saved" || handshake.status === "error") {
        output.write(`${formatDiagnosticForOutput(handshake.message)}\n`);
      }
    } finally {
      readerForHandshake?.close();
    }
  }

  const candidates = await detectAvailableProviders({
    localCandidates: options.localCandidates,
    timeoutMs: options.timeoutMs ?? 250,
    env,
  });

  if (candidates.length === 0) {
    if (explicit) {
      output.write(
        "No local LLM servers (Ollama :11434, LM Studio :1234, vLLM :8000) or cloud API keys " +
        "(ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY) were detected.\n" +
        "Start a local server or export a provider API key, then run 'nexus setup' again.\n",
      );
    }
    return { status: "none_found", candidates: [] };
  }

  output.write("\nNexus Setup — detected providers:\n");
  candidates.forEach((candidate, idx) => {
    output.write(`${formatCandidateLine(candidate, idx)}\n`);
  });

  const promptText = `Select a provider [1-${candidates.length}, Enter for 1, q to skip]: `;
  const reader = createLineReader(input, output);
  try {
    for (let attempt = 0; attempt < MAX_PROMPT_ATTEMPTS; attempt++) {
      const answer = await reader.nextLine(promptText);
      if (answer === null) {
        return { status: "skipped", reason: "eof", candidates };
      }
      const trimmed = answer.trim().toLowerCase();
      if (trimmed === "q" || trimmed === "quit" || trimmed === "skip") {
        output.write("Skipped provider setup.\n");
        return { status: "skipped", reason: "user_skipped", candidates };
      }
      const chosenIndex = trimmed === "" ? 0 : (/^\d+$/.test(trimmed) ? Number(trimmed) - 1 : -1);
      if (chosenIndex >= 0 && chosenIndex < candidates.length) {
        const selected = candidates[chosenIndex];
        writeOnboardingConfig(configPath, selected);
        if (selected.kind === "local") {
          const modelPart = selected.model ? ` · ${selected.model}` : "";
          output.write(`Saved ${selected.label} (${selected.endpoint}${modelPart}) to ${configPath}\n`);
        } else if (selected.kind === "gateway") {
          output.write(`Saved ${selected.label} (${selected.endpoint} · ${selected.model}) to ${configPath}\n`);
        } else {
          output.write(`Saved ${selected.label} (using $${selected.credentialEnv}) to ${configPath}\n`);
        }
        return { status: "configured", selected, configPath, candidates };
      }
      output.write(`Invalid selection. Enter a number from 1 to ${candidates.length}, press Enter for 1, or 'q' to skip.\n`);
    }
  } finally {
    reader.close();
  }

  return { status: "skipped", reason: "user_skipped", candidates };
}
