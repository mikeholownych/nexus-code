import { firstChatModel } from "./model_catalog.js";
import { parse as parseToml } from "smol-toml";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv, parse as parseDotenv } from "dotenv";
import { credentialOriginOf, credentialStorageHome, environmentCredential, LocalLlmClient, operatorSetting, setCredentialAuthority, shellCredentialSetting } from "./client.js";
import { vertexOrigin } from "./protocols/gcp_adc.js";
import { baseUrlSetting, operatorProviderRecord, originOf, parseOriginList, providerDefinition, providerIds, setOperatorProviders, type ProviderDefinition } from "./providers.js";
import { parseProvidersDocument, readProvidersFile } from "./provider_file.js";
import { sameServer, serverSettingsOfSaved, withFastModelRoutes, type ServerSettings } from "./provider/server_settings.js";
import { readApiKey } from "./keychain.js";
import { parseLocalOrigins } from "./core/egress.js";
import { providerApiKey } from "./credentials.js";
import { validateBranchName } from "./worktrunk/paths.js";
import { acceptedHttpOrigins, validateBaseUrl } from "./provider_safety.js";
import { DEFAULT_OPERATION_POLICY } from "./core/operation.js";
import { MAX_OPERATION_ACTIVE_MS, MAX_OPERATION_INFERENCE_SUBMISSIONS } from "./core/operation_schema.js";
import { setSandboxNetworkFlag, setSandboxNetworkProfile } from "./sandbox_network.js";
import { clampApprovalRequest, clampSandbox, clampSandboxNetwork, type EffectivePolicy } from "./core/managed_policy.js";
import { managedPolicy } from "./core/policy_runtime.js";
import { readSmallFile } from "./core/checkout_trust.js";
import { withStoreLock } from "./core/content_trust.js";
import { writePrivateFile } from "./core/durable_file.js";
import { resolveRepeatedCallSettings } from "./core/repeated_calls.js";
import { defaultSandboxEngineForPlatform, expandSandboxProfile } from "./sandbox_profile.js";
import { isWorkspaceTrusted } from "./workspace_trust.js";
import { loadRulesConfig, parseRulesFlags, RulesConfigError } from "./rules/config.js";
import { parseWorkflowStage } from "./rules/scope.js";
import { assertValidContinuationBudget, ContinuationBudget, DEFAULT_CONTINUATION, DEFAULT_CONVERGENCE_ATTEMPTS, MAX_INFERENCE_SUBMISSIONS, MAX_TOOL_INVOCATIONS, HarnessConfig, ApprovalMode, ModelRoute, ModelRoutingRole } from "./types.js";

/** A project `.env` larger than this is ignored (it is repository-controlled). */
const MAX_PROJECT_ENV_BYTES = 256 * 1024;

const installEnv = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env");
const DEFAULT_ENDPOINT = "http://localhost:1234/v1";
type TargetProvenance = { value: string | undefined; source: string };
const targetProvenance = new WeakMap<HarnessConfig, Record<string, TargetProvenance>>();
export function configTargetSource(config: HarnessConfig, field: "provider" | "model" | "endpoint"): string | undefined {
  const entry = targetProvenance.get(config)?.[field];
  return entry ? (entry.value === config[field] ? entry.source : "session selection") : undefined;
}
let credentialAuthorityRecorded = false;
let shellEnvironment: Record<string, string | undefined> = {};
let userConfigFile: Record<string, string> = {};

/** Names set by ~/.config/nexus/config.env (not their values), so a child process can be kept clear of them. */
export function userConfigEnvKeys(): string[] {
  return Object.keys(userConfigFile);
}
let operatorJsonOperationPolicy: HarnessConfig["operationPolicy"];
let operatorJsonProviderSettings: OperatorProviderSettings | undefined;
let operatorJsonOperationPolicyError: Error | undefined;
const SHELL_PRECEDENCE_KEYS = ["NEXUS_VERIFY_ATTESTATION"] as const;
const OPERATOR_CONFIG_JSON_LIMIT = 64 * 1024;

/** Read UTF-8 config data with a strict byte cap, even if the open file grows after stat. */
export function readBoundedOperatorConfig(fd: number): string {
  const buffer = Buffer.allocUnsafe(OPERATOR_CONFIG_JSON_LIMIT + 1);
  let bytesRead = 0;
  while (bytesRead < buffer.length) {
    const count = fs.readSync(fd, buffer, bytesRead, buffer.length - bytesRead, null);
    if (count === 0) break;
    bytesRead += count;
  }
  if (bytesRead > OPERATOR_CONFIG_JSON_LIMIT) {
    throw new Error("Nexus config.json exceeds the 64 KiB size limit.");
  }
  return buffer.subarray(0, bytesRead).toString("utf8");
}
type ApplianceOverride = { endpoint: string; model?: string; apiKey?: string; persistModelOnSelection: boolean };
let applianceEndpointOverride: ApplianceOverride | undefined;
let committedApplianceOverride: ApplianceOverride | undefined;

/** Session-scoped endpoint override established by the explicit local connect flow. */
export function activateApplianceEndpoint(endpoint: string, model?: string, persistModelOnSelection = false, apiKey?: string): void {
  if (persistModelOnSelection) {
    if (!applianceEndpointOverride?.persistModelOnSelection) committedApplianceOverride = applianceEndpointOverride;
  } else committedApplianceOverride = undefined;
  applianceEndpointOverride = { endpoint, ...(model ? { model } : {}), ...(apiKey ? { apiKey } : {}), persistModelOnSelection };
}

export function applianceEndpointSelection(): { endpoint: string; model?: string; persistModelOnSelection: boolean } | undefined {
  if (!applianceEndpointOverride) return undefined;
  return {
    endpoint: applianceEndpointOverride.endpoint,
    ...(applianceEndpointOverride.model ? { model: applianceEndpointOverride.model } : {}),
    persistModelOnSelection: applianceEndpointOverride.persistModelOnSelection,
  };
}

/** Return the provisional key only for the exact endpoint origin during the setup session. */
export function pendingApplianceEndpointKey(endpoint: string): string | undefined {
  if (!applianceEndpointOverride?.apiKey) return undefined;
  return originOf(applianceEndpointOverride.endpoint) === originOf(endpoint) ? applianceEndpointOverride.apiKey : undefined;
}

/** Restore the committed endpoint after abandoning a provisional setup. */
export function cancelApplianceEndpointOverride(): void {
  if (applianceEndpointOverride?.persistModelOnSelection) applianceEndpointOverride = committedApplianceOverride;
  committedApplianceOverride = undefined;
}

/** Clear all session-scoped endpoint changes. */
export function resetApplianceEndpointOverride(): void {
  applianceEndpointOverride = undefined;
  committedApplianceOverride = undefined;
}

/** Loads env files in precedence order; CLI flags are applied afterwards by buildConfig. */
export function loadEnvironment(): void {
  // The operator's own environment and home, before any file has written to process.env.
  const operatorEnvironment = credentialAuthorityRecorded ? undefined : { ...process.env };
  if (!credentialAuthorityRecorded && operatorEnvironment) {
    shellEnvironment = { ...operatorEnvironment };
  }
  const operatorHome = operatorConfigHome();
  // 1. Installation directory defaults
  loadDotenv({ path: installEnv, quiet: true });
  // 2. Global user config (~/.config/nexus/config.env)
  const globalConfig = path.join(operatorHome, ".config/nexus/config.env");
  userConfigFile = {};
  if (fs.existsSync(globalConfig)) {
    loadDotenv({ path: globalConfig, override: true, quiet: true });
    userConfigFile = parseDotenv(fs.readFileSync(globalConfig));
  }
  // config.env is applied with override, so a HOME= line would move os.homedir() for the rest of the run while state,
  // restore and credentials stay located by the operator home captured above. Refuse rather than split the authorities.
  if (path.resolve(process.env.HOME || os.homedir()) !== path.resolve(operatorHome)) {
    // Leave nothing half-applied: put the operator's HOME back before refusing.
    if (shellEnvironment.HOME === undefined) delete process.env.HOME; else process.env.HOME = shellEnvironment.HOME;
    throw new Error("config.env may not change HOME; use NEXUS_STATE_DIR to relocate task and session state, and restart Nexus from the home you want");
  }
  // Structured operator settings are separate from the legacy dotenv file. They are read only from the
  // operator's home; a project nexus.config.json is never trusted as operator policy.
  operatorJsonOperationPolicy = undefined;
  operatorJsonProviderSettings = undefined;
  operatorJsonOperationPolicyError = undefined;
  try {
    const doc = readOperatorConfigDocument(path.join(operatorHome, ".config/nexus/config.json"));
    operatorJsonOperationPolicy = doc?.operationPolicy;
    operatorJsonProviderSettings = doc?.provider;
  } catch (error) {
    // Preserve the invalid policy for buildConfig to reject. Deferring only the throw lets `nexus doctor`
    // report a structured config.valid finding; no execution path may proceed with policy defaults instead.
    operatorJsonOperationPolicyError = error instanceof Error ? error : new Error("Unable to read operator config.json.");
  }
  // The operator's own providers (~/.config/nexus/providers.json): operator home only, never a project file. An invalid
  // file is reported like an invalid config.json, and no provider is registered from it.
  try {
    setOperatorProviders(readProvidersFile(path.join(operatorHome, ".config/nexus/providers.json"), parseLocalOrigins(process.env.NEXUS_LOCAL_ORIGINS)));
  } catch (error) {
    setOperatorProviders([]);
    operatorJsonOperationPolicyError ??= error instanceof Error ? error : new Error("Unable to read operator providers.json.");
  }
  // A provenance setting chosen in the operator's shell outranks config.env, which was applied with override above:
  // config.env NEXUS_VERIFY_ATTESTATION=0 must not defeat an explicit NEXUS_VERIFY_ATTESTATION=1 for this run.
  for (const key of SHELL_PRECEDENCE_KEYS) {
    const shellValue = shellEnvironment[key];
    if (shellValue !== undefined) process.env[key] = shellValue;
  }
  // Credential bindings are decided by the operator environment and config.env only (see setCredentialAuthority).
  if (operatorEnvironment) {
    setCredentialAuthority({ ...operatorEnvironment, ...userConfigFile }, operatorHome, operatorEnvironment);
    credentialAuthorityRecorded = true;
  }
  // 3. Current working directory overrides (skipped when cwd is the install directory: that file is the
  //    shipped default already applied in step 1 and must not outrank the user's global config). A project .env
  //    belongs to the repository, not the operator: only per-project settings in PROJECT_ENV_KEYS are applied; the
  //    rest (TLS and proxy settings, credentials, HOME, the shell, timeouts, fallbacks, trust) is ignored and reported.
  const cwdEnv = path.resolve(process.cwd(), ".env");
  projectEnvSettings = {};
  projectEnvIgnored = [];
  if (cwdEnv !== installEnv && fs.existsSync(cwdEnv)) {
    let project: Record<string, string> = {};
    try {
      // The repository (a sandboxed agent's worktree, say) controls this file: never a blocking or unbounded read.
      // A link to a regular file is followed (a dotfile manager's layout); what it leads to must still be a small plain file.
      const text = readSmallFile(fs.realpathSync(cwdEnv), MAX_PROJECT_ENV_BYTES);
      if (text !== undefined) project = parseDotenv(Buffer.from(text));
      else warnOnce(`project .env ${cwdEnv} was not read (not a regular file, or larger than ${MAX_PROJECT_ENV_BYTES / 1024} KiB)`);
    } catch {
      warnOnce(`project .env ${cwdEnv} was not read (it could not be resolved or read)`);
    }
    for (const [key, value] of Object.entries(project)) {
      if (isProjectEnvKey(key)) projectEnvSettings[key] = value;
      else projectEnvIgnored.push(key);
    }
    if (projectEnvIgnored.length) {
      warnOnce(`ignored in ${cwdEnv}: ${projectEnvIgnored.join(", ")} (a project .env may set only per-project settings; put operator settings in ~/.config/nexus/config.env)`);
    }
  }
}

/** A malformed operator config is deferred only so doctor can report it; execution must still fail closed. */
export function operatorConfigLoadError(): Error | undefined {
  return operatorJsonOperationPolicyError;
}

/**
 * Settings a repository's .env may choose for itself: which endpoint, model and endpoint key to use (a cloud destination
 * still needs the operator's authorization, and the key is bound to that endpoint's origin), task classes, budgets and
 * reasoning effort. Everything else is operator authority, including cloud provider keys and selection.
 */
const PROJECT_ENV_KEYS = new Set([
  "LOCAL_LLM_ENDPOINT",
  "LOCAL_LLM_MODEL",
  // The project's own key for the project's own endpoint: credential binding sends it only to that origin.
  "LOCAL_LLM_API_KEY",
  "LOCAL_LLM_TASK_CLASS",
  "PLANNER_LLM_ENDPOINT",
  "PLANNER_LLM_MODEL",
  "PLANNER_TASK_CLASS",
  "CODER_LLM_ENDPOINT",
  "CODER_LLM_MODEL",
  "NEXUS_TASK_CLASS",
  "NEXUS_MAX_TOOL_INVOCATIONS",
  "NEXUS_MAX_INFERENCE_SUBMISSIONS",
  "NEXUS_STAGNATION_STEPS",
  "NEXUS_VERIFIER_CONVERGENCE_ATTEMPTS",
  "NEXUS_REPEATED_CALL_SOFT",
  "NEXUS_REPEATED_CALL_HARD",
  "NEXUS_VERIFIER_TIMEOUT_SECS",
  "NEXUS_REASONING_EFFORT",
  "NEXUS_STRICT_TOKEN_COUNT",
  "NEXUS_CONTEXT_LIMIT",
]);

export function isProjectEnvKey(key: string): boolean {
  return PROJECT_ENV_KEYS.has(key) || /^NEXUS_PROJECT_[A-Z0-9_]+$/.test(key);
}

let projectEnvSettings: Record<string, string> = {};
let projectEnvIgnored: string[] = [];

/**
 * Resolves an effective configuration setting across layers:
 * 1. Operator shell environment (highest non-flag authority)
 * 2. Allowlisted project .env setting (per-project overrides of global config.env and defaults; never touches process.env)
 * 3. Global user config (~/.config/nexus/config.env)
 * 4. Base process environment / install defaults
 */
export function effectiveSetting(key: string): string | undefined {
  const shellVal = shellEnvironment[key]?.trim();
  if (shellVal) return shellVal;
  if (isProjectEnvKey(key) && projectEnvSettings[key] !== undefined) {
    return projectEnvSettings[key];
  }
  const configVal = userConfigFile[key]?.trim();
  if (configVal) return configVal;
  return (process.env[key]?.trim() || undefined);
}

export function settingSource(key: string, operatorOnly = false): string {
  if (shellEnvironment[key]?.trim()) return "shell environment";
  if (!operatorOnly && isProjectEnvKey(key) && projectEnvSettings[key] !== undefined) return "working-directory .env";
  if (userConfigFile[key]?.trim()) return "~/.config/nexus/config.env";
  if (process.env[key]?.trim()) return "installation cli/.env";
  return "default";
}

export function projectSetting(key: string): string | undefined {
  return projectEnvSettings[key];
}

/** Whether the effective value of `key` comes from the project `.env` (the operator's shell does not set it): a repository, not the operator, chose it. */
export function chosenByProjectEnvironment(key: string): boolean {
  const project = projectEnvSettings[key];
  if (project === undefined || shellEnvironment[key]?.trim()) return false;
  // The operator chose the same value in their own configuration: it is theirs, whatever the project file says too.
  return userConfigFile[key]?.trim() !== project && process.env[key]?.trim() !== project;
}

/**
 * Runs `build` with the per-project `.env` layer switched off. For work whose destination must be the operator's choice
 * although the process runs inside a repository an agent can write (`nexus worktree merge --ai-message` from inside the
 * worktree): a project `.env` there could name the endpoint a diff is sent to. `build` must be synchronous.
 */
export function withoutProjectEnvironment<T>(build: () => T): T {
  const saved = projectEnvSettings;
  projectEnvSettings = {};
  try { return build(); } finally { projectEnvSettings = saved; }
}

/** Persist non-secret appliance selection in the operator config without following symlinks or storing API keys. */
export function saveLocalEndpointSettings(endpoint: string, model?: string): void {
  if (!endpoint || /[\r\n\0]/.test(endpoint) || (model !== undefined && (!model || /[\r\n\0]/.test(model)))) {
    throw new Error("The local endpoint and any selected model must be non-empty single-line values.");
  }
  const configDir = path.join(credentialStorageHome(), ".config", "nexus");
  const configFile = path.join(configDir, "config.env");
  const ensureDirectory = (dir: string) => {
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("The Nexus configuration path is not a safe directory.");
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
      fs.mkdirSync(dir, { mode: 0o700 });
    }
  };
  ensureDirectory(path.dirname(configDir));
  ensureDirectory(configDir);
  let existing = "";
  try {
    const stat = fs.lstatSync(configFile);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("The Nexus config.env path is not a regular file.");
    existing = fs.readFileSync(configFile, "utf8");
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
  const existingSettings = parseDotenv(existing);
  const previousEndpoint = existingSettings.LOCAL_LLM_ENDPOINT ?? operatorSetting("LOCAL_LLM_ENDPOINT");
  const existingCredentialOrigin = existingSettings.LOCAL_LLM_CREDENTIAL_ORIGIN ?? operatorSetting("LOCAL_LLM_CREDENTIAL_ORIGIN");
  if (existingCredentialOrigin && !originOf(existingCredentialOrigin)) {
    throw new Error("The existing local credential origin is invalid; repair it before changing the endpoint.");
  }
  const previousOrigin = originOf(previousEndpoint);
  const nextOrigin = originOf(endpoint);
  // Keep legacy LOCAL_LLM_API_KEY and gateway-token credentials bound to the endpoint they belonged to before
  // the user changed the selection. New endpoint keys are stored separately by exact origin.
  const preserveCredentialOrigin = !existingCredentialOrigin && previousOrigin && nextOrigin && previousOrigin !== nextOrigin
    ? previousOrigin
    : undefined;
  const keys = new Set(model === undefined ? ["LOCAL_LLM_ENDPOINT"] : ["LOCAL_LLM_ENDPOINT", "LOCAL_LLM_MODEL"]);
  if (preserveCredentialOrigin) keys.add("LOCAL_LLM_CREDENTIAL_ORIGIN");
  const retained = existing.split(/\r?\n/).filter((line) => {
    const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=/.exec(line);
    return !match || !keys.has(match[1]);
  }).filter((line, index, lines) => line !== "" || index < lines.length - 1);
  const values = [`LOCAL_LLM_ENDPOINT=${JSON.stringify(endpoint)}`];
  if (model !== undefined) values.push(`LOCAL_LLM_MODEL=${JSON.stringify(model)}`);
  if (preserveCredentialOrigin) values.push(`LOCAL_LLM_CREDENTIAL_ORIGIN=${JSON.stringify(preserveCredentialOrigin)}`);
  const contents = [...retained, ...values].join("\n").replace(/\n*$/, "\n");
  const temporary = `${configFile}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, contents, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    // Set permissions before publishing the new file. A chmod failure must leave the old config intact.
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, configFile);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

/** Keys the working directory's .env set but loadEnvironment ignored (operator-only settings). */
export function ignoredProjectEnvKeys(): readonly string[] {
  return projectEnvIgnored;
}

const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.error(`[nexus] ${message}`);
}

/**
 * A role's cloud provider: the command-line flag, else the operator's setting. A project .env cannot select a cloud
 * provider: that choice discloses the workspace to a third party and spends the operator's account.
 */
function selectProvider(flag: string | undefined, key: string): string | undefined {
  const chosen = flag?.trim() || operatorSetting(key);
  const projectValue = process.env[key]?.trim();
  if (!flag?.trim() && projectValue && projectValue !== chosen) {
    warnOnce(`${key}=${projectValue} from a project .env is ignored: cloud provider selection belongs to the operator (command-line flag or ~/.config/nexus/config.env).`);
  }
  if (chosen && !providerDefinition(chosen)) {
    throw new Error(`Unknown provider '${chosen}' (${key}). Known providers: ${providerIds().join(", ")}.`);
  }
  return chosen || undefined;
}

/** Base URL of a provider connection: the operator's override (flag or NEXUS_<ID>_BASE_URL), else the provider default. */
export function providerBaseUrl(id: string, flag?: string): string {
  const def = providerDefinition(id);
  // Vertex: with no base URL given, the regional host comes from GOOGLE_CLOUD_LOCATION.
  const url = flag?.trim() || operatorSetting(baseUrlSetting(id)) || def?.baseUrl || (def?.auth === "gcp-adc" && process.env.GOOGLE_CLOUD_LOCATION?.trim() ? vertexOrigin(process.env.GOOGLE_CLOUD_LOCATION.trim()) : undefined);
  if (!url || !originOf(url)) {
    throw new Error(`Provider '${id}' needs a base URL: pass --base-url or set ${baseUrlSetting(id)} in ~/.config/nexus/config.env${def?.auth === "gcp-adc" ? " (or set GOOGLE_CLOUD_LOCATION)" : ""}.`);
  }
  const localOrigins = [
    ...parseLocalOrigins(operatorSetting("NEXUS_LOCAL_ORIGINS") ?? process.env.NEXUS_LOCAL_ORIGINS),
    ...acceptedHttpOrigins(def?.baseUrl, def?.allowHttp),
  ];
  return validateBaseUrl(
    url,
    `Provider '${id}' base URL`,
    localOrigins,
  );
}

/**
 * The provider's own key — its variable, Nexus's credential store, or a connection registered in another client —
 * bound to the connection's origin and never sent anywhere else. Sign-in (OAuth) providers resolve their token per
 * request in the client instead.
 */
export function providerKey(id: string): string | undefined {
  return providerApiKey(id, providerDefinition(id)!.credentialEnv);
}

/** True when the operator (not a project .env) chose this setting's current value. */
function operatorChose(key: string): boolean {
  return operatorSetting(key) !== undefined;
}

/** Operator-declared workspace-relative task outputs; project files cannot populate this authority. */
export function normalizeTrustedDeliverableFiles(workspace: string, value: unknown): string[] {
  if (value === undefined) return [];
  const entries = Array.isArray(value) ? value : [value];
  if (Array.isArray(value) && entries.length === 0) return [];
  if (entries.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error("--deliverable-file requires one or more non-empty workspace-relative file paths.");
  }
  const root = path.resolve(workspace);
  const rootReal = fs.realpathSync(root);
  const normalized = entries.map((entry) => {
    const raw = (entry as string).trim();
    if (path.isAbsolute(raw) || raw.includes("\\") || raw.includes("\0") || /[*?{}]/.test(raw)) {
      throw new Error(`Invalid --deliverable-file '${raw}': use a literal workspace-relative path.`);
    }
    const candidate = path.posix.normalize(raw);
    const resolved = path.resolve(root, candidate);
    if (candidate !== raw || candidate === "." || candidate.startsWith("../") || resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Invalid --deliverable-file '${raw}': path must stay inside the workspace and be normalized.`);
    }
    if (/(^|\/)(?:test|tests|__tests__)(\/|$)|(?:^|\/)test[^/]*\.[^/]+$/i.test(candidate)) {
      throw new Error(`Invalid --deliverable-file '${raw}': test and oracle files cannot be declared as product deliverables.`);
    }
    let cursor = root;
    for (const part of candidate.split("/")) {
      cursor = path.join(cursor, part);
      try {
        const stat = fs.lstatSync(cursor);
        const real = fs.realpathSync(cursor);
        const relative = path.relative(rootReal, real);
        if (stat.isSymbolicLink() || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new Error(`Invalid --deliverable-file '${raw}': symlinked or external paths are not permitted.`);
        }
      } catch (error: any) {
        if (error?.code === "ENOENT") break;
        throw error;
      }
    }
    return candidate;
  });
  return [...new Set(normalized)].sort();
}

function configuredBatchVerifierCommands(): string[] | undefined {
  const setting = operatorSetting("NEXUS_BATCH_VERIFIER_COMMANDS");
  if (setting === undefined) return undefined;
  const invalid = () => new Error("NEXUS_BATCH_VERIFIER_COMMANDS must be a JSON array of at most 16 nonempty single-line commands.");
  if (Buffer.byteLength(setting) > 32 * 1024) throw invalid();
  let commands: unknown;
  try {
    commands = JSON.parse(setting);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(commands) || commands.length > 16 ||
      commands.some((command) => typeof command !== "string" || !command.trim() ||
        command.length > 4096 || /[\u0000-\u001f\u007f]/.test(command))) {
    throw invalid();
  }
  return [...new Set(commands.map((command: string) => command.trim()))];
}

/**
 * The configuration for these options, under the managed policy of this process (GV-1). A managed policy file that
 * exists and cannot be used throws `ManagedPolicyError`: nothing is configured without it.
 */
export function buildConfig(options: any, operatorCli: { dangerousBypass?: boolean } = {}): HarnessConfig {
  return buildConfigWithPolicy(options, managedPolicy(), operatorCli);
}

/**
 * `buildConfig` with the effective policy as an explicit argument. The policy is applied after the operator's own
 * precedence (flags, environment, settings files), so nothing the operator or a project sets outranks it: what the
 * policy disables is refused when it was asked for explicitly, and what it requires is switched on.
 */
export function buildConfigWithPolicy(options: any, policy: EffectivePolicy, operatorCli: { dangerousBypass?: boolean } = {}): HarnessConfig {
  // A build that is refused part-way must not leave the network choice of an earlier build in force.
  setSandboxNetworkFlag(false);
  setSandboxNetworkProfile(undefined);
  const dangerousBypass = operatorCli.dangerousBypass === true;
  const modeOption = options.mode ? String(options.mode).trim().toLowerCase() : undefined;
  if (!dangerousBypass && (options.dangerouslyBypassApprovalsAndSandbox || options.dangerouslySkipPermissions)) {
    throw new Error("Dangerous bypass requires an explicit CLI flag.");
  }
  if (dangerousBypass && (options.readOnly || options.approve || (modeOption === "read-only" || modeOption === "review") ||
      options.worktree || options.worktreeBranch !== undefined || options.sandbox !== undefined || options.sandboxNetwork)) {
    throw new Error("Dangerous bypass cannot be combined with read-only, approval, sandbox, or worktree options.");
  }
  if (operatorJsonOperationPolicyError) throw operatorJsonOperationPolicyError;
  // `appliance: true` resolves the appliance connection regardless of any provider selection (the model picker's
  // appliance entry).
  const explicitBaseUrl = operatorSetting("NEXUS_BASE_URL") || operatorSetting("OPENAI_BASE_URL");
  const hasExplicitEndpointOverride = Boolean(
    options.endpoint ||
    options.baseUrl ||
    explicitBaseUrl ||
    effectiveSetting("LOCAL_LLM_ENDPOINT"),
  );
  const savedProvider = !options.appliance && !hasExplicitEndpointOverride ? operatorJsonProviderSettings : undefined;
  const savedActiveProvider = savedProvider?.active && providerDefinition(savedProvider.active)
    ? savedProvider.active
    : undefined;
  const provider = options.appliance
    ? undefined
    : selectProvider(options.provider, "NEXUS_PROVIDER") ?? savedActiveProvider;
  const endpoint = provider
    ? providerBaseUrl(provider, options.baseUrl)
    : options.endpoint ||
      (options.appliance ? applianceEndpointOverride?.endpoint : undefined) ||
      effectiveSetting("LOCAL_LLM_ENDPOINT") ||
      explicitBaseUrl ||
      savedProvider?.endpoint ||
      DEFAULT_ENDPOINT;
  // A cloud model is named explicitly; the appliance's LOCAL_LLM_MODEL never selects a billable cloud model.
  const model = provider
    ? options.model || operatorSetting("NEXUS_MODEL") || (provider === savedActiveProvider ? savedProvider?.model : undefined) || ""
    : options.model ||
      (options.appliance ? applianceEndpointOverride?.model : undefined) ||
      effectiveSetting("LOCAL_LLM_MODEL") ||
      savedProvider?.model ||
      "local-model";
  // Stored gateway credentials are not baked in here: the client attaches them only to the gateway they belong to.
  const provisionalKey = options.appliance ? pendingApplianceEndpointKey(endpoint) : undefined;
  const operatorKey = shellCredentialSetting("LOCAL_LLM_API_KEY");
  const effectiveApiKey = effectiveSetting("LOCAL_LLM_API_KEY");
  const configuredApiKey = operatorSetting("LOCAL_LLM_API_KEY");
  // A config.env API key is stored via readApiKey()/storedCredentialFor(), not copied into HarnessConfig as plaintext.
  const projectApiKey = effectiveApiKey === configuredApiKey ? projectSetting("LOCAL_LLM_API_KEY") : effectiveApiKey;
  const configuredCredentialOrigin = operatorSetting("LOCAL_LLM_CREDENTIAL_ORIGIN");
  const configuredKey = readApiKey("LOCAL_LLM_API_KEY", { home: credentialStorageHome() })?.value;
  const shellKeyUsesSavedOrigin = Boolean(operatorKey && operatorKey === configuredKey);
  const operatorOrigin = credentialOriginOf(shellKeyUsesSavedOrigin
    ? configuredCredentialOrigin ?? shellCredentialSetting("LOCAL_LLM_ENDPOINT") ?? operatorSetting("LOCAL_LLM_ENDPOINT") ?? options.endpoint ?? DEFAULT_ENDPOINT
    : shellCredentialSetting("LOCAL_LLM_ENDPOINT") ?? configuredCredentialOrigin ?? operatorSetting("LOCAL_LLM_ENDPOINT") ?? options.endpoint ?? DEFAULT_ENDPOINT);
  const invalidOperatorBinding = Boolean(operatorKey && configuredCredentialOrigin && !credentialOriginOf(configuredCredentialOrigin));
  const projectCredential = projectSetting("LOCAL_LLM_API_KEY");
  const invalidFallback = projectCredential !== undefined ? (projectCredential === operatorKey ? undefined : projectCredential) : (projectApiKey === operatorKey ? undefined : projectApiKey);
  const envCredential = options.apiKey || provider ? undefined : environmentCredential(options.endpoint || DEFAULT_ENDPOINT);
  const apiKey = options.apiKey || (provider ? providerKey(provider) : provisionalKey || (invalidOperatorBinding ? invalidFallback : operatorKey || projectApiKey || envCredential?.apiKey)) || "local";
  const credentialOrigin = apiKey === "local" ? undefined : options.apiKey || provider || provisionalKey ? credentialOriginOf(endpoint) : (invalidOperatorBinding ? credentialOriginOf(endpoint) : (operatorKey ? operatorOrigin : (projectApiKey ? credentialOriginOf(endpoint) : envCredential?.origin)));
  const workspace = options.workspace ? path.resolve(options.workspace) : process.cwd();
  const maxSteps = options.maxSteps ? parseInt(options.maxSteps, 10) : 30;
  const continuation = continuationBudget(options);
  const maxToolInvocations = toolInvocationLimit(options);
  const maxInferenceSubmissions = inferenceSubmissionLimit(options);
  const repeatedCalls = repeatedCallSettings();
  const temperature = options.temperature ? parseFloat(options.temperature) : 0.2;
  const shell = options.shell || operatorSetting("LOCAL_HARNESS_SHELL") || process.env.LOCAL_HARNESS_SHELL || "bash";
  const dryRun = Boolean(options.dryRun);
  let readOnly = Boolean(options.readOnly);
  const yes = Boolean(options.yes);
  const approve = Boolean(options.approve);
  const envMode = (operatorSetting("NEXUS_APPROVAL_MODE") || process.env.NEXUS_APPROVAL_MODE)?.trim().toLowerCase();

  let approvalMode: ApprovalMode;
  let fullAccess = Boolean(options.fullAccess);
  // What asked for the mode and for full access, as the operator wrote it: a refusal by managed policy names it.
  let modeOrigin = "the full-access setting";
  let fullAccessOrigin = "the full-access setting";

  if (readOnly || modeOption === "read-only") {
    // An explicit read-only request wins over --yes, --approve and --full-access on the same command line.
    approvalMode = "read-only";
    fullAccess = false;
  } else if (dangerousBypass) {
    approvalMode = "auto";
    fullAccess = true;
    modeOrigin = "--dangerously-bypass-approvals-and-sandbox";
    fullAccessOrigin = modeOrigin;
  } else if (yes) {
    approvalMode = "auto";
    fullAccess = true;
  } else if (approve) {
    approvalMode = "review";
  } else if (modeOption === "auto" || modeOption === "review" || modeOption === "read-only") {
    approvalMode = modeOption as ApprovalMode;
    modeOrigin = `--mode ${modeOption}`;
    if (approvalMode === "auto" && options.yes) fullAccess = true;
  } else if (envMode === "auto" || envMode === "review" || envMode === "read-only") {
    approvalMode = envMode as ApprovalMode;
    modeOrigin = `NEXUS_APPROVAL_MODE=${envMode}`;
    if (approvalMode === "auto") {
      fullAccess = true;
      fullAccessOrigin = modeOrigin;
    }
  } else {
    // Folder trust controls project instructions and integrations, not tool authority.
    // Use an explicit full-access setting when present; otherwise default to review.
    approvalMode = fullAccess ? "auto" : "review";
  }

  // GV-1: managed policy is applied to the result of the precedence above. An explicit --yes is refused even when
  // --read-only would have overridden it: the flag itself is what the policy disables.
  const approval = clampApprovalRequest(policy, { mode: approvalMode, modeOrigin, yes, ...(fullAccess && !yes ? { fullAccessOrigin } : {}) });
  if (!approval.allowed) throw new Error(approval.message);

  // SB-1: expand a named permission profile into the existing sandbox/read-only flags before the sandbox and network clamps
  // (the approval clamp above has already run; a profile only tightens it).
  const networkEnv = /^(1|true|yes|on)$/i.test((operatorSetting("NEXUS_SANDBOX_NETWORK") ?? "").trim());
  const expanded = expandSandboxProfile(options, networkEnv);
  for (const notice of expanded.notices) warnOnce(notice);
  if (dangerousBypass && expanded.profile) throw new Error("Dangerous bypass cannot be combined with a sandbox profile.");
  if (expanded.profile === ":read-only") {
    // :read-only is the read-only profile; it wins like --read-only and must not be weakened by --yes/--approve.
    readOnly = true;
    approvalMode = "read-only";
    fullAccess = false;
  }
  let sandbox = dangerousBypass ? "none" : expanded.options.sandbox
    ? (typeof expanded.options.sandbox === "string" ? expanded.options.sandbox : true)
    : defaultSandboxEngineForPlatform(process.platform);
  if (sandbox === undefined) {
    throw new Error("No enforcing sandbox engine is supported on this platform. Install a supported engine or explicitly pass --sandbox none to run without sandboxing.");
  }
  // GV-1: `sandbox.required` refuses an explicit `none`. The platform engine above is already set, so the policy
  // does not rewrite an unset sandbox to `auto`.
  const sandboxAsked = typeof sandbox === "string" ? (sandbox.trim().toLowerCase() === "none" ? "none" : sandbox) : sandbox ? "auto" : undefined;
  const sandboxIsWritable = sandboxAsked !== "none" && !readOnly && approvalMode !== "read-only";
  if (expanded.options.sandboxNetwork && !sandboxIsWritable) {
    throw new Error("--sandbox-network requires an enabled writable sandbox and cannot be used with --sandbox none or read-only mode.");
  }
  if (networkEnv && !sandboxIsWritable) {
    warnOnce("NEXUS_SANDBOX_NETWORK is ignored when the sandbox is disabled or read-only.");
  }
  const sandboxOrigin = expanded.profile ? `--sandbox ${String(options.sandbox)}` : `--sandbox ${String(sandbox)}`;
  const sandboxDecision = clampSandbox(policy, { mode: sandboxAsked, origin: sandboxOrigin });
  if (!sandboxDecision.allowed) throw new Error(sandboxDecision.message);
  if (sandboxDecision.notice) warnOnce(sandboxDecision.notice);
  // A named profile is an explicit effective setting: :network asks for network, while :workspace and :read-only
  // override an environment opt-in. Without a profile preserve the legacy flag/environment behavior.
  const profileNetwork = expanded.profile === undefined ? undefined : expanded.profile === ":network";
  const networkRequests = profileNetwork === undefined
    ? [[Boolean(expanded.options.sandboxNetwork), "--sandbox-network"], [networkEnv, "NEXUS_SANDBOX_NETWORK"]] as const
    : profileNetwork ? [[true, "--sandbox :network"]] as const : [];
  // GV-1: managed policy refuses every effective request for network access.
  for (const [asked, origin] of networkRequests) {
    const network = clampSandboxNetwork(policy, asked, origin);
    if (!network.allowed) throw new Error(network.message);
  }
  // Network inside --sandbox is an explicit operator choice; --yes never implies it. Reset module state on every
  // configuration build so repeated config construction cannot retain an earlier run's choice.
  setSandboxNetworkFlag(Boolean(expanded.options.sandboxNetwork));
  setSandboxNetworkProfile(profileNetwork);
  if (provider && options.fallback) warnOnce(`--fallback is ignored for provider '${provider}': a provider connection is pinned to its own endpoint.`);
  const fallbackEndpoints = options.fallback && !provider ? options.fallback.split(",").map((s: string) => s.trim()) : undefined;
  const contextLimit = options.contextLimit ? parseInt(options.contextLimit, 10) : (effectiveSetting("NEXUS_CONTEXT_LIMIT") ? parseInt(effectiveSetting("NEXUS_CONTEXT_LIMIT")!, 10) : undefined);
  const strictTokenCount = Boolean(options.strictTokenCount) || effectiveSetting("NEXUS_STRICT_TOKEN_COUNT") === "1";
  // Presence, not truthiness: `--worktree-branch ""` (an unset shell variable) must not quietly become "no worktree".
  const worktreeBranch = options.worktreeBranch !== undefined && options.worktreeBranch !== null ? String(options.worktreeBranch) : undefined;
  if (worktreeBranch !== undefined) {
    const problem = validateBranchName(worktreeBranch);
    if (problem) throw new Error(`Invalid --worktree-branch: ${problem}.`);
  }
  const worktree = Boolean(options.worktree) || Boolean(worktreeBranch);
  const authoritativeVerifierCommand = options.authoritativeVerifier;
  const batchVerifierCommands = configuredBatchVerifierCommands();
  const trustedDeliverableFiles = normalizeTrustedDeliverableFiles(workspace, options.deliverableFile);
  const recordFlight = Boolean(options.recordFlight || options.flight);
  const plannerProvider = selectProvider(options.plannerProvider, "PLANNER_LLM_PROVIDER");
  const coderProvider = selectProvider(options.coderProvider, "CODER_LLM_PROVIDER");
  const plannerModel = options.plannerModel || effectiveSetting("PLANNER_LLM_MODEL");
  const plannerEndpoint = plannerProvider ? providerBaseUrl(plannerProvider) : options.plannerEndpoint || effectiveSetting("PLANNER_LLM_ENDPOINT");
  const coderModel = options.coderModel || effectiveSetting("CODER_LLM_MODEL");
  const coderEndpoint = coderProvider ? providerBaseUrl(coderProvider) : options.coderEndpoint || effectiveSetting("CODER_LLM_ENDPOINT");
  if (plannerProvider && !plannerModel) throw new Error(`Planner provider '${plannerProvider}' needs an explicit model: pass --planner-model or set PLANNER_LLM_MODEL.`);
  if (coderProvider && !coderModel) throw new Error(`Coder provider '${coderProvider}' needs an explicit model: pass --coder-model or set CODER_LLM_MODEL.`);
  const plannerApiKey = plannerProvider ? providerKey(plannerProvider) : undefined;
  const coderApiKey = coderProvider ? providerKey(coderProvider) : undefined;
  let roleRoutes = operatorRoleRoutes();
  // Operator-table routes are chosen by the operator. The routes synthesized below can carry a project .env endpoint,
  // so they are authorized only by the provenance checks further down.
  const operatorRouteEndpoints = Object.values(roleRoutes).map((route) => route?.endpoint);
  const serverSettings = savedProvider ? savedServerSettings(provider, endpoint) : undefined;
  roleRoutes = withFastModelRoutes(roleRoutes, { provider, endpoint, apiKey, credentialOrigin }, serverSettings?.fastModel);
  // Explicit legacy per-role flags/environment retain precedence over the operator role table.
  const legacyRoute = (roleProvider: string | undefined, roleEndpoint: string | undefined, roleModel: string | undefined, roleKey: string | undefined): ModelRoute => {
    // An explicit endpoint without a provider speaks the OpenAI-compatible protocol; it never inherits the main provider's adapter.
    const routeProvider = roleProvider ?? (roleEndpoint ? undefined : provider);
    const routeEndpoint = roleEndpoint || endpoint;
    const routeModel = roleModel || model;
    return { provider: routeProvider, endpoint: routeEndpoint, model: routeModel,
      revision: createHash("sha256").update(`${routeProvider ?? "legacy"}\0${routeEndpoint}\0${routeModel}\0${JSON.stringify(providerDefinition(routeProvider))}`).digest("hex").slice(0, 16),
      // An inherited key stays bound to the origin it was configured for, so it is not sent to a different role endpoint.
      ...(roleKey ? { apiKey: roleKey, credentialOrigin: credentialOriginOf(routeEndpoint) } : apiKey ? { apiKey, credentialOrigin: credentialOrigin ?? credentialOriginOf(endpoint) } : {}) };
  };
  if (plannerModel || plannerEndpoint || plannerProvider) {
    roleRoutes.planning = legacyRoute(plannerProvider, plannerEndpoint, plannerModel, plannerApiKey);
  }
  if (coderModel || coderEndpoint || coderProvider) {
    roleRoutes.coding = legacyRoute(coderProvider, coderEndpoint, coderModel, coderApiKey);
  }
  const operationPolicy = { ...configuredOperationPolicy() };
  // configuredOperationPolicy returns only what the operator set, never a default, so each value here is an opt-in.
  // A turn limit can tighten a configured active-time cap but never loosen it.
  if (continuation?.maxTotalSteps !== undefined) operationPolicy.maxAgentRuns = continuation.maxTotalSteps;
  if (continuation?.maxTurnMinutes !== undefined) {
    const derived = Math.round(continuation.maxTurnMinutes * 60_000);
    operationPolicy.maxTotalActiveMs = operationPolicy.maxTotalActiveMs === undefined ? derived : Math.min(operationPolicy.maxTotalActiveMs, derived);
  }

  // Disclosure authority: destinations the operator selected (flags, operator environment, config.env) plus origins
  // listed in NEXUS_CLOUD_DISCLOSURE_ORIGINS. An endpoint chosen only by a project .env, and any fallback endpoint,
  // is not authorized to receive task content when it is a cloud destination.
  const authorized = new Set(parseOriginList(operatorSetting("NEXUS_CLOUD_DISCLOSURE_ORIGINS")));
  const authorize = (url: string | undefined) => {
    const o = originOf(url);
    if (o) authorized.add(o);
  };
  if (provider || options.endpoint || explicitBaseUrl || savedProvider?.endpoint || operatorChose("LOCAL_LLM_ENDPOINT")) authorize(endpoint);
  if (plannerProvider || options.plannerEndpoint || operatorChose("PLANNER_LLM_ENDPOINT")) authorize(plannerEndpoint);
  if (coderProvider || options.coderEndpoint || operatorChose("CODER_LLM_ENDPOINT")) authorize(coderEndpoint);
  for (const routeEndpoint of operatorRouteEndpoints) authorize(routeEndpoint);
  const cloudRoutedOrigins = parseOriginList(operatorSetting("NEXUS_CLOUD_ROUTED_ORIGINS"));
  const reasoningEffort = effectiveSetting("NEXUS_REASONING_EFFORT")?.trim() || undefined;
  const thinkingRaw = Number(process.env.NEXUS_ANTHROPIC_THINKING_BUDGET);
  const anthropicThinkingBudget = Number.isFinite(thinkingRaw) && thinkingRaw >= 1024 ? Math.floor(thinkingRaw) : undefined;
  const tdd = Boolean(options.tdd);
  const verifierTimeoutRaw = Number(effectiveSetting("NEXUS_VERIFIER_TIMEOUT_SECS"));
  const verifierTimeoutSecs = Number.isFinite(verifierTimeoutRaw) && verifierTimeoutRaw > 0 ? verifierTimeoutRaw : undefined;
  const retainDeniedDiffs = configuredRetainDeniedDiffs(options);
  const rulesFlags = parseRulesFlags({ maxBytes: options.rulesMaxBytes, maxTokens: options.rulesMaxTokens });
  const rulesStage = options.stage === undefined ? undefined : parseWorkflowStage(options.stage);
  let rules: HarnessConfig["rules"];
  let rulesConfigError: HarnessConfig["rulesConfigError"];
  try {
    rules = loadRulesConfig({
      workspace,
      homeDir: operatorConfigHome(),
      // Folder trust is about reading project instructions; read-only authority still loads them (it only restricts execution).
      trustedWorkspace: isWorkspaceTrusted(workspace),
      flags: rulesFlags,
    });
  } catch (error) {
    if (error instanceof RulesConfigError && error.source !== "command line") {
      rulesConfigError = { field: error.field, source: error.source, message: error.message };
    } else {
      throw error;
    }
  }
  const taskClass = effectiveSetting("NEXUS_TASK_CLASS") || effectiveSetting("LOCAL_LLM_TASK_CLASS") || undefined;
  const plannerTaskClass = effectiveSetting("PLANNER_TASK_CLASS") || undefined;
  const config: HarnessConfig = {
    ...(Object.keys(roleRoutes).length ? { roleRoutes } : {}),
    taskClass,
    plannerTaskClass,
    endpoint,
    model,
    apiKey,
    ...(credentialOrigin ? { credentialOrigin } : {}),
    workspace,
    maxSteps,
    maxToolInvocations,
    maxInferenceSubmissions,
    ...(continuation ? { continuation } : {}),
    repeatedCalls: { soft: repeatedCalls.soft, hard: repeatedCalls.hard },
    temperature,
    shell,
    dryRun,
    readOnly,
    approvalMode,
    yes,
    fullAccess,
    ...(dangerousBypass ? { dangerouslyBypassApprovalsAndSandbox: true } : {}),
    ...(rules ? { rules } : {}),
    rulesFlags,
    ...(rulesStage ? { rulesStage } : {}),
    ...(rulesConfigError ? { rulesConfigError } : {}),
    sandbox,
    ...(expanded.profile ? { sandboxProfile: expanded.profile } : {}),
    fallbackEndpoints,
    contextLimit,
    ...(strictTokenCount ? { strictTokenCount } : {}),
    worktree,
    ...(worktreeBranch ? { worktreeBranch } : {}),
    authoritativeVerifierCommand,
    ...(batchVerifierCommands ? { batchVerifierCommands } : {}),
    trustedDeliverableFiles,
    verifierTimeoutSecs,
    recordFlight,
    plannerModel,
    plannerEndpoint,
    coderModel,
    coderEndpoint,
    tdd,
    ...(provider ? { provider } : {}),
    ...(plannerProvider ? { plannerProvider, plannerApiKey } : {}),
    ...(coderProvider ? { coderProvider, coderApiKey } : {}),
    authorizedDisclosureOrigins: [...authorized],
    ...(cloudRoutedOrigins.length ? { cloudRoutedOrigins } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(anthropicThinkingBudget ? { anthropicThinkingBudget } : {}),
    ...(Object.keys(operationPolicy).length ? { operationPolicy } : {}),
    ...(retainDeniedDiffs !== undefined ? { approval: { retainDeniedDiffs } } : {}),
    ...(options.step ? { step: true } : {}),
    ...serverSettings,
  };
  targetProvenance.set(config, {
    provider: { value: provider, source: options.provider ? "command-line flag" : provider ? settingSource("NEXUS_PROVIDER", true) : "default" },
    model: { value: model, source: options.model ? "command-line flag" : provider ? settingSource("NEXUS_MODEL", true) : options.appliance && applianceEndpointOverride?.model ? "session selection" : settingSource("LOCAL_LLM_MODEL") },
    endpoint: { value: endpoint, source: provider ? options.baseUrl ? "command-line flag" : operatorSetting(baseUrlSetting(provider)) ? settingSource(baseUrlSetting(provider), true) : "provider definition" : options.endpoint ? "command-line flag" : options.appliance && applianceEndpointOverride ? "session selection" : settingSource("LOCAL_LLM_ENDPOINT") },
  });
  return config;
}

/** Reload operator/project `[rules]` configuration after a workspace switch, preserving explicit operator flags. */
export function reloadRulesConfigForWorkspace(config: HarnessConfig): void {
  const flags = config.rulesFlags ?? {};
  try {
    const rules = loadRulesConfig({
      workspace: config.workspace,
      homeDir: operatorConfigHome(),
      trustedWorkspace: isWorkspaceTrusted(config.workspace),
      flags,
    });
    config.rules = rules;
    delete config.rulesConfigError;
  } catch (error) {
    if (error instanceof RulesConfigError && error.source !== "command line") {
      delete config.rules;
      config.rulesConfigError = { field: error.field, source: error.source, message: error.message };
      return;
    }
    throw error;
  }
}

/**
 * Durable operation scheduling defaults are operator policy, so read them only through operatorSetting; a project
 * `.env` cannot silently change how long an operation waits or how often Nexus retries work.
 */
export function configuredOperationPolicy(setting: (key: string) => string | undefined = operatorSetting): HarnessConfig["operationPolicy"] {
  if (operatorJsonOperationPolicyError) throw operatorJsonOperationPolicyError;
  // Node timers clamp larger delays to 1 ms. Keep operator policy inside the
  // supported timer range so long waits cannot turn into a wake/revalidate loop.
  const maxTimerDelayMs = 2_147_483_647;
  const fields = [
    ["NEXUS_OPERATION_MAX_WAIT_MS", "maxWaitMs", 1],
    ["NEXUS_OPERATION_UNKNOWN_RESUME_BUDGET", "unknownResumeBudget", 0],
    ["NEXUS_OPERATION_MAX_RUNS_PER_UNIT", "maxRunsPerUnit", 1],
    ["NEXUS_OPERATION_MIN_WAIT_MS", "minWaitMs", 1],
    ["NEXUS_OPERATION_MAX_TOTAL_TOKENS", "maxTotalTokens", 1],
    ["NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS", "maxTotalActiveMs", 1],
    ["NEXUS_OPERATION_MAX_INFERENCE_CALLS", "maxInferenceCalls", 1],
    ["NEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT", "maxToolInvocationsPerUnit", 1],
  ] as const;
  const policy: NonNullable<HarnessConfig["operationPolicy"]> = {};
  for (const [key, property, minimum] of fields) {
    const shellValue = shellEnvironment[key];
    const legacyFileValue = userConfigFile[key];
    const structuredValue = operatorJsonOperationPolicy?.[property];
    // Shell overrides the structured file; config.json supersedes config.env; config.env remains a
    // compatibility fallback. `setting` remains injectable and covers callers before environment loading.
    const raw = shellValue !== undefined
      ? shellValue
      : structuredValue !== undefined
        ? String(structuredValue)
        : legacyFileValue !== undefined
          ? legacyFileValue
          : setting(key);
    if (raw === undefined) continue;
    if (!/^\d+$/.test(raw.trim())) {
      throw new Error(`Invalid ${key}='${raw}': expected a non-empty decimal integer.`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new Error(`Invalid ${key}='${raw}': expected a safe integer of at least ${minimum}.`);
    }
    if ((property === "maxWaitMs" || property === "minWaitMs") && value > maxTimerDelayMs) {
      throw new Error(`Invalid ${key}='${raw}': must not exceed Node's timer limit (${maxTimerDelayMs} ms).`);
    }
    if (property === "maxTotalTokens" && value > 10_000_000_000) {
      throw new Error(`Invalid ${key}='${raw}': expected a safe integer from 1 to 10000000000.`);
    }
    if (property === "maxInferenceCalls" && value > MAX_OPERATION_INFERENCE_SUBMISSIONS) {
      throw new Error(`Invalid ${key}='${raw}': expected a safe integer from 1 to ${MAX_OPERATION_INFERENCE_SUBMISSIONS}.`);
    }
    if (property === "maxToolInvocationsPerUnit" && value > MAX_TOOL_INVOCATIONS) {
      throw new Error(`Invalid ${key}='${raw}': expected a safe integer from 1 to ${MAX_TOOL_INVOCATIONS}.`);
    }
    if (property === "maxTotalActiveMs" && value > MAX_OPERATION_ACTIVE_MS) {
      throw new Error(`Invalid ${key}='${raw}': expected a safe integer from 1 to ${MAX_OPERATION_ACTIVE_MS}.`);
    }
    policy[property] = value;
  }
  return Object.keys(policy).length ? policy : undefined;
}

/** The home whose `~/.config/nexus/config.json` is operator policy: the credential authority's once recorded, else the process owner's. */
export function operatorConfigHome(): string {
  return credentialAuthorityRecorded ? credentialStorageHome() : os.homedir();
}

/** Discovered/saved provider settings persisted in `~/.config/nexus/config.json` (`version: 1`). */
export interface OperatorProviderSettings {
  active?: string;
  endpoint?: string;
  model?: string;
  fastModel?: string;
  manifestUrl?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  firstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  supportsIdempotencyKey?: boolean;
  /** False when the gateway says that it cannot count tokens. */
  tokenizeEndpoint?: boolean;
  /** Limits of `fastModel`, where the gateway gives it its own. */
  fastContextWindow?: number;
  fastMaxOutputTokens?: number;
}

/** The validated operator `config.json`: the operation policy, optional discovered provider settings, plus the `worktree` block as written (its reader validates it). */
export interface OperatorConfigDocument {
  operationPolicy: HarnessConfig["operationPolicy"];
  provider?: OperatorProviderSettings;
  worktree: unknown;
}

export function getSavedOperatorProviderSettings(): OperatorProviderSettings | undefined {
  return operatorJsonProviderSettings;
}

/** What the saved gateway's manifest said, when this connection is that gateway: another address has other limits. */
export function savedServerSettings(provider: string | undefined, endpoint: string): ServerSettings | undefined {
  const saved = operatorJsonProviderSettings;
  if (!saved?.endpoint || (provider && saved.active !== provider) || !sameServer(saved.endpoint, endpoint)) return undefined;
  return serverSettingsOfSaved(saved);
}

function parseOperatorProviderSettings(raw: unknown): OperatorProviderSettings | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Nexus config.json provider must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set([
    "active",
    "endpoint",
    "model",
    "fastModel",
    "manifestUrl",
    "contextWindow",
    "maxOutputTokens",
    "firstTokenTimeoutMs",
    "streamIdleTimeoutMs",
    "supportsIdempotencyKey",
    "tokenizeEndpoint",
    "fastContextWindow",
    "fastMaxOutputTokens",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`Unsupported Nexus config.json provider field '${key}'.`);
  }
  const out: OperatorProviderSettings = {};
  const checkStr = (key: keyof OperatorProviderSettings, max = 512): string | undefined => {
    const val = obj[key];
    if (val === undefined) return undefined;
    if (typeof val !== "string" || !val.trim() || val.length > max || /[\r\n\0]/.test(val)) {
      throw new Error(`Invalid Nexus config.json provider.${key}: expected a non-empty single-line string.`);
    }
    return val.trim();
  };
  const checkPosInt = (key: keyof OperatorProviderSettings, min = 1, max = 2_147_483_647): number | undefined => {
    const val = obj[key];
    if (val === undefined) return undefined;
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < min || val > max) {
      throw new Error(`Invalid Nexus config.json provider.${key}: expected an integer from ${min} to ${max}.`);
    }
    return val;
  };
  const active = checkStr("active", 64);
  if (active) out.active = active;
  const endpoint = checkStr("endpoint", 512);
  if (endpoint) out.endpoint = endpoint;
  const model = checkStr("model", 160);
  if (model) out.model = model;
  const fastModel = checkStr("fastModel", 160);
  if (fastModel) out.fastModel = fastModel;
  const manifestUrl = checkStr("manifestUrl", 512);
  if (manifestUrl) out.manifestUrl = manifestUrl;
  const contextWindow = checkPosInt("contextWindow", 256, 100_000_000);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  const maxOutputTokens = checkPosInt("maxOutputTokens", 1, 10_000_000);
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;
  const firstTokenTimeoutMs = checkPosInt("firstTokenTimeoutMs", 50, 2_147_483_647);
  if (firstTokenTimeoutMs !== undefined) out.firstTokenTimeoutMs = firstTokenTimeoutMs;
  const streamIdleTimeoutMs = checkPosInt("streamIdleTimeoutMs", 50, 2_147_483_647);
  if (streamIdleTimeoutMs !== undefined) out.streamIdleTimeoutMs = streamIdleTimeoutMs;
  const fastContextWindow = checkPosInt("fastContextWindow", 256, 100_000_000);
  if (fastContextWindow !== undefined) out.fastContextWindow = fastContextWindow;
  const fastMaxOutputTokens = checkPosInt("fastMaxOutputTokens", 1, 10_000_000);
  if (fastMaxOutputTokens !== undefined) out.fastMaxOutputTokens = fastMaxOutputTokens;
  for (const key of ["supportsIdempotencyKey", "tokenizeEndpoint"] as const) {
    const val = obj[key];
    if (val === undefined) continue;
    if (typeof val !== "boolean") throw new Error(`Invalid Nexus config.json provider.${key}: expected a boolean.`);
    out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Read and validate only the supported operator-owned structured configuration fields. */
function readOperatorOperationPolicy(file: string): HarnessConfig["operationPolicy"] {
  return readOperatorConfigDocument(file)?.operationPolicy;
}

/**
 * The one reader of the operator's `config.json` (no symbolic link, regular file re-checked after open, bounded read,
 * version 1, no unknown top-level field). Absent file: undefined. Every consumer of the file goes through here.
 */
export function readOperatorConfigDocument(file: string): OperatorConfigDocument | undefined {
  let pathStat: fs.Stats;
  try {
    pathStat = fs.lstatSync(file);
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error("Unable to inspect the operator config.json file.");
  }
  if (pathStat.isSymbolicLink()) throw new Error("Nexus config.json must not be a symbolic link.");
  if (!pathStat.isFile()) throw new Error("Nexus config.json must be a regular file.");
  if (pathStat.size > OPERATOR_CONFIG_JSON_LIMIT) throw new Error("Nexus config.json exceeds the 64 KiB size limit.");

  let fd: number;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(file, flags);
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    if (error?.code === "ELOOP") throw new Error("Nexus config.json must not be a symbolic link.");
    throw new Error("Unable to read the operator config.json file.");
  }

  let contents: string;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("Nexus config.json must be a regular file.");
    if (stat.size > OPERATOR_CONFIG_JSON_LIMIT) throw new Error("Nexus config.json exceeds the 64 KiB size limit.");
    contents = readBoundedOperatorConfig(fd);
  } finally {
    fs.closeSync(fd);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error("Nexus config.json is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Nexus config.json must contain a JSON object.");
  }
  const root = parsed as Record<string, unknown>;
  if (root.version !== 1) throw new Error("Nexus config.json requires version: 1.");
  for (const key of Object.keys(root)) {
    // `worktree` is validated where it is used (worktrunk/config.ts), so a bad value cannot stop unrelated commands.
    if (key !== "version" && key !== "operationPolicy" && key !== "worktree" && key !== "provider") {
      throw new Error(`Unsupported Nexus config.json field '${key}'.`);
    }
  }
  return {
    operationPolicy: parseOperationPolicy(root.operationPolicy),
    provider: parseOperatorProviderSettings(root.provider),
    worktree: root.worktree,
  };
}

/**
 * Changes one of the operator's JSON files under its lock, so that no other Nexus process loses its own change. When
 * `next` gives nothing, the file is left as it is.
 */
function updateOperatorJson(file: string, next: () => unknown): void {
  withStoreLock(file, () => {
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === false) throw new Error(`Nexus ${path.basename(file)} must be a regular file.`);
    const document = next();
    if (document !== undefined) writePrivateFile(file, `${JSON.stringify(document, null, 2)}\n`, { durable: true });
  }, path.basename(file));
}

/** A provider as the operator's `providers.json` holds it, with its id. */
export interface DiscoveredProviderDefinition {
  id: string;
  label: string;
  protocol: "openai-chat" | "openai-responses" | "anthropic-messages";
  baseUrl: string;
  auth: "bearer" | "x-api-key" | "header" | "none";
  authHeader?: string;
  credentialEnv?: string;
  allowHttp?: boolean;
}

/**
 * Adds the provider to `~/.config/nexus/providers.json`, or replaces the entry of the same id. Other entries are kept.
 * Returns a function that puts the earlier entry back, unless another process has changed the entry since.
 */
export function saveDiscoveredProviderDefinition(def: DiscoveredProviderDefinition, homeDir: string = operatorConfigHome()): () => void {
  const file = path.join(path.resolve(homeDir), ".config", "nexus", "providers.json");
  const { id, ...entry } = def;
  const localOrigins = parseLocalOrigins(process.env.NEXUS_LOCAL_ORIGINS);
  const change = (edit: (providers: Record<string, unknown>) => Record<string, unknown> | undefined): void => {
    let defs: ProviderDefinition[] | undefined;
    updateOperatorJson(file, () => {
      const raw: unknown = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
      const doc = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
      const providers = doc?.providers ?? {};
      if (!doc || typeof providers !== "object" || Array.isArray(providers)) throw new Error("Nexus providers.json is not a provider file; it was left unchanged.");
      const edited = edit(providers as Record<string, unknown>);
      if (!edited) return undefined;
      const next = { ...doc, providers: edited };
      // The next start reads the whole file with these rules, so a file that they refuse is never written.
      defs = parseProvidersDocument(next, localOrigins);
      operatorProviderRecord(defs);
      return next;
    });
    if (defs && path.resolve(homeDir) === path.resolve(operatorConfigHome())) setOperatorProviders(defs);
  };
  let earlier: unknown;
  change((providers) => {
    earlier = Object.hasOwn(providers, id) ? providers[id] : undefined;
    return { ...providers, [id]: entry };
  });
  return () => change((providers) => {
    if (!isDeepStrictEqual(providers[id], entry)) return undefined;
    const { [id]: _added, ...others } = providers;
    return earlier === undefined ? others : { ...providers, [id]: earlier };
  });
}

/**
 * Saves the active provider in `~/.config/nexus/config.json`. Its operation policy and worktree settings are kept. With
 * `expected`, nothing is saved and false is returned when the file holds another provider block by now.
 */
export function saveDiscoveredProviderSettings(settings: OperatorProviderSettings, homeDir: string = operatorConfigHome(), expected?: OperatorProviderSettings): boolean {
  const file = path.join(path.resolve(homeDir), ".config", "nexus", "config.json");
  const provider = parseOperatorProviderSettings(settings);
  let saved = false;
  updateOperatorJson(file, () => {
    const existing = readOperatorConfigDocument(file);
    if (expected && !isDeepStrictEqual(existing?.provider, expected)) return undefined;
    saved = true;
    return {
      version: 1,
      ...(existing?.operationPolicy ? { operationPolicy: existing.operationPolicy } : {}),
      ...(existing?.worktree !== undefined ? { worktree: existing.worktree } : {}),
      ...(provider ? { provider } : {}),
    };
  });
  if (saved && path.resolve(homeDir) === path.resolve(operatorConfigHome())) operatorJsonProviderSettings = provider;
  return saved;
}

function parseOperationPolicy(raw: unknown): HarnessConfig["operationPolicy"] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Nexus config.json operationPolicy must be an object.");
  }

  const rawPolicy = raw as Record<string, unknown>;
  const policy: NonNullable<HarnessConfig["operationPolicy"]> = {};
  const fields = [
    ["maxWaitMs", 1],
    ["unknownResumeBudget", 0],
    ["maxRunsPerUnit", 1],
    ["minWaitMs", 1],
    ["maxTotalTokens", 1],
    ["maxTotalActiveMs", 1],
    ["maxInferenceCalls", 1],
    ["maxToolInvocationsPerUnit", 1],
  ] as const;
  for (const key of Object.keys(rawPolicy)) {
    if (!fields.some(([field]) => field === key)) throw new Error(`Unsupported Nexus config.json operationPolicy field '${key}'.`);
  }
  for (const [field, minimum] of fields) {
    const value = rawPolicy[field];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
      throw new Error(`Invalid Nexus config.json operationPolicy.${field}: expected a safe integer of at least ${minimum}.`);
    }
    if ((field === "maxWaitMs" || field === "minWaitMs") && value > 2_147_483_647) {
      throw new Error(`Invalid Nexus config.json operationPolicy.${field}: must not exceed Node's timer limit (2147483647 ms).`);
    }
    if (field === "maxTotalTokens" && value > 10_000_000_000) {
      throw new Error(`Invalid Nexus config.json operationPolicy.${field}: expected a safe integer from 1 to 10000000000.`);
    }
    if (field === "maxInferenceCalls" && value > MAX_OPERATION_INFERENCE_SUBMISSIONS) {
      throw new Error(`Invalid Nexus config.json operationPolicy.${field}: expected a safe integer from 1 to ${MAX_OPERATION_INFERENCE_SUBMISSIONS}.`);
    }
    if (field === "maxToolInvocationsPerUnit" && value > MAX_TOOL_INVOCATIONS) {
      throw new Error(`Invalid Nexus config.json operationPolicy.${field}: expected a safe integer from 1 to ${MAX_TOOL_INVOCATIONS}.`);
    }
    if (field === "maxTotalActiveMs" && value > MAX_OPERATION_ACTIVE_MS) {
      throw new Error(`Invalid Nexus config.json operationPolicy.${field}: expected a safe integer from 1 to ${MAX_OPERATION_ACTIVE_MS}.`);
    }
    policy[field] = value;
  }
  return Object.keys(policy).length ? policy : undefined;
}

/** Merge operator defaults and spec overrides, then validate the effective operation policy. */
export function mergeOperationPolicy(
  configured: HarnessConfig["operationPolicy"],
  override: HarnessConfig["operationPolicy"],
): HarnessConfig["operationPolicy"] {
  if (override?.maxToolInvocationsPerUnit !== undefined) {
    throw new Error("Invalid operation policy maxToolInvocationsPerUnit: this limit can only be set in operator configuration.");
  }
  const policy = { ...configured, ...override };
  const effective = { ...DEFAULT_OPERATION_POLICY, ...policy };
  const maxTimerDelayMs = 2_147_483_647;
  const fields = [
    ["maxWaitMs", effective.maxWaitMs, 1],
    ["unknownResumeBudget", effective.unknownResumeBudget, 0],
    ["maxRunsPerUnit", effective.maxRunsPerUnit, 1],
    ["minWaitMs", effective.minWaitMs, 1],
    ["maxTotalActiveMs", effective.maxTotalActiveMs, 1],
  ] as const;
  for (const [field, value, minimum] of fields) {
    if (value === undefined && (field === "maxRunsPerUnit" || field === "maxTotalActiveMs" || field === "maxWaitMs")) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
      throw new Error(`Invalid operation policy ${field}: expected a safe integer of at least ${minimum}.`);
    }
    if ((field === "maxWaitMs" || field === "minWaitMs") && value > maxTimerDelayMs) {
      throw new Error(`Invalid operation policy ${field}: must not exceed Node's timer limit (${maxTimerDelayMs} ms).`);
    }
    if (field === "maxTotalActiveMs" && value > MAX_OPERATION_ACTIVE_MS) {
      throw new Error(`Invalid operation policy maxTotalActiveMs: expected a safe integer from 1 to ${MAX_OPERATION_ACTIVE_MS}.`);
    }
  }
  if (effective.maxTotalTokens !== undefined) {
    const value = effective.maxTotalTokens;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 10_000_000_000) {
      throw new Error("Invalid operation policy maxTotalTokens: expected a safe integer from 1 to 10000000000.");
    }
  }
  if (effective.maxInferenceCalls !== undefined && (!Number.isSafeInteger(effective.maxInferenceCalls) || effective.maxInferenceCalls < 1 || effective.maxInferenceCalls > MAX_OPERATION_INFERENCE_SUBMISSIONS)) {
    throw new Error(`Invalid operation policy maxInferenceCalls: expected a safe integer from 1 to ${MAX_OPERATION_INFERENCE_SUBMISSIONS}.`);
  }
  if (effective.maxToolInvocationsPerUnit !== undefined && (!Number.isSafeInteger(effective.maxToolInvocationsPerUnit) || effective.maxToolInvocationsPerUnit < 1 || effective.maxToolInvocationsPerUnit > MAX_TOOL_INVOCATIONS)) {
    throw new Error(`Invalid operation policy maxToolInvocationsPerUnit: expected a safe integer from 1 to ${MAX_TOOL_INVOCATIONS}.`);
  }
  const { maxWaitMs, minWaitMs } = effective;
  if (maxWaitMs !== undefined && minWaitMs > maxWaitMs) {
    throw new Error(`Invalid operation wait settings: minWaitMs (${minWaitMs}) must not exceed maxWaitMs (${maxWaitMs}).`);
  }
  return Object.keys(policy).length ? policy : undefined;
}

/** Only the operator's file can opt in. A checkout cannot set execution authority. */
function executionSettings(): Record<string, number> {
  const file = path.join(operatorConfigHome(), ".config", "nexus", "nexus.toml");
  let link: fs.Stats;
  try {
    link = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  // A dotfile manager commonly links this file; the target must exist and still be a regular file of bounded size.
  let stat: fs.Stats = link;
  if (link.isSymbolicLink()) {
    try {
      stat = fs.statSync(file);
    } catch {
      throw new Error(`${file} is a link to a file that does not exist`);
    }
  }
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error(`Expected ${file} to be a regular nexus.toml of at most 256 KiB`);
  let settings: unknown;
  try {
    settings = parseToml(fs.readFileSync(file, "utf8")).execution;
  } catch (error) {
    throw new Error(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (settings === undefined) return {};
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error(`Invalid [execution] table in ${file}`);
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (!["max_turns", "max_steps", "time_limit", "max_task_minutes"].includes(key) || typeof value !== "number") {
      throw new Error(`Invalid execution setting '${key}' in ${file}`);
    }
    result[key] = value;
  }
  return result;
}

const MODEL_ROUTING_ROLES: readonly ModelRoutingRole[] = ["planning", "coding", "search", "memory", "shell_summary", "goal_review"];

/** Reads provider/model routes only from the operator-owned nexus.toml file. */
function operatorRoleRoutes(): Partial<Record<ModelRoutingRole, ModelRoute>> {
  const file = path.join(operatorConfigHome(), ".config", "nexus", "nexus.toml");
  let root: Record<string, unknown>;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) throw new Error("not a bounded regular file");
    root = parseToml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read role routes from operator nexus.toml: ${error instanceof Error ? error.message : String(error)}`);
  }
  const routing = root.routing;
  if (routing === undefined) return {};
  if (!routing || typeof routing !== "object" || Array.isArray(routing) || Object.keys(routing).some((key) => key !== "roles")) {
    throw new Error("Invalid [routing] table in operator nexus.toml");
  }
  const roles = (routing as Record<string, unknown>).roles;
  if (roles === undefined) return {};
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) throw new Error("Invalid [routing.roles] table in operator nexus.toml");
  const result: Partial<Record<ModelRoutingRole, ModelRoute>> = {};
  for (const [name, raw] of Object.entries(roles)) {
    if (!MODEL_ROUTING_ROLES.includes(name as ModelRoutingRole)) throw new Error(`Unknown model routing role '${name}'`);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Invalid route for role '${name}'`);
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).some((key) => key !== "provider" && key !== "model") || typeof value.provider !== "string" || typeof value.model !== "string") {
      throw new Error(`Role '${name}' requires only provider and model strings`);
    }
    const provider = value.provider.trim();
    const model = value.model.trim();
    if (!providerDefinition(provider)) throw new Error(`Unknown provider '${provider}' for role '${name}'`);
    if (!model || model.length > 256 || /[\x00-\x1f\x7f]/.test(model)) throw new Error(`Invalid model for role '${name}'`);
    const endpoint = providerBaseUrl(provider);
    const apiKey = providerKey(provider);
    const revision = createHash("sha256").update(`${provider}\0${endpoint}\0${model}\0${JSON.stringify(providerDefinition(provider))}`).digest("hex").slice(0, 16);
    result[name as ModelRoutingRole] = { provider, endpoint, model, revision, ...(apiKey ? { apiKey, credentialOrigin: credentialOriginOf(endpoint) } : {}) };
  }
  return result;
}

function approvalSettingsFromToml(): { retain_denied_diffs?: boolean } {
  const file = path.join(operatorConfigHome(), ".config", "nexus", "nexus.toml");
  let link: fs.Stats;
  try {
    link = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let stat: fs.Stats = link;
  if (link.isSymbolicLink()) {
    try {
      stat = fs.statSync(file);
    } catch {
      throw new Error(`${file} is a link to a file that does not exist`);
    }
  }
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error(`Expected ${file} to be a regular nexus.toml of at most 256 KiB`);
  let settings: unknown;
  try {
    settings = parseToml(fs.readFileSync(file, "utf8")).approval;
  } catch (error) {
    throw new Error(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (settings === undefined) return {};
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error(`Invalid [approval] table in ${file}`);
  const result: { retain_denied_diffs?: boolean } = {};
  for (const [key, value] of Object.entries(settings)) {
    if (key !== "retain_denied_diffs" || typeof value !== "boolean") {
      throw new Error(`Invalid approval setting '${key}' in ${file}`);
    }
    result.retain_denied_diffs = value;
  }
  return result;
}

function configuredRetainDeniedDiffs(options: Record<string, unknown>): boolean | undefined {
  const optApproval = options.approval && typeof options.approval === "object" && !Array.isArray(options.approval)
    ? (options.approval as { retainDeniedDiffs?: unknown }).retainDeniedDiffs
    : undefined;
  const direct = optApproval !== undefined ? optApproval : options.retainDeniedDiffs;
  if (typeof direct === "boolean") return direct;
  const envRaw = operatorSetting("NEXUS_APPROVAL_RETAIN_DENIED_DIFFS")?.trim().toLowerCase();
  if (envRaw !== undefined && envRaw !== "") {
    if (["1", "true", "yes", "on"].includes(envRaw)) return true;
    if (["0", "false", "no", "off"].includes(envRaw)) return false;
    throw new Error(`Invalid NEXUS_APPROVAL_RETAIN_DENIED_DIFFS '${envRaw}': expected true or false.`);
  }
  return approvalSettingsFromToml().retain_denied_diffs;
}

export function continuationBudget(options: any): ContinuationBudget | undefined {
  if (options.continuation === false || operatorSetting("NEXUS_CONTINUATION") === "0") return undefined;
  const positive = (flag: unknown, env: string | undefined, fallback: number, maximum = Number.POSITIVE_INFINITY): number => {
    for (const raw of [flag, env]) {
      if (raw === undefined || raw === null || raw === "") continue;
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid continuation budget '${String(raw)}': expected a positive number.`);
      if (value > maximum) throw new Error(`Invalid continuation budget '${String(raw)}': maximum is ${maximum}.`);
      return value;
    }
    return fallback;
  };
  const settings = executionSettings();
  const optional = (raw: unknown) => raw === undefined ? undefined : Number(raw);
  // The operator's environment is an explicit opt-in like the flags and nexus.toml; a checkout's .env is never read here.
  const operatorLimit = (key: string): number | undefined => {
    const raw = operatorSetting(key);
    if (raw === undefined || raw === "") return undefined;
    return positive(undefined, raw, Number.NaN);
  };
  const budget: ContinuationBudget = {
    ...DEFAULT_CONTINUATION,
    maxTotalSteps: optional(options.maxTurns ?? options.maxTotalSteps ?? operatorLimit("NEXUS_MAX_TOTAL_STEPS") ?? settings.max_turns ?? settings.max_steps),
    maxToolInvocations: toolInvocationLimit(options),
    maxInferenceSubmissions: inferenceSubmissionLimit(options),
    maxTurnMinutes: optional(options.timeLimit ?? options.maxTurnMinutes ?? operatorLimit("NEXUS_MAX_TURN_MINUTES") ?? settings.time_limit),
    maxTaskMinutes: optional(options.maxTaskMinutes ?? operatorLimit("NEXUS_MAX_TASK_MINUTES") ?? settings.max_task_minutes),
    stagnationSteps: Math.floor(positive(options.stagnationSteps, effectiveSetting("NEXUS_STAGNATION_STEPS"), DEFAULT_CONTINUATION.stagnationSteps)),
    verifierConvergenceAttempts: Math.floor(positive(undefined, effectiveSetting("NEXUS_VERIFIER_CONVERGENCE_ATTEMPTS"), DEFAULT_CONVERGENCE_ATTEMPTS)),
  };
  assertValidContinuationBudget(budget);
  return budget;
}

/** Objective-wide tool dispatch ceiling. It remains active when automatic continuation is disabled. */
export function toolInvocationLimit(options: any): number | undefined {
  const raw = options.maxToolInvocations ?? effectiveSetting("NEXUS_MAX_TOOL_INVOCATIONS");
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid tool invocation budget '${String(raw)}': expected a positive integer.`);
  if (value > MAX_TOOL_INVOCATIONS) throw new Error(`Invalid tool invocation budget '${String(raw)}': maximum is ${MAX_TOOL_INVOCATIONS}.`);
  return value;
}

/** Objective-wide inference request ceiling. Retries count as submissions; availability probes do not. */
export function inferenceSubmissionLimit(options: any): number | undefined {
  const raw = options.maxInferenceSubmissions ?? effectiveSetting("NEXUS_MAX_INFERENCE_SUBMISSIONS");
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid inference submission budget '${String(raw)}': expected a positive integer.`);
  if (value > MAX_INFERENCE_SUBMISSIONS) throw new Error(`Invalid inference submission budget '${String(raw)}': maximum is ${MAX_INFERENCE_SUBMISSIONS}.`);
  return value;
}

/** Repeated-call thresholds: the operator's values, which a project `.env` may only lower. */
export function repeatedCallSettings() {
  return resolveRepeatedCallSettings(
    { soft: operatorSetting("NEXUS_REPEATED_CALL_SOFT"), hard: operatorSetting("NEXUS_REPEATED_CALL_HARD") },
    { soft: projectSetting("NEXUS_REPEATED_CALL_SOFT"), hard: projectSetting("NEXUS_REPEATED_CALL_HARD") },
  );
}

/** Replaces the "local-model" placeholder with the first model the gateway lists; unchanged if the gateway is unreachable or the start is a resume. */
export async function autoDetectModel(config: HarnessConfig, options: { resuming?: boolean } = {}): Promise<HarnessConfig> {
  // A provider's catalog lists billable models; one is never chosen on the operator's behalf.
  if (config.provider || config.model !== "local-model") return config;
  // A resumed start sends nothing before the agent knows whether the provider asked it to wait: the session record
  // supplies the model (AutonomousAgent.adoptRecordedModel), else the first step detects it after the wait.
  if (options.resuming) return config;
  try {
    const models = await new LocalLlmClient(config).listModels();
    const model = firstChatModel(models);
    if (model) return { ...config, model };
  } catch {
    // Keep the placeholder; the first inference request will surface the connection problem.
  }
  return config;
}
