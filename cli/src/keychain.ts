/**
 * OS keychain-backed API key storage (macOS Keychain via `/usr/bin/security` and Linux libsecret
 * via `secret-tool`), with atomic `0600` `~/.config/nexus/config.env` fallback when the OS
 * keyring is disabled, unsupported, missing its helper binary, or running without a D-Bus
 * user session (headless SSH/CI/containers).
 */
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseDotenv } from "dotenv";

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

export class ApiKeyDeletionError extends AggregateError {
  constructor(
    errors: Iterable<unknown>,
    readonly result: { removedFromKeychain: boolean; removedFromConfigEnv: boolean },
  ) {
    const failures = [...errors];
    super(failures, `API-key deletion was incomplete: ${failures.map((failure) => failure instanceof Error ? failure.message : String(failure)).join("; ")}`);
    this.name = "ApiKeyDeletionError";
  }
}

export const DEFAULT_KEYCHAIN_SERVICE = "nexus-code";
const MACOS_SECURITY_PATH = "/usr/bin/security";
const LINUX_SECRET_TOOL_CANDIDATES = ["/usr/bin/secret-tool", "/bin/secret-tool", "/usr/local/bin/secret-tool"];
const MAX_MACOS_INTERACTIVE_COMMAND_BYTES = 1024;
/** @internal Shared with the native platform test so diagnostics cannot outwait production commands. */
export const KEYCHAIN_COMMAND_TIMEOUT_MS = 5000;
const MAX_LIBSECRET_STDIN_BYTES = 8190;
const ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]*$/;

let testEnvironmentOverride: KeychainEnvironment | undefined;
let configEnvWriteChunkLimitForTests: number | undefined;
let configEnvRemoveFailureForTests: (() => void) | undefined;

/** Limit each file write to exercise complete-write handling under deterministic short writes. */
export function setConfigEnvWriteChunkLimitForTests(limit: number | undefined): void {
  configEnvWriteChunkLimitForTests = limit;
}

/** Inject a deterministic fallback cleanup error after a keychain write. */
export function setConfigEnvRemoveFailureForTests(hook: (() => void) | undefined): void {
  configEnvRemoveFailureForTests = hook;
}

/** Override platform/runner detection in unit tests; pass undefined to restore live defaults. */
export function setKeychainEnvironmentForTests(override: KeychainEnvironment | undefined): void {
  testEnvironmentOverride = override;
  if (!override) notices.clear();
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

function isTrustedSystemExecutable(candidate: string): boolean {
  try {
    const real = fs.realpathSync(candidate);
    const directory = path.dirname(real);
    const fileStat = fs.statSync(real);
    const dirStat = fs.statSync(directory);
    const trustedDirectories = new Set(["/usr/bin", "/usr/local/bin"].map((value) => {
      try { return fs.realpathSync(value); } catch { return value; }
    }));
    return trustedDirectories.has(directory) && fileStat.uid === 0 && dirStat.uid === 0 &&
      (fileStat.mode & 0o022) === 0 && (dirStat.mode & 0o022) === 0 && fileStat.isFile();
  } catch {
    return false;
  }
}

function defaultRunner(input: KeychainCommandInput): KeychainCommandResult {
  const result = spawnSync(input.command, [...input.args], {
    input: input.stdin,
    env: input.env,
    encoding: "utf8",
    timeout: KEYCHAIN_COMMAND_TIMEOUT_MS,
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
    const executable = LINUX_SECRET_TOOL_CANDIDATES.find((candidate) =>
      hasExecutable(candidate, env) && (hasExecutable !== defaultHasExecutable || isTrustedSystemExecutable(candidate))
    );
    return executable
      ? { available: true, backend: "linux-libsecret", executable }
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
    if (Buffer.byteLength(stdin, "utf8") > MAX_MACOS_INTERACTIVE_COMMAND_BYTES) {
      return { stored: false, reason: "locked-or-error", error: "API key is too large for a safe macOS Keychain command." };
    }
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
  if (Buffer.byteLength(cleanSecret, "utf8") > MAX_LIBSECRET_STDIN_BYTES) {
    return { stored: false, reason: "locked-or-error", error: "API key exceeds the safe Linux secret-tool input limit." };
  }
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
      const value = result.stdout.replace(/\r?\n$/, "");
      return value
        ? { status: "found", value, backend: status.backend }
        : { status: "error", backend: status.backend, reason: "locked-or-error", error: "Keychain returned an empty secret." };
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
    const value = result.stdout.replace(/\r?\n$/, "");
    return value
      ? { status: "found", value, backend: status.backend }
      : { status: "error", backend: status.backend, reason: "locked-or-error", error: "Keychain returned an empty secret." };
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

function assertConfigEnvDirectory(home: string): string {
  const root = fs.realpathSync(path.resolve(home));
  const rootStat = fs.statSync(root);
  if (!rootStat.isDirectory()) throw new Error("Credential home must resolve to a directory.");
  let parent = root;
  for (const component of [".config", "nexus"]) {
    parent = path.join(parent, component);
    try {
      const stat = fs.lstatSync(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Credential configuration directories must not be symlinks.");
      if ((stat.mode & 0o022) !== 0) throw new Error("Credential configuration directories must not be group- or world-writable.");
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && stat.uid !== uid) throw new Error("Credential configuration directories must belong to the current user.");
    } catch (error: unknown) {
      if (!(error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "ENOENT")) throw error;
      fs.mkdirSync(parent, { mode: 0o700 });
    }
  }
  const realRoot = fs.realpathSync(root);
  const realParent = fs.realpathSync(parent);
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error("Credential configuration path escapes the credential home.");
  }
  return parent;
}

function readRegularConfigEnv(file: string, home: string): string | undefined {
  const directory = assertConfigEnvDirectory(home);
  file = path.join(directory, "config.env");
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
  if ((stat.mode & 0o077) !== 0) throw new Error("Configuration file permissions must be restricted to its owner.");
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && stat.uid !== uid) throw new Error("Configuration file must belong to the current user.");
  return fs.readFileSync(file, "utf8");
}

function dotenvAssignment(line: string): { key: string; value: string } | undefined {
  const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)(?:\s*=\s*?|:\s+)(.*)$/.exec(line);
  return match ? { key: match[1], value: match[2] } : undefined;
}

function quoteEnd(value: string, quote: string, startAt = 1): number {
  for (let index = startAt; index < value.length; index += 1) {
    if (value[index] === quote && (quote === "'" || value[index - 1] !== "\\")) return index;
  }
  return -1;
}

function removeDotenvAssignment(raw: string, envVar: string): { content: string; removed: boolean } {
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let quote: string | undefined;
  let removing = false;
  let removed = false;
  for (const line of lines) {
    if (quote) {
      if (!removing) kept.push(line);
      const end = quoteEnd(line, quote, 0);
      if (end >= 0) { quote = undefined; removing = false; }
      continue;
    }
    const assignment = dotenvAssignment(line);
    const isTarget = assignment?.key === envVar;
    if (isTarget) removed = true;
    if (!isTarget) kept.push(line);
    const value = assignment?.value.trimStart() ?? "";
    if (["'", '"', "`"].includes(value[0] ?? "") && quoteEnd(value, value[0]) < 0) {
      quote = value[0];
      removing = isTarget;
    }
  }
  return { content: kept.join("\n"), removed };
}

function writeCompleteConfigEnv(file: string, content: string, home: string): void {
  const dir = assertConfigEnvDirectory(home);
  const temporary = path.join(dir, `.config.env.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const bytes = Buffer.from(content, "utf8");
  const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  let offset = 0;
  let open = true;
  try {
    while (offset < bytes.length) {
      const remaining = bytes.length - offset;
      const requested = configEnvWriteChunkLimitForTests === undefined
        ? remaining
        : Math.min(remaining, Math.max(1, Math.floor(configEnvWriteChunkLimitForTests)));
      const count = fs.writeSync(fd, bytes, offset, requested, offset);
      if (count <= 0) throw new Error("Credential configuration write did not complete.");
      offset += count;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    open = false;
    fs.renameSync(temporary, file);
    const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch (error) {
    if (open) { try { fs.closeSync(fd); } catch { /* Preserve the original write error. */ } }
    try { fs.unlinkSync(temporary); } catch { /* Preserve the original write error. */ }
    throw error;
  }
}

export function readConfigEnvSecret(envVar: string, home: string = defaultHome(process.env)): string | undefined {
  const key = validateEnvVarName(envVar);
  assertConfigEnvDirectory(home);
  try {
    return readConfigEnvSecretOrThrow(key, home);
  } catch {
    return undefined;
  }
}

/** Like readConfigEnvSecret, for a caller that must tell a file it cannot read from one without the key. */
export function readConfigEnvSecretOrThrow(envVar: string, home: string): string | undefined {
  const key = validateEnvVarName(envVar);
  const raw = readRegularConfigEnv(path.join(assertConfigEnvDirectory(home), "config.env"), home);
  return raw === undefined ? undefined : parseDotenv(raw)[key]?.trim() || undefined;
}

export function writeConfigEnvSecret(
  envVar: string,
  value: string,
  home: string = defaultHome(process.env),
): string {
  return writeConfigEnvSecrets({ [envVar]: value }, home);
}

function writeConfigEnvSecrets(
  entries: Record<string, string>,
  home: string,
): string {
  const values = Object.entries(entries).map(([name, value]) => ({
    key: validateEnvVarName(name),
    value: validateSingleLine(value, name.endsWith("_API_KEY") ? "API key" : "Credential setting"),
  }));
  const file = path.join(assertConfigEnvDirectory(home), "config.env");
  const existing = readRegularConfigEnv(file, home) ?? "";
  let content = existing;
  for (const { key } of values) content = removeDotenvAssignment(content, key).content;
  const retained = content.split(/\r?\n/)
    .filter((line, index, lines) => line !== "" || index < lines.length - 1);
  const nextLines = [...retained, ...values.map(({ key, value }) => `${key}=${serializeDotenvValue(value)}`)];
  writeCompleteConfigEnv(file, `${nextLines.join("\n")}\n`, home);
  return file;
}

function serializeDotenvValue(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes("`")) return `\`${value}\``;
  if (!value.includes('"') && !value.includes("\\")) return `"${value}"`;
  throw new Error("API key contains characters that cannot be represented safely in config.env.");
}

export function removeConfigEnvSecret(
  envVar: string,
  home: string = defaultHome(process.env),
): boolean {
  const key = validateEnvVarName(envVar);
  const file = path.join(assertConfigEnvDirectory(home), "config.env");
  const existing = readRegularConfigEnv(file, home);
  if (existing === undefined) return false;
  configEnvRemoveFailureForTests?.();
  const { content: afterRemoval, removed } = removeDotenvAssignment(existing, key);
  if (!removed) return false;
  const kept = afterRemoval.split(/\r?\n/);
  const trimmed = kept.filter((line, index, arr) => line !== "" || index < arr.length - 1);
  const content = trimmed.length > 0 ? `${trimmed.join("\n")}\n` : "";
  writeCompleteConfigEnv(file, content, home);
  return true;
}

/** Why storeApiKey changed nothing: config.env and the keychain are as they were before the call. */
class ApiKeyStoreError extends Error {
  constructor(message: string, readonly failure: "lookup-failed" | "already-stored" | "refused" | "rolled-back") {
    super(message);
  }
}

/** With `keepExisting`, a key already in the keychain is left alone and the store fails as "already-stored". */
export function storeApiKey(
  envVar: string,
  value: string,
  opts?: KeychainEnvironment,
  keepExisting = false,
): ApiKeyStoreResult {
  const key = validateEnvVarName(envVar);
  const secret = validateSingleLine(value, "API key");
  const resolved = resolveOptions(opts);
  const account = keychainAccountFor(resolved.home, key);
  const configFile = path.join(assertConfigEnvDirectory(resolved.home), "config.env");
  const fallbackMarker = keychainFallbackMarker(key);
  const previousConfig = readRegularConfigEnv(configFile, resolved.home);
  const previousKeychain = getKeychainSecret(account, resolved);
  if (previousKeychain.status === "error") {
    throw new ApiKeyStoreError(`Could not safely update the OS keychain credential: ${previousKeychain.error ?? previousKeychain.reason}.`, "lookup-failed");
  }
  if (keepExisting && previousKeychain.status === "found") {
    throw new ApiKeyStoreError("The OS keychain already holds an API key.", "already-stored");
  }
  const write = setKeychainSecret(account, secret, { ...resolved, label: `Nexus Code ${key}` });
  if (write.stored) {
    let cleanupError: unknown;
    try {
      removeConfigEnvSecret(key, resolved.home);
      removeConfigEnvSecret(fallbackMarker, resolved.home);
      const remaining = readRegularConfigEnv(configFile, resolved.home);
      if (remaining !== undefined) {
        const parsed = parseDotenv(remaining);
        if (parsed[key]?.trim() || parsed[fallbackMarker] !== undefined) {
          throw new Error("A plaintext API-key value or fallback marker remains in config.env after cleanup.");
        }
      }
    } catch (error) {
      cleanupError = error;
    }
    if (cleanupError !== undefined) {
      try {
        restoreApiKeyKeychain(account, previousKeychain, resolved);
        if (previousConfig !== undefined) writeCompleteConfigEnv(configFile, previousConfig, resolved.home);
      } catch (rollbackError) {
        throw new AggregateError([cleanupError, rollbackError], "Plaintext cleanup failed and the prior API-key state could not be restored.");
      }
      throw new ApiKeyStoreError("Could not remove the old plaintext fallback; the keychain update was rolled back.", "rolled-back");
    }
    return { storage: "keychain", backend: write.backend, account: write.account, service: write.service };
  }
  if (write.reason === "locked-or-error") {
    throw new ApiKeyStoreError(`Could not store API key in the available OS keychain: ${write.error ?? write.reason}.`, "refused");
  }
  const file = writeConfigEnvSecrets({ [key]: secret, [fallbackMarker]: "1" }, resolved.home);
  return { storage: "config.env", file, fallbackReason: write.reason };
}

function keychainFallbackMarker(envVar: string): string {
  return `NEXUS_KEYCHAIN_FALLBACK_${validateEnvVarName(envVar)}`;
}

function restoreApiKeyKeychain(account: string, previous: KeychainReadResult, options: KeychainEnvironment): void {
  if (previous.status === "found") {
    const result = setKeychainSecret(account, previous.value, options);
    if (!result.stored) throw new Error(`Could not restore the previous OS keychain credential: ${result.error ?? result.reason}.`);
    return;
  }
  if (previous.status === "not_found") {
    const result = deleteKeychainSecret(account, options);
    if (!result.available || result.error) throw new Error(`Could not remove the uncommitted OS keychain credential: ${result.error ?? "keychain unavailable"}.`);
    if (!result.deleted && getKeychainSecret(account, options).status !== "not_found") {
      throw new Error("Could not confirm removal of the uncommitted OS keychain credential.");
    }
    return;
  }
  throw new Error("The previous OS keychain state could not be restored safely.");
}

const notices = new Map<string, string>();

/** What went wrong with the stored key for `envVar` when it was last read, if anything did. Never contains a key. */
export function keychainNotice(envVar: string): string | undefined {
  return notices.get(envVar);
}

const UNLOCK_ADVICE = "Unlock the keychain, or set NEXUS_DISABLE_KEYCHAIN=1 to use the copy in config.env.";

/** The keychain may hold a newer key than the file, so the file is not used. */
function withheldUnreadable(envVar: string): undefined {
  notices.set(envVar, `${envVar} was not sent: the OS keychain could not be read (is it locked?) and may hold a newer key than config.env. ${UNLOCK_ADVICE}`);
}

/** After a failed move into the keychain: the file copy, unless another key may be the right one. */
function afterFailedMove(envVar: string, value: string, file: string, markedFallback: boolean, error: unknown): ApiKeyReadResult | undefined {
  const failure = error instanceof ApiKeyStoreError ? error.failure : undefined;
  if (failure === undefined) {
    // The move stopped part way, so neither copy is known to be the right one.
    notices.set(envVar, `${envVar} was not sent: moving it from config.env to the OS keychain failed part way. Save the key again, or set ${envVar} in the environment.`);
    return undefined;
  }
  if (failure === "lookup-failed" && !markedFallback) return withheldUnreadable(envVar);
  notices.set(envVar, failure === "rolled-back"
    ? `${envVar} is still being read from config.env: it could not be moved to the OS keychain because config.env could not be updated. Make config.env and its directory writable.`
    : `The OS keychain did not accept ${envVar} (is it locked?), so it is being read from config.env. ${UNLOCK_ADVICE}`);
  return { value, storage: "config.env", file };
}

/**
 * The stored API key for `envVar`. Each read replaces the variable's notice, and prints it unless the read before said
 * the same: a locked keychain otherwise looks like a server rejecting the request.
 */
export function readApiKey(envVar: string, opts?: KeychainEnvironment): ApiKeyReadResult | undefined {
  const key = validateEnvVarName(envVar);
  const before = notices.get(key);
  notices.delete(key);
  const result = lookUpApiKey(key, resolveOptions(opts));
  const after = notices.get(key);
  if (after !== undefined && after !== before) process.stderr.write(`nexus: ${after}\n`);
  return result;
}

function lookUpApiKey(key: string, resolved: ReturnType<typeof resolveOptions>): ApiKeyReadResult | undefined {
  const file = configEnvPath(resolved.home);
  const marker = keychainFallbackMarker(key);
  let fileValues: Record<string, string>;
  try {
    fileValues = parseDotenv(readRegularConfigEnv(file, resolved.home) ?? "");
  } catch {
    return undefined;
  }
  const markedFallback = Object.hasOwn(fileValues, marker);
  if (markedFallback && fileValues[marker] !== "1") return undefined;
  const fallback = fileValues[key]?.trim();
  if (markedFallback) {
    if (!fallback) return undefined;
    if (!detectKeychainBackend(resolved).available) return { value: fallback, storage: "config.env", file };
    try {
      // A fallback marker makes the file value authoritative over any orphaned keychain item.
      const stored = storeApiKey(key, fallback, resolved);
      return stored.storage === "keychain"
        ? { value: fallback, storage: "keychain", backend: stored.backend }
        : { value: fallback, storage: "config.env", file: stored.file };
    } catch (error) {
      return afterFailedMove(key, fallback, file, true, error);
    }
  }
  const account = keychainAccountFor(resolved.home, key);
  let read = getKeychainSecret(account, resolved);
  if (fallback && read.status === "not_found") {
    try {
      const stored = storeApiKey(key, fallback, resolved, true);
      return stored.storage === "keychain"
        ? { value: fallback, storage: "keychain", backend: stored.backend }
        : { value: fallback, storage: "config.env", file: stored.file };
    } catch (error) {
      if (!(error instanceof ApiKeyStoreError) || error.failure !== "already-stored") return afterFailedMove(key, fallback, file, false, error);
      // A key appeared since the lookup (the keychain was unlocked, or another Nexus saved one), and it is the newer one.
      read = getKeychainSecret(account, resolved);
    }
  }
  if (read.status === "found" && read.value) {
    if (fallback) {
      try {
        removeConfigEnvSecret(key, resolved.home);
      } catch {
        notices.set(key, `${key} was not sent: it is in the OS keychain, but the old copy in config.env could not be removed. Make config.env and its directory writable, or remove that line.`);
        return undefined;
      }
    }
    return { value: read.value, storage: "keychain", backend: read.backend };
  }
  if (!fallback) return undefined;
  return read.status === "error" ? withheldUnreadable(key) : { value: fallback, storage: "config.env", file };
}

export function deleteApiKey(
  envVar: string,
  opts?: KeychainEnvironment,
): { removedFromKeychain: boolean; removedFromConfigEnv: boolean } {
  const key = validateEnvVarName(envVar);
  const resolved = resolveOptions(opts);
  const account = keychainAccountFor(resolved.home, key);
  const keychainResult = deleteKeychainSecret(account, resolved);
  let keychainConfirmationError: Error | undefined;
  if (keychainResult.available && !keychainResult.deleted && !keychainResult.error) {
    const confirmation = getKeychainSecret(account, resolved);
    if (confirmation.status !== "not_found") {
      keychainConfirmationError = new Error("OS keychain deletion could not be confirmed.");
    }
  }
  let removedFromConfigEnv = false;
  let configEnvError: unknown;
  try {
    removedFromConfigEnv = removeConfigEnvSecret(key, resolved.home);
    if (keychainResult.available && !keychainResult.error && !keychainConfirmationError) {
      removeConfigEnvSecret(keychainFallbackMarker(key), resolved.home);
    } else {
      // Keep an authoritative tombstone so a keychain item that becomes readable
      // later cannot resurrect a credential whose deletion was attempted.
      writeConfigEnvSecret(keychainFallbackMarker(key), "deleted", resolved.home);
    }
  } catch (error) {
    configEnvError = error;
  }
  const failures: Error[] = [];
  if (keychainResult.error) failures.push(new Error(`OS keychain deletion failed: ${keychainResult.error}`));
  if (keychainConfirmationError) failures.push(keychainConfirmationError);
  if (!keychainResult.available) {
    failures.push(new Error("OS keychain is unavailable; deletion cannot be confirmed."));
  }
  if (configEnvError) failures.push(new Error("config.env cleanup failed.", { cause: configEnvError }));
  if (failures.length > 0) {
    throw new ApiKeyDeletionError(failures, {
      removedFromKeychain: keychainResult.deleted,
      removedFromConfigEnv,
    });
  }
  return {
    removedFromKeychain: keychainResult.deleted,
    removedFromConfigEnv,
  };
}
