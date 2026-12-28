/**
 * Provider credentials: where each provider's key or sign-in comes from, in precedence order.
 *
 * 1. The provider's environment variable (operator environment / config.env / process env).
 * 2. Nexus's own store, ~/.config/nexus/credentials.json (mode 0600), written by `nexus connect` and the TUI.
 * 3. Connections already registered in other clients on this machine, read in place and never modified:
 *    Codex CLI (~/.codex/auth.json), opencode (~/.local/share/opencode/auth.json), crush
 *    (~/.local/share/crush/crush.json) and the GitHub Copilot editor plugins (~/.config/github-copilot/apps.json).
 *
 * An OAuth token read from another client is used while valid and re-read when it expires; Nexus never refreshes it,
 * because refresh tokens rotate and refreshing would sign the owning client out. All files are read from the
 * operator's credential home (credentialStorageHome), never from a HOME a project .env set.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { credentialStorageHome, shellCredentialSetting } from "./client.js";
import { acquireFileGuard, releaseFileGuard } from "./core/file_guard.js";
import { writePrivateFile } from "./core/durable_file.js";
import {
  activeKeychainEnvironment,
  deleteApiKey,
  deleteKeychainSecret,
  getKeychainSecret,
  keychainAccountFor,
  readConfigEnvSecret,
  readConfigEnvSecretOrThrow,
  readApiKey,
  removeConfigEnvSecret,
  setKeychainSecret,
  writeConfigEnvSecret,
  type KeychainBackendKind,
  type KeychainEnvironment,
} from "./keychain.js";
import { providerDefinition } from "./providers.js";

export type StoredCredential =
  | { type: "api"; key: string; label?: string; savedAt: string }
  | {
      type: "oauth";
      access: string;
      /** Refresh token (ChatGPT) or GitHub OAuth token (Copilot). */
      refresh?: string;
      /** Epoch ms; undefined when unknown. */
      expiresAt?: number;
      accountId?: string;
      label?: string;
      savedAt: string;
    };

export type CredentialStorageKind = "env" | "keychain" | "file" | "config.env" | "external";

export interface ResolvedCredential {
  /** Where it came from, for the operator: "$OPENAI_API_KEY", "Nexus", "Codex CLI", "opencode", ... */
  source: string;
  kind: "env" | "nexus" | "external";
  /** Authoritative storage tier that supplied this credential. */
  storage?: CredentialStorageKind;
  /** OS keychain backend when `storage` is `"keychain"`. */
  backend?: KeychainBackendKind;
  credential: StoredCredential;
  /** False for tokens owned by another client: Nexus must not refresh them. */
  refreshable: boolean;
  /** File it was read from (external and nexus). */
  file?: string;
}

interface KeychainApiReference {
  type: "api";
  storage: "keychain";
  backend: KeychainBackendKind;
  account: string;
  label?: string;
  savedAt: string;
}

type StoredRecord = StoredCredential | KeychainApiReference;

interface StoreFile {
  version: 1;
  providers: Record<string, StoredRecord>;
}

const LOCAL_ENDPOINT_CREDENTIAL_PREFIX = "nexus-local-endpoint:";
let credentialStoreWriteHookForTests: (() => void) | undefined;

/** Install a deterministic pre-write failure hook for credential transaction tests. */
export function setCredentialStoreWriteForTests(hook: (() => void) | undefined): void {
  credentialStoreWriteHookForTests = hook;
}

/** Stable credential-store key for one exact HTTP(S) origin; the credential never follows another endpoint. */
function localEndpointCredentialId(endpoint: string): string | undefined {
  try {
    const url = new URL(endpoint);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.origin === "null") return undefined;
    return `${LOCAL_ENDPOINT_CREDENTIAL_PREFIX}${url.origin}`;
  } catch {
    return undefined;
  }
}

export function saveLocalEndpointCredential(endpoint: string, key: string): boolean {
  const id = localEndpointCredentialId(endpoint);
  const value = key.trim();
  if (!id || !value || /[\r\n]/.test(value)) return false;
  saveCredential(id, { type: "api", key: value, savedAt: now() });
  return true;
}

function keychainOptions(): KeychainEnvironment {
  const override = activeKeychainEnvironment();
  return override ? { ...override, home: override.home ?? credentialStorageHome() } : { home: credentialStorageHome() };
}

function isKeychainApiReference(record: unknown, providerId?: string): record is KeychainApiReference {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  const candidate = record as Record<string, unknown>;
  return (
    candidate.type === "api" &&
    candidate.storage === "keychain" &&
    (candidate.backend === "macos-keychain" || candidate.backend === "linux-libsecret") &&
    typeof candidate.account === "string" &&
    candidate.account.length > 0 &&
    !/[\r\n\0]/.test(candidate.account) &&
    typeof candidate.savedAt === "string" &&
    !Number.isNaN(Date.parse(candidate.savedAt)) &&
    (!candidate.label || (typeof candidate.label === "string" && !/[\r\n\0]/.test(candidate.label))) &&
    (providerId === undefined || candidate.account === keychainAccountFor(credentialStorageHome(), providerId))
  );
}

function isKeychainApiMarker(record: unknown): boolean {
  return !!record && typeof record === "object" && !Array.isArray(record) &&
    (record as Record<string, unknown>).storage === "keychain";
}

function hydrateRecord(record: unknown, providerId?: string): { credential: StoredCredential; storage: "keychain" | "file"; backend?: KeychainBackendKind } | undefined {
  if (isKeychainApiMarker(record) && !isKeychainApiReference(record, providerId)) return undefined;
  if (isKeychainApiReference(record, providerId)) {
    const secret = getKeychainSecret(record.account, keychainOptions());
    if (secret.status !== "found") return undefined;
    return {
      credential: {
        type: "api",
        key: secret.value,
        ...(record.label ? { label: record.label } : {}),
        savedAt: record.savedAt,
      },
      storage: "keychain",
      backend: secret.backend,
    };
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const candidate = record as Record<string, unknown>;
  if (candidate.type === "api") {
    if (typeof candidate.key !== "string" || !candidate.key || /[\r\n\0]/.test(candidate.key) || typeof candidate.savedAt !== "string") return undefined;
    return { credential: record as StoredCredential, storage: "file" };
  }
  if (candidate.type === "oauth" && typeof candidate.access === "string" && candidate.access && typeof candidate.savedAt === "string") {
    return { credential: record as StoredCredential, storage: "file" };
  }
  return undefined;
}

/** Save a verified endpoint key and its selected model as one failure-atomic setup operation. */
export function commitLocalEndpointSetup(endpoint: string, key: string, commitSettings: () => unknown): boolean {
  const id = localEndpointCredentialId(endpoint);
  const value = key.trim();
  if (!id || !value || /[\r\n]/.test(value)) return false;

  return withCredentialStoreGuard(() => {
    const file = credentialsPath();
    let originalStore: StoreFile;
    try {
      originalStore = readStoreForWrite();
    } catch {
      throw new Error("Nexus could not safely update its credential store.");
    }
    const originalRecord = originalStore.providers[id];
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("The Nexus credential store is not a regular file.");
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !parsed.providers || typeof parsed.providers !== "object" || Array.isArray(parsed.providers)) {
        throw new Error("The Nexus credential store has an unsupported format.");
      }
      if (Object.hasOwn(parsed.providers, id)) {
        const entry = parsed.providers[id];
        if (isKeychainApiReference(entry, id)) {
          const secret = getKeychainSecret(entry.account, keychainOptions());
          if (secret.status === "unavailable" || secret.status === "error") {
            throw new Error("The local endpoint credential could not be read safely from the keychain.");
          }
        } else {
          if (!entry || typeof entry !== "object" || entry.type !== "api" || typeof entry.key !== "string" || !entry.key || typeof entry.savedAt !== "string") {
            throw new Error("The local endpoint credential has an unsupported format.");
          }
        }
      }
    } catch (error: unknown) {
      const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
      if (code !== "ENOENT") throw new Error("Nexus could not safely update its credential store.");
    }
    const hadStore = fs.existsSync(file);
    const options = keychainOptions();
    const accounts = new Set<string>([keychainAccountFor(credentialStorageHome(), id)]);
    if (isKeychainApiReference(originalRecord, id)) accounts.add(originalRecord.account);
    const previousSecrets = new Map([...accounts].map((account) => [account, getKeychainSecret(account, options)]));
    for (const secret of previousSecrets.values()) {
      if (secret.status === "error") throw new Error("The prior keychain state could not be read safely before endpoint setup.");
    }
    try {
      saveCredentialUnlocked(id, { type: "api", key: value, savedAt: now() });
      const settingsResult = commitSettings();
      if (settingsResult && typeof (settingsResult as { then?: unknown }).then === "function") throw new Error("Local endpoint settings persistence must be synchronous.");
      return true;
    } catch (error) {
      try {
        const currentRecord = readStoreForWrite().providers[id];
        if (isKeychainApiReference(currentRecord, id)) {
          for (const [account, secret] of previousSecrets) restoreKeychainSecret(account, secret, options);
        }
        if (hadStore) {
          writeStore(originalStore);
        } else {
          try { fs.unlinkSync(file); } catch (unlinkError: unknown) {
            const code = unlinkError && typeof unlinkError === "object" && "code" in unlinkError ? (unlinkError as { code?: unknown }).code : undefined;
            if (code !== "ENOENT") throw unlinkError;
          }
        }
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Local endpoint setup failed and its saved credential could not be restored.");
      }
      throw error;
    }
  });
}

export function localEndpointCredential(endpoint: string): { origin: string; key: string } | undefined {
  const id = localEndpointCredentialId(endpoint);
  if (!id) return undefined;
  const record = readStore().providers[id];
  if (!record || record.type !== "api") return undefined;
  const hydrated = hydrateRecord(record, id);
  if (hydrated?.credential.type !== "api") return undefined;
  return { origin: id.slice(LOCAL_ENDPOINT_CREDENTIAL_PREFIX.length), key: hydrated.credential.key };
}

/** Refuse binding when any saved local endpoint key cannot be identified and origin-checked. */
export function hasAnyUnavailableLocalEndpointCredential(): boolean {
  let store: StoreFile;
  try {
    store = readStore();
  } catch {
    return true;
  }
  for (const [id, record] of Object.entries(store.providers)) {
    if (!id.startsWith(LOCAL_ENDPOINT_CREDENTIAL_PREFIX)) continue;
    const origin = id.slice(LOCAL_ENDPOINT_CREDENTIAL_PREFIX.length);
    if (localEndpointCredentialId(origin) !== id || !record || record.type !== "api") return true;
    const hydrated = hydrateRecord(record, id);
    if (hydrated?.credential.type !== "api") return true;
  }
  return false;
}

/** Used only to prevent a project or caller-supplied key from escaping its saved endpoint origin. */
export function localEndpointCredentials(): Array<{ origin: string; key: string }> {
  const store = readStore();
  const result: Array<{ origin: string; key: string }> = [];
  for (const [id, record] of Object.entries(store.providers)) {
    if (!id.startsWith(LOCAL_ENDPOINT_CREDENTIAL_PREFIX) || record.type !== "api") continue;
    const origin = id.slice(LOCAL_ENDPOINT_CREDENTIAL_PREFIX.length);
    if (localEndpointCredentialId(origin) !== id) continue;
    const hydrated = hydrateRecord(record, id);
    if (hydrated?.credential.type === "api") result.push({ origin, key: hydrated.credential.key });
  }
  return result;
}

/** Refuse caller-supplied keys for an endpoint whose saved credential exists but cannot be validated or read. */
export function hasUnavailableLocalEndpointCredential(endpoint: string): boolean {
  const id = localEndpointCredentialId(endpoint);
  if (!id) return false;
  let record: unknown;
  try {
    record = readStore().providers[id];
  } catch {
    return true;
  }
  if (record === undefined) return false;
  const hydrated = hydrateRecord(record, id);
  return !hydrated || hydrated.credential.type !== "api";
}

export function credentialsPath(): string {
  return path.join(credentialStorageHome(), ".config/nexus/credentials.json");
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
}

function readStore(): StoreFile {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(credentialsPath(), "utf8")) as unknown;
  } catch (error: unknown) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return { version: 1, providers: {} };
    throw new Error("The Nexus credential store is unreadable or has an unsupported format.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("The Nexus credential store has an unsupported format.");
  }
  const candidate = raw as { version?: unknown; providers?: unknown };
  if (candidate.version !== 1 || !candidate.providers || typeof candidate.providers !== "object" || Array.isArray(candidate.providers)) {
    throw new Error("The Nexus credential store has an unsupported format.");
  }
  return { version: 1, providers: candidate.providers as Record<string, StoredRecord> };
}

function readStoreForWrite(): StoreFile {
  try {
    const raw = JSON.parse(fs.readFileSync(credentialsPath(), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.version !== 1 || !raw.providers || typeof raw.providers !== "object" || Array.isArray(raw.providers)) {
      throw new Error("Unsupported credential store");
    }
    return { version: 1, providers: raw.providers };
  } catch (error: any) {
    if (error?.code === "ENOENT") return { version: 1, providers: {} };
    throw new Error("The Nexus credential store is unreadable or has an unsupported format.");
  }
}

/** Atomic, owner-only write: a credential file is never briefly world-readable or half-written. */
function writeStore(store: StoreFile): void {
  const file = credentialsPath();
  credentialStoreWriteHookForTests?.();
  writePrivateFile(file, JSON.stringify(store, null, 2) + "\n", { durable: true });
}

function cloneStore(store: StoreFile): StoreFile {
  return { version: 1, providers: { ...store.providers } };
}

function restoreKeychainSecret(account: string, previous: ReturnType<typeof getKeychainSecret>, options: KeychainEnvironment): void {
  if (previous.status === "found") {
    const restored = setKeychainSecret(account, previous.value, options);
    if (!restored.stored) throw new Error(`Could not restore the previous OS keychain credential: ${restored.error ?? restored.reason}.`);
    return;
  }
  if (previous.status === "not_found") {
    const removed = deleteKeychainSecret(account, options);
    if (!removed.available || removed.error) throw new Error(`Could not remove the uncommitted OS keychain credential: ${removed.error ?? "keychain unavailable"}.`);
    if (!removed.deleted && getKeychainSecret(account, options).status !== "not_found") {
      throw new Error("Could not confirm removal of the uncommitted OS keychain credential.");
    }
    return;
  }
  throw new Error("The previous OS keychain credential state could not be restored safely.");
}

function saveProviderApiFallback(
  store: StoreFile,
  providerId: string,
  envVar: string,
  credential: Extract<StoredCredential, { type: "api" }>,
): void {
  const home = credentialStorageHome();
  const previousFallback = readConfigEnvSecret(envVar, home);
  writeConfigEnvSecret(envVar, credential.key, home);
  if (!(providerId in store.providers)) return;
  delete store.providers[providerId];
  try {
    writeStore(store);
  } catch (writeError) {
    try {
      if (previousFallback === undefined) removeConfigEnvSecret(envVar, home);
      else writeConfigEnvSecret(envVar, previousFallback, home);
    } catch (rollbackError) {
      throw new AggregateError([writeError, rollbackError], "Credential fallback update failed and its previous config.env value could not be restored.");
    }
    throw writeError;
  }
}

function withCredentialStoreGuard<T>(callback: () => T): T {
  const file = credentialsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const guard = acquireFileGuard(`${file}.lock`, { label: "Credential store guard", waitMs: 5000 });
  if (!guard) throw new Error("The Nexus credential store is busy; retry after the current update finishes.");
  try {
    const result = callback();
    if (result && typeof (result as any).then === "function") throw new Error("Credential store transactions must be synchronous.");
    return result;
  } finally {
    releaseFileGuard(guard);
  }
}

function saveCredentialUnlocked(providerId: string, credential: StoredCredential): void {
  const store = readStoreForWrite();
  const previousStore = cloneStore(store);
  const existingRecord = store.providers[providerId];
  if (isKeychainApiMarker(existingRecord) && !isKeychainApiReference(existingRecord, providerId)) {
    throw new Error("The existing keychain credential reference is malformed; refusing to replace it.");
  }
  if (credential.type === "api") {
    const providerEnvVar = providerDefinition(providerId)?.credentialEnv;
    const providerHome = credentialStorageHome();
    const previousFallback = providerEnvVar ? readConfigEnvSecret(providerEnvVar, providerHome) : undefined;
    const existingKeychainReference = isKeychainApiReference(existingRecord, providerId);
    const account = keychainAccountFor(credentialStorageHome(), providerId);
    const options = keychainOptions();
    const previousSecret = getKeychainSecret(account, options);
    if (previousSecret.status === "error") {
      throw new Error(`Could not safely update the OS keychain credential: ${previousSecret.error ?? previousSecret.reason}.`);
    }
    if (existingKeychainReference && previousSecret.status !== "found" && previousSecret.status !== "not_found") {
      throw new Error("Could not replace a keychain-backed credential because its existing secret is unavailable.");
    }
    const written = setKeychainSecret(account, credential.key, {
      ...options,
      label: credential.label ? `Nexus Code (${credential.label})` : `Nexus Code (${providerId})`,
    });
    if (written.stored) {
      store.providers[providerId] = {
        type: "api",
        storage: "keychain",
        backend: written.backend,
        account: written.account,
        ...(credential.label ? { label: credential.label } : {}),
        savedAt: credential.savedAt,
      };
      try {
        writeStore(store);
      } catch (writeError) {
        try {
          restoreKeychainSecret(account, previousSecret, options);
          writeStore(previousStore);
        } catch (rollbackError) {
          throw new AggregateError([writeError, rollbackError], "Credential update failed and its previous keychain state could not be restored.");
        }
        throw writeError;
      }
      if (providerEnvVar) {
        try {
          const removed = removeConfigEnvSecret(providerEnvVar, providerHome);
          if (previousFallback !== undefined && !removed) {
            throw new Error("The stale config.env credential could not be removed.");
          }
        } catch (cleanupError) {
          try {
            restoreKeychainSecret(account, previousSecret, options);
            writeStore(previousStore);
            if (previousFallback !== undefined) writeConfigEnvSecret(providerEnvVar, previousFallback, providerHome);
          } catch (rollbackError) {
            throw new AggregateError([cleanupError, rollbackError], "Credential migration failed and its prior keychain, store, or fallback state could not be restored.");
          }
          throw new Error("Could not remove the stale config.env credential; keychain migration was rolled back.", { cause: cleanupError });
        }
      }
      return;
    }
    if (existingKeychainReference) {
      throw new Error(`Could not update the existing keychain-backed credential: ${written.error ?? written.reason}.`);
    }
    if (written.reason === "locked-or-error") {
      throw new Error(`Could not store credential in the available OS keychain: ${written.error ?? written.reason}.`);
    }
    if (!providerEnvVar) {
      if (providerId.startsWith(LOCAL_ENDPOINT_CREDENTIAL_PREFIX)) {
        store.providers[providerId] = credential;
        writeStore(store);
        return;
      }
      throw new Error("The OS keychain is unavailable and this provider has no config.env fallback variable.");
    }
    saveProviderApiFallback(store, providerId, providerEnvVar, credential);
    return;
  }
  store.providers[providerId] = credential;
  writeStore(store);
}

function removeCredentialUnlocked(providerId: string): boolean {
  const store = readStoreForWrite();
  const previousStore = cloneStore(store);
  const existing = store.providers[providerId];
  if (isKeychainApiMarker(existing) && !isKeychainApiReference(existing, providerId)) {
    throw new Error("The keychain credential reference is malformed; refusing to remove its unknown secret.");
  }
  const providerEnvVar = providerDefinition(providerId)?.credentialEnv;
  if (existing === undefined && providerEnvVar) {
    const removed = deleteApiKey(providerEnvVar, keychainOptions());
    return removed.removedFromKeychain || removed.removedFromConfigEnv;
  }
  const isKeychainRef = isKeychainApiReference(existing, providerId);
  const account = isKeychainRef
    ? existing.account
    : keychainAccountFor(credentialStorageHome(), providerId);
  const options = keychainOptions();
  const previousSecret = getKeychainSecret(account, options);
  if (isKeychainRef && previousSecret.status === "error") {
    throw new Error(`Could not remove credential from OS keychain: ${previousSecret.error ?? previousSecret.reason}.`);
  }
  if (isKeychainRef && previousSecret.status === "unavailable") {
    throw new Error("Could not remove keychain-backed credential because the OS keychain is unavailable.");
  }
  const configHome = credentialStorageHome();
  const previousFallback = providerEnvVar ? readConfigEnvSecret(providerEnvVar, configHome) : undefined;
  if (providerEnvVar && previousFallback !== undefined && !removeConfigEnvSecret(providerEnvVar, configHome)) {
    throw new Error("Could not remove the stale config.env credential before disconnecting the provider.");
  }
  const keychainDelete = deleteKeychainSecret(account, options);
  if (isKeychainRef && (!keychainDelete.available || keychainDelete.error)) {
    throw new Error(
      keychainDelete.error
        ? `Could not remove credential from OS keychain: ${keychainDelete.error}`
        : "Could not remove keychain-backed credential because the OS keychain is unavailable.",
    );
  }
  if (isKeychainRef && previousSecret.status === "found" && !keychainDelete.deleted) {
    const confirmation = getKeychainSecret(account, options);
    if (confirmation.status !== "not_found") {
      throw new Error("Could not confirm that the keychain-backed credential was removed; preserving its stored reference.");
    }
  }
  const existedInStore = providerId in store.providers;
  if (existedInStore) {
    delete store.providers[providerId];
    try {
      writeStore(store);
    } catch (writeError) {
      try {
        if (keychainDelete.deleted) restoreKeychainSecret(account, previousSecret, options);
        writeStore(previousStore);
        if (providerEnvVar && previousFallback !== undefined) writeConfigEnvSecret(providerEnvVar, previousFallback, configHome);
      } catch (rollbackError) {
        throw new AggregateError([writeError, rollbackError], "Credential removal failed and its previous keychain state could not be restored.");
      }
      throw writeError;
    }
  }
  return existedInStore || keychainDelete.deleted;
}

export function saveCredential(providerId: string, credential: StoredCredential): void {
  withCredentialStoreGuard(() => saveCredentialUnlocked(providerId, credential));
}

/**
 * Saves an API key like saveCredential. Returns a function that puts back what Nexus held for the provider before, unless
 * another process has saved or removed the credential since.
 */
export function replaceCredential(providerId: string, credential: Extract<StoredCredential, { type: "api" }>): () => void {
  let earlier: StoredCredential | undefined;
  withCredentialStoreGuard(() => {
    earlier = ownCredential(providerId);
    saveCredentialUnlocked(providerId, credential);
  });
  return () => withCredentialStoreGuard(() => {
    if (!holdsCredential(providerId, credential)) return;
    const envVar = providerDefinition(providerId)?.credentialEnv;
    if (earlier) saveCredentialUnlocked(providerId, earlier);
    // The key went to config.env because there is no keychain, so a removal must not ask the keychain to confirm it.
    else if (envVar && !readStore().providers[providerId]) removeConfigEnvSecret(envVar, credentialStorageHome());
    else removeCredentialUnlocked(providerId);
  });
}

/**
 * What Nexus itself holds for the provider: its store, or config.env where no keychain is available. Throws when a key is
 * there but cannot be read, so that it is not taken for one that is gone.
 */
function ownCredential(providerId: string): StoredCredential | undefined {
  const record = readStore().providers[providerId];
  if (record) {
    const held = hydrateRecord(record, providerId)?.credential;
    if (!held && isKeychainApiReference(record, providerId) && getKeychainSecret(record.account, keychainOptions()).status !== "not_found") {
      throw new Error("The earlier key cannot be read from the keychain, so it was not replaced.");
    }
    return held;
  }
  const envVar = providerDefinition(providerId)?.credentialEnv;
  let key: string | undefined;
  try {
    key = envVar && readConfigEnvSecretOrThrow(envVar, credentialStorageHome());
  } catch (error) {
    throw new Error(`The earlier key cannot be read, so it was not replaced: ${error instanceof Error ? error.message : String(error)}`);
  }
  return key ? { type: "api", key, savedAt: now() } : undefined;
}

/** Whether `credential` is still the one held. Throws when the keychain or config.env does not give the key to compare. */
function holdsCredential(providerId: string, credential: Extract<StoredCredential, { type: "api" }>): boolean {
  const record = readStore().providers[providerId];
  if (!record) {
    const envVar = providerDefinition(providerId)?.credentialEnv;
    try {
      return envVar !== undefined && readConfigEnvSecretOrThrow(envVar, credentialStorageHome()) === credential.key;
    } catch (error) {
      throw new Error(`The saved key cannot be read, so it was left as it is: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (record.savedAt !== credential.savedAt) return false;
  const held = hydrateRecord(record, providerId)?.credential;
  if (!held) throw new Error("The saved key cannot be read, so it was left as it is.");
  return held.type === "api" && held.key === credential.key;
}

/** Removes Nexus's own credential; connections owned by other clients or the environment are untouched. */
export function removeCredential(providerId: string): boolean {
  return withCredentialStoreGuard(() => removeCredentialUnlocked(providerId));
}

/** Expiry (epoch ms) from a JWT's `exp` claim, without verifying it (advisory only). */
export function jwtExpiry(token: string | undefined): number | undefined {
  const claims = jwtClaims(token);
  return typeof claims?.exp === "number" ? claims.exp * 1000 : undefined;
}

export function jwtClaims(token: string | undefined): Record<string, any> | undefined {
  const part = token?.split(".")[1];
  if (!part) return undefined;
  try {
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8"));
  } catch {
    return undefined;
  }
}

/** ChatGPT account id from ID/access token claims. */
export function chatgptAccountId(...tokens: Array<string | undefined>): string | undefined {
  for (const t of tokens) {
    const c = jwtClaims(t);
    const id = c?.chatgpt_account_id ?? c?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (typeof id === "string" && id) return id;
  }
  return undefined;
}

const now = () => new Date().toISOString();
/** A crush api_key may be a "$VAR" reference rather than a value. */
const literalKey = (v: unknown): string | undefined => (typeof v === "string" && v.trim() && !v.trim().startsWith("$") ? v.trim() : undefined);

/** Names other clients use for Nexus's provider ids. */
const OPENCODE_IDS: Record<string, string[]> = {
  openrouter: ["openrouter"],
  openai: ["openai"],
  anthropic: ["anthropic"],
  chatgpt: ["openai"],
  copilot: ["github-copilot"],
};
const CRUSH_IDS: Record<string, string[]> = { openrouter: ["openrouter"], openai: ["openai"], anthropic: ["anthropic"], chatgpt: ["openai"], copilot: ["copilot"] };

/** Connections registered in other clients for `providerId`, best first. Read-only. */
export function externalCredentials(providerId: string): ResolvedCredential[] {
  const home = credentialStorageHome();
  const out: ResolvedCredential[] = [];
  const oauthWanted = providerId === "chatgpt" || providerId === "copilot";

  if (providerId === "chatgpt") {
    const file = path.join(home, ".codex/auth.json");
    const codex = readJson(file);
    const t = codex?.tokens;
    if (typeof t?.access_token === "string" && t.access_token) {
      out.push({
        source: "Codex CLI",
        kind: "external",
        file,
        refreshable: false,
        credential: {
          type: "oauth",
          access: t.access_token,
          expiresAt: jwtExpiry(t.access_token),
          accountId: t.account_id || chatgptAccountId(t.id_token, t.access_token),
          savedAt: codex.last_refresh ?? now(),
        },
      });
    }
  }

  const ocFile = path.join(home, ".local/share/opencode/auth.json");
  const oc = readJson(ocFile);
  for (const id of OPENCODE_IDS[providerId] ?? []) {
    const e = oc?.[id];
    if (!e || typeof e !== "object") continue;
    if (oauthWanted && e.type === "oauth" && typeof e.access === "string") {
      out.push({
        source: "opencode",
        kind: "external",
        file: ocFile,
        refreshable: false,
        credential: {
          type: "oauth",
          access: e.access,
          refresh: providerId === "copilot" ? e.refresh : undefined, // Copilot: the GitHub token, exchangeable without rotation
          expiresAt: typeof e.expires === "number" && e.expires > 0 ? e.expires : jwtExpiry(e.access),
          accountId: e.accountId,
          savedAt: now(),
        },
      });
    } else if (!oauthWanted && e.type === "api" && literalKey(e.key)) {
      out.push({ source: "opencode", kind: "external", file: ocFile, refreshable: false, credential: { type: "api", key: literalKey(e.key)!, savedAt: now() } });
    }
  }

  const crushFile = path.join(home, ".local/share/crush/crush.json");
  const crush = readJson(crushFile);
  for (const id of CRUSH_IDS[providerId] ?? []) {
    const p = crush?.providers?.[id];
    if (!p || typeof p !== "object") continue;
    const o = p.oauth;
    if (oauthWanted && o && typeof o.access_token === "string") {
      out.push({
        source: "crush",
        kind: "external",
        file: crushFile,
        refreshable: false,
        credential: {
          type: "oauth",
          access: o.access_token,
          refresh: providerId === "copilot" ? o.refresh_token : undefined,
          expiresAt: typeof o.expires_at === "number" && o.expires_at > 0 ? o.expires_at * 1000 : jwtExpiry(o.access_token),
          accountId: o.account_id,
          savedAt: now(),
        },
      });
    } else if (!oauthWanted && literalKey(p.api_key)) {
      out.push({ source: "crush", kind: "external", file: crushFile, refreshable: false, credential: { type: "api", key: literalKey(p.api_key)!, savedAt: now() } });
    }
  }

  if (providerId === "copilot") {
    for (const name of ["apps.json", "hosts.json"]) {
      const file = path.join(home, ".config/github-copilot", name);
      const data = readJson(file);
      if (!data || typeof data !== "object") continue;
      const entry = Object.entries(data).find(([k, v]: [string, any]) => (k === "github.com" || k.startsWith("github.com:")) && typeof v?.oauth_token === "string");
      if (entry) {
        const githubToken = (entry[1] as any).oauth_token as string;
        out.push({
          source: "GitHub Copilot plugin",
          kind: "external",
          file,
          refreshable: false,
          // No Copilot token yet: the GitHub token is exchanged for one on first use (no rotation involved).
          credential: { type: "oauth", access: "", refresh: githubToken, expiresAt: 0, savedAt: now() },
        });
      }
    }
  }
  return out;
}

/**
 * The credential a provider connection uses: its environment variable, else Nexus's store, else a connection
 * registered in another client. `envVar` is the provider's variable (undefined for OAuth-only providers).
 */
/** The API key a provider connection uses (env, Nexus store, or another client); undefined for sign-in providers. */
export function providerApiKey(providerId: string, envVar?: string): string | undefined {
  const r = resolveCredential(providerId, envVar);
  return r?.credential.type === "api" ? r.credential.key : undefined;
}

export function resolveCredential(providerId: string, envVar?: string): ResolvedCredential | undefined {
  const env = envVar ? shellCredentialSetting(envVar) : undefined;
  if (env) return { source: `$${envVar}`, kind: "env", storage: "env", refreshable: false, credential: { type: "api", key: env, savedAt: now() } };
  const own = readStore().providers[providerId];
  if (own) {
    const hydrated = hydrateRecord(own, providerId);
    if (!hydrated) return undefined;
    return {
      source: own.label ?? "Nexus",
      kind: "nexus",
      storage: hydrated.storage,
      ...(hydrated.backend ? { backend: hydrated.backend } : {}),
      refreshable: true,
      credential: hydrated.credential,
      file: credentialsPath(),
    };
  }
  if (envVar) {
    const fallback = readApiKey(envVar, keychainOptions());
    if (fallback?.storage === "keychain") {
      return {
        source: "Nexus",
        kind: "nexus",
        storage: "keychain",
        backend: fallback.backend,
        refreshable: true,
        credential: { type: "api", key: fallback.value, savedAt: now() },
      };
    }
    if (fallback?.storage === "config.env") {
      return {
        source: "~/.config/nexus/config.env",
        kind: "env",
        storage: "config.env",
        file: fallback.file,
        refreshable: false,
        credential: { type: "api", key: fallback.value, savedAt: now() },
      };
    }
  }
  return externalCredentials(providerId)[0];
}
