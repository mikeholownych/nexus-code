/**
 * OS keychain-backed API key storage (macOS Keychain via `/usr/bin/security` and Linux libsecret
 * via `secret-tool`), with atomic `0600` `~/.config/nexus/config.env` fallback when the OS
 * keyring is disabled, unsupported, missing its helper binary, or running without a D-Bus
 * user session (headless SSH/CI/containers).
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseDotenv } from "dotenv";
import { writePrivateFile } from "./core/durable_file.js";

export type KeychainBackendKind = "macos-keychain" | "linux-libsecret";
export type KeychainUnavailableReason =
  | "disabled"
  | "unsupported-platform"
  | "missing-tool"
  | "no-session-bus"
  | "locked-or-error";

export interface KeychainCommandInput {
  command: string;
  args: readonly string[];
  stdin?: string;
  env?: NodeJS.ProcessEnv;
}

export interface KeychainCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

export type KeychainCommandRunner = (input: KeychainCommandInput) => KeychainCommandResult;

export interface KeychainEnvironment {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  service?: string;
  runner?: KeychainCommandRunner;
  hasExecutable?: (executable: string, env: NodeJS.ProcessEnv) => boolean;
}

export type KeychainBackendStatus =
  | { available: true; backend: KeychainBackendKind; executable: string }
  | { available: false; reason: KeychainUnavailableReason };

export type KeychainWriteResult =
  | { stored: true; backend: KeychainBackendKind; account: string; service: string }
  | { stored: false; reason: KeychainUnavailableReason; error?: string };

export type KeychainReadResult =
  | { status: "found"; value: string; backend: KeychainBackendKind }
  | { status: "not_found"; backend: KeychainBackendKind }
  | { status: "unavailable"; reason: KeychainUnavailableReason }
  | { status: "error"; backend: KeychainBackendKind; reason: KeychainUnavailableReason; error: string };

export type ApiKeyStoreResult =
  | { storage: "keychain"; backend: KeychainBackendKind; account: string; service: string }
  | { storage: "config.env"; file: string; fallbackReason: KeychainUnavailableReason };

export type ApiKeyReadResult =
  | { value: string; storage: "keychain"; backend: KeychainBackendKind }
  | { value: string; storage: "config.env"; file: string };

export const DEFAULT_KEYCHAIN_SERVICE = "nexus-code";
const MACOS_SECURITY_PATH = "/usr/bin/security";
const COMMAND_TIMEOUT_MS = 5000;
const ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]*$/;

let testEnvironmentOverride: KeychainEnvironment | undefined;

/** Override platform/runner detection in unit tests; pass undefined to restore live defaults. */
export function setKeychainEnvironmentForTests(override: KeychainEnvironment | undefined): void {
  testEnvironmentOverride = override;
}

/** Return the active keychain override when tests have installed one. */
export function activeKeychainEnvironment(): KeychainEnvironment | undefined {
  return testEnvironmentOverride;
}

export function isKeychainDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.NEXUS_DISABLE_KEYCHAIN?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function defaultHome(env: NodeJS.ProcessEnv): string {
  return path.resolve(env.HOME || os.homedir());
}

/** Scope keychain accounts per resolved operator home so isolated homes never collide. */
export function keychainAccountFor(home: string, id: string): string {
  const cleanId = validateSingleLine(id, "Account identifier");
  const digest = createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 16);
  return `${digest}:${cleanId}`;
}

function validateSingleLine(value: string, label: string): string {
  if (!value || /[\r\n\0]/.test(value)) {
    throw new Error(`${label} must be a non-empty single-line string.`);
  }
  return value;
}

function validateEnvVarName(name: string): string {
  if (!ENV_VAR_PATTERN.test(name)) {
    throw new Error(`Invalid environment variable name: ${name}`);
  }
  return name;
}

function quoteInteractiveArg(value: string): string {
  validateSingleLine(value, "Keychain field");
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function defaultHasExecutable(executable: string, env: NodeJS.ProcessEnv): boolean {
  const isExecutableFile = (candidate: string): boolean => {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) return false;
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (path.isAbsolute(executable)) return isExecutableFile(executable);
  const dirs = (env.PATH || "/usr/local/bin:/usr/bin:/bin").split(path.delimiter).filter(Boolean);
  return dirs.some((dir) => isExecutableFile(path.join(dir, executable)));
}

function defaultRunner(input: KeychainCommandInput): KeychainCommandResult {
  const result = spawnSync(input.command, [...input.args], {
    input: input.stdin,
    env: input.env,
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const errCode = result.error && typeof result.error === "object" && "code" in result.error
    ? String((result.error as { code?: unknown }).code ?? "")
    : undefined;
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(errCode ? { errorCode: errCode } : {}),
  };
}

function resolveOptions(opts?: KeychainEnvironment) {
  const merged = testEnvironmentOverride
    ? { ...testEnvironmentOverride, ...opts }
    : opts;
  const env = merged?.env ?? process.env;
  return {
    platform: merged?.platform ?? process.platform,
    env,
    home: path.resolve(merged?.home ?? defaultHome(env)),
    service: validateSingleLine(merged?.service ?? DEFAULT_KEYCHAIN_SERVICE, "Keychain service"),
    runner: merged?.runner ?? defaultRunner,
    hasExecutable: merged?.hasExecutable ?? defaultHasExecutable,
  };
}

export function detectKeychainBackend(opts?: KeychainEnvironment): KeychainBackendStatus {
  const { platform, env, hasExecutable } = resolveOptions(opts);
  if (isKeychainDisabled(env)) {
    return { available: false, reason: "disabled" };
  }
  if (platform === "darwin") {
    return hasExecutable(MACOS_SECURITY_PATH, env)
      ? { available: true, backend: "macos-keychain", executable: MACOS_SECURITY_PATH }
      : { available: false, reason: "missing-tool" };
  }
  if (platform === "linux") {
    if (!env.DBUS_SESSION_BUS_ADDRESS?.trim()) {
      return { available: false, reason: "no-session-bus" };
    }
    return hasExecutable("secret-tool", env)
      ? { available: true, backend: "linux-libsecret", executable: "secret-tool" }
      : { available: false, reason: "missing-tool" };
  }
  return { available: false, reason: "unsupported-platform" };
}

function formatBackendError(backend: KeychainBackendKind, result: KeychainCommandResult): string {
  const detail = result.errorCode ? ` (${result.errorCode})` : "";
  return `${backend} helper failed with status ${String(result.status)}${detail}.`;
}

export function setKeychainSecret(
  account: string,
  secret: string,
  opts?: KeychainEnvironment & { label?: string },
): KeychainWriteResult {
  const cleanAccount = validateSingleLine(account, "Keychain account");
  const cleanSecret = validateSingleLine(secret, "Secret value");
  const resolved = resolveOptions(opts);
  const status = detectKeychainBackend(resolved);
  if (!status.available) {
    return { stored: false, reason: status.reason };
  }

  if (status.backend === "macos-keychain") {
    // Use `security -i` so the secret rides over stdin and never appears in `ps` argv.
    const stdin = `add-generic-password -U -s ${quoteInteractiveArg(resolved.service)} -a ${quoteInteractiveArg(cleanAccount)} -w ${quoteInteractiveArg(cleanSecret)}\n`;
    const result = resolved.runner({
      command: status.executable,
      args: ["-i"],
      stdin,
      env: resolved.env,
    });
    if (result.status !== 0) {
      return {
        stored: false,
        reason: "locked-or-error",
        error: formatBackendError(status.backend, result),
      };
    }
    return { stored: true, backend: status.backend, account: cleanAccount, service: resolved.service };
  }

  const label = validateSingleLine(opts?.label ?? `Nexus Code (${cleanAccount})`, "Keychain label");
  const result = resolved.runner({
    command: status.executable,
    args: ["store", "--label", label, "service", resolved.service, "account", cleanAccount],
    stdin: cleanSecret,
    env: resolved.env,
  });
  if (result.status !== 0) {
    return {
      stored: false,
      reason: "locked-or-error",
      error: formatBackendError(status.backend, result),
    };
  }
  return { stored: true, backend: status.backend, account: cleanAccount, service: resolved.service };
}

export function getKeychainSecret(account: string, opts?: KeychainEnvironment): KeychainReadResult {
  const cleanAccount = validateSingleLine(account, "Keychain account");
  const resolved = resolveOptions(opts);
  const status = detectKeychainBackend(resolved);
  if (!status.available) {
    return { status: "unavailable", reason: status.reason };
  }

  if (status.backend === "macos-keychain") {
    const result = resolved.runner({
      command: status.executable,
      args: ["find-generic-password", "-s", resolved.service, "-a", cleanAccount, "-w"],
      env: resolved.env,
    });
    if (result.status === 0) {
      return { status: "found", value: result.stdout.replace(/\r?\n$/, ""), backend: status.backend };
    }
    if (result.status === 44) {
      return { status: "not_found", backend: status.backend };
    }
    return {
      status: "error",
      backend: status.backend,
      reason: "locked-or-error",
      error: formatBackendError(status.backend, result),
    };
  }

  const result = resolved.runner({
    command: status.executable,
    args: ["lookup", "service", resolved.service, "account", cleanAccount],
    env: resolved.env,
  });
  if (result.status === 0) {
    return { status: "found", value: result.stdout.replace(/\r?\n$/, ""), backend: status.backend };
  }
  if (result.status === 1 && result.stdout === "" && result.stderr.trim() === "") {
    return { status: "not_found", backend: status.backend };
  }
  return {
    status: "error",
    backend: status.backend,
    reason: "locked-or-error",
    error: formatBackendError(status.backend, result),
  };
}

export function deleteKeychainSecret(
  account: string,
  opts?: KeychainEnvironment,
): { deleted: boolean; available: boolean; error?: string } {
  const cleanAccount = validateSingleLine(account, "Keychain account");
  const resolved = resolveOptions(opts);
  const status = detectKeychainBackend(resolved);
  if (!status.available) {
    return { deleted: false, available: false };
  }

  if (status.backend === "macos-keychain") {
    const result = resolved.runner({
      command: status.executable,
      args: ["delete-generic-password", "-s", resolved.service, "-a", cleanAccount],
      env: resolved.env,
    });
    if (result.status === 0) return { deleted: true, available: true };
    if (result.status === 44) return { deleted: false, available: true };
    return { deleted: false, available: true, error: formatBackendError(status.backend, result) };
  }

  const result = resolved.runner({
    command: status.executable,
    args: ["clear", "service", resolved.service, "account", cleanAccount],
    env: resolved.env,
  });
  if (result.status === 0) return { deleted: true, available: true };
  if (result.status === 1 && result.stderr.trim() === "") return { deleted: false, available: true };
  return { deleted: false, available: true, error: formatBackendError(status.backend, result) };
}

export function configEnvPath(home: string = defaultHome(process.env)): string {
  return path.join(path.resolve(home), ".config", "nexus", "config.env");
}

function readRegularConfigEnv(file: string): string | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error: unknown) {
    if (error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Configuration file is not a regular file: ${file}`);
  }
  return fs.readFileSync(file, "utf8");
}

function isKeyAssignmentLine(line: string, envVar: string): boolean {
  const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line);
  return match?.[1] === envVar;
}

export function readConfigEnvSecret(envVar: string, home: string = defaultHome(process.env)): string | undefined {
  const key = validateEnvVarName(envVar);
  const file = configEnvPath(home);
  try {
    const raw = readRegularConfigEnv(file);
    if (raw === undefined) return undefined;
    const parsed = parseDotenv(raw);
    const value = parsed[key]?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

export function writeConfigEnvSecret(
  envVar: string,
  value: string,
  home: string = defaultHome(process.env),
): string {
  const key = validateEnvVarName(envVar);
  const secret = validateSingleLine(value, "API key");
  const file = configEnvPath(home);
  const existing = readRegularConfigEnv(file) ?? "";
  const retained = existing
    .split(/\r?\n/)
    .filter((line) => !isKeyAssignmentLine(line, key))
    .filter((line, index, lines) => line !== "" || index < lines.length - 1);
  const nextLines = [...retained, `${key}=${secret}`];
  writePrivateFile(file, `${nextLines.join("\n")}\n`, { mode: 0o600, durable: true });
  return file;
}

export function removeConfigEnvSecret(
  envVar: string,
  home: string = defaultHome(process.env),
): boolean {
  const key = validateEnvVarName(envVar);
  const file = configEnvPath(home);
  const existing = readRegularConfigEnv(file);
  if (existing === undefined) return false;
  const lines = existing.split(/\r?\n/);
  const kept = lines.filter((line) => !isKeyAssignmentLine(line, key));
  if (kept.length === lines.length) return false;
  const trimmed = kept.filter((line, index, arr) => line !== "" || index < arr.length - 1);
  const content = trimmed.length > 0 ? `${trimmed.join("\n")}\n` : "";
  writePrivateFile(file, content, { mode: 0o600, durable: true });
  return true;
}

export function storeApiKey(
  envVar: string,
  value: string,
  opts?: KeychainEnvironment,
): ApiKeyStoreResult {
  const key = validateEnvVarName(envVar);
  const secret = validateSingleLine(value, "API key");
  const resolved = resolveOptions(opts);
  const account = keychainAccountFor(resolved.home, key);
  const write = setKeychainSecret(account, secret, { ...resolved, label: `Nexus Code ${key}` });
  if (write.stored) {
    try {
      removeConfigEnvSecret(key, resolved.home);
    } catch {
      // If config.env does not exist or cannot be edited cleanly, keep the keychain write authoritative.
    }
    return { storage: "keychain", backend: write.backend, account: write.account, service: write.service };
  }
  const file = writeConfigEnvSecret(key, secret, resolved.home);
  return { storage: "config.env", file, fallbackReason: write.reason };
}

export function readApiKey(envVar: string, opts?: KeychainEnvironment): ApiKeyReadResult | undefined {
  const key = validateEnvVarName(envVar);
  const resolved = resolveOptions(opts);
  const account = keychainAccountFor(resolved.home, key);
  const read = getKeychainSecret(account, resolved);
  if (read.status === "found" && read.value) {
    return { value: read.value, storage: "keychain", backend: read.backend };
  }
  if (read.status === "error") return undefined;
  const fallback = readConfigEnvSecret(key, resolved.home);
  if (fallback) {
    return { value: fallback, storage: "config.env", file: configEnvPath(resolved.home) };
  }
  return undefined;
}

export function deleteApiKey(
  envVar: string,
  opts?: KeychainEnvironment,
): { removedFromKeychain: boolean; removedFromConfigEnv: boolean } {
  const key = validateEnvVarName(envVar);
  const resolved = resolveOptions(opts);
  const account = keychainAccountFor(resolved.home, key);
  const keychainResult = deleteKeychainSecret(account, resolved);
  let removedFromConfigEnv = false;
  try {
    removedFromConfigEnv = removeConfigEnvSecret(key, resolved.home);
  } catch {
    removedFromConfigEnv = false;
  }
  return {
    removedFromKeychain: keychainResult.deleted,
    removedFromConfigEnv,
  };
}
