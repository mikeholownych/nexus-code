/**
 * Zero-config cascading provider auto-discovery waterfall (`<= 500ms` bounded),
 * lightweight DNS-SD / mDNS `_nexus-llm._tcp.local.` browse (`node:dgram`),
 * parallel localhost probing (`llama.cpp` + `Ollama`), and `/.well-known/nexus-provider.json`
 * manifest fetch with Trust-On-First-Use (TOFU) SHA-256 TLS leaf fingerprint pinning.
 */
import { randomBytes } from "node:crypto";
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as path from "node:path";
import { validateAuthHeaderName, validateProviderId } from "../provider_safety.js";
import {
  formatTofuPrompt,
  hostPortKey,
  isTofuEligibleHost,
  isTofuRecoverableTlsError,
  lookupKnownHostPin,
  pinnedHttpsFetch,
  probeTlsLeafCertificate,
  saveKnownHostPin,
  TlsPinMismatchError,
} from "./known_hosts.js";

export const NEXUS_MDNS_SERVICE = "_nexus-llm._tcp.local";
export const WELL_KNOWN_MANIFEST_PATH = "/.well-known/nexus-provider.json";
export const DEFAULT_GATEWAY_PROVIDER_ID = "homelab-ai-gateway";
export const DEFAULT_WATERFALL_TOTAL_TIMEOUT_MS = 450;
export const HARD_MAX_WATERFALL_TIMEOUT_MS = 500;
export const DEFAULT_MDNS_TIMEOUT_MS = 300;
export const DEFAULT_LOCALHOST_TIMEOUT_MS = 250;

const MDNS_MULTICAST_IPV4 = "224.0.0.251";
const MDNS_PORT = 5353;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MODEL_ID_PATTERN = /^[A-Za-z0-9._:/@+-]{1,160}$/;
const GATEWAY_KEY_NAME_PATTERN = /^HOMELAB_(?:[A-Z0-9_]{1,48}_)?API_KEY$/;

export interface NexusProviderProfile {
  model: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface NexusProviderDurabilityHints {
  firstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  supportsIdempotencyKey?: boolean;
}

export interface NexusProviderAuthSpec {
  required: boolean;
  envHint?: string;
  style?: "bearer" | "x-api-key" | "header" | "none";
  header?: string;
}

export interface NexusProviderManifest {
  providerId: string;
  displayName: string;
  baseUrl: string;
  manifestUrl: string;
  protocol: "openai-chat" | "openai-responses" | "anthropic-messages";
  tokenizeEndpoint: boolean;
  auth: NexusProviderAuthSpec;
  profiles: {
    default: NexusProviderProfile;
    fast?: NexusProviderProfile;
  };
  durabilityHints: NexusProviderDurabilityHints;
}

export interface MdnsTxtMetadata {
  version?: string;
  tls?: boolean;
  auth?: "required" | "optional" | "none";
  manifestPath?: string;
}

export interface DiscoveredMdnsService {
  source: "mdns";
  instanceName: string;
  displayName: string;
  host: string;
  ip?: string;
  port: number;
  origin: string;
  manifestUrl: string;
  txt: MdnsTxtMetadata;
}

export interface LocalhostCandidateSpec {
  id: "llamacpp" | "ollama" | string;
  label: string;
  origin: string;
}

export interface DiscoveredLocalhostEndpoint {
  source: "localhost";
  id: string;
  displayName: string;
  origin: string;
  endpoint: string;
  models: string[];
  model?: string;
  hasManifest: boolean;
  manifestUrl: string;
  manifest?: NexusProviderManifest;
}

export type DiscoveryWaterfallResult =
  | {
      kind: "explicit_override";
      source: string;
      elapsedMs: number;
    }
  | {
      kind: "mdns";
      service: DiscoveredMdnsService;
      elapsedMs: number;
    }
  | {
      kind: "localhost";
      local: DiscoveredLocalhostEndpoint;
      allLocal: DiscoveredLocalhostEndpoint[];
      elapsedMs: number;
    }
  | {
      kind: "cloud_fallback";
      elapsedMs: number;
    };

export const DEFAULT_WATERFALL_LOCALHOST_CANDIDATES: readonly LocalhostCandidateSpec[] = Object.freeze([
  { id: "llamacpp", label: "llama.cpp", origin: "http://127.0.0.1:8080" },
  { id: "ollama", label: "Ollama", origin: "http://127.0.0.1:11434" },
]);

export interface MdnsBrowseOptions {
  timeoutMs?: number;
  mdnsHost?: string;
  mdnsPort?: number;
  serviceName?: string;
  signal?: AbortSignal;
  /** Optional socket factory for unit testing firewall / EACCES / EADDRINUSE errors deterministically. */
  createSocket?: () => dgram.Socket;
}

export interface DiscoveryWaterfallOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  cliOptions?: Record<string, unknown>;
  /** When true (e.g. `nexus connect auto` or `nexus setup`), probe even if saved config files exist unless env override is set. */
  ignoreSavedConfig?: boolean;
  /** Total waterfall wall-clock cap in ms (clamped to <= 500ms). */
  totalTimeoutMs?: number;
  mdnsTimeoutMs?: number;
  localhostTimeoutMs?: number;
  mdns?: Omit<MdnsBrowseOptions, "timeoutMs" | "signal">;
  disableMdns?: boolean;
  localhostCandidates?: readonly LocalhostCandidateSpec[];
  fetchImpl?: typeof globalThis.fetch;
}

export interface TofuPromptContext {
  displayName: string;
  hostPort: string;
  fingerprint256: string;
  prompt: string;
}

export interface FetchManifestWithTofuOptions {
  homeDir?: string;
  displayName?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof globalThis.fetch;
  /** Prompt callback invoked when an eligible LAN/local HTTPS certificate is not yet pinned in `known_hosts.json`. */
  onPromptTrust?: (ctx: TofuPromptContext) => Promise<boolean>;
}

export type FetchManifestOutcome =
  | {
      status: "ok";
      manifest: NexusProviderManifest;
      pinnedFingerprint256?: string;
      newlyPinned?: boolean;
    }
  | {
      status: "not_found";
      httpStatus?: number;
    }
  | {
      status: "untrusted_tls";
      hostPort: string;
      fingerprint256: string;
      prompt: string;
    }
  | {
      status: "pin_mismatch";
      error: TlsPinMismatchError;
    }
  | {
      status: "error";
      message: string;
    };

function positiveSafeInt(raw: unknown, min = 1, max = 100_000_000): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const floored = Math.floor(raw);
  return Number.isSafeInteger(floored) && floored >= min && floored <= max ? floored : undefined;
}

function sanitizePrintableLabel(raw: unknown, fallback: string, maxLen = 80): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, maxLen);
  return cleaned || fallback;
}

function parseManifestProfile(raw: unknown, field: string): NexusProviderProfile {
  if (typeof raw === "string") {
    const model = raw.trim();
    if (!MODEL_ID_PATTERN.test(model)) {
      throw new Error(`Manifest ${field}: invalid model identifier.`);
    }
    return { model };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Manifest ${field}: expected an object or model string.`);
  }
  const rec = raw as Record<string, unknown>;
  const modelRaw = typeof rec.model === "string" ? rec.model : typeof rec.id === "string" ? rec.id : "";
  const model = modelRaw.trim();
  if (!MODEL_ID_PATTERN.test(model)) {
    throw new Error(`Manifest ${field}.model: expected a valid model identifier.`);
  }
  const contextWindow = positiveSafeInt(rec.context_window ?? rec.contextWindow, 256, 100_000_000);
  if ((rec.context_window !== undefined || rec.contextWindow !== undefined) && contextWindow === undefined) {
    throw new Error(`Manifest ${field}.context_window: expected an integer >= 256.`);
  }
  const maxOutputTokens = positiveSafeInt(rec.max_output_tokens ?? rec.maxOutputTokens, 1, 10_000_000);
  if ((rec.max_output_tokens !== undefined || rec.maxOutputTokens !== undefined) && maxOutputTokens === undefined) {
    throw new Error(`Manifest ${field}.max_output_tokens: expected a positive integer.`);
  }
  return {
    model,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
}

/**
 * Parse and strictly validate a `/.well-known/nexus-provider.json` payload against `manifestUrl`.
 * Enforces same-origin `base_url` resolution so a LAN manifest can never redirect requests off-origin.
 */
export function parseNexusProviderManifest(raw: unknown, manifestUrlInput: string | URL): NexusProviderManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Provider manifest must be a JSON object.");
  }
  const manifestUrlObj = manifestUrlInput instanceof URL ? manifestUrlInput : new URL(manifestUrlInput);
  const endpointOrigin = manifestUrlObj.origin;
  const root = raw as Record<string, unknown>;

  const rawId = typeof root.provider_id === "string"
    ? root.provider_id.trim().toLowerCase()
    : typeof root.id === "string"
      ? root.id.trim().toLowerCase()
      : DEFAULT_GATEWAY_PROVIDER_ID;
  const providerId = validateProviderId(rawId, "manifest.provider_id");
  const displayName = sanitizePrintableLabel(
    root.display_name ?? root.displayName ?? root.name,
    "Homelab AI Gateway",
  );

  // Resolve base_url / api_base on the exact discovered origin (preventing cross-origin redirect SSRF).
  const rawBase = typeof root.base_url === "string"
    ? root.base_url.trim()
    : typeof root.api_base === "string"
      ? root.api_base.trim()
      : "/v1";
  let resolvedBase: URL;
  try {
    resolvedBase = new URL(rawBase, endpointOrigin);
  } catch {
    throw new Error("Manifest base_url is not a valid URL or path.");
  }
  if (
    resolvedBase.origin !== endpointOrigin ||
    resolvedBase.username ||
    resolvedBase.password ||
    resolvedBase.search ||
    resolvedBase.hash
  ) {
    throw new Error("Manifest base_url must stay on the discovered endpoint origin without credentials or query.");
  }
  const baseUrl = resolvedBase.toString().replace(/\/+$/, "");

  const protocolRaw = root.protocol ?? "openai-chat";
  if (
    protocolRaw !== "openai-chat" &&
    protocolRaw !== "openai-responses" &&
    protocolRaw !== "anthropic-messages"
  ) {
    throw new Error(`Manifest protocol '${String(protocolRaw)}' is not supported.`);
  }

  if (!root.profiles || typeof root.profiles !== "object" || Array.isArray(root.profiles)) {
    throw new Error("Manifest profiles object is required.");
  }
  const profilesObj = root.profiles as Record<string, unknown>;
  if (profilesObj.default === undefined) {
    throw new Error("Manifest profiles.default is required.");
  }
  const defaultProfile = parseManifestProfile(profilesObj.default, "profiles.default");
  const fastProfile = profilesObj.fast !== undefined
    ? parseManifestProfile(profilesObj.fast, "profiles.fast")
    : undefined;

  // Auth specification
  let auth: NexusProviderAuthSpec = { required: false, style: "none" };
  if (root.auth && typeof root.auth === "object" && !Array.isArray(root.auth)) {
    const authObj = root.auth as Record<string, unknown>;
    const required = Boolean(authObj.required);
    const rawEnvHint = typeof authObj.env_hint === "string"
      ? authObj.env_hint.trim()
      : typeof authObj.envHint === "string"
        ? authObj.envHint.trim()
        : undefined;
    // The server picks this name and then receives the variable's value, so it can only be a name meant for such a
    // gateway: never the key of another provider, or any other secret in the environment.
    if (rawEnvHint && !GATEWAY_KEY_NAME_PATTERN.test(rawEnvHint)) {
      throw new Error("Manifest auth.env_hint must be an uppercase name that starts with HOMELAB_ and ends with _API_KEY.");
    }
    const styleRaw = authObj.style;
    const headerRaw = typeof authObj.header === "string" ? authObj.header.trim() : authObj.header;
    // `x-api-key` is a style of its own; any other header has to pass the rules for a declared provider.
    const isApiKeyHeader = headerRaw === undefined || (typeof headerRaw === "string" && headerRaw.toLowerCase() === "x-api-key");
    const header = styleRaw === "header" && !isApiKeyHeader ? validateAuthHeaderName(headerRaw, "Manifest auth.header") : undefined;
    const style: NexusProviderAuthSpec["style"] =
      styleRaw === "header" && isApiKeyHeader
        ? "x-api-key"
        : styleRaw === "bearer" || styleRaw === "x-api-key" || styleRaw === "header" || styleRaw === "none"
          ? styleRaw
          : required
            ? "bearer"
            : "none";
    auth = {
      required,
      ...(rawEnvHint ? { envHint: rawEnvHint } : required ? { envHint: "HOMELAB_AI_API_KEY" } : {}),
      style,
      ...(header ? { header } : {}),
    };
  }

  // Durability hints
  const durabilityHints: NexusProviderDurabilityHints = {};
  const rawHints = root.durability_hints ?? root.durabilityHints;
  if (rawHints !== undefined) {
    if (!rawHints || typeof rawHints !== "object" || Array.isArray(rawHints)) {
      throw new Error("Manifest durability_hints must be an object.");
    }
    const hintsObj = rawHints as Record<string, unknown>;
    const firstToken = positiveSafeInt(
      hintsObj.first_token_timeout_ms ?? hintsObj.firstTokenTimeoutMs,
      50,
      2_147_483_647,
    );
    if (
      (hintsObj.first_token_timeout_ms !== undefined || hintsObj.firstTokenTimeoutMs !== undefined) &&
      firstToken === undefined
    ) {
      throw new Error("Manifest durability_hints.first_token_timeout_ms must be a positive integer.");
    }
    const streamIdle = positiveSafeInt(
      hintsObj.stream_idle_timeout_ms ?? hintsObj.streamIdleTimeoutMs,
      50,
      2_147_483_647,
    );
    if (
      (hintsObj.stream_idle_timeout_ms !== undefined || hintsObj.streamIdleTimeoutMs !== undefined) &&
      streamIdle === undefined
    ) {
      throw new Error("Manifest durability_hints.stream_idle_timeout_ms must be a positive integer.");
    }
    const supportsIdemp = hintsObj.supports_idempotency_key ?? hintsObj.supportsIdempotencyKey;
    if (supportsIdemp !== undefined && typeof supportsIdemp !== "boolean") {
      throw new Error("Manifest durability_hints.supports_idempotency_key must be a boolean.");
    }
    if (firstToken !== undefined) durabilityHints.firstTokenTimeoutMs = firstToken;
    if (streamIdle !== undefined) durabilityHints.streamIdleTimeoutMs = streamIdle;
    if (typeof supportsIdemp === "boolean") durabilityHints.supportsIdempotencyKey = supportsIdemp;
  }

  const tokenizeEndpoint = typeof root.tokenize_endpoint === "boolean"
    ? root.tokenize_endpoint
    : typeof root.tokenize === "boolean"
      ? root.tokenize
      : true;

  return {
    providerId,
    displayName,
    baseUrl,
    manifestUrl: manifestUrlObj.toString(),
    protocol: protocolRaw,
    tokenizeEndpoint,
    auth,
    profiles: {
      default: defaultProfile,
      ...(fastProfile ? { fast: fastProfile } : {}),
    },
    durabilityHints,
  };
}

// ---------------------------------------------------------------------------
// Zero-dependency DNS-SD / mDNS wire packet codec (`_nexus-llm._tcp.local.`)
// ---------------------------------------------------------------------------

function encodeDnsName(name: string): Buffer {
  const clean = name.trim().replace(/\.$/, "");
  const labels = clean.split(".").filter(Boolean);
  const parts: Buffer[] = [];
  for (const label of labels) {
    const encoded = Buffer.from(label, "utf8");
    if (encoded.length === 0 || encoded.length > 63) {
      throw new Error(`Invalid DNS label '${label}'`);
    }
    parts.push(Buffer.from([encoded.length]), encoded);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/** Build a DNS-SD query packet requesting unicast PTR (12) + ANY (255) responses (RFC 6762 §5.4 QU bit). */
export function encodeMdnsBrowseQuery(serviceName = NEXUS_MDNS_SERVICE): Buffer {
  const txId = randomBytes(2);
  const header = Buffer.alloc(12);
  header[0] = txId[0];
  header[1] = txId[1];
  header.writeUInt16BE(0x0000, 2); // standard query
  header.writeUInt16BE(2, 4);      // QDCOUNT = 2 (PTR + ANY)
  header.writeUInt16BE(0, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);

  const qname = encodeDnsName(serviceName);
  const q1Tail = Buffer.alloc(4);
  q1Tail.writeUInt16BE(12, 0);     // QTYPE = PTR
  q1Tail.writeUInt16BE(0x8001, 2); // QCLASS = IN | QU (unicast response requested)

  const q2Tail = Buffer.alloc(4);
  q2Tail.writeUInt16BE(255, 0);    // QTYPE = ANY
  q2Tail.writeUInt16BE(0x8001, 2); // QCLASS = IN | QU

  return Buffer.concat([header, qname, q1Tail, qname, q2Tail]);
}

function decodeDnsName(packet: Buffer, startOffset: number): { name: string; nextOffset: number } | undefined {
  const labels: string[] = [];
  let offset = startOffset;
  let nextOffset = -1;
  let jumps = 0;

  while (offset < packet.length) {
    const len = packet[offset];
    if (len === 0) {
      if (nextOffset === -1) nextOffset = offset + 1;
      return { name: labels.join("."), nextOffset };
    }
    // Compression pointer: top 2 bits 11 (0xC0)
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= packet.length) return undefined;
      if (nextOffset === -1) nextOffset = offset + 2;
      const ptr = ((len & 0x3f) << 8) | packet[offset + 1];
      if (ptr >= packet.length || ++jumps > 16) return undefined;
      offset = ptr;
      continue;
    }
    if ((len & 0xc0) !== 0) return undefined;
    offset += 1;
    if (offset + len > packet.length) return undefined;
    labels.push(packet.subarray(offset, offset + len).toString("utf8"));
    offset += len;
    if (labels.length > 32) return undefined;
  }
  return undefined;
}

interface ParsedDnsRecords {
  ptrTargets: string[];
  srvRecords: Array<{ name: string; port: number; target: string }>;
  txtRecords: Array<{ name: string; entries: Record<string, string> }>;
  aRecords: Map<string, string>;
  aaaaRecords: Map<string, string>;
}

function parseDnsResponsePacket(packet: Buffer): ParsedDnsRecords | undefined {
  if (packet.length < 12) return undefined;
  const qdCount = packet.readUInt16BE(4);
  const anCount = packet.readUInt16BE(6);
  const nsCount = packet.readUInt16BE(8);
  const arCount = packet.readUInt16BE(10);
  const totalRr = anCount + nsCount + arCount;
  if (totalRr === 0 || totalRr > 128 || qdCount > 32) return undefined;

  let offset = 12;
  for (let i = 0; i < qdCount; i++) {
    const q = decodeDnsName(packet, offset);
    if (!q || q.nextOffset + 4 > packet.length) return undefined;
    offset = q.nextOffset + 4;
  }

  const out: ParsedDnsRecords = {
    ptrTargets: [],
    srvRecords: [],
    txtRecords: [],
    aRecords: new Map(),
    aaaaRecords: new Map(),
  };

  for (let i = 0; i < totalRr && offset < packet.length; i++) {
    const owner = decodeDnsName(packet, offset);
    if (!owner || owner.nextOffset + 10 > packet.length) break;
    offset = owner.nextOffset;
    const rtype = packet.readUInt16BE(offset);
    const rdlength = packet.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdlength > packet.length) break;
    const rdataStart = offset;
    const rdataEnd = offset + rdlength;
    const ownerLower = owner.name.toLowerCase();

    if (rtype === 12) {
      // PTR
      const target = decodeDnsName(packet, rdataStart);
      if (target?.name) out.ptrTargets.push(target.name);
    } else if (rtype === 33 && rdlength >= 7) {
      // SRV: priority(2), weight(2), port(2), target
      const port = packet.readUInt16BE(rdataStart + 4);
      const target = decodeDnsName(packet, rdataStart + 6);
      if (target?.name && port >= 1 && port <= 65535) {
        out.srvRecords.push({ name: owner.name, port, target: target.name });
      }
    } else if (rtype === 16) {
      // TXT: sequence of <len><key=val>
      const entries: Record<string, string> = {};
      let cursor = rdataStart;
      while (cursor < rdataEnd) {
        const txtLen = packet[cursor];
        cursor += 1;
        if (cursor + txtLen > rdataEnd) break;
        const kv = packet.subarray(cursor, cursor + txtLen).toString("utf8");
        cursor += txtLen;
        const eq = kv.indexOf("=");
        if (eq > 0) {
          const k = kv.slice(0, eq).trim().toLowerCase();
          const v = kv.slice(eq + 1).trim();
          if (k && !/[\r\n\0]/.test(v)) entries[k] = v;
        }
      }
      out.txtRecords.push({ name: owner.name, entries });
    } else if (rtype === 1 && rdlength === 4) {
      // A
      const ip = `${packet[rdataStart]}.${packet[rdataStart + 1]}.${packet[rdataStart + 2]}.${packet[rdataStart + 3]}`;
      out.aRecords.set(ownerLower, ip);
    } else if (rtype === 28 && rdlength === 16) {
      // AAAA
      const groups: string[] = [];
      for (let g = 0; g < 16; g += 2) {
        groups.push(packet.readUInt16BE(rdataStart + g).toString(16));
      }
      out.aaaaRecords.set(ownerLower, groups.join(":"));
    }

    offset = rdataEnd;
  }

  return out;
}

function parseTxtMetadata(entries: Record<string, string>): MdnsTxtMetadata {
  const txt: MdnsTxtMetadata = {};
  if (entries.version) txt.version = sanitizePrintableLabel(entries.version, "", 32) || undefined;
  if (entries.tls !== undefined) {
    const v = entries.tls.toLowerCase();
    if (v === "1" || v === "true" || v === "yes" || v === "https") txt.tls = true;
    else if (v === "0" || v === "false" || v === "no" || v === "http") txt.tls = false;
  }
  if (entries.auth !== undefined) {
    const a = entries.auth.toLowerCase();
    if (a === "1" || a === "true" || a === "required" || a === "bearer" || a === "api-key") txt.auth = "required";
    else if (a === "0" || a === "false" || a === "none") txt.auth = "none";
    else if (a === "optional") txt.auth = "optional";
  }
  if (entries.manifest && entries.manifest.startsWith("/") && !entries.manifest.startsWith("//") && !/[\r\n\0\s]/.test(entries.manifest)) {
    txt.manifestPath = entries.manifest;
  }
  return txt;
}

/** Decode a raw DNS-SD response packet into a validated LAN `DiscoveredMdnsService` if it matches `serviceName`. */
export function resolveMdnsServiceFromPacket(
  packet: Buffer,
  serviceName = NEXUS_MDNS_SERVICE,
): DiscoveredMdnsService | null {
  const parsed = parseDnsResponsePacket(packet);
  if (!parsed) return null;
  const serviceSuffix = `.${serviceName.toLowerCase().replace(/\.$/, "")}`;

  const matchingSrv = parsed.srvRecords.find(
    (s) =>
      s.name.toLowerCase().endsWith(serviceSuffix) ||
      s.name.toLowerCase() === serviceName.toLowerCase().replace(/\.$/, "") ||
      parsed.ptrTargets.some((p) => p.toLowerCase() === s.name.toLowerCase()),
  );
  if (!matchingSrv) return null;

  const targetHost = matchingSrv.target.replace(/\.$/, "");
  const targetLower = targetHost.toLowerCase();
  const ip = parsed.aRecords.get(targetLower) ?? parsed.aaaaRecords.get(targetLower);

  // Security guard: reject any mDNS SRV/A target that is not a local/LAN host (.local, RFC1918, ULA, loopback).
  if (!isTofuEligibleHost(targetHost)) return null;
  if (ip && !isTofuEligibleHost(ip)) return null;

  const txtMatch =
    parsed.txtRecords.find((t) => t.name.toLowerCase() === matchingSrv.name.toLowerCase()) ??
    parsed.txtRecords[0];
  const txt = parseTxtMetadata(txtMatch?.entries ?? {});

  const instancePrefix = matchingSrv.name.toLowerCase().endsWith(serviceSuffix)
    ? matchingSrv.name.slice(0, matchingSrv.name.length - serviceSuffix.length)
    : matchingSrv.name;
  const displayName = sanitizePrintableLabel(instancePrefix, targetHost, 64);

  // Prefer the hostname if it is .local (preserves TLS SNI/CN matching) when resolvable, else LAN IP, else targetHost.
  // When an A/AAAA record is supplied alongside a .local name that OS stub resolvers might not resolve without avahi,
  // prefer the A record IP unless targetHost is localhost, OR keep targetHost when no IP record was bundled.
  const dialHost = ip && targetLower !== "localhost" ? ip : targetHost;
  const formattedHost = dialHost.includes(":") && !dialHost.startsWith("[") ? `[${dialHost}]` : dialHost;
  const scheme = txt.tls === true ? "https" : "http";
  const origin = `${scheme}://${formattedHost}:${matchingSrv.port}`;
  const manifestPath = txt.manifestPath ?? WELL_KNOWN_MANIFEST_PATH;

  return {
    source: "mdns",
    instanceName: matchingSrv.name,
    displayName,
    host: targetHost,
    ...(ip ? { ip } : {}),
    port: matchingSrv.port,
    origin,
    manifestUrl: `${origin}${manifestPath}`,
    txt,
  };
}

/**
 * Browse `_nexus-llm._tcp.local.` over an ephemeral UDP socket (no port 5353 bind -> no OS firewall prompt).
 * Strictly bounded by `timeoutMs` (default 300ms) and catches all socket/permission errors silently.
 */
export function browseMdnsNexusLlm(options: MdnsBrowseOptions = {}): Promise<DiscoveredMdnsService | null> {
  const timeoutMs = Math.max(20, Math.min(options.timeoutMs ?? DEFAULT_MDNS_TIMEOUT_MS, HARD_MAX_WATERFALL_TIMEOUT_MS));
  const mdnsHost = options.mdnsHost ?? MDNS_MULTICAST_IPV4;
  const mdnsPort = options.mdnsPort ?? MDNS_PORT;
  const serviceName = options.serviceName ?? NEXUS_MDNS_SERVICE;
  const signal = options.signal;

  if (signal?.aborted) return Promise.resolve(null);

  return new Promise<DiscoveredMdnsService | null>((resolve) => {
    let settled = false;
    let socket: dgram.Socket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: DiscoveredMdnsService | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (socket) {
        try {
          socket.removeAllListeners();
          socket.close();
        } catch {
          // already closed
        }
      }
      resolve(result);
    };

    const onAbort = () => finish(null);
    signal?.addEventListener("abort", onAbort, { once: true });

    // Neither the timer nor the socket is unref'd: at startup nothing else may be pending, and Node would then exit.
    timer = setTimeout(() => finish(null), timeoutMs);

    try {
      socket = options.createSocket ? options.createSocket() : dgram.createSocket({ type: "udp4", reuseAddr: true });
    } catch {
      finish(null);
      return;
    }

    socket.on("error", () => {
      // EACCES, EPERM, EADDRINUSE, ENETUNREACH, EAFNOSUPPORT, firewall blocks -> fall through silently.
      finish(null);
    });

    socket.on("message", (msg) => {
      try {
        const service = resolveMdnsServiceFromPacket(msg, serviceName);
        if (service) finish(service);
      } catch {
        // Ignore malformed datagrams on LAN.
      }
    });

    try {
      const packet = encodeMdnsBrowseQuery(serviceName);
      socket.send(packet, mdnsPort, mdnsHost, (err) => {
        if (err) finish(null);
      });
    } catch {
      finish(null);
    }
  });
}

// ---------------------------------------------------------------------------
// Localhost parallel probe (250ms AbortSignal.timeout)
// ---------------------------------------------------------------------------

function extractModelIdsFromPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const list = Array.isArray(root.data)
    ? root.data
    : Array.isArray(root.models)
      ? root.models
      : [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item === "string" && MODEL_ID_PATTERN.test(item.trim())) {
      out.push(item.trim());
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const candidate = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : "";
      if (MODEL_ID_PATTERN.test(candidate.trim())) out.push(candidate.trim());
    }
  }
  return out;
}

/** Reads a response as text, and stops reading once it is larger than a manifest may be. */
async function readCappedText(res: Response): Promise<string> {
  if (!res.body) return "";
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  // Leaving the loop early cancels the stream, and with it the download.
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength;
    if (bytes > MAX_MANIFEST_BYTES) throw new Error("Response exceeds the 256 KiB size limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function probeSingleLocalhostCandidate(
  spec: LocalhostCandidateSpec,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
  parentSignal?: AbortSignal,
): Promise<DiscoveredLocalhostEndpoint | null> {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(spec.origin.trim().replace(/\/+$/, ""));
  } catch {
    return null;
  }
  const host = parsedOrigin.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    return null;
  }
  const origin = parsedOrigin.origin;
  const manifestUrl = `${origin}${WELL_KNOWN_MANIFEST_PATH}`;
  const modelsUrl = `${origin}/v1/models`;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal;

  // Probe manifest and OpenAI-compatible /v1/models in parallel inside the 250ms budget.
  const [manifestRes, modelsRes] = await Promise.all([
    fetchImpl(manifestUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      signal,
      redirect: "error",
    }).catch(() => null),
    fetchImpl(modelsUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      signal,
      redirect: "error",
    }).catch(() => null),
  ]);

  if (manifestRes?.ok) {
    try {
      const manifest = parseNexusProviderManifest(JSON.parse(await readCappedText(manifestRes)), manifestUrl);
      return {
        source: "localhost",
        id: spec.id,
        displayName: manifest.displayName || spec.label,
        origin,
        endpoint: manifest.baseUrl,
        models: [
          manifest.profiles.default.model,
          ...(manifest.profiles.fast ? [manifest.profiles.fast.model] : []),
        ],
        model: manifest.profiles.default.model,
        hasManifest: true,
        manifestUrl,
        manifest,
      };
    } catch {
      // Fall through to /v1/models check if manifest JSON was invalid.
    }
  }

  // A server that answers but lists no model: named only when its own endpoint does not say more.
  let unlisted: DiscoveredLocalhostEndpoint | null = null;
  if (modelsRes?.ok) {
    try {
      const models = extractModelIdsFromPayload(JSON.parse(await readCappedText(modelsRes)));
      const found: DiscoveredLocalhostEndpoint = {
        source: "localhost",
        id: spec.id,
        displayName: spec.label,
        origin,
        endpoint: `${origin}/v1`,
        models,
        ...(models[0] ? { model: models[0] } : {}),
        hasManifest: false,
        manifestUrl,
      };
      if (models.length > 0) return found;
      unlisted = found;
    } catch {
      // Not a model list: ask the server's own endpoint next.
    }
  }

  // Fallback native endpoints for llama.cpp (/props) and Ollama (/api/tags) when /v1/models is disabled or empty
  const nativePath = spec.id === "ollama" ? "/api/tags" : spec.id === "llamacpp" ? "/props" : undefined;
  if (nativePath && !signal.aborted) {
    try {
      const nativeRes = await fetchImpl(`${origin}${nativePath}`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal,
        redirect: "error",
      });
      if (nativeRes.ok) {
        const body = JSON.parse(await readCappedText(nativeRes)) as Record<string, unknown>;
        const models = extractModelIdsFromPayload(body);
        const llamaAlias = typeof body.model_alias === "string" && MODEL_ID_PATTERN.test(body.model_alias.trim())
          ? body.model_alias.trim()
          : undefined;
        const resolvedModels = models.length ? models : llamaAlias ? [llamaAlias] : [];
        return {
          source: "localhost",
          id: spec.id,
          displayName: spec.label,
          origin,
          endpoint: `${origin}/v1`,
          models: resolvedModels,
          ...(resolvedModels[0] ? { model: resolvedModels[0] } : {}),
          hasManifest: false,
          manifestUrl,
        };
      }
    } catch {
      // No such server here.
    }
  }

  return unlisted;
}

export async function probeLocalhostEndpoints(options: {
  candidates?: readonly LocalhostCandidateSpec[];
  timeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
  signal?: AbortSignal;
} = {}): Promise<DiscoveredLocalhostEndpoint[]> {
  const specs = options.candidates ?? DEFAULT_WATERFALL_LOCALHOST_CANDIDATES;
  const timeoutMs = Math.max(20, Math.min(options.timeoutMs ?? DEFAULT_LOCALHOST_TIMEOUT_MS, HARD_MAX_WATERFALL_TIMEOUT_MS));
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const results = await Promise.all(
    specs.map((spec) => probeSingleLocalhostCandidate(spec, timeoutMs, fetchImpl, options.signal)),
  );
  return results.filter((entry): entry is DiscoveredLocalhostEndpoint => entry !== null);
}

// ---------------------------------------------------------------------------
// Explicit Override & Bounded Discovery Waterfall (<= 500ms)
// ---------------------------------------------------------------------------

export function checkExplicitProviderOverride(options: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  cliOptions?: Record<string, unknown>;
  ignoreSavedConfig?: boolean;
}): string | undefined {
  const env = options.env ?? process.env;
  const cli = options.cliOptions;

  if (cli) {
    for (const flag of ["provider", "endpoint", "baseUrl", "plannerProvider", "plannerEndpoint", "coderProvider", "coderEndpoint"]) {
      const v = cli[flag];
      if (typeof v === "string" && v.trim().length > 0) return `cli:${flag}`;
    }
  }

  for (const envKey of ["NEXUS_BASE_URL", "OPENAI_BASE_URL", "LOCAL_LLM_ENDPOINT", "NEXUS_PROVIDER"]) {
    const v = env[envKey];
    if (typeof v === "string" && v.trim().length > 0) return `env:${envKey}`;
  }

  if (options.ignoreSavedConfig) return undefined;

  const home = options.homeDir ?? env.HOME;
  if (!home) return undefined;
  const configDir = path.join(path.resolve(home), ".config", "nexus");

  // 1. config.json active provider block
  try {
    const configJsonPath = path.join(configDir, "config.json");
    if (fs.existsSync(configJsonPath) && fs.lstatSync(configJsonPath).isFile()) {
      const parsed = JSON.parse(fs.readFileSync(configJsonPath, "utf8")) as Record<string, unknown>;
      const prov = parsed?.provider as Record<string, unknown> | undefined;
      if (prov && ((typeof prov.active === "string" && prov.active.trim()) || (typeof prov.endpoint === "string" && prov.endpoint.trim()))) {
        return "file:config.json";
      }
    }
  } catch {
    // Discovery never overwrites a file it cannot read.
    return "file:config.json";
  }

  // 2. providers.json non-empty provider map
  try {
    const providersJsonPath = path.join(configDir, "providers.json");
    if (fs.existsSync(providersJsonPath) && fs.lstatSync(providersJsonPath).isFile()) {
      const parsed = JSON.parse(fs.readFileSync(providersJsonPath, "utf8")) as Record<string, unknown>;
      const providers = parsed?.providers;
      if (providers && typeof providers === "object" && !Array.isArray(providers) && Object.keys(providers).length > 0) {
        return "file:providers.json";
      }
    }
  } catch {
    return "file:providers.json";
  }

  // 3. config.env explicit endpoint/provider
  try {
    const configEnvPath = path.join(configDir, "config.env");
    if (fs.existsSync(configEnvPath) && fs.lstatSync(configEnvPath).isFile()) {
      const raw = fs.readFileSync(configEnvPath, "utf8");
      if (/^\s*(?:export\s+)?(?:NEXUS_PROVIDER|LOCAL_LLM_ENDPOINT|NEXUS_BASE_URL|OPENAI_BASE_URL)\s*=\s*\S+/m.test(raw)) {
        return "file:config.env";
      }
    }
  } catch {
    return "file:config.env";
  }

  return undefined;
}

/**
 * Execute the bounded cascading discovery waterfall (`<= 500ms` total wall-clock time):
 * 1. Explicit Override (`NEXUS_BASE_URL`, `OPENAI_BASE_URL`, `providers.json`, `config.json`, `config.env`)
 * 2. mDNS / DNS-SD browse (`_nexus-llm._tcp.local.`, 300ms)
 * 3. Parallel localhost probe (`llama.cpp` :8080 and `Ollama` :11434, 250ms)
 * 4. Cloud fallback
 */
export async function discoverProviderWaterfall(
  options: DiscoveryWaterfallOptions = {},
): Promise<DiscoveryWaterfallResult> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);

  const overrideSource = checkExplicitProviderOverride({
    homeDir: options.homeDir,
    env: options.env,
    cliOptions: options.cliOptions,
    ignoreSavedConfig: options.ignoreSavedConfig,
  });
  if (overrideSource) {
    return { kind: "explicit_override", source: overrideSource, elapsedMs: elapsed() };
  }

  const totalBudgetMs = Math.max(
    50,
    Math.min(options.totalTimeoutMs ?? DEFAULT_WATERFALL_TOTAL_TIMEOUT_MS, HARD_MAX_WATERFALL_TIMEOUT_MS),
  );
  const mdnsBudgetMs = Math.min(options.mdnsTimeoutMs ?? DEFAULT_MDNS_TIMEOUT_MS, totalBudgetMs);
  const localhostBudgetMs = Math.min(options.localhostTimeoutMs ?? DEFAULT_LOCALHOST_TIMEOUT_MS, totalBudgetMs);

  const waterfallAbort = new AbortController();
  const localhostAbort = new AbortController();
  const overallTimer = setTimeout(() => {
    waterfallAbort.abort();
    localhostAbort.abort();
  }, totalBudgetMs);

  try {
    // Launch mDNS (300ms) and parallel localhost probes (250ms) concurrently so worst-case
    // wall-clock latency when nothing exists is max(300ms, 250ms) = ~300ms (strictly <= 500ms),
    // while strictly preserving mDNS -> localhost -> cloud waterfall precedence.
    const mdnsPromise = options.disableMdns
      ? Promise.resolve(null)
      : browseMdnsNexusLlm({
          ...(options.mdns ?? {}),
          timeoutMs: mdnsBudgetMs,
          signal: waterfallAbort.signal,
        });

    const localhostPromise = probeLocalhostEndpoints({
      candidates: options.localhostCandidates,
      timeoutMs: localhostBudgetMs,
      fetchImpl: options.fetchImpl,
      signal: localhostAbort.signal,
    });

    const mdnsService = await mdnsPromise;
    if (mdnsService) {
      localhostAbort.abort();
      // Suppress unhandled rejections from aborted localhost probes
      void localhostPromise.catch(() => {});
      return { kind: "mdns", service: mdnsService, elapsedMs: elapsed() };
    }

    const localFound = await localhostPromise;
    if (localFound.length > 0) {
      return {
        kind: "localhost",
        local: localFound[0],
        allLocal: localFound,
        elapsedMs: elapsed(),
      };
    }

    return { kind: "cloud_fallback", elapsedMs: elapsed() };
  } finally {
    clearTimeout(overallTimer);
    waterfallAbort.abort();
    localhostAbort.abort();
  }
}

// ---------------------------------------------------------------------------
// Manifest Fetch & TOFU TLS Certificate Pinning Handshake
// ---------------------------------------------------------------------------

async function readManifestFromResponse(res: Response, manifestUrl: string): Promise<FetchManifestOutcome> {
  if (res.status === 404) {
    return { status: "not_found", httpStatus: 404 };
  }
  if (!res.ok) {
    return { status: "error", message: `Manifest endpoint returned HTTP ${res.status}.` };
  }
  const text = await readCappedText(res);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    return { status: "error", message: "Manifest response is not valid JSON." };
  }
  const manifest = parseNexusProviderManifest(parsedJson, manifestUrl);
  return { status: "ok", manifest };
}

function unwrapErrorCause(err: unknown): unknown {
  return err && typeof err === "object" && "cause" in err ? (err as { cause?: unknown }).cause ?? err : err;
}

function errorMessageOf(err: unknown): string {
  const cause = unwrapErrorCause(err);
  if (cause instanceof Error) return cause.message;
  if (err instanceof Error) return err.message;
  return String(cause ?? err);
}

/**
 * Fetch `GET /.well-known/nexus-provider.json` with full TOFU SHA-256 leaf fingerprint pinning:
 * - If `<host>:<port>` is already pinned in `~/.config/nexus/known_hosts.json`, uses `pinnedHttpsFetch`
 *   (accepting matching leaf fingerprint and rejecting any changed certificate with `TlsPinMismatchError`).
 * - If unpinned and TLS verification fails on a TOFU-eligible local/LAN host, probes the leaf SHA-256
 *   fingerprint via one-shot `tls.connect`, prompts the operator, persists the pin atomically (`0600`),
 *   and completes the manifest fetch strictly through `pinnedHttpsFetch`.
 */
export async function fetchProviderManifestWithTofu(
  endpointOrManifestUrl: string | URL,
  options: FetchManifestWithTofuOptions = {},
): Promise<FetchManifestOutcome> {
  try {
    return await fetchManifestWithTofu(endpointOrManifestUrl, options);
  } catch (err: unknown) {
    // The pin store could not be read or written.
    return { status: "error", message: errorMessageOf(err) };
  }
}

async function fetchManifestWithTofu(
  endpointOrManifestUrl: string | URL,
  options: FetchManifestWithTofuOptions,
): Promise<FetchManifestOutcome> {
  let targetUrl: URL;
  try {
    const raw = endpointOrManifestUrl instanceof URL ? endpointOrManifestUrl : new URL(endpointOrManifestUrl);
    targetUrl = raw.pathname === "/" || raw.pathname === "" || raw.pathname === "/v1"
      ? new URL(WELL_KNOWN_MANIFEST_PATH, raw.origin)
      : raw;
  } catch {
    return { status: "error", message: "Invalid endpoint URL for provider manifest fetch." };
  }

  const manifestUrl = targetUrl.toString();
  const timeoutMs = Math.max(100, options.timeoutMs ?? 3000);
  const makeSignal = () =>
    options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);

  const existingPin = targetUrl.protocol === "https:"
    ? lookupKnownHostPin(targetUrl, options.homeDir)
    : undefined;

  // 1. If already pinned in known_hosts.json, enforce the exact pin immediately.
  if (existingPin) {
    try {
      const res = await pinnedHttpsFetch(
        targetUrl,
        {
          method: "GET",
          headers: { accept: "application/json", "X-Nexus-Purpose": "provider-manifest" },
          signal: makeSignal(),
          redirect: "error",
        },
        existingPin.fingerprint256,
      );
      const outcome = await readManifestFromResponse(res, manifestUrl);
      if (outcome.status === "ok") {
        return { ...outcome, pinnedFingerprint256: existingPin.fingerprint256, newlyPinned: false };
      }
      return outcome;
    } catch (err: unknown) {
      const cause = unwrapErrorCause(err);
      if (cause instanceof TlsPinMismatchError) {
        return { status: "pin_mismatch", error: cause };
      }
      return { status: "error", message: errorMessageOf(err) };
    }
  }

  // 2. Unpinned endpoint: try standard verified fetch first (system CA + NODE_EXTRA_CA_CERTS).
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  try {
    const res = await fetchFn(manifestUrl, {
      method: "GET",
      headers: { accept: "application/json", "X-Nexus-Purpose": "provider-manifest" },
      signal: makeSignal(),
      redirect: "error",
    });
    return await readManifestFromResponse(res, manifestUrl);
  } catch (err: unknown) {
    if (!isTofuRecoverableTlsError(err, targetUrl)) {
      return { status: "error", message: errorMessageOf(err) };
    }
  }

  // 3. TOFU handshake on eligible LAN/local HTTPS endpoint: one-shot leaf fingerprint probe.
  let probed;
  try {
    probed = await probeTlsLeafCertificate(targetUrl, Math.min(timeoutMs, 1500));
  } catch (probeErr: unknown) {
    return {
      status: "error",
      message: `Could not read TLS certificate from ${targetUrl.origin}: ${errorMessageOf(probeErr)}`,
    };
  }

  options.signal?.throwIfAborted();

  // Re-check known_hosts.json in case another concurrent process pinned it.
  const latestPin = lookupKnownHostPin(targetUrl, options.homeDir);
  if (latestPin && latestPin.fingerprint256 !== probed.fingerprint256) {
    return {
      status: "pin_mismatch",
      error: new TlsPinMismatchError(probed.hostPort, latestPin.fingerprint256, probed.fingerprint256),
    };
  }

  if (!latestPin) {
    const displayName = options.displayName || probed.subjectCN || targetUrl.hostname;
    const prompt = formatTofuPrompt(displayName, probed.hostPort, probed.fingerprint256);
    if (!options.onPromptTrust) {
      return {
        status: "untrusted_tls",
        hostPort: probed.hostPort,
        fingerprint256: probed.fingerprint256,
        prompt,
      };
    }
    const approved = await options.onPromptTrust({
      displayName,
      hostPort: probed.hostPort,
      fingerprint256: probed.fingerprint256,
      prompt,
    });
    if (!approved) {
      return {
        status: "untrusted_tls",
        hostPort: probed.hostPort,
        fingerprint256: probed.fingerprint256,
        prompt,
      };
    }
    options.signal?.throwIfAborted();
    try {
      saveKnownHostPin(targetUrl, probed.fingerprint256, displayName, options.homeDir);
    } catch (err) {
      if (err instanceof TlsPinMismatchError) return { status: "pin_mismatch", error: err };
      return { status: "error", message: `The certificate could not be saved as trusted: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // 4. Fetch manifest strictly over the pinned TLS verifier.
  try {
    const res = await pinnedHttpsFetch(
      targetUrl,
      {
        method: "GET",
        headers: { accept: "application/json", "X-Nexus-Purpose": "provider-manifest" },
        signal: makeSignal(),
        redirect: "error",
      },
      probed.fingerprint256,
    );
    const outcome = await readManifestFromResponse(res, manifestUrl);
    if (outcome.status === "ok") {
      options.signal?.throwIfAborted();
      // The manifest may give a better name than the certificate did.
      if (!options.displayName) saveKnownHostPin(targetUrl, probed.fingerprint256, outcome.manifest.displayName, options.homeDir);
      return { ...outcome, pinnedFingerprint256: probed.fingerprint256, newlyPinned: !latestPin };
    }
    return outcome;
  } catch (err: unknown) {
    const cause = unwrapErrorCause(err);
    if (cause instanceof TlsPinMismatchError) {
      return { status: "pin_mismatch", error: cause };
    }
    return { status: "error", message: errorMessageOf(err) };
  }
}

export { TlsPinMismatchError, hostPortKey };
