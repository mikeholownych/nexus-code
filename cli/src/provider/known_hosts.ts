/**
 * Trust-On-First-Use (TOFU) SHA-256 TLS leaf certificate fingerprint store and
 * host-scoped HTTPS transport (`~/.config/nexus/known_hosts.json`, mode 0600).
 *
 * Security invariants:
 * - Never sets NODE_TLS_REJECT_UNAUTHORIZED=0 or mutates https.globalAgent.
 * - TOFU is eligible strictly for loopback, .local mDNS, RFC1918, link-local,
 *   CGNAT, and IPv6 ULA hosts — never public internet domains or public IPs.
 * - Pinned connections verify the peer leaf certificate's DER SHA-256 digest
 *   during `secureConnect` before a single HTTP header or body byte is written.
 */
import { createHash, X509Certificate } from "node:crypto";
import * as fs from "node:fs";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import * as tls from "node:tls";
import { withStoreLock } from "../core/content_trust.js";
import { writePrivateFile } from "../core/durable_file.js";

export interface KnownHostRecord {
  fingerprint256: string;
  displayName?: string;
  pinnedAt: string;
}

export interface KnownHostsFile {
  version: 1;
  hosts: Record<string, KnownHostRecord>;
}

export interface ProbedTlsCertificate {
  hostPort: string;
  fingerprint256: string;
  subjectCN?: string;
}

const KNOWN_HOSTS_MAX_BYTES = 256 * 1024;
const HEX_PAIR_FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const RAW_HEX_FINGERPRINT = /^[0-9A-Fa-f]{64}$/;

const TOFU_RECOVERABLE_TLS_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  // CERT_HAS_EXPIRED is left out on purpose: an expired certificate is refused, not offered for trust.
]);

export class TlsPinMismatchError extends Error {
  readonly code = "ERR_TLS_CERT_PIN_MISMATCH";
  readonly hostPort: string;
  readonly expectedFingerprint256: string;
  readonly actualFingerprint256: string;

  constructor(hostPort: string, expectedFingerprint256: string, actualFingerprint256: string) {
    super(
      `TLS certificate fingerprint mismatch for ${hostPort}: expected SHA256:${expectedFingerprint256}, received SHA256:${actualFingerprint256}`,
    );
    this.name = "TlsPinMismatchError";
    this.hostPort = hostPort;
    this.expectedFingerprint256 = expectedFingerprint256;
    this.actualFingerprint256 = actualFingerprint256;
  }
}

export function knownHostsPath(homeDir: string = process.env.HOME || os.homedir()): string {
  return path.join(path.resolve(homeDir), ".config", "nexus", "known_hosts.json");
}

/**
 * Normalize a SHA-256 certificate fingerprint (`SHA256:AA:BB:...`, `aa:bb:...`, or 64-char hex)
 * into canonical uppercase colon-delimited `AA:BB:...:FF`. Returns undefined if invalid.
 */
export function normalizeFingerprint256(input: string | undefined | null): string | undefined {
  if (typeof input !== "string") return undefined;
  let cleaned = input.trim();
  if (cleaned.toUpperCase().startsWith("SHA256:")) {
    cleaned = cleaned.slice("SHA256:".length).trim();
  }
  const upper = cleaned.toUpperCase();
  if (HEX_PAIR_FINGERPRINT.test(upper)) return upper;
  if (RAW_HEX_FINGERPRINT.test(upper)) {
    const pairs: string[] = [];
    for (let i = 0; i < 64; i += 2) {
      pairs.push(upper.slice(i, i + 2));
    }
    return pairs.join(":");
  }
  return undefined;
}

/** Compute canonical colon-delimited uppercase SHA-256 fingerprint directly from X.509 DER bytes. */
export function sha256FingerprintFromDer(der: Buffer | Uint8Array): string {
  const hex = createHash("sha256").update(der).digest("hex").toUpperCase();
  const pairs: string[] = [];
  for (let i = 0; i < 64; i += 2) {
    pairs.push(hex.slice(i, i + 2));
  }
  return pairs.join(":");
}

function stripIpv6Brackets(hostname: string): string {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

/** Canonical `<host>:<port>` key (brackets preserved for IPv6 literals). */
export function hostPortKey(urlOrHost: string | URL, explicitPort?: number): string | undefined {
  try {
    if (urlOrHost instanceof URL || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(String(urlOrHost).trim())) {
      const parsed = urlOrHost instanceof URL ? urlOrHost : new URL(urlOrHost.trim());
      const bareHost = stripIpv6Brackets(parsed.hostname);
      if (!bareHost || /[\r\n\0\s]/.test(bareHost)) return undefined;
      const port = explicitPort ?? (parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80);
      if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
      const formattedHost = bareHost.includes(":") ? `[${bareHost}]` : bareHost;
      return `${formattedHost}:${port}`;
    }
    const raw = String(urlOrHost).trim();
    if (!raw || /[\r\n\0\s]/.test(raw)) return undefined;
    if (explicitPort !== undefined) {
      const bare = stripIpv6Brackets(raw);
      if (!bare) return undefined;
      if (!Number.isSafeInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535) return undefined;
      const formattedHost = bare.includes(":") ? `[${bare}]` : bare;
      return `${formattedHost}:${explicitPort}`;
    }
    const parsed = new URL(`https://${raw}`);
    // URL drops 443 as the default port of https, but here it was written out.
    if (!parsed.port && !/^[^/?#]*:0*443(?:[/?#]|$)/.test(raw)) return undefined;
    return hostPortKey(parsed);
  } catch {
    return undefined;
  }
}

function isPrivateOrLocalIpv4(host: string): boolean {
  const parts = host.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isPrivateOrLocalIpv6(host: string): boolean {
  const zoneIdx = host.indexOf("%");
  const clean = (zoneIdx >= 0 ? host.slice(0, zoneIdx) : host).toLowerCase();
  if (clean === "::1") return true;
  if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // fc00::/7 ULA
  if (clean.startsWith("fe8") || clean.startsWith("fe9") || clean.startsWith("fea") || clean.startsWith("feb")) {
    return true; // fe80::/10 link-local
  }
  if (clean.startsWith("::ffff:")) {
    const v4 = clean.slice("::ffff:".length);
    if (net.isIP(v4) === 4) return isPrivateOrLocalIpv4(v4);
  }
  return false;
}

/**
 * True ONLY for loopback, `.local` mDNS hostnames, RFC1918 private LAN IPs,
 * link-local, CGNAT, and IPv6 ULA/link-local addresses. Never true for public domains/IPs.
 */
export function isTofuEligibleHost(hostnameOrUrl: string | URL): boolean {
  let rawHost: string;
  try {
    if (hostnameOrUrl instanceof URL) {
      rawHost = hostnameOrUrl.hostname;
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(hostnameOrUrl.trim())) {
      rawHost = new URL(hostnameOrUrl.trim()).hostname;
    } else {
      rawHost = hostnameOrUrl.trim();
    }
  } catch {
    return false;
  }
  const host = stripIpv6Brackets(rawHost);
  if (!host || /[\r\n\0\s/@]/.test(host)) return false;
  if (host === "localhost") return true;
  const zoneStripped = host.includes("%") ? host.slice(0, host.indexOf("%")) : host;
  const ipKind = net.isIP(zoneStripped);
  if (ipKind === 4) return isPrivateOrLocalIpv4(zoneStripped);
  if (ipKind === 6) return isPrivateOrLocalIpv6(host);
  if (host.endsWith(".local")) {
    const labels = host.split(".");
    return labels.length >= 2 && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  }
  return false;
}

function collectErrorCodes(err: unknown): string[] {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur) && seen.size < 8) {
    seen.add(cur);
    const rec = cur as Record<string, unknown>;
    if (typeof rec.code === "string" && rec.code) codes.push(rec.code);
    cur = rec.cause;
  }
  return codes;
}

/**
 * True when `err` is an unknown-issuer / self-signed / altname mismatch TLS verification
 * failure on an `https://` endpoint whose host is eligible for LAN/local TOFU pinning.
 */
export function isTofuRecoverableTlsError(err: unknown, targetUrl: string | URL): boolean {
  let parsed: URL;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || !isTofuEligibleHost(parsed)) return false;
  const codes = collectErrorCodes(err);
  if (codes.some((code) => code === "ERR_TLS_CERT_PIN_MISMATCH")) return false;
  if (codes.some((code) => TOFU_RECOVERABLE_TLS_CODES.has(code))) return true;
  // Node's bundled fetch sometimes wraps OpenSSL self-signed messages in cause.message without code
  const cause = err && typeof err === "object" && "cause" in err ? (err as { cause?: unknown }).cause : undefined;
  const causeMsg = cause instanceof Error ? cause.message : undefined;
  const errMsg = err instanceof Error ? err.message : String(err);
  const msg = causeMsg ?? errMsg;
  return /self[- ]signed certificate|unable to verify the first certificate|Hostname\/IP does not match certificate/i.test(msg);
}

function sanitizeDisplayLabel(input: string | undefined, fallback: string): string {
  if (!input) return fallback;
  const cleaned = input.replace(/[\x00-\x1f\x7f[\]\r\n]/g, "").trim().slice(0, 64);
  return cleaned || fallback;
}

export function formatTofuPrompt(displayName: string | undefined, hostPort: string, fingerprint256: string): string {
  const label = sanitizeDisplayLabel(displayName, hostPort);
  return `Trust ${label} at ${hostPort} [SHA256:${fingerprint256}]? [y/N]`;
}

export function readKnownHosts(homeDir?: string): KnownHostsFile {
  return { version: 1, hosts: readPinStore(homeDir).hosts };
}

/**
 * The pins, and apart from them every entry, as written, of a host with a fingerprint that cannot be read: such a host
 * stays a refusal, not a gap, even when another spelling of its name has a pin that can be read.
 */
function readPinStore(homeDir?: string): { hosts: Record<string, KnownHostRecord>; unreadable: Map<string, Record<string, unknown>> } {
  const file = knownHostsPath(homeDir);
  let pathStat: fs.Stats;
  try {
    pathStat = fs.lstatSync(file);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { hosts: {}, unreadable: new Map() };
    throw new Error("Unable to inspect known_hosts.json.");
  }
  if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
    throw new Error("Nexus known_hosts.json must be a regular file (not a symlink).");
  }
  if (pathStat.size > KNOWN_HOSTS_MAX_BYTES) {
    throw new Error("Nexus known_hosts.json exceeds the 256 KiB size limit.");
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(file, flags);
  let raw: string;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > KNOWN_HOSTS_MAX_BYTES) {
      throw new Error("Nexus known_hosts.json must be a bounded regular file.");
    }
    raw = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Nexus known_hosts.json is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Nexus known_hosts.json must contain a JSON object.");
  }
  const root = parsed as Record<string, unknown>;
  if (root.version !== 1 || !root.hosts || typeof root.hosts !== "object" || Array.isArray(root.hosts)) {
    throw new Error("Nexus known_hosts.json has an invalid schema.");
  }
  const hosts: Record<string, KnownHostRecord> = {};
  const written = new Map<string, Record<string, unknown>>();
  const refused = new Set<string>();
  for (const [rawKey, entry] of Object.entries(root.hosts as Record<string, unknown>)) {
    const key = hostPortKey(rawKey);
    if (!key) continue;
    written.set(key, { ...written.get(key), [rawKey]: entry });
    const rec = (entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {}) as Record<string, unknown>;
    const fp = normalizeFingerprint256(typeof rec.fingerprint256 === "string" ? rec.fingerprint256 : undefined);
    const pinnedAt = typeof rec.pinnedAt === "string" && !Number.isNaN(Date.parse(rec.pinnedAt))
      ? rec.pinnedAt
      : new Date(0).toISOString();
    if (!fp) {
      refused.add(key);
      continue;
    }
    hosts[key] = {
      fingerprint256: fp,
      ...(typeof rec.displayName === "string" && rec.displayName.trim()
        ? { displayName: sanitizeDisplayLabel(rec.displayName, key) }
        : {}),
      pinnedAt,
    };
  }
  for (const key of refused) delete hosts[key];
  return { hosts, unreadable: new Map([...written].filter(([key]) => refused.has(key))) };
}

/** The pin of `<host>:<port>`, if there is one. Throws when the store cannot be read: a pin that is there must not be passed over. */
export function lookupKnownHostPin(urlOrHostPort: string | URL, homeDir?: string): KnownHostRecord | undefined {
  const key = hostPortKey(urlOrHostPort);
  if (!key) return undefined;
  const store = readPinStore(homeDir);
  refuseUnreadablePin(store.unreadable, key);
  return store.hosts[key];
}

function refuseUnreadablePin(unreadable: ReadonlyMap<string, unknown>, key: string): void {
  if (unreadable.has(key)) throw new Error(`The certificate fingerprint saved for ${key} in known_hosts.json cannot be read, so Nexus does not connect to it. Correct or remove that entry.`);
}

/**
 * Atomically persist a SHA-256 leaf fingerprint pin for `<host>:<port>` in `known_hosts.json` (`0600`). A pin that is
 * there with another fingerprint is kept, and TlsPinMismatchError thrown: only the operator removes one.
 */
export function saveKnownHostPin(
  urlOrHostPort: string | URL,
  fingerprintInput: string,
  displayName?: string,
  homeDir?: string,
): KnownHostRecord {
  const key = hostPortKey(urlOrHostPort);
  if (!key) throw new Error("Cannot pin TLS certificate: invalid host:port.");
  const checkUrl = urlOrHostPort instanceof URL
    ? urlOrHostPort
    : /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(String(urlOrHostPort))
      ? new URL(String(urlOrHostPort))
      : new URL(`https://${key}`);
  if (!isTofuEligibleHost(checkUrl)) {
    throw new Error(`Refusing TOFU certificate pin for non-local host '${checkUrl.hostname}'.`);
  }
  const fingerprint256 = normalizeFingerprint256(fingerprintInput);
  if (!fingerprint256) {
    throw new Error("Cannot pin TLS certificate: invalid SHA-256 fingerprint.");
  }
  const file = knownHostsPath(homeDir);
  const record: KnownHostRecord = {
    fingerprint256,
    ...(displayName ? { displayName: sanitizeDisplayLabel(displayName, key) } : {}),
    pinnedAt: new Date().toISOString(),
  };
  withStoreLock(file, () => {
    const { hosts, unreadable } = readPinStore(homeDir);
    refuseUnreadablePin(unreadable, key);
    const pinned = hosts[key]?.fingerprint256;
    if (pinned && pinned !== fingerprint256) throw new TlsPinMismatchError(key, pinned, fingerprint256);
    const next = { version: 1, hosts: { ...Object.assign({}, ...unreadable.values()), ...hosts, [key]: record } };
    writePrivateFile(file, `${JSON.stringify(next, null, 2)}\n`, { durable: true });
  }, "known_hosts.json");
  return record;
}

/**
 * Perform a one-shot TLS handshake (`rejectUnauthorized: false`) sending ZERO application bytes,
 * solely to read the server leaf certificate's SHA-256 fingerprint for TOFU verification.
 */
export function probeTlsLeafCertificate(
  targetUrl: string | URL,
  timeoutMs = 1500,
): Promise<ProbedTlsCertificate> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }
    if (parsed.protocol !== "https:") {
      reject(new Error("TLS certificate probe requires an https:// endpoint."));
      return;
    }
    if (!isTofuEligibleHost(parsed)) {
      reject(new Error(`TLS TOFU probe is not permitted for non-local host '${parsed.hostname}'.`));
      return;
    }
    const host = stripIpv6Brackets(parsed.hostname);
    const port = parsed.port ? Number(parsed.port) : 443;
    const key = hostPortKey(parsed, port);
    if (!key) {
      reject(new Error("Invalid host:port for TLS certificate probe."));
      return;
    }
    let settled = false;
    const finish = (err?: Error, cert?: ProbedTlsCertificate) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err || !cert) reject(err ?? new Error("Failed to read peer TLS certificate."));
      else resolve(cert);
    };

    const socket = tls.connect({
      host,
      port,
      ...(net.isIP(host) === 0 ? { servername: host } : {}),
      // No certificate is trusted here: nothing is sent, and the connection is closed once the certificate is read, so
      // that the operator can be shown its fingerprint. A verified handshake would end before it could be read.
      rejectUnauthorized: false,
    });

    const timer = setTimeout(() => {
      const timeoutErr = new Error(`TLS certificate probe timed out after ${timeoutMs}ms`);
      timeoutErr.name = "TimeoutError";
      finish(timeoutErr);
    }, Math.max(50, timeoutMs));
    timer.unref?.();

    socket.once("secureConnect", () => {
      try {
        const peer = socket.getPeerCertificate(false);
        if (!peer || (!peer.raw && !peer.fingerprint256)) {
          finish(new Error("TLS peer presented no leaf certificate."));
          return;
        }
        const fingerprint256 = peer.raw?.length
          ? sha256FingerprintFromDer(peer.raw)
          : normalizeFingerprint256(peer.fingerprint256);
        if (!fingerprint256) {
          finish(new Error("Could not compute SHA-256 fingerprint for peer TLS certificate."));
          return;
        }
        let subjectCN: string | undefined;
        if (peer.raw?.length) {
          try {
            const x509 = new X509Certificate(peer.raw);
            const match = /(?:^|\n)CN=([^\r\n]+)/.exec(x509.subject);
            if (match?.[1]) subjectCN = sanitizeDisplayLabel(match[1], "");
          } catch {
            // The name is only a label in the prompt; the address is shown instead.
          }
        } else if (typeof peer.subject?.CN === "string") {
          subjectCN = sanitizeDisplayLabel(peer.subject.CN, "");
        }
        finish(undefined, {
          hostPort: key,
          fingerprint256,
          ...(subjectCN ? { subjectCN } : {}),
        });
      } catch (err: unknown) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

    socket.once("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

function verifyPeerLeafFingerprint(
  hostPort: string,
  expectedFingerprint256: string,
  peer: tls.PeerCertificate | undefined,
): TlsPinMismatchError | undefined {
  const actual = peer?.raw?.length
    ? sha256FingerprintFromDer(peer.raw)
    : normalizeFingerprint256(peer?.fingerprint256);
  if (!actual || actual !== expectedFingerprint256) {
    return new TlsPinMismatchError(hostPort, expectedFingerprint256, actual ?? "NONE");
  }
  return undefined;
}

/**
 * Host-and-port-scoped `https.Agent` that accepts ONLY a peer leaf certificate whose
 * SHA-256 DER digest matches `expectedFingerprint256`. Any attempt to connect to a
 * different host or port is rejected immediately.
 */
export class PinnedHostHttpsAgent extends https.Agent {
  private readonly expectedHost: string;
  private readonly expectedPort: number;
  private readonly expectedHostPort: string;
  private readonly expectedFingerprint256: string;
  /** A socket whose handshake has not ended: the agent does not know it yet. */
  private connecting?: tls.TLSSocket;

  constructor(host: string, port: number, fingerprint256: string, options?: https.AgentOptions) {
    super({ keepAlive: false, ...options });
    const cleanHost = stripIpv6Brackets(host);
    const normalizedFp = normalizeFingerprint256(fingerprint256);
    const key = hostPortKey(cleanHost, port);
    if (!cleanHost || !normalizedFp || !key || !isTofuEligibleHost(cleanHost)) {
      throw new Error(`Refusing to construct PinnedHostHttpsAgent for ineligible target '${host}:${port}'.`);
    }
    this.expectedHost = cleanHost;
    this.expectedPort = port;
    this.expectedHostPort = key;
    this.expectedFingerprint256 = normalizedFp;
  }

  override destroy(): void {
    this.connecting?.destroy();
    super.destroy();
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: net.Socket) => void,
  ): net.Socket {
    const targetHost = stripIpv6Brackets(String(options.hostname ?? options.host ?? ""));
    const targetPort = Number(options.port ?? 443);
    if (targetHost !== this.expectedHost || targetPort !== this.expectedPort) {
      const err = new Error(
        `PinnedHostHttpsAgent scoped to ${this.expectedHostPort} refused connection to ${targetHost}:${targetPort}`,
      );
      if (callback) {
        queueMicrotask(() => callback(err, undefined as unknown as net.Socket));
        return new net.Socket();
      }
      throw err;
    }

    const tlsOpts: tls.ConnectionOptions = {
      ...(options as tls.ConnectionOptions),
      host: this.expectedHost,
      port: this.expectedPort,
      ...(net.isIP(this.expectedHost) === 0 ? { servername: this.expectedHost } : {}),
      // Certificate chain CA validation is replaced strictly for this single (host, port)
      // by exact leaf DER SHA-256 verification before any HTTP payload bytes are written.
      rejectUnauthorized: false,
      checkServerIdentity: (_servername, cert) =>
        verifyPeerLeafFingerprint(this.expectedHostPort, this.expectedFingerprint256, cert),
    };

    if (!callback) {
      // Fallback path when caller does not supply an async connection callback:
      // verify on secureConnect and destroy immediately on mismatch.
      const sock = tls.connect(tlsOpts);
      sock.once("secureConnect", () => {
        const mismatch = verifyPeerLeafFingerprint(
          this.expectedHostPort,
          this.expectedFingerprint256,
          sock.getPeerCertificate(false),
        );
        if (mismatch) sock.destroy(mismatch);
      });
      return sock;
    }

    let settled = false;
    const sock = tls.connect(tlsOpts);
    this.connecting = sock;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      callback(err, sock);
    };

    sock.once("secureConnect", () => {
      if (settled) return;
      const mismatch = verifyPeerLeafFingerprint(
        this.expectedHostPort,
        this.expectedFingerprint256,
        sock.getPeerCertificate(false),
      );
      if (mismatch) {
        fail(mismatch);
        return;
      }
      settled = true;
      this.connecting = undefined;
      callback(null, sock);
    });

    sock.once("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });

    return undefined as unknown as net.Socket;
  }
}

function normalizeRequestHeaders(headers: RequestInit["headers"]): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    const out: Record<string, string> = {};
    for (const [k, v] of headers) out[k] = v;
    return out;
  }
  return { ...(headers as Record<string, string>) };
}

/**
 * Web `fetch`-compatible HTTPS request scoped exclusively to a single pinned `<host>:<port>`
 * and `expectedFingerprint256`. Supports streaming SSE bodies (`ReadableStream<Uint8Array>`),
 * `AbortSignal` cancellation/timeouts, and `redirect: "error"`.
 */
export async function pinnedHttpsFetch(
  input: string | URL,
  init: RequestInit = {},
  expectedFingerprintInput: string,
): Promise<Response> {
  const url = input instanceof URL ? input : new URL(input);
  if (url.protocol !== "https:") {
    throw new Error("pinnedHttpsFetch requires an https:// URL.");
  }
  const expectedFingerprint256 = normalizeFingerprint256(expectedFingerprintInput);
  if (!expectedFingerprint256) {
    throw new Error("pinnedHttpsFetch requires a valid SHA-256 fingerprint.");
  }
  const host = stripIpv6Brackets(url.hostname);
  const port = url.port ? Number(url.port) : 443;
  const signal = init.signal ?? undefined;
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }

  const agent = new PinnedHostHttpsAgent(host, port, expectedFingerprint256);
  const method = (init.method ?? "GET").toUpperCase();
  const headers = normalizeRequestHeaders(init.headers);
  let bodyBuffer: Buffer | undefined;
  if (init.body !== undefined && init.body !== null) {
    if (typeof init.body === "string") {
      bodyBuffer = Buffer.from(init.body, "utf8");
    } else if (init.body instanceof Uint8Array) {
      bodyBuffer = Buffer.from(init.body);
    } else if (init.body instanceof ArrayBuffer) {
      bodyBuffer = Buffer.from(init.body);
    } else {
      bodyBuffer = Buffer.from(String(init.body), "utf8");
    }
    if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-length")) {
      headers["Content-Length"] = String(bodyBuffer.byteLength);
    }
  }

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const wrapTransportFailure = (err: unknown): Error => {
      if (signal?.aborted) {
        const reason = signal.reason;
        if (reason instanceof Error) return reason;
        return new DOMException("The operation was aborted.", "AbortError");
      }
      if (err instanceof Error && err.name === "TimeoutError") return err;
      const cause = err instanceof Error ? err : new Error(String(err));
      const wrapped = new TypeError("fetch failed", { cause });
      return wrapped;
    };

    const req = https.request(
      {
        protocol: "https:",
        hostname: host,
        port,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (init.redirect === "error" && status >= 300 && status < 400) {
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          res.destroy();
          const redirectErr = Object.assign(new Error(`Unexpected redirect HTTP ${status}`), {
            code: "ERR_FR_REDIRECT_DISALLOWED",
          });
          reject(new TypeError("fetch failed", { cause: redirectErr }));
          return;
        }

        const onStreamAbort = () => {
          const reason = signal?.reason instanceof Error
            ? signal.reason
            : new DOMException("The operation was aborted.", "AbortError");
          res.destroy(reason);
        };
        if (signal) {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) {
            onStreamAbort();
            settled = true;
            reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
            return;
          }
          signal.addEventListener("abort", onStreamAbort, { once: true });
          res.once("close", () => signal.removeEventListener("abort", onStreamAbort));
        }

        const hasNoBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
        let response: Response;
        try {
          const responseHeaders = new Headers();
          for (const [key, val] of Object.entries(res.headers)) {
            if (val === undefined) continue;
            if (Array.isArray(val)) {
              for (const item of val) responseHeaders.append(key, item);
            } else {
              responseHeaders.set(key, val);
            }
          }
          const head = { status, statusText: res.statusMessage ?? "", headers: responseHeaders };
          // A status that a Response cannot hold (600 and above) is refused before the body is taken over.
          new Response(null, head);
          response = new Response(hasNoBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), head);
        } catch (err) {
          settled = true;
          res.destroy();
          agent.destroy();
          reject(wrapTransportFailure(err));
          return;
        }
        settled = true;
        resolve(response);
      },
    );

    const onAbort = () => {
      const reason = signal?.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError");
      req.destroy(reason);
      agent.destroy();
      if (!settled) {
        settled = true;
        reject(reason);
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      reject(wrapTransportFailure(err));
    });

    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}
