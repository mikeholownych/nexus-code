import { domainToASCII } from "node:url";
import net, { type Socket } from "node:net";
import fs from "node:fs";
import tls from "node:tls";

const MAX_CONNECT_HEADER = 16 * 1024;
const MAX_CLIENT_HELLO = 64 * 1024;
const MAX_HTTP_PENDING = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;

export interface ConnectTarget { host: string; port: 443 }
export interface ProxyAddress { host: string; port: number }
export interface SandboxEgressProxyOptions {
  /** Required Nexus-owned policy callback. It must return false on errors or ambiguity. */
  allowHost: (normalizedHost: string) => boolean | Promise<boolean>;
  /** Required resolver abstraction; DNS is performed by the proxy, never by the client. */
  resolve: (host: string) => Promise<readonly string[]>;
  /** Optional dial hook. Production defaults to a direct connection to the pinned numeric IP. */
  connect?: (address: string, port: number, family: 4 | 6) => Promise<Socket>;
  host?: string;
  port?: number;
  timeoutMs?: number;
  /** Fallback proxy used for either protocol when protocol-specific settings are absent. */
  upstreamProxy?: string;
  upstreamHttpProxy?: string;
  upstreamHttpsProxy?: string;
}

export interface SandboxEgressProxy {
  listen(): Promise<ProxyAddress>;
  listenUnix(socketPath: string): Promise<void>;
  address(): ProxyAddress | undefined;
  close(): Promise<void>;
}

function normalizeDomain(host: string): string {
  if (!host || /[\s\x00-\x20\x7f%/@\\]/.test(host) || net.isIP(host) !== 0) throw new Error("invalid DNS hostname");
  const ascii = domainToASCII(host.replace(/\.$/, "")).toLowerCase();
  if (!ascii || ascii.length > 253 || ascii.split(".").some((label) => !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) throw new Error("invalid DNS hostname");
  return ascii;
}

export function parseConnectRequest(input: Buffer): ConnectTarget {
  if (input.length > MAX_CONNECT_HEADER) throw new Error("CONNECT headers too large");
  const text = input.toString("latin1");
  if (!text.endsWith("\r\n\r\n") || /[^\x09\x0a\x0d\x20-\x7e]/.test(text)) throw new Error("malformed CONNECT headers");
  const lines = text.slice(0, -4).split("\r\n");
  const match = /^CONNECT ([^ ]+) HTTP\/1\.[01]$/.exec(lines.shift() ?? "");
  if (!match) throw new Error("invalid CONNECT request line");
  const authority = /^([A-Za-z0-9.-]+):([0-9]{1,5})$/.exec(match[1]!);
  if (!authority) throw new Error("invalid CONNECT authority");
  const host = normalizeDomain(authority[1]!);
  const port = Number(authority[2]);
  if (port !== 443) throw new Error("only HTTPS CONNECT port 443 is allowed");
  const headers = new Map<string, string[]>();
  for (const line of lines) {
    if (!line || /^[ \t]/.test(line)) throw new Error("ambiguous CONNECT header");
    const colon = line.indexOf(":");
    if (colon < 1 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(line.slice(0, colon))) throw new Error("malformed CONNECT header");
    const key = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers.set(key, [...(headers.get(key) ?? []), value]);
  }
  if ([...headers.values()].some((values) => values.length !== 1)) throw new Error("duplicate CONNECT header");
  if (headers.has("content-length") || headers.has("transfer-encoding") || headers.has("expect")) throw new Error("CONNECT request body is forbidden");
  const hostHeader = headers.get("host")?.[0];
  if (!hostHeader || hostHeader !== `${authority[1]}:${port}`) throw new Error("CONNECT Host must exactly match authority");
  return { host, port: 443 };
}

function parseAbsoluteHttpRequest(input: Buffer): { host: string; port: 80; header: Buffer; body: Buffer } {
  if (input.length > MAX_CONNECT_HEADER + MAX_HTTP_PENDING) throw new Error("HTTP proxy request too large");
  const marker = input.indexOf("\r\n\r\n");
  if (marker < 0 || marker > MAX_CONNECT_HEADER) throw new Error("incomplete or oversized HTTP proxy headers");
  const text = input.subarray(0, marker).toString("latin1");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error("invalid HTTP proxy header bytes");
  const lines = text.split("\r\n");
  const request = /^([A-Z]+) (http:\/\/[^ ]+) HTTP\/1\.[01]$/.exec(lines.shift() ?? "");
  if (!request) throw new Error("only absolute-form HTTP requests are accepted");
  let url: URL;
  try { url = new URL(request[2]!); } catch { throw new Error("invalid HTTP proxy URL"); }
  if (url.protocol !== "http:" || url.username || url.password || url.hash || (url.port && url.port !== "80")) throw new Error("unsupported HTTP proxy target");
  const host = normalizeDomain(url.hostname);
  const headers = new Map<string, string[]>();
  for (const line of lines) {
    if (!line || /^[ \t]/.test(line)) throw new Error("ambiguous HTTP proxy header");
    const colon = line.indexOf(":");
    if (colon < 1 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(line.slice(0, colon))) throw new Error("malformed HTTP proxy header");
    const name = line.slice(0, colon).toLowerCase();
    headers.set(name, [...(headers.get(name) ?? []), line.slice(colon + 1).trim()]);
  }
  if ([...headers.values()].some((values) => values.length !== 1) || headers.has("transfer-encoding") || headers.has("expect")) throw new Error("ambiguous HTTP proxy headers");
  const hostHeader = headers.get("host")?.[0];
  if (!hostHeader || hostHeader.toLowerCase() !== host.toLowerCase()) throw new Error("HTTP Host must match target");
  const connectionTokens = (headers.get("connection")?.[0] ?? "").split(",").map((token) => token.trim().toLowerCase()).filter(Boolean);
  if (connectionTokens.some((token) => !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(token))) throw new Error("invalid Connection header token");
  const hopByHop = new Set(["connection", "proxy-connection", "proxy-authorization", "keep-alive", "upgrade", "te", "trailer", ...connectionTokens]);
  const output = [`${request[1]} ${url.pathname || "/"}${url.search} HTTP/1.1`];
  for (const [name, values] of headers) {
    if (hopByHop.has(name) || name === "host") continue;
    output.push(`${name}: ${values[0]}`);
  }
  output.push(`Host: ${host}`, "Connection: close", "", "");
  return { host, port: 80, header: Buffer.from(output.join("\r\n"), "latin1"), body: input.subarray(marker + 4) };
}

function readU16(b: Buffer, o: number, end: number): number {
  if (o + 2 > end) throw new Error("truncated TLS vector");
  return b.readUInt16BE(o);
}

/** Parses exactly one complete TLS record containing one complete ClientHello. */
export function parseClientHelloSni(record: Buffer): string {
  if (record.length < 9 || record.length > MAX_CLIENT_HELLO || record[0] !== 0x16 || record[1] !== 3) throw new Error("invalid TLS handshake record");
  const recordLength = readU16(record, 3, record.length);
  if (recordLength !== record.length - 5 || recordLength < 4 || record[5] !== 1) throw new Error("invalid TLS ClientHello framing");
  const helloLength = (record[6]! << 16) | (record[7]! << 8) | record[8]!;
  if (helloLength !== recordLength - 4) throw new Error("incomplete or ambiguous TLS ClientHello");
  let o = 9;
  const end = record.length;
  if (o + 34 > end) throw new Error("truncated TLS ClientHello");
  o += 34;
  const sessionLen = record[o++]!;
  if (o + sessionLen > end) throw new Error("truncated TLS session id");
  o += sessionLen;
  const cipherLen = readU16(record, o, end); o += 2;
  if (cipherLen < 2 || cipherLen % 2 !== 0 || o + cipherLen + 1 > end) throw new Error("invalid TLS cipher vector");
  o += cipherLen;
  const compressionLen = record[o++]!;
  if (compressionLen < 1 || o + compressionLen > end) throw new Error("invalid TLS compression vector");
  o += compressionLen;
  if (o === end) throw new Error("missing TLS extensions and SNI");
  const extensionsLength = readU16(record, o, end); o += 2;
  if (o + extensionsLength !== end) throw new Error("invalid TLS extension length");
  const extensionsEnd = end;
  let sni: string | undefined;
  const seen = new Set<number>();
  while (o < extensionsEnd) {
    const type = readU16(record, o, extensionsEnd); o += 2;
    const length = readU16(record, o, extensionsEnd); o += 2;
    if (o + length > extensionsEnd || seen.has(type)) throw new Error("malformed or duplicate TLS extension");
    seen.add(type);
    const extEnd = o + length;
    if (type === 0xfe0d) throw new Error("Encrypted ClientHello is unsupported");
    if (type === 0) {
      const listLength = readU16(record, o, extEnd); o += 2;
      if (o + listLength !== extEnd) throw new Error("invalid TLS SNI list length");
      let names = 0;
      while (o < extEnd) {
        if (o + 3 > extEnd) throw new Error("truncated TLS SNI entry");
        const nameType = record[o++]!;
        const nameLength = readU16(record, o, extEnd); o += 2;
        if (o + nameLength > extEnd || nameLength === 0) throw new Error("invalid TLS SNI hostname length");
        const nameBytes = record.subarray(o, o + nameLength);
        if (nameBytes.some((byte) => byte > 0x7f)) throw new Error("TLS SNI must be ASCII");
        const value = nameBytes.toString("ascii");
        o += nameLength;
        if (nameType !== 0 || ++names !== 1) throw new Error("ambiguous TLS SNI entries");
        sni = normalizeDomain(value);
      }
      if (names !== 1) throw new Error("missing TLS DNS SNI");
    }
    o = extEnd;
  }
  if (!sni) throw new Error("missing TLS SNI");
  return sni;
}

function parseIPv4(address: string): bigint | undefined {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return;
  return parts.reduce((n, part) => (n << 8n) | BigInt(Number(part)), 0n);
}

function parseIPv6(address: string): bigint | undefined {
  if (address.includes("%")) return;
  let input = address.toLowerCase().split("%", 1)[0]!;
  if (input.includes(".")) {
    const split = input.lastIndexOf(":");
    const v4 = parseIPv4(input.slice(split + 1));
    if (v4 === undefined) return;
    input = `${input.slice(0, split)}:${Number((v4 >> 16n) & 0xffffn).toString(16)}:${Number(v4 & 0xffffn).toString(16)}`;
  }
  if ((input.match(/::/g) ?? []).length > 1) return;
  const sides = input.split("::");
  const left = sides[0] ? sides[0]!.split(":") : [];
  const right = sides.length > 1 && sides[1] ? sides[1]!.split(":") : [];
  if (sides.length === 1 && left.length !== 8) return;
  const zeros = sides.length === 2 ? 8 - left.length - right.length : 0;
  if (zeros < (sides.length === 2 ? 1 : 0)) return;
  const words = [...left, ...Array(zeros).fill("0"), ...right];
  if (words.length !== 8 || words.some((word) => !/^[0-9a-f]{1,4}$/.test(word))) return;
  return words.reduce((n, word) => (n << 16n) | BigInt(`0x${word}`), 0n);
}

// Snapshot of IANA's allocated IPv6 Global Unicast prefixes (updated 2025-10-10).
// IANA reserves every part of 2000::/3 not listed in that registry; fail closed on it.
const IPV6_ALLOCATED_GUA_PREFIXES: ReadonlyArray<readonly [bigint, number]> = [
  [0x20010000000000000000000000000000n, 23], // 2001::/23, IANA protocol assignments (later excluded below)
  [0x20010200000000000000000000000000n, 23], // 2001:200::/23
  [0x20010400000000000000000000000000n, 23], // 2001:400::/23
  [0x20010600000000000000000000000000n, 23], // 2001:600::/23
  [0x20010800000000000000000000000000n, 22], // 2001:800::/22
  [0x20010c00000000000000000000000000n, 23], // 2001:c00::/23
  [0x20010e00000000000000000000000000n, 23], // 2001:e00::/23
  [0x20011200000000000000000000000000n, 23], // 2001:1200::/23
  [0x20011400000000000000000000000000n, 22], // 2001:1400::/22
  [0x20011800000000000000000000000000n, 23], // 2001:1800::/23
  [0x20011a00000000000000000000000000n, 23], // 2001:1a00::/23
  [0x20011c00000000000000000000000000n, 22], // 2001:1c00::/22
  [0x20012000000000000000000000000000n, 19], // 2001:2000::/19
  [0x20014000000000000000000000000000n, 23], // 2001:4000::/23
  [0x20014200000000000000000000000000n, 23], // 2001:4200::/23
  [0x20014400000000000000000000000000n, 23], // 2001:4400::/23
  [0x20014600000000000000000000000000n, 23], // 2001:4600::/23
  [0x20014800000000000000000000000000n, 23], // 2001:4800::/23
  [0x20014a00000000000000000000000000n, 23], // 2001:4a00::/23
  [0x20014c00000000000000000000000000n, 23], // 2001:4c00::/23
  [0x20015000000000000000000000000000n, 20], // 2001:5000::/20
  [0x20018000000000000000000000000000n, 19], // 2001:8000::/19
  [0x2001a000000000000000000000000000n, 20], // 2001:a000::/20
  [0x2001b000000000000000000000000000n, 20], // 2001:b000::/20
  [0x20020000000000000000000000000000n, 16], // 2002::/16, 6to4 (excluded below)
  [0x20030000000000000000000000000000n, 18], // 2003::/18
  [0x24000000000000000000000000000000n, 12], // 2400::/12
  [0x24100000000000000000000000000000n, 12], // 2410::/12
  [0x26000000000000000000000000000000n, 12], // 2600::/12
  [0x26100000000000000000000000000000n, 23], // 2610::/23
  [0x26200000000000000000000000000000n, 23], // 2620::/23
  [0x26300000000000000000000000000000n, 12], // 2630::/12
  [0x28000000000000000000000000000000n, 12], // 2800::/12
  [0x2a000000000000000000000000000000n, 12], // 2a00::/12
  [0x2a100000000000000000000000000000n, 12], // 2a10::/12
  [0x2c000000000000000000000000000000n, 12], // 2c00::/12
];

function isSafePublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) {
    const n = parseIPv4(address);
    if (n === undefined) return false;
    // 0xc0586300/24 is 192.88.99.0/24, deprecated 6to4 relay anycast.
    const blocked: Array<[bigint, number]> = [[0x00000000n,8],[0x0a000000n,8],[0x64400000n,10],[0x7f000000n,8],[0xa9fe0000n,16],[0xac100000n,12],[0xc0000000n,24],[0xc0000200n,24],[0xc0586300n,24],[0xc0a80000n,16],[0xc6120000n,15],[0xc6336400n,24],[0xcb007100n,24],[0xe0000000n,4],[0xf0000000n,4]];
    return !blocked.some(([base, bits]) => (n >> BigInt(32 - bits)) === (base >> BigInt(32 - bits)));
  }
  if (family === 6) {
    const n = parseIPv6(address);
    if (n === undefined) return false;
    // Only currently allocated IANA global-unicast prefixes are eligible for outbound dialing.
    if ((n >> 125n) !== 1n || !IPV6_ALLOCATED_GUA_PREFIXES.some(([base, bits]) => (n >> BigInt(128 - bits)) === (base >> BigInt(128 - bits)))) return false;
    const blocked: Array<[bigint, number]> = [[0n,96],[1n,128],[0x01000000000000000000000000000000n,64],[0x01000000000000010000000000000000n,64],[0x0064ff9b000000000000000000000000n,96],[0x0064ff9b000100000000000000000000n,48],[0x20010000000000000000000000000000n,23],[0x20010db8000000000000000000000000n,32],[0x20020000000000000000000000000000n,16],[0x3fff0000000000000000000000000000n,20],[0x5f000000000000000000000000000000n,16],[0xfc000000000000000000000000000000n,7],[0xfe800000000000000000000000000000n,10],[0xfec00000000000000000000000000000n,10],[0xff000000000000000000000000000000n,8]];
    return !blocked.some(([base, bits]) => (n >> BigInt(128 - bits)) === (base >> BigInt(128 - bits)));
  }
  return false;
}

function defaultConnect(address: string, port: number, family: 4 | 6): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port, family });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

async function connectWithTimeout(connect: SandboxEgressProxyOptions["connect"], address: string, port: number, family: 4 | 6, timeoutMs: number): Promise<Socket> {
  const connecting = (connect ?? defaultConnect)(address, port, family);
  let timeout: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error("proxy upstream connect timed out")), timeoutMs);
    timeout.unref();
  });
  try {
    const socket = await Promise.race([connecting, deadline]);
    return socket;
  } catch (error) {
    void connecting.then((socket) => socket.destroy(), () => undefined);
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function connectPinnedThroughProxy(options: SandboxEgressProxyOptions, address: string, port: number, family: 4 | 6, timeoutMs: number): Promise<Socket> {
  const upstreamProxy = (port === 80 ? options.upstreamHttpProxy : options.upstreamHttpsProxy) ?? options.upstreamProxy;
  if (!upstreamProxy) return connectWithTimeout(options.connect, address, port, family, timeoutMs);
  let proxy: URL;
  try { proxy = new URL(upstreamProxy); } catch { throw new Error("invalid upstream proxy URL"); }
  if (!["http:", "https:"].includes(proxy.protocol) || !proxy.hostname) throw new Error("unsupported upstream proxy URL");
  const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new Error("invalid upstream proxy port");
  let socket = await connectWithTimeout(options.connect, proxy.hostname, proxyPort, net.isIP(proxy.hostname) === 6 ? 6 : 4, timeoutMs);
  try {
    if (proxy.protocol === "https:") {
      const secure = tls.connect({ socket, servername: net.isIP(proxy.hostname) ? undefined : proxy.hostname });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("upstream proxy TLS handshake timed out")), timeoutMs);
        timer.unref();
        secure.once("secureConnect", () => { clearTimeout(timer); resolve(); });
        secure.once("error", (error) => { clearTimeout(timer); reject(error); });
      });
      socket = secure;
    }
    await new Promise<void>((resolve, reject) => {
      let response = Buffer.alloc(0);
      const timer = setTimeout(() => reject(new Error("upstream proxy timed out")), timeoutMs);
      timer.unref();
      const fail = (error: Error) => { clearTimeout(timer); socket.removeListener("data", onData); reject(error); };
      const onData = (chunk: Buffer) => {
        response = Buffer.concat([response, chunk]);
        if (response.length > MAX_CONNECT_HEADER) return fail(new Error("upstream proxy response too large"));
        const end = response.indexOf("\r\n\r\n");
        if (end < 0) return;
        clearTimeout(timer);
        socket.removeListener("data", onData);
        if (!/^HTTP\/1\.[01] 200(?: |\r)/.test(response.subarray(0, end).toString("latin1")) || end + 4 !== response.length) return reject(new Error("upstream proxy refused CONNECT"));
        resolve();
      };
      socket.once("error", fail);
      socket.on("data", onData);
      const headers = [`CONNECT ${address}:${port} HTTP/1.1`, `Host: ${address}:${port}`, "Proxy-Connection: keep-alive"];
      if (proxy.username || proxy.password) headers.push(`Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`);
      socket.write(`${headers.join("\r\n")}\r\n\r\n`);
    });
    return socket;
  } catch (error) { socket.destroy(); throw error; }
}

export function startSandboxEgressProxy(options: SandboxEgressProxyOptions): SandboxEgressProxy {
  if (typeof options.allowHost !== "function" || typeof options.resolve !== "function") throw new Error("host policy and resolver are required");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const clients = new Set<Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    let stage: "headers" | "resolving" | "http-resolving" | "hello" | "connecting" | "tunnel" = "headers";
    let buffer = Buffer.alloc(0);
    let upstream: Socket | undefined;
    let httpTunnel = false;
    const timer = setTimeout(() => client.destroy(), timeoutMs);
    timer.unref();
    const fail = (code = 400) => {
      if (!client.destroyed) {
        if (stage === "hello" || stage === "connecting" || stage === "tunnel") client.destroy();
        else client.end(`HTTP/1.1 ${code} ${code === 403 ? "Forbidden" : code === 502 ? "Bad Gateway" : "Bad Request"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      }
      upstream?.destroy();
    };
    client.on("close", () => { clearTimeout(timer); upstream?.destroy(); });
    client.on("error", () => upstream?.destroy());
    client.on("data", async (rawChunk) => {
      const chunk = typeof rawChunk === "string" ? Buffer.from(rawChunk) : rawChunk;
      if (stage === "tunnel") {
        if (httpTunnel) upstream?.write(chunk);
        return;
      }
      if (stage === "connecting") {
        if (buffer.length + chunk.length > MAX_CLIENT_HELLO) return fail();
        buffer = Buffer.concat([buffer, chunk]);
        return;
      }
      if (stage === "http-resolving") {
        if (buffer.length + chunk.length > MAX_HTTP_PENDING) return fail();
        buffer = Buffer.concat([buffer, chunk]);
        return;
      }
      if (stage === "resolving") return fail();
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "headers") {
        const marker = buffer.indexOf("\r\n\r\n");
        if (marker < 0) { if (buffer.length > MAX_CONNECT_HEADER) return fail(); return; }
        if (marker > MAX_CONNECT_HEADER) return fail();
        const request = buffer.subarray(0, marker + 4);
        const tail = buffer.subarray(marker + 4);
        const firstLine = request.subarray(0, request.indexOf("\r\n")).toString("latin1");
        let target: ConnectTarget;
        if (firstLine.startsWith("CONNECT ")) {
          if (tail.length) return fail();
          try { target = parseConnectRequest(request); } catch { return fail(); }
        } else {
          let http: ReturnType<typeof parseAbsoluteHttpRequest>;
          try { http = parseAbsoluteHttpRequest(request); } catch { return fail(); }
          stage = "http-resolving";
          buffer = tail;
          void (async () => {
            try {
              if (!await options.allowHost(http.host)) return fail(403);
              const addresses = await options.resolve(http.host);
              if (client.destroyed) return;
              if (!addresses.length || addresses.some((address) => !isSafePublicAddress(address))) return fail(502);
              const pinned = addresses[0]!;
              if (net.isIP(pinned) !== 4 && net.isIP(pinned) !== 6) return fail(502);
              upstream = await connectPinnedThroughProxy(options, pinned, http.port, net.isIP(pinned) as 4 | 6, timeoutMs);
              if (client.destroyed) { upstream.destroy(); return; }
              stage = "tunnel";
              httpTunnel = true;
              clearTimeout(timer);
              upstream.on("error", () => client.destroy());
              upstream.on("data", (response) => { if (!client.destroyed) client.write(response); });
              upstream.once("end", () => { if (!client.destroyed) client.end(); });
              upstream.write(http.header);
              if (buffer.length) upstream.write(buffer);
              if (client.readableEnded) upstream.end();
              else client.once("end", () => upstream?.end());
            } catch { fail(502); }
          })();
          return;
        }
        stage = "resolving";
        try {
          if (!await options.allowHost(target.host)) return fail(403);
          const addresses = await options.resolve(target.host);
          if (client.destroyed) return;
          if (!addresses.length || addresses.some((address) => !isSafePublicAddress(address))) return fail(502);
          const pinned = addresses[0]!;
          const family = net.isIP(pinned);
          if (family !== 4 && family !== 6) return fail(502);
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          stage = "hello";
          buffer = Buffer.alloc(0);
          (client as Socket & { __nexusPinned?: { address: string; family: 4 | 6; target: ConnectTarget } }).__nexusPinned = { address: pinned, family, target };
        } catch { fail(502); }
        return;
      }
      if (stage === "hello") {
        if (buffer.length > MAX_CLIENT_HELLO) return fail();
        // Fail immediately on an invalid TLS record prefix, but retain a valid partial
        // record while TCP delivers the remainder of the ClientHello.
        if (buffer.length >= 1 && buffer[0] !== 0x16) return fail();
        if (buffer.length >= 2 && buffer[1] !== 3) return fail();
        if (buffer.length < 5) return;
        const recordLength = readU16(buffer, 3, buffer.length);
        const recordEnd = 5 + recordLength;
        if (recordLength < 4 || recordEnd > MAX_CLIENT_HELLO) return fail();
        if (buffer.length < recordEnd) return;

        let sni: string;
        try { sni = parseClientHelloSni(buffer.subarray(0, recordEnd)); }
        catch { return fail(); }
        const pinned = (client as Socket & { __nexusPinned?: { address: string; family: 4 | 6; target: ConnectTarget } }).__nexusPinned;
        if (!pinned || sni !== pinned.target.host) return fail(403);
        stage = "connecting";
        try { upstream = await connectPinnedThroughProxy(options, pinned.address, pinned.target.port, pinned.family, timeoutMs); }
        catch { return fail(502); }
        if (client.destroyed) { upstream.destroy(); return; }
        stage = "tunnel";
        clearTimeout(timer);
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream?.destroy());
        upstream.write(buffer);
        client.pipe(upstream).pipe(client);
      }
    });
  });
  return {
    listenUnix: (socketPath: string) => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.removeListener("error", reject);
        try { fs.chmodSync(socketPath, 0o600); resolve(); }
        catch (error) { server.close(() => undefined); reject(error); }
      });
    }),
    listen: () => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
        server.removeListener("error", reject);
        const address = server.address();
        if (!address || typeof address === "string") return reject(new Error("proxy listener did not bind TCP"));
        resolve({ host: address.address, port: address.port });
      });
    }),
    address: () => { const address = server.address(); return address && typeof address !== "string" ? { host: address.address, port: address.port } : undefined; },
    close: () => new Promise((resolve, reject) => {
      for (const client of clients) client.destroy();
      if (!server.listening) return resolve();
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
