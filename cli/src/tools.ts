import { randomUUID } from "node:crypto";
import { realpathAllowingMissing } from "./core/socket_files.js";
import { isPathWithin } from "./path_within.js";
import { evaluatorPipes, evaluatorChannel, releaseEvaluatorChannel, sandboxGitIdentity, sandboxWorkerEngines, wrapSandboxedWorker, type SandboxedCommandResult, type SandboxCommandDependencies, type SandboxMode } from "./sandbox.js";
import { hasChildMemoryContext } from "./core/child_memory.js";
import { spawn, ChildProcess } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import * as dns from "node:dns";
import { URL, fileURLToPath } from "node:url";
import { ToolDefinition, ExecutionResult } from "./types.js";
import { EGRESS_SECRET_BLOCKED, SecurityManager, VERIFICATION_CONFIG_PROTECTED, type VerificationEditContext } from "./security.js";
import { inspectOutbound, sendsExternally } from "./core/egress_inspector.js";
import { FILE_EDIT_TOOLS } from "./file_diff.js";
import { InformationFlowBoundary, matchesLocalOrigins, parseLocalOrigins } from "./core/egress.js";
import { htmlToReadableText } from "./core/html_text.js";
import { CapabilityRegistry, HARNESS_TOOLS, defaultRegistry } from "./core/capabilities.js";
import { isBridgeBound } from "./core/tool_registry.js";
import { isSafeReadOnlyCommand } from "./core/authority.js";
import { permitsEgressHost } from "./core/managed_policy.js";
import { buildCommandEnvironment } from "./command_env.js";
import { getBuildIdentity } from "./build_identity.js";
import { isWorkspaceTrusted } from "./workspace_trust.js";
import { fenceDiagnostics, lspDiagnosticRecords } from "./diagnostics.js";
import { WorkspaceConcurrencyCoordinator, type WritePreconditionResult, type PeerClaimWarning } from "./core/concurrency.js";
export { HARNESS_TOOLS, defaultRegistry };

/** JSON-RPC protocol version spoken between the CLI and harness-core (REQ-REL-103). */
export const CORE_PROTOCOL_VERSION = 1;

export function supportsReadOnlySandboxEngine(engine: SandboxedCommandResult["engine"]): boolean {
  return engine === "bwrap" || engine === "seatbelt";
}

export function readOnlyWorkspaceDescriptorPath(fd: number, pid = process.pid, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!Number.isSafeInteger(fd) || fd < 3) return undefined;
  if (platform === "darwin") return `/dev/fd/${fd}`;
  if (platform === "linux") return `/proc/${pid}/fd/${fd}`;
  return undefined;
}

/** Rust engine binaries the bridge looks for, in order (release before debug). */
export function coreBinaryCandidates(): string[] {
  const packagedCoreDir = process.env.NEXUS_HOME ? path.join(process.env.NEXUS_HOME, "lib", "core") : undefined;
  const explicit = process.env.NEXUS_CORE_BIN?.trim();
  const home = process.env.HOME || process.env.USERPROFILE;
  const candidates = [
    ...(explicit ? [path.resolve(explicit)] : []),
    ...(packagedCoreDir ? [path.join(packagedCoreDir, "harness-core")] : []),
    path.resolve(__dirname, "../../core/target/release/harness-core"),
    path.resolve(__dirname, "../../core/target/debug/harness-core"),
    path.resolve(__dirname, "../../core/target/release/harness-core.exe"),
    path.resolve(__dirname, "../../core/target/debug/harness-core.exe"),
    // Installed/package layouts and common local build locations.
    path.resolve(__dirname, "../core/harness-core"),
    path.resolve(__dirname, "../../lib/core/harness-core"),
    ...(home ? [
      path.join(home, "nexus-code", "core", "target", "release", "harness-core"),
      path.join(home, "nexus-code", "core", "target", "debug", "harness-core"),
      path.join(home, ".nexus", "bin", "harness-core"),
    ] : []),
  ];
  return [...new Set(candidates)];
}

/** The engine binary the bridge would run, or undefined when it falls back to `cargo run`. */
export function resolveCoreBinary(): string | undefined {
  return coreBinaryCandidates().find((candidate) => fs.existsSync(candidate));
}

/** Cargo manifest the bridge's `cargo run` fallback builds. */
export function coreCargoManifest(): string {
  if (process.env.NEXUS_HOME) return path.resolve(process.env.NEXUS_HOME, "lib", "core", "Cargo.toml");
  return path.resolve(__dirname, "../../core/Cargo.toml");
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


/**
 * Why deleting `target` is refused, or null: the workspace root itself, and `.git` or anything inside it. The Rust
 * engine enforces the same rule; checking here denies the call before it is dispatched (or offered for approval).
 */
export function forbiddenDeletion(workspace: string, target: string): string | null {
  const p = target.trim();
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, p);
  if (!p || resolved === root) return "Security Violation: Cannot delete workspace root directory";
  if (path.relative(root, resolved).split(/[\\/]/).includes(".git")) return "Security Violation: Cannot delete .git or anything inside it";
  return null;
}

/**
 * Why deleting the directory `target` is refused, or null: it holds a protected path, which deleting the directory
 * would delete with it (the path check on `target` itself sees only the directory's own name). The walk stops at the
 * first protected path, does not follow symbolic links, has no size limit, and gives the event loop a turn every few
 * hundred entries so that a large tree does not hold everything else up.
 */
export async function protectedBelow(workspace: string, target: string, isProtected: (candidate: string) => boolean): Promise<string | null> {
  const root = path.resolve(workspace, target.trim());
  let seen = 0;
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      // A symbolic link here is not followed: lstat says what `root` itself is, and entries carry their own type.
      if (dir === root && !fs.lstatSync(dir).isDirectory()) return null;
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      // Not there, or unreadable: the engine will refuse or fail.
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (isProtected(full)) return `Security Violation: '${target}' contains the protected path '${path.relative(root, full)}' and cannot be deleted as a whole`;
      if (entry.isDirectory()) pending.push(full);
      if (++seen % 256 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return null;
}

/**
 * Parses and expands a standard IPv6 string into a 128-bit BigInt value.
 */
function parseIPv6ToBigInt(ip: string): bigint | null {
  const zoneIndex = ip.indexOf("%");
  const cleanIp = (zoneIndex >= 0 ? ip.slice(0, zoneIndex) : ip).toLowerCase();

  let v4Suffix: string | null = null;
  let baseIp = cleanIp;
  const lastColon = cleanIp.lastIndexOf(":");
  if (lastColon >= 0) {
    const after = cleanIp.slice(lastColon + 1);
    if (after.includes(".")) {
      v4Suffix = after;
      baseIp = cleanIp.slice(0, lastColon);
    }
  }

  let groups: string[];
  if (baseIp.includes("::")) {
    const halves = baseIp.split("::");
    if (halves.length !== 2) return null;
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const needed = (v4Suffix ? 6 : 8) - (left.length + right.length);
    if (needed < 0) return null;
    groups = [...left, ...Array(needed).fill("0"), ...right];
  } else {
    groups = baseIp.split(":");
  }

  if (v4Suffix) {
    if (groups.length !== 6) return null;
    const v4Parts = v4Suffix.split(".").map((x) => parseInt(x, 10));
    if (v4Parts.length !== 4 || v4Parts.some((n) => isNaN(n) || n < 0 || n > 255)) return null;
    const g6 = ((v4Parts[0] << 8) | v4Parts[1]).toString(16);
    const g7 = ((v4Parts[2] << 8) | v4Parts[3]).toString(16);
    groups.push(g6, g7);
  }

  if (groups.length !== 8) return null;

  let value = 0n;
  for (const g of groups) {
    const num = parseInt(g, 16);
    if (isNaN(num) || num < 0 || num > 0xffff) return null;
    value = (value << 16n) | BigInt(num);
  }
  return value;
}

/**
 * Validates whether an IP address (IPv4 or IPv6) is a globally reachable public IP.
 * Rejects loopback, private networks, CGNAT, link-local, ULA, multicast, and reserved ranges.
 */
export function isPublicIp(ip: string): boolean {
  let clean = ip.trim();
  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1);
  }
  const v4 = net.isIP(clean) === 4;
  const v6 = net.isIP(clean) === 6;
  if (!v4 && !v6) return false;

  if (v4) {
    const parts = clean.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => isNaN(n) || n < 0 || n > 255)) return false;
    const [a, b, c] = parts;
    // 0.0.0.0/8 (Broadcast/This host - RFC 1122)
    if (a === 0) return false;
    // 10.0.0.0/8 (RFC 1918)
    if (a === 10) return false;
    // 100.64.0.0/10 (CGNAT / Shared Address Space RFC 6598)
    if (a === 100 && b >= 64 && b <= 127) return false;
    // 127.0.0.0/8 (Loopback RFC 1122)
    if (a === 127) return false;
    // 169.254.0.0/16 (Link-local RFC 3927)
    if (a === 169 && b === 254) return false;
    // 172.16.0.0/12 (RFC 1918)
    if (a === 172 && b >= 16 && b <= 31) return false;
    // 192.0.0.0/24 (IETF Protocol Assignments RFC 6890)
    if (a === 192 && b === 0 && c === 0) return false;
    // 192.0.2.0/24 (TEST-NET-1 RFC 5737)
    if (a === 192 && b === 0 && c === 2) return false;
    // 192.88.99.0/24 (6to4 Relay Anycast RFC 7526)
    if (a === 192 && b === 88 && c === 99) return false;
    // 192.168.0.0/16 (RFC 1918)
    if (a === 192 && b === 168) return false;
    // 198.18.0.0/15 (Benchmarking RFC 2544)
    if (a === 198 && (b === 18 || b === 19)) return false;
    // 198.51.100.0/24 (TEST-NET-2 RFC 5737)
    if (a === 198 && b === 51 && c === 100) return false;
    // 203.0.113.0/24 (TEST-NET-3 RFC 5737)
    if (a === 203 && b === 0 && c === 113) return false;
    // 224.0.0.0/4 (Multicast RFC 5771) and 240.0.0.0/4 (Reserved RFC 1112)
    if (a >= 224) return false;
    return true;
  }

  // IPv6
  const v6Big = parseIPv6ToBigInt(clean);
  if (v6Big === null) return false;

  // Unspecified :: (0)
  if (v6Big === 0n) return false;
  // Loopback ::1 (1)
  if (v6Big === 1n) return false;

  // IPv4-mapped address: ::ffff:0:0/96 (top 80 bits zero, next 16 bits 0xffff)
  if ((v6Big >> 32n) === 0xffffn) {
    const lower = Number(v6Big & 0xffffffffn);
    const a = (lower >>> 24) & 0xff;
    const b = (lower >>> 16) & 0xff;
    const c = (lower >>> 8) & 0xff;
    const d = lower & 0xff;
    return isPublicIp(`${a}.${b}.${c}.${d}`);
  }

  // IPv4-compatible (::/96, deprecated) and IPv4-translated (::ffff:0:0/96) forms embed an
  // IPv4 address in the low 32 bits. They are reserved/deprecated rather than globally
  // reachable, and some stacks map them to the embedded address; classify by the embedded
  // IPv4 address instead of treating the whole prefix as public.
  if ((v6Big >> 32n) === 0n || (v6Big >> 32n) === 0xffff0000n) {
    const lower = Number(v6Big & 0xffffffffn);
    const a = (lower >>> 24) & 0xff;
    const b = (lower >>> 16) & 0xff;
    const c = (lower >>> 8) & 0xff;
    const d = lower & 0xff;
    return isPublicIp(`${a}.${b}.${c}.${d}`);
  }

  // NAT64 well-known prefix: 64:ff9b::/96 (RFC 6052) embeds the IPv4 destination in the
  // low 32 bits. On an IPv6-only/NAT64 network the prefix reaches that IPv4 host, so a
  // loopback/private embedded address is an SSRF target, not public IPv6 space.
  if ((v6Big >> 32n) === 0x0064ff9b0000000000000000n) {
    const lower = Number(v6Big & 0xffffffffn);
    const a = (lower >>> 24) & 0xff;
    const b = (lower >>> 16) & 0xff;
    const c = (lower >>> 8) & 0xff;
    const d = lower & 0xff;
    return isPublicIp(`${a}.${b}.${c}.${d}`);
  }

  // NAT64 local-use prefix: 64:ff9b:1::/48 (RFC 8215) is never globally reachable.
  if ((v6Big >> 80n) === 0x0064ff9b0001n) return false;

  // IPv6 ULA: fc00::/7 (first 7 bits 0x7e -> fc00:: to fdff:ffff:...)
  if ((v6Big >> 121n) === 0x7en) return false;

  // IPv6 link-local: fe80::/10 (first 10 bits 0x3fa -> fe80:: to febf:ffff:...)
  if ((v6Big >> 118n) === 0x3fan) return false;

  // IPv6 multicast: ff00::/8 (first 8 bits 0xff)
  if ((v6Big >> 120n) === 0xffn) return false;

  // Discard prefix: 100::/64
  if ((v6Big >> 64n) === 0x0100000000000000n) return false;

  // Documentation: 2001:db8::/32 (first 32 bits 0x20010db8)
  if ((v6Big >> 96n) === 0x20010db8n) return false;

  // 6to4: 2002::/16 -> check encapsulated IPv4
  if ((v6Big >> 112n) === 0x2002n) {
    const v4Val = Number((v6Big >> 80n) & 0xffffffffn);
    const a = (v4Val >>> 24) & 0xff;
    const b = (v4Val >>> 16) & 0xff;
    const c = (v4Val >>> 8) & 0xff;
    const d = v4Val & 0xff;
    return isPublicIp(`${a}.${b}.${c}.${d}`);
  }

  return true;
}

export function isSafeOutboundUrl(urlStr: string): { safe: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { safe: false, reason: "Invalid URL format" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { safe: false, reason: `Blocked protocol '${parsed.protocol}'. Only http and https are permitted.` };
  }

  let hostname = parsed.hostname.toLowerCase();
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    hostname = hostname.slice(1, -1);
  }

  const allowedOrigins = parseLocalOrigins(process.env.NEXUS_LOCAL_ORIGINS);
  if (matchesLocalOrigins(hostname, parsed.origin, allowedOrigins)) {
    return { safe: true };
  }

  // Cloud metadata & special internal domains
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata.google.internal"
  ) {
    return { safe: false, reason: "SSRF Guard: Access to local/internal domains is blocked." };
  }

  // IPv4 check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map(Number);
    if (octets.some((o) => o > 255)) {
      return { safe: false, reason: "Invalid IP address" };
    }
    const [a, b] = octets;
    if (a === 127) {
      return { safe: false, reason: "SSRF Guard: Loopback access (127.0.0.0/8) is blocked." };
    }
    if (a === 169 && b === 254) {
      return { safe: false, reason: "SSRF Guard: Cloud metadata / Link-local address (169.254.0.0/16) is blocked." };
    }
    if (a === 10) {
      return { safe: false, reason: "SSRF Guard: Private network address (10.0.0.0/8) is blocked." };
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return { safe: false, reason: "SSRF Guard: Private network address (172.16.0.0/12) is blocked." };
    }
    if (a === 192 && b === 168) {
      return { safe: false, reason: "SSRF Guard: Private network address (192.168.0.0/16) is blocked." };
    }
    if (a === 0) {
      return { safe: false, reason: "SSRF Guard: Zero network address (0.0.0.0/8) is blocked." };
    }
    if (a === 100 && b >= 64 && b <= 127) {
      return { safe: false, reason: "SSRF Guard: CGNAT shared address (100.64.0.0/10) is blocked." };
    }
    if (!isPublicIp(hostname)) {
      return { safe: false, reason: `SSRF Guard: Non-public address ${hostname} is blocked.` };
    }
  }

  // IPv6 check
  if (net.isIP(hostname) === 6) {
    if (hostname === "::1") {
      return { safe: false, reason: "SSRF Guard: IPv6 loopback (::1) is blocked." };
    }
    if (!isPublicIp(hostname)) {
      return { safe: false, reason: `SSRF Guard: Non-public address ${hostname} is blocked.` };
    }
  }

  return { safe: true };
}

export interface SafeFetchOptions {
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  localOrigins?: readonly string[];
  /** Origins allowed only on the initial request (hop 0), never after a redirect. */
  hop0LocalOrigins?: readonly string[];
  /** Invoked on the initial URL and every redirect target before DNS resolution/connection. */
  validateUrl?: (url: URL, hopIndex: number) => void;
  signal?: AbortSignal;
  dnsLookup?: (hostname: string, options: any) => Promise<Array<{ address: string; family: number }>>;
}

export interface SafeFetchResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  text: string;
  finalUrl: string;
  truncated: boolean;
}

/**
 * SSRF-safe HTTP/HTTPS fetch (REQ-SEC-112).
 * Resolves host via DNS, refuses non-public addresses, pins the resolved address for connection,
 * executes manual redirects up to maxRedirects checking IP safety on every hop,
 * and streams the body up to maxBytes (default 5 MB) aborting early to prevent unbounded memory growth.
 */
export async function safeFetch(
  targetUrl: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResponse> {
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? 15000;
  const allowedOrigins =
    options.localOrigins ?? parseLocalOrigins(process.env.NEXUS_LOCAL_ORIGINS);
  const hop0AllowedOrigins = options.hop0LocalOrigins ?? [];
  const deadline = Date.now() + timeoutMs;

  let currentUrl = targetUrl;
  let redirectCount = 0;
  const reqHeaders: Record<string, string> = {
    "User-Agent": "Mozilla/5.0 (compatible; NexusCode/1.0)",
    ...(options.headers || {}),
  };

  while (true) {
    if (options.signal?.aborted) {
      throw new Error("Request cancelled");
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }

    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error(`Invalid URL format: '${currentUrl}'`);
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `Blocked protocol '${parsed.protocol}'. Only http and https are permitted.`
      );
    }

    if (options.validateUrl) {
      options.validateUrl(parsed, redirectCount);
    }

    let host = parsed.hostname.toLowerCase();
    if (host.startsWith("[") && host.endsWith("]")) {
      host = host.slice(1, -1);
    }

    const activeLocalOrigins = redirectCount === 0
      ? [...allowedOrigins, ...hop0AllowedOrigins]
      : allowedOrigins;
    const isExplicitlyAllowed = matchesLocalOrigins(host, parsed.origin, activeLocalOrigins);

    if (!isExplicitlyAllowed) {
      if (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal") ||
        host === "metadata.google.internal"
      ) {
        throw new Error("SSRF Guard: Access to local/internal domains is blocked.");
      }
    }

    let resolved: Array<{ address: string; family: number }> = [];
    if (net.isIP(host)) {
      resolved = [{ address: host, family: net.isIP(host) }];
    } else {
      const lookupFn = options.dnsLookup ?? dns.promises.lookup;
      try {
        const res = await lookupFn(host, { all: true });
        resolved = Array.isArray(res) ? res : [res];
      } catch (err: any) {
        throw new Error(`DNS lookup failed for '${host}': ${err.message}`);
      }
    }

    if (!resolved.length) {
      throw new Error(`DNS resolution returned no addresses for '${host}'`);
    }

    for (const addr of resolved) {
      if (!isPublicIp(addr.address)) {
        const addrAllowed =
          isExplicitlyAllowed ||
          matchesLocalOrigins(addr.address, parsed.origin, activeLocalOrigins);
        if (!addrAllowed) {
          throw new Error(`SSRF Guard: Non-public address ${addr.address} is blocked.`);
        }
      }
    }

    const pinnedAddr = resolved[0].address;
    const pinnedFamily = resolved[0].family;

    // Connect over a socket we create ourselves, pinned to the validated address. Passing a
    // `lookup` callback to http(s).request instead lets Node emit some connect failures
    // (ENETUNREACH, EINVAL) on the socket before the request has attached its error listener,
    // which surfaces as an unhandled 'error' event and terminates the whole process.
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    const createConnection = () => {
      if (parsed.protocol === "https:") {
        return tls.connect({
          host: pinnedAddr,
          port,
          ...(net.isIP(host) ? {} : { servername: host }),
        });
      }
      return net.connect({ host: pinnedAddr, port, family: pinnedFamily });
    };

    const reqOptions: http.RequestOptions = {
      method: "GET",
      hostname: parsed.hostname,
      port,
      path: parsed.pathname + parsed.search,
      headers: {
        ...reqHeaders,
        Host: parsed.host,
      },
      createConnection,
    };

    const res: http.IncomingMessage = await new Promise((resolve, reject) => {
      const transport = parsed.protocol === "https:" ? https : http;
      const req = transport.request(reqOptions, resolve);
      const onAbort = () => req.destroy(new Error("Request cancelled"));
      if (options.signal) {
        if (options.signal.aborted) {
          req.destroy(new Error("Request cancelled"));
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      req.on("error", reject);
      const timer = setTimeout(() => {
        req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      }, Math.max(1, deadline - Date.now()));
      req.on("close", () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      });
      req.end();
    });

    const status = res.statusCode || 0;
    if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
      res.destroy();
      redirectCount++;
      if (redirectCount > maxRedirects) {
        throw new Error(`Too many redirects (maximum ${maxRedirects})`);
      }
      const nextUrl = new URL(res.headers.location, currentUrl).toString();
      if (new URL(nextUrl).origin !== parsed.origin) {
        if (reqHeaders.authorization) delete reqHeaders.authorization;
        if (reqHeaders.cookie) delete reqHeaders.cookie;
      }
      currentUrl = nextUrl;
      continue;
    }

    let bytesRead = 0;
    let truncated = false;
    const chunks: Buffer[] = [];
    for await (const chunk of res) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bytesRead + buf.length > maxBytes) {
        const remaining = maxBytes - bytesRead;
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          bytesRead += remaining;
        }
        truncated = true;
        res.destroy();
        break;
      }
      chunks.push(buf);
      bytesRead += buf.length;
    }

    const bodyText = Buffer.concat(chunks, bytesRead).toString("utf-8");
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: res.statusMessage || "",
      headers: res.headers,
      text: bodyText,
      finalUrl: currentUrl,
      truncated,
    };
  }
}

/** Default `run_command` deadline in the Rust runner (seconds); mirrored here so the bridge can outlast it. */
export const RUN_COMMAND_DEFAULT_TIMEOUT_SECS = 60;
/** Extra time the bridge waits beyond the runner's own deadline (kill grace + reply), so the runner's structured result wins. */
export const RPC_GRACE_SECS = 5;
const RPC_DEFAULT_TIMEOUT_MS = 35_000;
const RPC_DEFAULT_TIMEOUT_SECS = RPC_DEFAULT_TIMEOUT_MS / 1000 - RPC_GRACE_SECS;
/** Keep bridge timers within Node's supported timeout range and command waits within one day. */
export const MAX_TOOL_TIMEOUT_SECS = 86_400;
const DEFAULT_MAX_TOOL_TIMEOUT_SECS = 1_800;

/** Maximum allowed tool timeout in seconds per REQ-SEC-107 (default 1800). */
export function maxToolTimeoutSecs(toolName?: string): number {
  const env = process.env.NEXUS_MAX_TOOL_TIMEOUT_SECS;
  let globalMaximum = DEFAULT_MAX_TOOL_TIMEOUT_SECS;
  if (env && /^\d+$/.test(env)) {
    try {
      const parsed = BigInt(env);
      if (parsed >= 1n) globalMaximum = parsed > BigInt(MAX_TOOL_TIMEOUT_SECS) ? MAX_TOOL_TIMEOUT_SECS : Number(parsed);
    } catch {
      // Invalid operator values retain the existing finite default.
    }
  }
  const perTool = toolName ? configuredToolTimeoutSecs(toolName) : undefined;
  return perTool === undefined ? globalMaximum : Math.min(globalMaximum, perTool);
}

/** Per-tool settings define that tool's default and cap; the global maximum remains a hard ceiling. */
function toolTimeoutEnvName(toolName: string): string {
  return `NEXUS_TOOL_TIMEOUT_SECS_${toolName.toUpperCase()}`;
}

function configuredToolTimeoutSecs(toolName: string): number | undefined {
  if (!/^[a-z][a-z0-9_]*$/.test(toolName)) return undefined;
  const value = process.env[toolTimeoutEnvName(toolName)];
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_TOOL_TIMEOUT_SECS ? parsed : undefined;
}

function timeoutClampSetting(toolName: string): string {
  const perTool = configuredToolTimeoutSecs(toolName);
  return perTool !== undefined && perTool < maxToolTimeoutSecs()
    ? toolTimeoutEnvName(toolName)
    : "NEXUS_MAX_TOOL_TIMEOUT_SECS";
}

/**
 * Deadline ownership for one RPC. For `run_command` the runner owns the command deadline (`runnerSecs`) and the bridge's
 * outer timer is strictly longer; other tool deadlines are validated and capped before they reach Node's timer.
 */
export function rpcDeadlines(toolName: string, args: Record<string, any>): { runnerSecs?: number; bridgeMs: number } {
  const maxSecs = maxToolTimeoutSecs(toolName);
  const configuredDefault = configuredToolTimeoutSecs(toolName);
  if (toolName === "run_command") {
    const rawSecs = Number.isSafeInteger(args.timeout_secs) && args.timeout_secs > 0
      ? args.timeout_secs
      : configuredDefault ?? RUN_COMMAND_DEFAULT_TIMEOUT_SECS;
    const runnerSecs = Math.min(rawSecs, maxSecs);
    return { runnerSecs, bridgeMs: (runnerSecs + RPC_GRACE_SECS) * 1000 };
  }
  const requestedSecs = args.timeout_secs;
  const rawSecs = Number.isSafeInteger(requestedSecs) && requestedSecs > 0
    ? requestedSecs
    : configuredDefault ?? RPC_DEFAULT_TIMEOUT_SECS;
  return { bridgeMs: (Math.min(rawSecs, maxSecs) + RPC_GRACE_SECS) * 1000 };
}

const READ_ONLY_COMMAND_MAX_OUTPUT_BYTES = 32_000;
const FALLBACK_WORKER_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const READ_ONLY_COMMAND_KILL_GRACE_MS = 500;

class BoundedCommandOutput {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;

  public constructor(private readonly maxBytes = READ_ONLY_COMMAND_MAX_OUTPUT_BYTES) {}

  private get half(): number { return this.maxBytes / 2; }

  public push(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    let rest = chunk;
    if (this.headBytes < this.half) {
      const take = Math.min(rest.length, this.half - this.headBytes);
      if (take) this.head.push(Buffer.from(rest.subarray(0, take)));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.length >= this.half) {
      this.tail = [Buffer.from(rest.subarray(rest.length - this.half))];
      this.tailBytes = this.half;
      return;
    }
    if (rest.length) {
      this.tail.push(Buffer.from(rest));
      this.tailBytes += rest.length;
      while (this.tailBytes > this.half) {
        const overflow = this.tailBytes - this.half;
        const first = this.tail[0];
        if (first.length <= overflow) {
          this.tail.shift();
          this.tailBytes -= first.length;
        } else {
          this.tail[0] = Buffer.from(first.subarray(overflow));
          this.tailBytes -= overflow;
        }
      }
    }
  }

  public render(): string {
    const head = Buffer.concat(this.head);
    const tail = Buffer.concat(this.tail);
    if (this.totalBytes <= this.maxBytes) {
      return Buffer.concat([head, tail]).toString("utf8");
    }
    const omittedBytes = Math.max(0, this.totalBytes - head.length - tail.length);
    return `${head.toString("utf8")}\n\n... [TRUNCATED ${omittedBytes} BYTES] ...\n\n${tail.toString("utf8")}`;
  }
}

/** Run the already-confined Bubblewrap command without blocking the agent event loop. */
function runReadOnlySandbox(
  command: string,
  args: string[],
  workspaceFd: number,
  seccompFd: number | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ExecutionResult> {
  if (signal?.aborted) {
    return Promise.resolve({ success: false, output: "", error: "Read-only command cancelled before it started.", cancelled: true });
  }

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: "/",
        detached: process.platform !== "win32",
        // Do not let a read-only command recover the agent's credentials or runtime
        // configuration through /proc/self/environ after a workspace-entry race.
        env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" },
        stdio: seccompFd === undefined ? ["ignore", "pipe", "pipe", workspaceFd] : ["ignore", "pipe", "pipe", workspaceFd, seccompFd],
      });
    } catch (err: any) {
      resolve({ success: false, output: "", error: `Failed to execute read-only command: ${err?.message ?? String(err)}` });
      return;
    }

    const stdout = new BoundedCommandOutput();
    const stderr = new BoundedCommandOutput();
    let termination: "timeout" | "cancelled" | undefined;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const forceStop = (reason: "timeout" | "cancelled") => {
      if (termination) return;
      termination = reason;
      const signalSandbox = (signalName: NodeJS.Signals) => {
        if (process.platform !== "win32" && child.pid !== undefined) {
          try {
            process.kill(-child.pid, signalName);
          } catch (err: any) {
            if (err?.code !== "ESRCH") child.kill(signalName);
          }
        } else {
          child.kill(signalName);
        }
      };
      signalSandbox("SIGTERM");
      killTimer = setTimeout(() => signalSandbox("SIGKILL"), READ_ONLY_COMMAND_KILL_GRACE_MS);
    };
    const timer = setTimeout(() => forceStop("timeout"), timeoutMs);
    const onAbort = () => forceStop("cancelled");
    const finish = (result: { code: number | null; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      const output = stdout.render();
      const errorOutput = stderr.render();
      if (termination === "cancelled") {
        resolve({ success: false, output, error: "Read-only command was cancelled.", cancelled: true });
      } else if (termination === "timeout") {
        resolve({ success: false, output, error: `Read-only command timed out after ${timeoutMs / 1000}s.`, timedOut: true });
      } else if (result.error) {
        resolve({ success: false, output, error: `Failed to execute read-only command: ${result.error}` });
      } else if (result.code !== 0) {
        resolve({ success: false, output, error: errorOutput || `Read-only command exited with code ${result.code}` });
      } else {
        resolve({ success: true, output: output.trim() });
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.once("error", (err) => finish({ code: null, error: err.message }));
    child.once("close", (code) => finish({ code }));
    signal?.addEventListener("abort", onAbort, { once: true });
    // Close the race between the initial check and listener registration.
    if (signal?.aborted) onAbort();
  });
}

/** How long a cancelled RPC waits for the runner to confirm the command ended (its grace period is 2 s). */
const RPC_CANCEL_CONFIRM_MS = 5_000;
/** Allow the Rust worker to process stdin EOF and clean up owned child process groups before forcing its exit. */
const RPC_WORKER_SHUTDOWN_GRACE_MS = 5_000;
const RPC_WORKER_GROUP_KILL_GRACE_MS = 2_500;
/** Rust serializes these bounded model-facing results within its byte cap; pretty printing would expand them past it. */
const COMPACT_MODEL_RESULT_TOOLS: ReadonlySet<string> = new Set(["git_diff", "list_dir", "file_tree", "read_file"]);

type WorkerRole = "all" | "files" | "commands";

/** One worker process and the requests waiting on it. */
interface WorkerChannel {
  process: ChildProcess | null;
  /** A worker asked to shut down after a timeout; do not dispatch or start a replacement until it exits. */
  retiring: ChildProcess | null;
  retireTimer: NodeJS.Timeout | null;
  pending: Map<number, { resolve: (res: ExecutionResult) => void; timeoutTimer: NodeJS.Timeout; toolName: string }>;
  buffer: string;
  handshakePromise: Promise<{ version: string; protocol: number }> | null;
  /** Why the worker was not started (containment requested, not available); reported with the tool result. */
  refusal?: string;
  /** The Git settings the running sandboxed worker holds read-only (sandboxGitIdentity). */
  gitSettings?: string;
  /** The worker is being replaced because the Git settings changed; every request that needs the new one waits for it. */
  replacing?: Promise<void>;
  cleanupByProcess: Map<ChildProcess, { cleanupSandbox?: () => void; afterExit: Array<() => void> }>;
}

interface FallbackWorker {
  cancel(): void;
  stopped: Promise<void>;
}

function fileVersionReply(output: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(output);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Legacy workers may return plain text. Never substitute the current disk version.
  }
}

function workerDigest(value: Record<string, unknown>): string | undefined {
  return typeof value.content_sha256 === "string" ? value.content_sha256 : undefined;
}

const newWorkerChannel = (): WorkerChannel => ({ process: null, retiring: null, retireTimer: null, pending: new Map(), buffer: "", handshakePromise: null, cleanupByProcess: new Map() });

function signalWorkerTree(worker: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && worker.pid !== undefined) {
    try {
      process.kill(-worker.pid, signal);
      return;
    } catch (error: unknown) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH") return;
    }
  }
  try { worker.kill(signal); } catch {}
}

function cleanupWorkerResources(channel: WorkerChannel, worker: ChildProcess): void {
  const resources = channel.cleanupByProcess.get(worker);
  if (!resources) return;
  channel.cleanupByProcess.delete(worker);
  if (resources.cleanupSandbox) {
    try { resources.cleanupSandbox(); } catch { /* best effort after worker exit */ }
  }
  for (const cleanup of resources.afterExit) {
    try { cleanup(); } catch { /* best effort after worker exit */ }
  }
}

/**
 * A command's result with what the sandbox has to say about it: `notes` (emptied once told), and the reason when its Git
 * settings lock refused a change, which Git reports as a busy device. The notes belong to this command, so they are told
 * with it whatever its outcome: one whose worker was lost or timed out has no JSON result to carry them.
 */
function withSandboxNote(result: ExecutionResult, notes: string[]): ExecutionResult {
  const refused = /\.git\/(?:modules\/.+\/)?(?:config|hooks|commondir)\b.*(?:Device or resource busy|Read-only file system|Operation not permitted)/;
  if (notes.length === 0 && !refused.test(result.output || "")) return result;
  let command: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(result.output);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) command = parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const told = notes.splice(0);
  // A command can quote such a message (a log, a search result), so it counts only when the command failed.
  if (command && command.exit_code !== 0 && [command.stderr, command.stdout].some((text) => refused.test(String(text ?? "")))) told.push("Git's settings and hooks (.git/config, .git/hooks) are read-only in the sandbox, because Git runs programs they name, and .git/commondir stays as Nexus made it. This change was not made and a retry will fail too. For one command use `git -c name=value`; for a lasting change the operator runs it in their own terminal.");
  if (told.length === 0) return result;
  const note = told.join(" ");
  const noted = command ? { ...result, output: JSON.stringify({ ...command, sandbox_note: note }) } : result;
  // The model is shown the error of a failed call, and the output of any other.
  if (!result.success) return { ...noted, error: `${result.error || "Unknown error"}\n${note}` };
  return command ? noted : { ...result, output: `${note}\n${result.output}` };
}

/** Requests about processes the current worker started: a new worker could not answer them. */
const WORKER_CONTROL_METHODS: ReadonlySet<string> = new Set(["hello", "cancel", "end_background", "list_services"]);
/** The methods that start, list or end a command. A files worker refuses them (`core/src/main.rs`, COMMAND_METHODS). */
const WORKER_COMMAND_METHODS: ReadonlySet<string> = new Set(["run_command", "cancel", "end_background", "list_services"]);
// Keep client outstanding requests below the worker's bounded response lanes.
const RPC_CLIENT_ORDINARY_LIMIT = 32;
const RPC_CLIENT_CONTROL_LIMIT = 2;
// Includes the newline, matching core/src/main.rs.
const RPC_LINE_CAP = 16 * 1024 * 1024;

let unsandboxedCommandWarningEmitted = false;

/** Once per process, when a bridge will run commands on the host. Read-only mode already refuses an unsandboxed shell. */
function warnIfCommandsAreUnsandboxed(sandbox: boolean | string, readOnly: boolean, requireSandbox: boolean): void {
  if (unsandboxedCommandWarningEmitted || readOnly || requireSandbox || (sandbox && sandbox !== "none")) return;
  unsandboxedCommandWarningEmitted = true;
  console.error("nexus: command execution is not sandboxed. Pass --sandbox auto, bwrap, or docker to confine it.");
}

/**
 * A delegate sees only its memory snapshot. The sandbox masks `.nexus` from it, but a parent running with
 * `--sandbox none` has an unconfined worker, so a path into that directory is refused here for every engine.
 */
function childMemoryRefusal(workspace: string, target: string): string | undefined {
  if (!hasChildMemoryContext()) return undefined;
  const stateDir = path.join(fs.realpathSync(workspace), ".nexus");
  const resolved = realpathAllowingMissing(path.resolve(workspace, target));
  // Compared without case: a case-insensitive volume opens the same directory under any spelling.
  return isPathWithin(resolved.toLowerCase(), stateDir.toLowerCase())
    || isPathWithin(resolved.toLowerCase(), realpathAllowingMissing(stateDir).toLowerCase())
    ? "Child memory isolation: a delegate cannot use the workspace's .nexus directory; it works from its inherited snapshot." : undefined;
}

// Relay bytes only. Neither executable names nor arguments cross the boundary.
// Use a child so existing RPC cancellation and shutdown own a per-channel PID.
const evaluatorRelay = `
const net = require("node:net");
const input = new net.Socket({fd:3,readable:false,writable:true});
const output = new net.Socket({fd:4,readable:true,writable:false});
process.stdin.pipe(input);
output.pipe(process.stdout);
output.on("end",()=>process.stdin.destroy());
`;
// A read-only bridge gets a files-only worker of its own from the evaluator, which mounts the workspace read-only and
// hides .nexus. Only the evaluator's agent sandbox has this socket; a connection carries RPC bytes and no options.
const evaluatorHelperRelay = `
const socket = require("node:net").connect("/run/eval-proxy/helper.sock");
socket.on("error",()=>process.exit(1));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on("close",()=>process.stdin.destroy());
`;

export class RustCoreBridge {
  private static activeBridges: Set<RustCoreBridge> = new Set();
  private workspace: string;
  private workspaceIdentity?: { dev: number; ino: number };
  private defaultShell: string;
  private coreBinaryPath: string | null = null;
  private cargoManifestPath: string;
  /**
   * The worker processes. `primary` serves everything when the worker is not sandboxed. When it is (CS-10 phase 2), the
   * work is split: `files` is a worker started with `--files-only` and never given a network, and `primary` runs commands.
   * Each is started on first use.
   */
  private channels: { primary: WorkerChannel; files: WorkerChannel } = { primary: newWorkerChannel(), files: newWorkerChannel() };
  private fallbackWorkers = new Set<FallbackWorker>();
  private nextRequestId: number = 1;
  private backgroundSweep?: { worker: ChildProcess; requested: boolean; promise: Promise<number> };
  private dryRun: boolean = false;
  private readOnly: boolean = false;
  private sandbox: boolean | string = false;
  private requireSandbox: boolean = false;
  private sandboxAvailability?: (engine: SandboxMode) => boolean;
  private sandboxCommandDependencies?: SandboxCommandDependencies;
  private verifierTimeoutSecs?: number;
  private authoritativeVerifierCommand?: string;
  private securityManager: SecurityManager;
  private concurrency: WorkspaceConcurrencyCoordinator;

  /** The command (or only) worker's process; the files worker is `channels.files.process`. */
  private get rpcProcess(): ChildProcess | null {
    return this.channels.primary.process;
  }

  /** Visible for tests/diagnostics: which core binary this bridge will run. */
  public getCoreBinaryPath(): string | null {
    return this.coreBinaryPath;
  }

  constructor(
    workspace: string,
    defaultShell: string = "bash",
    customBinaryPath?: string,
    dryRun: boolean = false,
    readOnly: boolean = false,
    sandbox: boolean | string = false,
    requireSandbox: boolean = false,
    dependencies?: { availability?: (engine: SandboxMode) => boolean; command?: SandboxCommandDependencies }
  ) {
    this.workspace = path.resolve(workspace);
    try {
      const workspaceStat = fs.statSync(this.workspace);
      if (workspaceStat.isDirectory()) {
        this.workspaceIdentity = { dev: workspaceStat.dev, ino: workspaceStat.ino };
      }
    } catch {
      // Read-only command execution fails closed if the workspace identity is unavailable.
    }
    this.defaultShell = defaultShell;
    this.cargoManifestPath = path.resolve(__dirname, "../../core/Cargo.toml");
    this.dryRun = dryRun;
    this.readOnly = readOnly;
    this.sandbox = sandbox;
    this.requireSandbox = requireSandbox;
    this.sandboxAvailability = dependencies?.availability;
    this.sandboxCommandDependencies = dependencies?.command;
    this.securityManager = new SecurityManager(this.workspace);
    warnIfCommandsAreUnsandboxed(sandbox, readOnly, requireSandbox);
    this.concurrency = new WorkspaceConcurrencyCoordinator({
      workspace: this.workspace,
      sessionId: `bridge-${randomUUID().slice(0, 8)}`,
      readOnly,
    });
    RustCoreBridge.activeBridges.add(this);

    if (customBinaryPath && fs.existsSync(customBinaryPath)) {
      this.coreBinaryPath = customBinaryPath;
    } else {
      this.resolveBinary();
    }
  }

  public getSecurityManager(): SecurityManager {
    return this.securityManager;
  }

  public getConcurrencyCoordinator(): WorkspaceConcurrencyCoordinator {
    return this.concurrency;
  }

  public setDryRun(enabled: boolean): void {
    this.dryRun = enabled;
  }

  public setReadOnly(enabled: boolean): void {
    this.readOnly = enabled;
    warnIfCommandsAreUnsandboxed(this.sandbox, this.readOnly, this.requireSandbox);
    this.concurrency.setReadOnly(enabled);
  }

  public setSandbox(sandbox: boolean | string): void {
    const changed = this.sandbox !== sandbox;
    this.sandbox = sandbox;
    warnIfCommandsAreUnsandboxed(this.sandbox, this.readOnly, this.requireSandbox);
    // A running worker was launched under the previous setting; the next request starts one under the new one.
    if (changed) this.cleanupRpc();
  }

  /**
   * CS-10: a configured enforcing sandbox requires the worker inside that sandbox and fails closed when it cannot be.
   * Automatic selection uses Seatbelt on macOS and Bubblewrap then Docker on Linux. An unconfigured low-level bridge
   * retains its legacy mode; session configuration resolves its secure default before constructing the bridge.
   */
  private workerSandboxMode(): "required" | "off" {
    return !this.sandbox || this.sandbox === "none" ? "off" : "required";
  }

  private workerEngines(): ("bwrap" | "docker" | "seatbelt")[] {
    return sandboxWorkerEngines(this.sandbox ?? "auto", process.platform, this.sandboxAvailability);
  }

  /**
   * The one place a worker process is launched from (the persistent daemons and the one-shot fallback all use it), so a
   * request for containment cannot degrade into an unsandboxed worker through another path. Returns a refusal when
   * containment was requested and cannot be provided, instead of starting the worker outside the box.
   *
   * A `files` worker is started with `--files-only` and is never given a network, whatever the operator allowed commands.
   */
  private workerLaunch(workerArgs: string[], role: WorkerRole = "all"): { evaluatorFds?: number[]; command: string; args: string[]; sandboxed: boolean; engine: "bwrap" | "docker" | "seatbelt" | "none"; cleanup?: () => void; seccompFd?: number; hostProxyEnvironment?: Record<string, string> } | { refused: string } {
    if (evaluatorPipes() || process.env.NEXUS_EVALUATOR_PIPES === "1") {
      const evaluatorFds = this.readOnly ? undefined : evaluatorChannel(role === "files");
      const available = evaluatorPipes() && (this.readOnly ? role === "files" : evaluatorFds && !hasChildMemoryContext());
      if (!available || this.workspace !== "/workspace" || this.requireSandbox ||
          !["bwrap", "auto", true].includes(this.sandbox ?? false) ||
          workerArgs.length !== 1 || workerArgs[0] !== "rpc") {
        return { refused: "Evaluator RPC requires its original isolated workspace and worker channels." };
      }
      return { command: process.execPath, args: ["-e", evaluatorFds ? evaluatorRelay : evaluatorHelperRelay], sandboxed: true, engine: "bwrap", evaluatorFds };
    }
    const useBinary = Boolean(this.coreBinaryPath && fs.existsSync(this.coreBinaryPath));
    const mode = this.workerSandboxMode();
    const hideChildMemory = hasChildMemoryContext() ? [path.join(this.workspace, ".nexus")] : undefined;
    const coreArgs = ["--workspace", this.workspace, ...(role === "files" ? ["--files-only"] : []), ...workerArgs];
    if (mode !== "off" && useBinary) {
      const launch = wrapSandboxedWorker(this.coreBinaryPath!, coreArgs, this.workspace, {
        engines: this.workerEngines(),
        network: role === "files" ? false : undefined,
        hideDirectories: hideChildMemory,
        readOnlyGitDirectory: this.readOnly,
        sandboxDependencies: this.sandboxCommandDependencies,
      });
      if (launch.sandboxed && launch.command && launch.args && launch.engine !== "none") {
        return { command: launch.command, args: launch.args, sandboxed: true, engine: launch.engine, cleanup: launch.cleanup, seccompFd: launch.seccompFd, hostProxyEnvironment: launch.hostProxyEnvironment };
      }
      // A files-only worker is a capability boundary, not a best-effort optimization. If its
      // sandbox disappears after the command worker was selected, never fall back to a worker
      // that can run commands or reach the network.
      if (role === "files") return { refused: launch.warning ?? "the files-only worker requires a sandbox and was not started outside it." };
      if (mode === "required") return { refused: launch.warning ?? "no supported sandbox engine is available." };
      // "auto": no engine here can hold the worker, so it is launched as before; commands report their own containment.
    } else if (mode === "required") {
      return { refused: "the worker can only be isolated from an installed core binary, not from `cargo run`. Build or install the core, or run without --sandbox." };
    } else if (role === "files") {
      return { refused: "the files-only worker requires an installed core binary that can run inside a sandbox." };
    }
    if (useBinary) return { command: this.coreBinaryPath!, args: coreArgs, sandboxed: false, engine: "none" };
    return {
      command: "cargo",
      args: ["run", "--manifest-path", this.cargoManifestPath, "--quiet", "--", ...coreArgs],
      sandboxed: false,
      engine: "none",
    };
  }

  private workerBoxCache?: { key: string; engine: "bwrap" | "docker" | "seatbelt" | "none" };

  /**
   * The sandbox engine this bridge's worker runs inside, or "none". Decided once per sandbox setting and core binary
   * (probing an engine is not free).
   */
  private workerEngine(): "bwrap" | "docker" | "seatbelt" | "none" {
    if (this.workerSandboxMode() === "off") return "none";
    const key = `${String(this.sandbox)}|${this.coreBinaryPath ?? ""}`;
    if (this.workerBoxCache?.key !== key || this.workerBoxCache.engine === "none") {
      const launch = this.workerLaunch(["rpc"]);
      if ("refused" in launch) {
        this.workerBoxCache = undefined;
        return "none";
      }
      this.workerBoxCache = { key, engine: launch.engine };
      launch.cleanup?.();
    }
    return this.workerBoxCache.engine;
  }

  /**
   * True when the worker runs inside the sandbox, so its commands are already confined by that box and are not wrapped
   * a second time, and file tools go to the separate files worker.
   */
  private workerIsSandboxed(): boolean {
    return this.workerEngine() !== "none";
  }

  /** The worker a method is sent to: with a sandboxed worker, everything but commands goes to the files worker. */
  private channelFor(method: string): WorkerChannel {
    const splitFiles = this.workerSandboxMode() === "required" || this.workerIsSandboxed();
    return splitFiles && !WORKER_COMMAND_METHODS.has(method) ? this.channels.files : this.channels.primary;
  }

  private roleOf(channel: WorkerChannel): WorkerRole {
    if (this.workerSandboxMode() === "required") return channel === this.channels.files ? "files" : "commands";
    if (channel === this.channels.files) return "files";
    return this.workerIsSandboxed() ? "commands" : "all";
  }

  public setVerifierTimeoutSecs(secs?: number): void {
    this.verifierTimeoutSecs = secs;
  }

  public setAuthoritativeVerifierCommand(command?: string): void {
    const trimmed = command?.trim();
    this.authoritativeVerifierCommand = trimmed ? trimmed : undefined;
  }

  private resolveBinary(): void {
    const found = resolveCoreBinary();
    if (found) this.coreBinaryPath = found;
  }

  private ensureRpcDaemon(channel: WorkerChannel = this.channels.primary): ChildProcess | null {
    if (channel.retiring) return null;
    if (channel.process && !channel.process.killed && channel.process.stdin && !channel.process.stdin.destroyed) {
      return channel.process;
    }

    const gitSettings = this.workerSandboxMode() === "off" ? undefined : sandboxGitIdentity(this.workspace, { wholeGitDirectory: this.readOnly });
    const launch = this.workerLaunch(["rpc"], this.roleOf(channel));
    if ("refused" in launch) {
      // Containment was requested and cannot be provided: do not start the worker outside the box. The caller reports it.
      channel.refusal = launch.refused;
      return null;
    }
    channel.refusal = undefined;
    const command = launch.command;
    const spawnArgs = launch.args;
    try {
      const child = spawn(command, spawnArgs, {
        cwd: this.workspace,
        // The engine's commands inherit its environment: keep the operator's credentials out of it (command_env.ts).
        env: { ...buildCommandEnvironment(), ...launch.hostProxyEnvironment },
        detached: process.platform !== "win32",
        stdio: launch.evaluatorFds ? ["pipe", "pipe", "pipe", ...launch.evaluatorFds] :
          launch.seccompFd === undefined ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", launch.seccompFd],
      });
      // Transfer the only client endpoints. A killed relay must give the
      // actual worker EOF so it retires any running commands.
      if (launch.evaluatorFds) releaseEvaluatorChannel(launch.evaluatorFds);
      channel.process = child;
      channel.gitSettings = launch.sandboxed ? gitSettings : undefined;
      channel.cleanupByProcess.set(child, { cleanupSandbox: launch.cleanup, afterExit: [] });
      if (channel === this.channels.primary && launch.sandboxed) {
        const key = `${String(this.sandbox)}|${this.coreBinaryPath ?? ""}`;
        this.workerBoxCache = { key, engine: launch.engine };
      }

      // The RPC protocol uses stdout only. Drain diagnostics without retaining
      // potentially sensitive bytes or blocking a worker on a full stderr pipe.
      child.stderr?.resume();
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        this.handleRpcStdout(channel, chunk);
      });

      // An exit or error of an earlier process must not tear down the one that replaced it.
      child.on("error", () => {
        if (channel.process === child) this.cleanupChannel(channel);
      });

      // A worker that exits right after launch (a container that fails to start) closes its stdin: a request written
      // after that raises EPIPE on the stream, asynchronously. Without a listener that is an uncaught exception that
      // ends the CLI; with one, the request waiting on this worker is answered as a disconnect.
      child.stdin?.on("error", () => {
        if (channel.process === child && channel.retiring !== child) this.cleanupChannel(channel);
      });

      child.on("exit", () => {
        // Timed-out requests are already settled. Release the retiring channel even if its pipes close later.
        if (channel.process === child && channel.retiring === child) this.cleanupChannel(channel);
      });
      child.on("close", () => {
        cleanupWorkerResources(channel, child);
        if (channel.process === child) this.cleanupChannel(channel);
      });

      return child;
    } catch {
      try { launch.cleanup?.(); } catch { /* best effort after worker launch failure */ }
      this.cleanupChannel(channel);
      return null;
    }
  }

  /** Ends every worker of this bridge. */
  private cleanupRpc(): void {
    this.cleanupChannel(this.channels.primary);
    this.cleanupChannel(this.channels.files);
  }

  private cleanupChannel(channel: WorkerChannel): void {
    const workerWasRunning = channel.process !== null;
    if (channel.retireTimer) clearTimeout(channel.retireTimer);
    channel.retireTimer = null;
    if (channel.process) {
      const worker = channel.process;
      if (worker.exitCode !== null || worker.signalCode !== null) cleanupWorkerResources(channel, worker);
      try {
        worker.stdin?.end();
        worker.stdout?.destroy();
        worker.stderr?.destroy();
        signalWorkerTree(worker, "SIGTERM");
        const forceTreeKill = setTimeout(() => signalWorkerTree(worker, "SIGKILL"), RPC_WORKER_GROUP_KILL_GRACE_MS);
        forceTreeKill.unref();
      } catch {}
      channel.process = null;
    } else if (!workerWasRunning) {
      for (const worker of channel.cleanupByProcess.keys()) {
        if (worker.exitCode !== null || worker.signalCode !== null) cleanupWorkerResources(channel, worker);
      }
    }
    channel.retiring = null;
    for (const [_, pending] of channel.pending.entries()) {
      clearTimeout(pending.timeoutTimer);
      pending.resolve({
        success: false,
        output: "",
        outcomeUnknown: true,
        error: "Rust core RPC daemon disconnected",
      });
    }
    channel.pending.clear();
    channel.buffer = "";
    channel.handshakePromise = null;
  }

  /**
   * Stop a worker whose RPC deadline expired. Closing stdin lets the Rust server run its normal shutdown path, which
   * ends command groups it owns. A bounded force-kill prevents a blocked spawn_blocking task from retaining the worker
   * forever. All sibling requests become unknown, and no replacement worker starts until this process exits.
   */
  private retireRpcWorker(channel: WorkerChannel, worker: ChildProcess, reason: string): void {
    if (channel.process !== worker || channel.retiring === worker) return;
    channel.retiring = worker;
    for (const pending of channel.pending.values()) {
      clearTimeout(pending.timeoutTimer);
      pending.resolve({
        success: false,
        output: "",
        outcomeUnknown: true,
        error: reason,
      });
    }
    channel.pending.clear();
    channel.handshakePromise = null;

    try {
      worker.stdin?.end();
    } catch {}

    channel.retireTimer = setTimeout(() => {
      if (channel.process !== worker || channel.retiring !== worker) return;
      try {
        signalWorkerTree(worker, "SIGKILL");
      } catch {}
    }, RPC_WORKER_SHUTDOWN_GRACE_MS);
    channel.retireTimer.unref();
  }

  private handleRpcStdout(channel: WorkerChannel, data: string): void {
    if (channel.retiring) return;
    channel.buffer += data;
    const lines = channel.buffer.split("\n");
    channel.buffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const msg = JSON.parse(trimmed);
        const reqId = msg.id;
        if (reqId !== undefined && channel.pending.has(reqId)) {
          const { resolve, timeoutTimer, toolName } = channel.pending.get(reqId)!;
          clearTimeout(timeoutTimer);
          channel.pending.delete(reqId);

          // RpcResponse (core/src/main.rs) omits the unused field. A null
          // result and an empty string are both valid payloads.
          const hasResult = Object.hasOwn(msg, "result");
          const hasError = Object.hasOwn(msg, "error");
          if (hasResult === hasError || (hasError && typeof msg.error !== "string")) {
            resolve({
              success: false,
              output: "",
              outcomeUnknown: true,
              error: `Invalid RPC reply for '${toolName}': expected exactly one result or string error (result unknown)`,
            });
          } else if (hasError) {
            resolve({
              success: false,
              output: "",
              error: msg.error,
            });
          } else {
            const outStr = typeof msg.result === "string"
              ? msg.result
              : JSON.stringify(msg.result, null, COMPACT_MODEL_RESULT_TOOLS.has(toolName) ? undefined : 2);
            resolve({
              success: true,
              output: outStr,
            });
          }
        }
      } catch {
        // Non-JSON output (e.g. cargo build notes)
      }
    }
  }

  /** What to tell the model with its next command result about the sandbox. */
  private readonly sandboxNotes: string[] = [];

  private lsp?: import("./lsp.js").LspBridgeManager;

  /** One language-server manager per bridge, so diagnostics and open documents persist across tool calls. */
  private async lspManager(): Promise<import("./lsp.js").LspBridgeManager> {
    if (!this.lsp) {
      const [{ LspBridgeManager, parseLspSharedServerLimit }, { credentialStorageHome, operatorSetting }, { SharedResourceAdmission }] = await Promise.all([
        import("./lsp.js"),
        import("./client.js"),
        import("./core/shared_resource_admission.js"),
      ]);
      const sharedServerLimit = parseLspSharedServerLimit(operatorSetting("NEXUS_MAX_LSP_SERVER_PROCESSES"));
      const sharedAdmission = new SharedResourceAdmission(
        path.join(credentialStorageHome(), ".local/state/nexus/resource-admission"),
        { operatorMaxUnits: sharedServerLimit },
      );
      this.lsp = new LspBridgeManager(this.workspace, {
        sharedAdmission,
        sharedServerLimit,
        gate: () => {
          if (this.readOnly) return "read-only mode; language server not started";
          if (!isWorkspaceTrusted(this.workspace)) return "workspace not trusted; language server not started";
          if (this.requireSandbox || (this.sandbox && this.sandbox !== "none")) {
            return "a sandbox is required and language servers cannot run inside it; language server not started";
          }
          return null;
        },
      });
    }
    return this.lsp;
  }

  /** Fallback workers are cancelled and stopped before this resolves; the process-exit backstop covers any remaining LSP shutdown. */
  public shutdown(): Promise<void> {
    this.concurrency.releaseAllClaims();
    const lspStopped = this.lsp?.shutdownAll() ?? Promise.resolve();
    this.lsp = undefined;
    const fallbackWorkers = [...this.fallbackWorkers];
    for (const worker of fallbackWorkers) worker.cancel();
    this.cleanupRpc();
    this.resetHandshake();
    RustCoreBridge.activeBridges.delete(this);
    return Promise.all([lspStopped, ...fallbackWorkers.map((worker) => worker.stopped)]).then(() => undefined);
  }

  /**
   * Reset handshake cache (used after restart or in tests).
   */
  public resetHandshake(): void {
    for (const channel of [this.channels.primary, this.channels.files]) {
      channel.handshakePromise = null;
    }
  }

  /**
   * REQ-REL-103: Verifies that the running harness-core engine matches the CLI's expected protocol
   * version and release version via the `hello` JSON-RPC method.
   */
  public async ensureHandshake(channel: WorkerChannel = this.channelFor("read_file")): Promise<{ version: string; protocol: number }> {
    if (channel.handshakePromise) {
      return channel.handshakePromise;
    }

    const handshake = (async () => {
      const result = await this.executeViaRpc("hello", {}, { ignoreTurnSignal: true, channel });
      if (!result) {
        throw new Error("Failed to communicate with core engine during startup handshake.");
      }
      if (!result.success) {
        throw new Error(`Core engine handshake failed: ${result.error || "Unknown error"}`);
      }
      let data: { protocol: number; version: string; files_only?: boolean };
      try {
        data = JSON.parse(result.output);
      } catch {
        throw new Error(`Invalid JSON in core engine hello handshake response: ${result.output}`);
      }
      const coreProtocol = data.protocol;
      const coreVersion = data.version;
      const expectedVersion = getBuildIdentity().version;

      if (coreProtocol !== CORE_PROTOCOL_VERSION) {
        throw new Error(
          `Engine protocol mismatch: core engine reports protocol ${coreProtocol}, but CLI expects ${CORE_PROTOCOL_VERSION}. Run 'make build' to update.`
        );
      }
      if (expectedVersion !== "unknown" && coreVersion !== expectedVersion) {
        throw new Error(
          `Engine version mismatch: core engine reports version ${coreVersion}, but CLI is ${expectedVersion}. Run 'make build' to update.`
        );
      }
      // CS-10 phase 2: a worker launched as the files worker must say it refuses commands. A core that ignores
      // `--files-only` would otherwise be trusted with the role.
      if (this.roleOf(channel) === "files" && data.files_only !== true) {
        throw new Error("Engine role mismatch: the files worker did not report files-only mode. Run 'make build' to update the core.");
      }
      return { version: coreVersion, protocol: coreProtocol };
    })().catch((error: unknown) => {
      // Disconnect may already have cleared this generation and started another.
      if (channel.handshakePromise === handshake) this.cleanupChannel(channel);
      throw error;
    });

    channel.handshakePromise = handshake;
    return channel.handshakePromise;
  }

  public static shutdownAllGlobal(): void {
    for (const b of RustCoreBridge.activeBridges) {
      b.shutdown();
    }
    RustCoreBridge.activeBridges.clear();
  }

  /**
   * The abort signal of the turn now running. Every RPC sent while it is set is tied to it: when the turn is cancelled,
   * the runner is told to end that request's command (its whole process group) instead of leaving it running.
   */
  private turnSignal?: AbortSignal;

  public setTurnSignal(signal: AbortSignal | undefined): void {
    this.turnSignal = signal;
  }

  /** Asks the runner to end the request's command; best effort (the daemon may already be gone). */
  private sendCancel(channel: WorkerChannel, requestId: number): void {
    // Only the command worker has anything to cancel; the files worker refuses the method.
    if (channel === this.channels.files) return;
    const daemon = channel.process;
    if (!daemon?.stdin || daemon.stdin.destroyed) return;
    try {
      daemon.stdin.write(JSON.stringify({ method: "cancel", params: { request_id: requestId } }) + "\n");
    } catch {}
  }

  /**
   * Ends background processes that finished commands left running (`server &`), for a cancelled turn. Returns how many
   * process groups were ended, or 0 when the runner is not running.
   */
  public endBackground(): Promise<number> {
    const worker = this.rpcProcess;
    if (!worker) return Promise.resolve(0);
    if (this.backgroundSweep?.worker === worker) {
      this.backgroundSweep.requested = true;
      return this.backgroundSweep.promise;
    }
    // A later cancellation may leave new groups after the first sweep's snapshot.
    const sweep = { worker, requested: false, promise: Promise.resolve(0) };
    this.backgroundSweep = sweep;
    sweep.promise = (async () => {
      let ended = 0;
      try {
        do {
          sweep.requested = false;
          const result = await this.executeViaRpc("end_background", {}, { ignoreTurnSignal: true });
          if (result?.success) {
            try {
              const response = JSON.parse(result.output ?? "{}") as { ended?: unknown } | null;
              if (typeof response?.ended === "number" && Number.isFinite(response.ended)) ended += response.ended;
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
            }
          }
        } while (sweep.requested && this.rpcProcess === worker);
        return ended;
      } finally {
        if (this.backgroundSweep === sweep) this.backgroundSweep = undefined;
      }
    })();
    return sweep.promise;
  }

  /** Ends a worker whose sandbox holds outdated Git settings, and notes for the next command which services end with it. */
  private async replaceWorker(channel: WorkerChannel): Promise<void> {
    if (this.roleOf(channel) === "files") return this.cleanupChannel(channel); // it runs no services
    const worker = channel.process;
    const listed = await this.executeViaRpc("list_services", {}, { ignoreTurnSignal: true, channel });
    let ended: string | undefined;
    try {
      const services: unknown = listed?.success ? JSON.parse(listed.output) : undefined;
      if (Array.isArray(services)) ended = services.map((service) => String(service?.name)).join(", ");
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (channel.retiring) {
      this.sandboxNotes.push("The repository's Git settings changed, and the old sandbox did not answer when it was asked for its background services. It was stopped, and any services started in it ended with it. Start them again if they are still needed.");
    } else if (ended !== "") {
      this.sandboxNotes.push(`The repository's Git settings changed, so the sandbox was started again, and background services started in the old one ended with it: ${ended ?? "the old one did not say which"}. Start them again if they are still needed.`);
    }
    // A worker that did not answer in time is shutting down already, and no other starts before it has exited.
    if (channel.process === worker && !channel.retiring) this.cleanupChannel(channel);
  }

  private async executeViaRpc(toolName: string, args: Record<string, any>, options: { ignoreTurnSignal?: boolean; channel?: WorkerChannel } = {}): Promise<ExecutionResult | null> {
    const channel = options.channel ?? this.channelFor(toolName);
    const signal = options.ignoreTurnSignal ? undefined : this.turnSignal;
    if (signal?.aborted) {
      return { success: false, output: "", error: `'${toolName}' was not started: the turn was cancelled`, cancelled: true };
    }
    // Changed settings (the operator's `git config`, or a repository the last command created) need a new sandbox to be
    // locked in. A request still running keeps the worker, and nothing new starts beside it with the old lock.
    if (!WORKER_CONTROL_METHODS.has(toolName)) {
      if (!channel.replacing && !channel.retiring && channel.process && channel.gitSettings !== undefined &&
          channel.gitSettings !== sandboxGitIdentity(this.workspace, { wholeGitDirectory: this.readOnly })) {
        if (channel.pending.size > 0) {
          return { success: false, output: "", error: `'${toolName}' was not started: the repository's Git settings changed while another request is still running. Try again when it has finished.` };
        }
        channel.replacing = this.replaceWorker(channel).finally(() => { channel.replacing = undefined; });
      }
      if (channel.replacing) {
        // A cancelled turn stops waiting. The replacement goes on, because other requests can be waiting for it too.
        let release = () => {};
        const cancelled = new Promise<void>((resolve) => { release = resolve; });
        signal?.addEventListener("abort", release, { once: true });
        try { await Promise.race([channel.replacing, cancelled]); } finally { signal?.removeEventListener("abort", release); }
        if (signal?.aborted) {
          return { success: false, output: "", error: `'${toolName}' was not started: the turn was cancelled`, cancelled: true };
        }
      }
    }
    if (channel.retiring) {
      return { success: false, output: "", error: `'${toolName}' was not started: the Rust core worker is shutting down after a timed-out request` };
    }
    const daemon = this.ensureRpcDaemon(channel);
    if (!daemon || !daemon.stdin || daemon.stdin.destroyed) {
      return null;
    }

    if (toolName !== "hello") {
      try {
        await this.ensureHandshake(channel);
      } catch (err: any) {
        return { success: false, output: "", error: err.message };
      }
      // Hello is shared, but this caller may have been cancelled while it waited.
      if (signal?.aborted) {
        return { success: false, output: "", error: `'${toolName}' was not started: the turn was cancelled`, cancelled: true };
      }
    }

    const control = toolName === "cancel" || toolName === "end_background";
    const outstanding = [...channel.pending.values()].filter((request) =>
      (request.toolName === "cancel" || request.toolName === "end_background") === control
    ).length;
    if (outstanding >= (control ? RPC_CLIENT_CONTROL_LIMIT : RPC_CLIENT_ORDINARY_LIMIT)) {
      return { success: false, output: "", error: "RPC client busy; request was not started, retry later" };
    }
    const id = this.nextRequestId++;
    const deadlines = rpcDeadlines(toolName, args);
    // The runner's deadline is stated explicitly (never left to the Rust default) so the two timers cannot disagree.
    const params = deadlines.runnerSecs === undefined ? args : { ...args, timeout_secs: deadlines.runnerSecs };
    const payload = JSON.stringify({
      id,
      method: toolName,
      params,
    });
    if (Buffer.byteLength(payload, "utf8") + 1 > RPC_LINE_CAP) {
      return { success: false, output: "", error: `'${toolName}' was not started: RPC request exceeds the byte limit` };
    }

    return new Promise<ExecutionResult>((outerResolve) => {
      let cancelTimer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        if (!channel.pending.has(id)) return;
        if (toolName !== "run_command") {
          const pending = channel.pending.get(id)!;
          clearTimeout(pending.timeoutTimer);
          channel.pending.delete(id);
          this.retireRpcWorker(channel, daemon, `RPC request for '${toolName}' was cancelled; the Rust worker is stopping and the result is unknown`);
          resolve({
            success: false,
            output: "",
            error: `RPC request for '${toolName}' was cancelled; worker shutdown was requested (result unknown)`,
            cancelled: true,
            outcomeUnknown: true,
          });
          return;
        }
        // Give the runner time to end the command group. If it cannot confirm, retire the worker so the command's
        // blocking task cannot keep running without an owner.
        this.sendCancel(channel, id);
        cancelTimer = setTimeout(() => {
          if (channel.pending.has(id)) {
            const pending = channel.pending.get(id)!;
            clearTimeout(pending.timeoutTimer);
            channel.pending.delete(id);
            this.retireRpcWorker(channel, daemon, `RPC request for '${toolName}' was cancelled without runner confirmation; sibling outcomes are unknown`);
            resolve({
              success: false,
              output: "",
              error: `'${toolName}' cancellation was not confirmed within ${RPC_CANCEL_CONFIRM_MS / 1000}s; worker shutdown was requested (result unknown)`,
              cancelled: true,
              outcomeUnknown: true,
            });
          }
        }, RPC_CANCEL_CONFIRM_MS);
      };
      const resolve = (result: ExecutionResult) => {
        signal?.removeEventListener("abort", onAbort);
        if (cancelTimer) clearTimeout(cancelTimer);
        outerResolve(signal?.aborted && toolName === "run_command" ? { ...result, cancelled: true } : result);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const timeoutMs = deadlines.bridgeMs;
      const timeoutTimer = setTimeout(() => {
        if (channel.pending.has(id)) {
          channel.pending.delete(id);
          if (toolName === "run_command") this.sendCancel(channel, id);
          this.retireRpcWorker(channel, daemon, `RPC worker stopped after '${toolName}' timed out; sibling request outcomes are unknown`);
          resolve({
            success: false,
            output: "",
            error: `RPC request for '${toolName}' timed out after ${timeoutMs / 1000}s without an answer (result unknown); worker shutdown was requested`,
            timedOut: true,
            outcomeUnknown: true,
          });
        }
      }, timeoutMs);

      channel.pending.set(id, { resolve, timeoutTimer, toolName });

      try {
        daemon.stdin!.write(payload + "\n");
      } catch (err: any) {
        clearTimeout(timeoutTimer);
        channel.pending.delete(id);
        resolve({
          success: false,
          output: "",
          error: `Failed to write to RPC daemon: ${err.message}`,
        });
      }
    });
  }

  private async executeViaSpawn(toolName: string, args: Record<string, any>): Promise<ExecutionResult> {
    const argsJson = JSON.stringify(args);

    const launch = this.workerLaunch(["call", "--tool", toolName, "--args", argsJson], this.roleOf(this.channelFor(toolName)));
    if ("refused" in launch) {
      return { success: false, output: "", error: `Worker isolation violation: ${launch.refused} The core worker was not started outside the sandbox. Install a supported sandbox engine or explicitly pass --sandbox none to run unconfined.` };
    }
    const command = launch.command;
    const spawnArgs = launch.args;

    const signal = this.turnSignal;
    if (signal?.aborted) {
      launch.cleanup?.();
      return { success: false, output: "", error: `'${toolName}' was not started: the turn was cancelled`, cancelled: true };
    }
    const timeoutMs = rpcDeadlines(toolName, args).bridgeMs;
    return new Promise<ExecutionResult>((resolve) => {
      let cancelFallback: () => void = () => {};
      let resolveStopped!: () => void;
      const stopped = new Promise<void>((complete) => { resolveStopped = complete; });
      const tracked: FallbackWorker = { cancel: () => cancelFallback(), stopped };
      this.fallbackWorkers.add(tracked);
      let child: ChildProcess;
      try {
        child = spawn(command, spawnArgs, {
          cwd: this.workspace,
          env: { ...buildCommandEnvironment(), ...launch.hostProxyEnvironment },
          detached: process.platform !== "win32",
          stdio: launch.seccompFd === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", launch.seccompFd],
        });
      } catch (err: any) {
        this.fallbackWorkers.delete(tracked);
        resolveStopped();
        launch.cleanup?.();
        resolve({ success: false, output: "", error: `Failed to execute core engine: ${err?.message ?? String(err)}` });
        return;
      }

      const stdout = new BoundedCommandOutput(FALLBACK_WORKER_MAX_OUTPUT_BYTES);
      const stderr = new BoundedCommandOutput(FALLBACK_WORKER_MAX_OUTPUT_BYTES);
      let termination: "timeout" | "cancelled" | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let settled = false;
      let killGraceElapsed = false;
      let closeResult: { code: number | null; error?: Error } | undefined;
      const signalTree = (name: NodeJS.Signals) => {
        if (process.platform !== "win32" && child.pid !== undefined) {
          try { process.kill(-child.pid, name); }
          catch (err: any) { if (err?.code !== "ESRCH") child.kill(name); }
        } else child.kill(name);
      };
      const terminate = (reason: "timeout" | "cancelled") => {
        if (termination) return;
        termination = reason;
        signalTree("SIGTERM");
        killTimer = setTimeout(() => {
          signalTree("SIGKILL");
          killGraceElapsed = true;
          if (closeResult) finish(closeResult.code, closeResult.error);
        }, READ_ONLY_COMMAND_KILL_GRACE_MS);
      };
      const timer = setTimeout(() => terminate("timeout"), timeoutMs);
      const onAbort = () => terminate("cancelled");
      cancelFallback = onAbort;
      const finish = (code: number | null, error?: Error) => {
        if (settled) return;
        if (termination && !killGraceElapsed) {
          closeResult = { code, error };
          return;
        }
        settled = true;
        launch.cleanup?.();
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener("abort", onAbort);
        this.fallbackWorkers.delete(tracked);
        resolveStopped();
        const output = stdout.render();
        const errorOutput = stderr.render();
        if (termination === "cancelled") resolve({ success: false, output, error: `Fallback worker for '${toolName}' was cancelled; outcome is unknown`, cancelled: true, outcomeUnknown: true });
        else if (termination === "timeout") resolve({ success: false, output, error: `Fallback worker for '${toolName}' exceeded its deadline; outcome is unknown`, timedOut: true, outcomeUnknown: true });
        else if (error) resolve({ success: false, output, error: `Failed to execute core engine: ${error.message}` });
        else if (code !== 0) resolve({ success: false, output, error: errorOutput || `Tool exited with code ${code}` });
        else resolve({ success: true, output: output.trim() });
      };
      child.stdout?.on("data", (chunk: Buffer | string) => stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      child.stderr?.on("data", (chunk: Buffer | string) => stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      child.once("error", (err) => finish(null, err));
      child.once("close", (code) => finish(code));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  /**
   * Execute tool using high-performance persistent JSON-RPC daemon, with automatic asynchronous worker fallback
   */
  async executeTool(toolName: string, args: Record<string, any>, authority?: VerificationEditContext): Promise<ExecutionResult> {
    // CS-2: in verificationPaths mode "block" a shell command may not change verification files (reverted and refused).
    const guard = toolName === "run_command" ? this.securityManager.beginVerificationShellGuard() : undefined;
    if (guard?.refusal) return { success: false, output: "", error: guard.refusal, denialReason: VERIFICATION_CONFIG_PROTECTED };
    const result = await this.executeToolChecked(toolName, args, authority);
    if (!guard) return result;
    const verdict = this.securityManager.finishVerificationShellGuard(guard, authority?.role);
    const output = verdict.note ? `${result.output ? `${result.output}\n` : ""}${verdict.note}` : result.output;
    if (verdict.error) return { ...result, success: false, output, error: verdict.error, denialReason: VERIFICATION_CONFIG_PROTECTED };
    return verdict.note ? { ...result, output } : result;
  }

  private async executeToolChecked(toolName: string, args: Record<string, any>, authority?: VerificationEditContext): Promise<ExecutionResult> {
    // 1. Security policy verification
    if (FILE_EDIT_TOOLS.has(toolName)) {
      // `authority` is this call's own: a caller that passes none (MCP, slash commands) is headless and unapproved,
      // so an edit to verification configuration is refused rather than silently allowed.
      const gate = this.securityManager.authorizeVerificationEdit(toolName, args, authority);
      if (!gate.allowed) return { success: false, output: "", error: gate.error, denialReason: VERIFICATION_CONFIG_PROTECTED };
    }
    if (toolName === "run_command") {
      const cmd = (args.command || "").trim();
      const check = this.securityManager.isCommandBlocked(cmd);
      if (check.blocked) {
        return {
          success: false,
          output: "",
          error: check.reason,
        };
      }
    }

    const PATH_CHECKED_TOOLS = [
      "write_file",
      "edit_file",
      "patch_file",
      "delete_file",
      "read_file",
      "file_info",
      "count_lines",
      "list_dir",
      "file_tree",
      "outline_file",
      "cst_symbols",
      "search_code",
      "find_files",
      "search_symbols",
      "trigram_search",
      "git_diff",
      "browser_screenshot",
      "lsp_hover",
      "lsp_definition",
      "lsp_diagnostics",
    ];
    if (PATH_CHECKED_TOOLS.includes(toolName)) {
      const targetPath = args.path || args.target_file || args.file_path || args.path_filter || args.output_path || "";
      if (targetPath) {
        const check = this.securityManager.isPathProtected(targetPath);
        const refused = check.protected ? check.reason : childMemoryRefusal(this.workspace, String(targetPath));
        if (refused) return { success: false, output: "", error: refused };
      }
    }

    if (toolName === "run_command") this.securityManager.recordVerificationCommand(String(args.command || ""), authority?.role);

    // CS-8: a call that sends data outside the operator's network is checked for the workspace's own secrets first.
    if (sendsExternally(toolName) && !(authority as any)?.egressInspected) {
      const verdict = inspectOutbound(toolName, args, { workspace: this.workspace, policy: this.securityManager.getPolicy().egressInspector });
      if (verdict.findings.length || !verdict.allowed) {
        this.securityManager.recordEgressDecision({ tool: toolName, hosts: verdict.hosts, findings: verdict.findings.map((f) => f.name), decision: verdict.allowed ? "recorded" : "blocked" });
        if (!verdict.allowed) return { success: false, output: "", error: verdict.reason, denialReason: EGRESS_SECRET_BLOCKED };
      }
    }

    if (toolName === "batch_read" && Array.isArray(args.paths)) {
      for (const p of args.paths) {
        const check = this.securityManager.isPathProtected(p || "");
        const refused = check.protected ? check.reason : childMemoryRefusal(this.workspace, String(p || ""));
        if (refused) return { success: false, output: "", error: refused };
      }
    }

    if (toolName === "delete_file") {
      const refused = forbiddenDeletion(this.workspace, String(args.path || "")) ?? await protectedBelow(this.workspace, String(args.path || ""), (candidate) => this.securityManager.isPathProtected(candidate).protected);
      if (refused) return { success: false, output: "", error: refused };
    }

    // 2. Read-only mode enforcement (defense in depth alongside AuthorityAdmissionEngine — F-02)
    if (this.readOnly) {
      if (["write_file", "edit_file", "patch_file", "delete_file"].includes(toolName)) {
        return {
          success: false,
          output: "",
          error: `Read-only mode violation: Mutating tool '${toolName}' is blocked.`,
          denialReason: "READ_ONLY_DENIED",
        };
      }
      if (["fetch_web", "search_web"].includes(toolName)) {
        return {
          success: false,
          output: "",
          error: `Read-only mode violation: Egress tool '${toolName}' is denied in read-only mode.`,
          denialReason: "READ_ONLY_EGRESS_DENIED",
        };
      }
      if (["run_tests", "lsp_hover", "lsp_definition", "lsp_diagnostics"].includes(toolName)) {
        const suffix = toolName.startsWith("lsp_") ? "; language server not started." : ".";
        return {
          success: false,
          output: "",
          error: `Read-only mode violation: Execution tool '${toolName}' is blocked in read-only mode${suffix}`,
          denialReason: "READ_ONLY_DENIED",
        };
      }
      if (toolName === "run_command") {
        const cmd = (args.command || "").trim();
        // The same check as the authority engine: one allowlist, with argument-level escapes (find -exec, rg --pre…).
        if (!isSafeReadOnlyCommand(cmd, undefined, this.workspace)) {
          return {
            success: false,
            output: "",
            error: `Read-only mode violation: Non-read command '${cmd}' is blocked.`,
            denialReason: "READ_ONLY_DENIED",
          };
        }
      }
    }

    // 3. Dry-run mode simulation
    if (this.dryRun) {
      if (toolName === "run_tests") {
        return {
          success: false,
          output: JSON.stringify({
            dry_run: true,
            passed: false,
            summary: "Test command was not executed because dry-run mode is active.",
          }),
          error: "Dry-run mode does not execute repository-controlled test commands.",
        };
      }
      if (toolName === "write_file") {
        return {
          success: true,
          output: JSON.stringify({
            dry_run: true,
            path: args.path,
            action: "write_file",
            bytes_simulated: (args.content || "").length,
            message: `[DRY-RUN SIMULATION] Would write ${(args.content || "").length} characters to ${args.path}. No changes written to disk.`,
          }),
        };
      }
      if (toolName === "edit_file") {
        return {
          success: true,
          output: JSON.stringify({
            dry_run: true,
            path: args.path,
            action: "edit_file",
            message: `[DRY-RUN SIMULATION] Would replace target content in ${args.path}. No changes written to disk.`,
          }),
        };
      }
      if (toolName === "patch_file") {
        return {
          success: true,
          output: JSON.stringify({
            dry_run: true,
            path: args.path,
            action: "patch_file",
            message: `[DRY-RUN SIMULATION] Would patch ${args.path}. No changes written to disk.`,
          }),
        };
      }
      if (toolName === "delete_file") {
        return {
          success: true,
          output: JSON.stringify({
            dry_run: true,
            path: args.path,
            action: "delete_file",
            message: `[DRY-RUN SIMULATION] Would delete ${args.path}. No changes deleted.`,
          }),
        };
      }
      if (toolName === "run_command") {
        const cmd = (args.command || "").trim();
        if (!isSafeReadOnlyCommand(cmd, undefined, this.workspace)) {
          return {
            success: true,
            output: `[DRY-RUN SIMULATION] Command '${cmd}' simulated without execution to protect disk state.`,
          };
        }
      }
    }

    if (toolName === "task_completed" || toolName === "update_plan") {
      return {
        success: false,
        output: "",
        error: `Tool '${toolName}' is only available inside an active Nexus agent session (not via direct bridge or serve-mcp).`,
        denialReason: "TOOL_UNAVAILABLE",
      };
    }

    if (toolName === "run_tests") {
      const { discoverVerifier, runTestSuiteWithExecutor, verifierTimeoutSecs } = await import("./tester.js");
      const configuredCommand = !args.filter ? this.authoritativeVerifierCommand : undefined;
      const discovered = configuredCommand
        ? { command: configuredCommand, runner: "configured" }
        : discoverVerifier(this.workspace, args.filter);
      if (!discovered) {
        return {
          success: false,
          output: JSON.stringify({
            command: "none",
            passed: false,
            noVerifier: true,
            failures: [],
            diagnostics: [],
            report: "no verifier: no verification command is configured or discovered in this workspace.",
            summary: "no verifier: no verification command is configured or discovered in this workspace.",
          }),
          error: "no verifier: no verification command is configured or discovered in this workspace.",
        };
      }
      const timeoutSecs = verifierTimeoutSecs(this.verifierTimeoutSecs);
      const res = await runTestSuiteWithExecutor(
        this.workspace,
        (testCommand) => this.executeTool("run_command", { command: testCommand, timeout_secs: timeoutSecs }),
        discovered.command,
      );
      return {
        success: res.success,
        output: JSON.stringify({
          command: res.command,
          passed: res.success,
          ...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}),
          ...(res.executorFailed ? { executorFailed: true } : {}),
          ...(res.timedOut ? { timedOut: true } : {}),
          ...(res.cancelled ? { cancelled: true } : {}),
          ...(res.evidenceMissing ? { evidenceMissing: true } : {}),
          failures: res.failures,
          diagnostics: res.diagnostics,
          // The end of the run's output (where runners report counts): bounded, and what coverage is judged from.
          report: (res.rawOutput || "").split("\n").slice(-40).join("\n").slice(-4000),
          summary: res.success
            ? "Test suite passed successfully."
            : `Test suite failed with ${res.failures.length} failing tests and ${res.diagnostics.length} diagnostics.`,
        }),
        error: res.success ? undefined : `Test suite failed: ${res.failures.join("; ") || "Errors encountered"}`,
      };
    }

    if (toolName === "fetch_web") {
      try {
        const url = args.url;
        if (!url || typeof url !== "string") {
          return { success: false, output: "", error: "Missing required parameter 'url'" };
        }

        const safetyCheck = isSafeOutboundUrl(url);
        if (!safetyCheck.safe) {
          return { success: false, output: "", error: safetyCheck.reason || "Blocked by security policy" };
        }

        const policy = this.securityManager.getPolicy();
        const managed = this.securityManager.getEffectivePolicy();
        const validateHop = (parsedUrl: URL) => {
          const hopStr = parsedUrl.toString();
          const boundary = InformationFlowBoundary.getGlobalInstance();
          const egressCheck = boundary.evaluateEgress(hopStr, hopStr, {
            sourceBoundary: "HOST_LOCAL",
          });
          if (!egressCheck.allowed) {
            throw new Error(egressCheck.reason || "Egress blocked by InformationFlowBoundary [FAIL-003]");
          }
          const domain = parsedUrl.hostname.toLowerCase();
          if (policy.allowedDomains && policy.allowedDomains.length > 0) {
            const isAllowed = policy.allowedDomains.some(
              (d) => domain === d.toLowerCase() || domain.endsWith("." + d.toLowerCase())
            );
            if (!isAllowed) {
              throw new Error(`Security Policy Violation: Domain '${domain}' is not in allowedDomains list.`);
            }
          }
          if (managed.egress.allowed_domains.tiers.some((tier) => tier.source.tier !== "project")) {
            const reachable = permitsEgressHost(managed, domain);
            if (!reachable.allowed) {
              throw new Error(reachable.message);
            }
          }
        };

        const res = await safeFetch(url, {
          maxBytes: 5 * 1024 * 1024,
          maxRedirects: 5,
          timeoutMs: 15000,
          validateUrl: validateHop,
          signal: this.turnSignal,
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; NexusCode/1.0)",
          },
        });
        if (!res.ok) {
          return { success: false, output: "", error: `HTTP ${res.status}: ${res.statusText}` };
        }
        const text = res.text;
        const clean = htmlToReadableText(text);
        const maxLen = args.max_length || 15000;
        const truncated = clean.length > maxLen ? clean.substring(0, maxLen) + "\n... [TRUNCATED]" : clean;
        return { success: true, output: truncated };
      } catch (err: any) {
        return { success: false, output: "", error: `Fetch failed: ${err.message}` };
      }
    }

    if (toolName === "search_web") {
      try {
        const query = args.query;
        if (!query || typeof query !== "string") {
          return { success: false, output: "", error: "Missing required parameter 'query'" };
        }
        const maxResults = typeof args.max_results === "number" ? args.max_results : 5;
        const { executeWebSearch } = await import("./search_web.js");
        const policy = this.securityManager.getPolicy();
        const managed = this.securityManager.getEffectivePolicy();
        const searchRes = await executeWebSearch(query, maxResults, {
          allowedDomains: policy.allowedDomains,
          managedPolicy: managed,
        });
        if (!searchRes.success) {
          return { success: false, output: "", error: searchRes.error || "Web search failed" };
        }
        return {
          success: true,
          output: JSON.stringify(
            {
              query,
              total_results: searchRes.results.length,
              results: searchRes.results,
            },
            null,
            2
          ),
        };
      } catch (err: any) {
        return { success: false, output: "", error: `Search failed: ${err.message}` };
      }
    }

    if (toolName === "lsp_hover") {
      try {
        const lsp = await this.lspManager();
        // Arguments go as the model gave them: the manager refuses a path or position that is not in the documented form.
        const res = await lsp.hover(args.path, args.line, args.character, this.turnSignal);
        return {
          // "The server answered and has nothing here" is an answer: it reaches the model as its plain statement.
          success: res.found || res.answered === true,
          // What the server says about a symbol is written by whoever wrote the code: fenced, like diagnostics.
          output: res.fenced || res.hoverText || "No hover info",
          error: res.error && res.detail ? `${res.error}\n${res.detail}` : res.error,
        };
      } catch (err: any) {
        return { success: false, output: "", error: `LSP error: ${err.message}` };
      }
    }

    if (toolName === "lsp_definition") {
      try {
        const lsp = await this.lspManager();
        const res = await lsp.definition(args.path, args.line, args.character, this.turnSignal);
        return {
          success: res.found || res.answered === true,
          output: res.answered ? res.message! : JSON.stringify(res.locations || [], null, 2) + (res.omitted ? `\n+${res.omitted} more` : ""),
          error: res.error && res.detail ? `${res.error}\n${res.detail}` : res.error,
        };
      } catch (err: any) {
        return { success: false, output: "", error: `LSP error: ${err.message}` };
      }
    }

    if (toolName === "lsp_diagnostics") {
      try {
        const lsp = await this.lspManager();
        // No timeout of its own: the manager applies the server's timings (cold start, warm query, post-edit settle).
        const res = await lsp.diagnostics(args.path, undefined, this.turnSignal);
        if (res.status === "unavailable") {
          return { success: false, output: "", error: `lsp_diagnostics unavailable: ${res.reason} This is not evidence the file is free of errors.${res.detail ? `\n${res.detail}` : ""}` };
        }
        const file = String(args.path);
        return {
          success: true,
          // The client keeps as many as the fence shows, the most severe first, and counts the rest: the fence never cuts again.
          output: fenceDiagnostics(`lsp diagnostics for ${file}`, lspDiagnosticRecords(this.workspace, file, res.diagnostics)) + (res.omitted ? `\n+${res.omitted} more, less severe or later in the server's list` : ""),
        };
      } catch (err: any) {
        return { success: false, output: "", error: `LSP error: ${err.message}` };
      }
    }

    // Default the shell and wrap with sandbox if enabled.
    // Note: Path protection checks are enforced on all file read/write/edit tools (REQ-SEC-118).
    // For run_command, path protection is advisory because shell commands (e.g. cat, grep)
    // execute through the host shell environment.
    let clampedNotice = "";
    let commandSandboxCleanup: (() => void) | undefined;
    let commandSandboxed = false;
    if (toolName === "run_command" && args.background &&
        (args.pty || typeof args.service_name !== "string" || !args.service_name.trim())) {
      return { success: false, output: "", error: "Background commands require a nonblank service_name and cannot use PTY." };
    }
    if (toolName === "run_command") {
      if (hasChildMemoryContext() && (this.sandbox === undefined || this.sandbox === false || this.sandbox === "none")) {
        return { success: false, output: "", error: "Child memory isolation requires an enforcing command sandbox; run_command was refused." };
      }
      const maxSecs = maxToolTimeoutSecs(toolName);
      if (typeof args.timeout_secs === "number" && args.timeout_secs > maxSecs) {
        clampedNotice = `[Notice: timeout_secs clamped from ${args.timeout_secs} to ${maxSecs} (${timeoutClampSetting(toolName)})]\n`;
        args.timeout_secs = maxSecs;
      }
      if (!args.shell) {
        args.shell = this.defaultShell;
      }
      if (this.sandbox || this.readOnly || this.requireSandbox) {
        const { wrapSandboxedCommand } = await import("./sandbox.js");
        const configuredMode = typeof this.sandbox === "string" ? (this.sandbox as any) : "auto";
        const mode = this.readOnly && configuredMode === "none" ? "auto" : configuredMode;

        if (this.readOnly) {
          let workspaceFd: number | undefined;
          try {
            const flags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0);
            workspaceFd = fs.openSync(this.workspace, flags);
            const pinnedStat = fs.fstatSync(workspaceFd);
            if (
              !pinnedStat.isDirectory() ||
              !this.workspaceIdentity ||
              pinnedStat.dev !== this.workspaceIdentity.dev ||
              pinnedStat.ino !== this.workspaceIdentity.ino
            ) {
              return {
                success: false,
                output: "",
                error: "Read-only mode violation: workspace identity changed before command execution.",
                sandboxDenial: { kind: "violation", category: "filesystem", reason: "workspace identity changed before command execution" },
              };
            }

            const pinnedWorkspace = readOnlyWorkspaceDescriptorPath(workspaceFd);
            if (!pinnedWorkspace) {
              return {
                success: false,
                output: "",
                error: "Read-only mode violation: platform has no supported workspace descriptor path.",
                sandboxDenial: { kind: "unavailable", category: "engine", reason: "platform has no supported workspace descriptor path" },
              };
            }
            let pinnedWorkspaceRoot: string;
            try {
              pinnedWorkspaceRoot = fs.realpathSync(this.workspace);
              const rootStat = fs.statSync(pinnedWorkspaceRoot);
              if (rootStat.dev !== pinnedStat.dev || rootStat.ino !== pinnedStat.ino) {
                return {
                  success: false,
                  output: "",
                  error: "Read-only mode violation: workspace path no longer names the opened workspace.",
                  sandboxDenial: { kind: "violation", category: "filesystem", reason: "workspace path no longer names the opened workspace" },
                };
              }
            } catch {
              return {
                success: false,
                output: "",
                error: "Read-only mode violation: workspace path could not be resolved against the opened descriptor.",
                sandboxDenial: { kind: "violation", category: "filesystem", reason: "workspace path could not be resolved against the opened descriptor" },
              };
            }
            if (!isSafeReadOnlyCommand(args.command || "", undefined, this.workspace, pinnedWorkspaceRoot)) {
              return {
                success: false,
                output: "",
                error: "Read-only mode violation: command operands escaped the pinned workspace.",
                sandboxDenial: { kind: "violation", category: "filesystem", reason: "command operands escaped the pinned workspace" },
              };
            }

            const sandboxed = wrapSandboxedCommand(args.command || "", this.workspace, {
              mode,
              shell: args.shell,
              readOnlyHost: true,
              workspaceFd,
              network: false,
              hideDirectories: hasChildMemoryContext() ? [path.join(this.workspace, ".nexus")] : undefined,
            });
            commandSandboxCleanup = sandboxed.cleanup;
            if (!sandboxed.sandboxed || !supportsReadOnlySandboxEngine(sandboxed.engine) || !sandboxed.argv) {
              commandSandboxCleanup?.();
              commandSandboxCleanup = undefined;
              return {
                success: false,
                output: "",
                error: `Read-only mode violation: filesystem-isolated shell execution is unavailable. ${sandboxed.warning || "No supported sandbox engine is available."}`,
                sandboxDenial: { kind: "unavailable", category: "engine", reason: sandboxed.warning || "No supported sandbox engine is available." },
              };
            }

            const timeoutSecs = rpcDeadlines("run_command", args).runnerSecs ?? RUN_COMMAND_DEFAULT_TIMEOUT_SECS;
            return await runReadOnlySandbox(
              sandboxed.argv[0],
              sandboxed.argv.slice(1),
              workspaceFd,
              sandboxed.seccompFd,
              timeoutSecs * 1000,
              this.turnSignal,
            );
          } catch (err: any) {
            return {
              success: false,
              output: "",
              error: `Read-only command confinement failed: ${err.message}`,
              sandboxDenial: { kind: "unavailable", category: "engine", reason: `Read-only command confinement failed: ${String(err.message ?? err).slice(0, 300)}` },
            };
          } finally {
            if (workspaceFd !== undefined) fs.closeSync(workspaceFd);
          }
        }

        // CS-10: with the worker itself inside the sandbox, this command already runs in that box; wrapping it again would
        // nest Bubblewrap (user namespaces inside a user namespace) for no added confinement.
        const workerEngine = this.readOnly ? "none" : this.workerEngine();
        const inWorkerBox = workerEngine !== "none";
        // A containerised worker runs the command with the image's `sh`, as the per-command Docker wrap did (`sh -c`).
        if (workerEngine === "docker") args.shell = "sh";
        const sandboxed = inWorkerBox
          ? { command: args.command || "", sandboxed: true, engine: workerEngine, argv: undefined as string[] | undefined, warning: undefined as string | undefined, cleanup: undefined as (() => void) | undefined }
          : wrapSandboxedCommand(args.command || "", this.workspace, {
              mode,
              shell: args.shell,
              readOnlyHost: this.readOnly,
              network: this.readOnly ? false : undefined,
              hideDirectories: hasChildMemoryContext() ? [path.join(this.workspace, ".nexus")] : undefined,
            });
        commandSandboxCleanup = sandboxed.cleanup;
        const explicitlyRequestedSandbox = Boolean(this.sandbox) && configuredMode !== "none";
        if ((this.readOnly || this.requireSandbox || explicitlyRequestedSandbox) && !sandboxed.sandboxed) {
          commandSandboxCleanup?.();
          commandSandboxCleanup = undefined;
          const authority = this.readOnly
            ? "Read-only mode"
            : this.requireSandbox
              ? "Worktree isolation"
              : "Configured sandbox";
          return {
            success: false,
            output: "",
            error: `${authority} violation: filesystem-isolated shell execution is unavailable. ${sandboxed.warning || "No supported sandbox engine is available."}`,
            sandboxDenial: { kind: "unavailable", category: "engine", reason: sandboxed.warning || "No supported sandbox engine is available." },
          };
        }
        commandSandboxed = sandboxed.sandboxed;
        args.command = sandboxed.command;
        if (sandboxed.argv) {
          args.argv = sandboxed.argv;
        }
      }
    }

    const applyNotice = (res: ExecutionResult): ExecutionResult => {
      if (!clampedNotice) return res;
      try {
        const parsed = JSON.parse(res.output || "");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (!JSON.stringify(parsed).includes("[Notice: timeout_secs clamped")) parsed.timeout_notice = clampedNotice.trimEnd();
          return { ...res, output: JSON.stringify(parsed) };
        }
      } catch {}
      if (res.output?.includes("[Notice: timeout_secs clamped")) return res;
      return { ...res, output: clampedNotice + (res.output || "") };
    };

    // V132-12: Common optimistic concurrency & advisory claim guard across all file-mutation tools.
    const isFileMutation = FILE_EDIT_TOOLS.has(toolName) && !this.dryRun && !this.readOnly;
    const mutationTarget = isFileMutation
      ? String(args.path || args.file_path || args.target_file || "").trim()
      : "";
    let writePrecondition: WritePreconditionResult | undefined;
    let peerClaims: PeerClaimWarning[] = [];
    let dispatchArgs = args;

    if (isFileMutation && mutationTarget) {
      writePrecondition = this.concurrency.prepareWrite(toolName, mutationTarget, args, {
        isRetry: Boolean(args.__retry),
      });
      if (!writePrecondition.allow) {
        if (writePrecondition.outcome === "ALREADY_APPLIED") {
          return {
            success: true,
            output: JSON.stringify({
              path: mutationTarget,
              status: "already_applied",
              outcome: "ALREADY_APPLIED",
              ...(writePrecondition.currentSha256 ? { content_sha256: writePrecondition.currentSha256 } : {}),
              message: writePrecondition.message,
            }),
          };
        }
        return {
          success: false,
          output: "",
          error: writePrecondition.message || `Conflict detected on '${mutationTarget}'.`,
          denialReason: writePrecondition.code,
          ...(writePrecondition.outcome === "UNKNOWN" ? { outcomeUnknown: true } : {}),
        };
      }
      peerClaims = this.concurrency.claimPath(mutationTarget);
      dispatchArgs = {
        ...args,
        ...(writePrecondition.expectedSha256 ? { expected_sha256: writePrecondition.expectedSha256 } : {}),
        ...(writePrecondition.expectedAbsent ? { expected_absent: true } : {}),
      };
    }

    let rawResult: ExecutionResult | null = null;
    try {
      // Attempt persistent JSON-RPC execution
      try {
        rawResult = await this.executeViaRpc(toolName, dispatchArgs);
      } catch {
        rawResult = null;
      }
      if (rawResult === null) {
        // Fallback must remain asynchronous so deadlines and turn cancellation can stop the worker.
        rawResult = await this.executeViaSpawn(toolName, dispatchArgs);
      }
    } finally {
      if (commandSandboxCleanup) {
        const channel = this.channelFor(toolName);
        if (rawResult?.outcomeUnknown && channel.process && channel.retiring === channel.process) {
          const resources = channel.cleanupByProcess.get(channel.process);
          if (resources) resources.afterExit.push(commandSandboxCleanup);
          else commandSandboxCleanup();
        } else commandSandboxCleanup();
      }
      if (isFileMutation && mutationTarget) {
        this.concurrency.releasePath(mutationTarget);
      }
    }

    const finalResult = applyNotice(commandSandboxed ? withSandboxNote(rawResult, this.sandboxNotes) : rawResult);

    const requestedPath = typeof args.path === "string" ? args.path : "";
    const trimmedRequestPath = requestedPath.trim();
    if (toolName === "read_file" && !finalResult.success && trimmedRequestPath) {
      const missing = `FILE_NOT_FOUND: File does not exist: ${trimmedRequestPath}`;
      const missingRaw = `FILE_NOT_FOUND: File does not exist: ${requestedPath}`;
      if (finalResult.error === missing || finalResult.error === `Error executing read_file: ${missing}\n` ||
          finalResult.error === missingRaw || finalResult.error === `Error executing read_file: ${missingRaw}\n`) {
        this.concurrency.recordWorkerVersion(trimmedRequestPath, "read", null);
      }
    }
    if (finalResult.success) {
      if (toolName === "read_file" || toolName === "file_info" || toolName === "batch_read") {
        this.recordReadVersions(toolName, args, finalResult.output);
      } else if (isFileMutation && mutationTarget) {
        const result = fileVersionReply(finalResult.output);
        const deleted = toolName === "delete_file" && result?.status === "deleted";
        this.concurrency.recordWorkerVersion(mutationTarget, "write",
          typeof result?.path === "string" && result.path.trim() === mutationTarget ? (deleted ? null : workerDigest(result)) : undefined);
        if (writePrecondition?.interveningExternalEdit || peerClaims.length > 0) {
          try {
            const parsed = JSON.parse(finalResult.output || "{}");
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              if (writePrecondition?.interveningExternalEdit) {
                parsed.intervening_external_edit = true;
                parsed.concurrency_note = "File changed outside this hunk since last read; external changes were preserved and this file is marked mixed-ownership.";
              }
              if (peerClaims.length > 0) {
                parsed.peer_session_claims = peerClaims;
              }
              return { ...finalResult, output: JSON.stringify(parsed) };
            }
          } catch {}
        }
      }
    } else if (isFileMutation && mutationTarget && writePrecondition) {
      const errText = finalResult.error || "";
      if (finalResult.outcomeUnknown || finalResult.timedOut || finalResult.cancelled ||
          /timed out|aborted|EPIPE|worker exited/i.test(errText)) {
        // A blind first write has no read baseline. Preserve its pre-dispatch
        // version so a peer change during disconnect cannot authorize replay.
        if ((toolName === "write_file" || toolName === "delete_file") &&
            !this.concurrency.getBaseline(mutationTarget) &&
            (writePrecondition.expectedAbsent || writePrecondition.expectedSha256)) {
          this.concurrency.recordWorkerVersion(mutationTarget, "read",
            writePrecondition.expectedAbsent ? null : writePrecondition.expectedSha256);
        }
        this.concurrency.recordUncertainOutcome(mutationTarget, writePrecondition);
      } else {
        const classified = this.concurrency.classifyWriteFailure(toolName, mutationTarget, writePrecondition, errText);
        return {
          ...finalResult,
          error: classified.enrichedError,
          ...(classified.code ? { denialReason: classified.code } : {}),
        };
      }
    }

    return finalResult;
  }

  private recordReadVersions(tool: string, args: Record<string, unknown>, output: string): void {
    const result = fileVersionReply(output);
    if (tool === "batch_read") {
      if (!Array.isArray(result?.files) || !Array.isArray(args.paths)) return;
      const requested = new Set(args.paths);
      for (const entry of result.files) {
        if (entry?.success === true && typeof entry.path === "string" && requested.has(entry.path) && entry.path.trim()) {
          this.concurrency.recordWorkerVersion(entry.path.trim(), "read", workerDigest(entry));
        }
      }
    } else if (typeof args.path === "string" && result?.path === args.path && args.path.trim()) {
      const key = args.path.trim();
      if (tool === "read_file") this.concurrency.recordWorkerVersion(key, "read", workerDigest(result));
      else if (result.exists === false) this.concurrency.recordWorkerVersion(key, "read", null);
      else if (tool === "file_info" && result.exists === true) this.concurrency.recordWorkerVersion(key, "read", undefined);
    }
  }

  public async listServices(): Promise<Array<{ name: string; pgid: number; command: string }>> {
    // With a split worker, services exist only if the command worker has run something: do not start it to ask.
    if (this.workerIsSandboxed() && !this.rpcProcess) return [];
    try {
      const res = await this.executeViaRpc("list_services", {}, { ignoreTurnSignal: true });
      if (res && res.output) {
        const parsed = JSON.parse(res.output);
        if (Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch {
      // Return empty if RPC is not running or failed
    }
    return [];
  }

  public registerWithCapabilities(registry: CapabilityRegistry): void {
    registerBridgeCapabilities(registry, this);
  }
}

export function registerBridgeCapabilities(
  registry: CapabilityRegistry,
  bridge: RustCoreBridge
): void {
  for (const cap of registry.listCapabilities()) {
    if (isBridgeBound(cap)) {
      registry.setHandler(cap.modelToolName, async (args, context) =>
        bridge.executeTool(cap.modelToolName, args, context?.metadata?.verificationAuthority)
      );
    }
  }
}
