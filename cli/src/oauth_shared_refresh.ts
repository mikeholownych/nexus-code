/**
 * Refreshing Nexus's own sign-in when another process may be refreshing the same one (docs/INVARIANTS.md I-AUTH-5).
 *
 * A rotating refresh token is consumed by its first use. `refreshOAuth` already shares one request among callers in this
 * process; this adds the other processes: a file guard beside the credential store serialises refreshes, and after
 * getting it the store is read again, so a sign-in another process just refreshed is used as it is instead of being
 * refreshed a second time with a token that no longer works. The wait is bounded; on a timeout or a guard that cannot be
 * taken the refresh proceeds unguarded, as it did before (a failure then surfaces as the usual sign-in error).
 */
import { acquireFileGuard, releaseFileGuard, type FileGuard } from "./core/file_guard.js";
import { credentialsPath, resolveCredential, saveCredential, type StoredCredential } from "./credentials.js";
import { refreshOAuth } from "./oauth.js";

type OAuthCredential = Extract<StoredCredential, { type: "oauth" }>;

const GUARD_WAIT_MS = 10_000;
const inProcess = new Map<string, Promise<OAuthCredential>>();

export interface SharedRefreshDeps {
  refresh?: (providerId: string, cred: OAuthCredential) => Promise<StoredCredential>;
  readStored?: (providerId: string) => StoredCredential | undefined;
  save?: (providerId: string, cred: OAuthCredential) => void;
  guardPath?: string;
  now?: () => number;
}

/**
 * Returns a usable credential. `staleAccess` is the access token the caller found unusable: a stored credential with a
 * different, unexpired token was refreshed by someone else meanwhile and is used as it is.
 */
export function refreshStoredSignIn(providerId: string, cred: OAuthCredential, staleAccess: string | undefined, deps: SharedRefreshDeps = {}): Promise<OAuthCredential> {
  const key = `${providerId}\u0000${cred.refresh ?? ""}`;
  const inFlight = inProcess.get(key);
  if (inFlight) return inFlight;
  const run = doRefresh(providerId, cred, staleAccess, deps).finally(() => { if (inProcess.get(key) === run) inProcess.delete(key); });
  inProcess.set(key, run);
  return run;
}

async function doRefresh(providerId: string, cred: OAuthCredential, staleAccess: string | undefined, deps: SharedRefreshDeps): Promise<OAuthCredential> {
  const refresh = deps.refresh ?? ((id, c) => refreshOAuth(id, c));
  const readStored = deps.readStored ?? ((id) => resolveCredential(id)?.credential);
  const save = deps.save ?? saveCredential;
  const now = deps.now ?? Date.now;
  let guard: FileGuard | null = null;
  const guardPath = deps.guardPath ?? `${credentialsPath()}.refresh.lock`;
  try { guard = acquireFileGuard(guardPath, { label: "OAuth refresh guard", waitMs: GUARD_WAIT_MS }); } catch { guard = null; }
  try {
    const latest = readStored(providerId);
    if (latest?.type === "oauth" && latest.access && latest.access !== staleAccess && (latest.expiresAt === undefined || latest.expiresAt - now() > 60_000)) return latest;
    const source = latest?.type === "oauth" && latest.refresh ? latest : cred;
    const fresh = (await refresh(providerId, source)) as OAuthCredential;
    save(providerId, fresh);
    return fresh;
  } finally {
    releaseFileGuard(guard);
  }
}
