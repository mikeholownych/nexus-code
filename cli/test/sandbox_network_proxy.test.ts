import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { parseConnectRequest, parseClientHelloSni, startSandboxEgressProxy } from "../src/sandbox_network_proxy.js";
import { isSandboxNetworkHostAllowed, parseSandboxNetworkAllowlist } from "../src/sandbox_network_allowlist.js";

function clientHello(host?: string, options: { malformedSni?: boolean; ech?: boolean } = {}): Buffer {
  const extensions: Buffer[] = [];
  if (host !== undefined) {
    const name = Buffer.from(host);
    const entry = options.malformedSni ? Buffer.from([0, 0, 0, 8, 0, 0, 0, 1, ...name]) : Buffer.concat([Buffer.from([0, (name.length >> 8) & 255, name.length & 255]), name]);
    const list = Buffer.concat([Buffer.from([entry.length >> 8, entry.length & 255]), entry]);
    extensions.push(Buffer.concat([Buffer.from([0, 0, list.length >> 8, list.length & 255]), list]));
  }
  if (options.ech) extensions.push(Buffer.from([0xfe, 0x0d, 0, 0]));
  const ext = Buffer.concat(extensions);
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0]), Buffer.from([0, 2, 0x13, 1]), Buffer.from([1, 0]), Buffer.from([ext.length >> 8, ext.length & 255]), ext]);
  const handshake = Buffer.concat([Buffer.from([1, body.length >> 16, (body.length >> 8) & 255, body.length & 255]), body]);
  return Buffer.concat([Buffer.from([0x16, 3, 1, handshake.length >> 8, handshake.length & 255]), handshake]);
}

test("CONNECT parser rejects duplicate, mismatched, body-bearing, and non-443 requests", () => {
  assert.deepEqual(parseConnectRequest(Buffer.from("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n")), { host: "registry.example", port: 443 });
  for (const [request, expected] of [
    ["CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n", /invalid DNS hostname/],
    ["CONNECT [::1]:443 HTTP/1.1\r\nHost: [::1]:443\r\n\r\n", /invalid CONNECT authority/],
    ["CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\nHost: registry.example:443\r\n\r\n", /duplicate CONNECT header/],
    ["CONNECT registry.example:443 HTTP/1.1\r\nHost: other.example:443\r\n\r\n", /Host must exactly match authority/],
    ["CONNECT registry.example:443 HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n", /request body is forbidden/],
    ["CONNECT registry.example:8443 HTTP/1.1\r\nHost: registry.example:8443\r\n\r\n", /only HTTPS CONNECT port 443/],
    ["CONNECT user@registry.example:443 HTTP/1.1\r\nHost: user@registry.example:443\r\n\r\n", /invalid CONNECT authority/],
  ] as const) assert.throws(() => parseConnectRequest(Buffer.from(request)), expected);
});

test("ClientHello parser accepts one DNS SNI and rejects absent, malformed, and ECH SNI", () => {
  assert.equal(parseClientHelloSni(clientHello("registry.example")), "registry.example");
  assert.throws(() => parseClientHelloSni(clientHello()), /missing TLS SNI/);
  assert.throws(() => parseClientHelloSni(clientHello("registry.example", { malformedSni: true })), /invalid TLS SNI hostname length/);
  assert.throws(() => parseClientHelloSni(clientHello("registry.example", { ech: true })), /Encrypted ClientHello is unsupported/);
  const badLength = clientHello("registry.example");
  badLength[7] = 0xff;
  assert.throws(() => parseClientHelloSni(badLength), /incomplete or ambiguous TLS ClientHello/);
});

test("proxy rejects unreadable TLS and missing SNI promptly without dialing", async (t) => {
  let dialed = false;
  const proxy = startSandboxEgressProxy({ allowHost: () => true, resolve: async () => ["93.184.216.34"], timeoutMs: 2_000, connect: async () => { dialed = true; throw new Error("unexpected dial"); } });
  t.after(() => proxy.close());
  await proxy.listen();
  const addr = proxy.address()!;
  for (const invalidHello of [Buffer.from([0x17, 3, 1, 0, 4, 1, 0, 0, 0]), clientHello()]) {
    const client = net.connect(addr.port, addr.host);
    await once(client, "connect");
    client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n");
    await once(client, "data");
    client.write(invalidHello);
    const closed = await Promise.race([
      once(client, "close").then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 200)),
    ]);
    client.destroy();
    assert.equal(closed, true, "invalid ClientHello should not be retained until the tunnel timeout");
  }
  assert.equal(dialed, false);
});

test("HTTPS redirect follow-up CONNECT remains subject to exact and wildcard allowlist boundaries", async (t) => {
  const policy = parseSandboxNetworkAllowlist(["allowed.example", "*.mirror.example"]);
  const proxy = startSandboxEgressProxy({
    allowHost: (host) => isSandboxNetworkHostAllowed(host, policy),
    resolve: async () => ["93.184.216.34"],
    connect: async () => { throw new Error("SNI must be checked before dialing"); },
  });
  t.after(() => proxy.close());
  await proxy.listen();
  const addr = proxy.address()!;
  const connectStatus = async (host: string): Promise<number> => {
    const client = net.connect(addr.port, addr.host);
    await once(client, "connect");
    client.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
    const [response] = await once(client, "data");
    const status = /^HTTP\/1\.1 (\d{3})/.exec(String(response))?.[1];
    client.destroy();
    assert.ok(status, host);
    return Number(status);
  };
  assert.equal(await connectStatus("allowed.example"), 200, "initial HTTPS CONNECT is allowed");
  assert.equal(await connectStatus("evil.example"), 403, "off-list HTTPS redirect target is denied when the client follows it with another CONNECT");
  for (const [host, expectedStatus] of [
    ["cdn.mirror.example", 200],
    ["mirror.example", 403],
    ["cdn.evil-mirror.example", 403],
  ] as const) {
    assert.equal(await connectStatus(host), expectedStatus, host);
  }
});

test("proxy fails closed without host policy or resolver", async () => {
  assert.throws(() => startSandboxEgressProxy({ resolve: async () => ["93.184.216.34"] }), /host policy and resolver are required/);
  assert.throws(() => startSandboxEgressProxy({ allowHost: () => true }), /host policy and resolver are required/);
});

test("proxy accepts CONNECT traffic over a Unix socket for the isolated network bridge", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-proxy-uds-"));
  const socketPath = path.join(root, "proxy.sock");
  const proxy = startSandboxEgressProxy({
    allowHost: (host) => host === "allowed.example",
    resolve: async () => ["93.184.216.34"],
    connect: async () => { throw new Error("TLS bytes must be validated before upstream dial"); },
  });
  t.after(async () => {
    await proxy.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await proxy.listenUnix(socketPath);
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600, "proxy socket must be owner-only");
  const client = net.createConnection({ path: socketPath });
  await once(client, "connect");
  client.write("CONNECT denied.example:443 HTTP/1.1\r\nHost: denied.example:443\r\n\r\n");
  const [response] = await once(client, "data");
  assert.match(String(response), /^HTTP\/1\.1 403/);
  client.destroy();
});

test("Unix listener does not unlink a pre-existing path", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-proxy-uds-existing-"));
  const socketPath = path.join(root, "proxy.sock");
  fs.writeFileSync(socketPath, "preserve");
  const proxy = startSandboxEgressProxy({ allowHost: () => false, resolve: async () => [] });
  t.after(async () => { await proxy.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await assert.rejects(proxy.listenUnix(socketPath), { code: "EADDRINUSE" });
  assert.equal(fs.readFileSync(socketPath, "utf8"), "preserve");
});

test("proxy forwards allowlisted absolute-form HTTP through a pinned address", async (t) => {
  let request = "";
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk) => {
      request += chunk.toString("latin1");
      if (request.includes("\r\n\r\n")) socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as net.AddressInfo).port;
  const proxy = startSandboxEgressProxy({
    allowHost: (host) => host === "allowed.example",
    resolve: async () => ["93.184.216.34"],
    connect: async () => {
      const socket = net.connect(port, "127.0.0.1");
      await once(socket, "connect");
      return socket;
    },
  });
  t.after(async () => {
    await proxy.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  await proxy.listen();
  const client = net.createConnection(proxy.address()!.port, proxy.address()!.host);
  await once(client, "connect");
  const response = once(client, "data");
  client.end("GET http://allowed.example/pkg HTTP/1.1\r\nHost: allowed.example\r\nConnection: close, X-Hop\r\nX-Hop: remove-me\r\n\r\n");
  const [chunk] = await Promise.race([response, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error(`HTTP response timed out; upstreamRequest=${request}`)), 3000))]);
  assert.match(String(chunk), /^HTTP\/1\.1 200/);
  assert.match(request, /^GET \/pkg HTTP\/1\.1\r\n/m);
  assert.match(request, /Host: allowed\.example\r\n/i);
  assert.doesNotMatch(request, /X-Hop/i, "hop-by-hop headers named by Connection must not reach the origin");
});

test("proxy rejects non-allowlisted absolute-form HTTP before DNS resolution", async (t) => {
  let resolutions = 0;
  const proxy = startSandboxEgressProxy({ allowHost: () => false, resolve: async () => { resolutions++; return ["93.184.216.34"]; } });
  t.after(() => proxy.close());
  await proxy.listen();
  const client = net.createConnection(proxy.address()!.port, proxy.address()!.host);
  await once(client, "connect");
  const response = once(client, "data");
  client.end("GET http://blocked.example/path HTTP/1.1\r\nHost: blocked.example\r\n\r\n");
  const [chunk] = await response;
  assert.match(String(chunk), /^HTTP\/1\.1 403 Forbidden/);
  assert.equal(resolutions, 0);
});

test("proxy chains allowlisted HTTP through the configured corporate proxy after DNS pinning", async (t) => {
  let corporateRequest = "";
  let phase: "connect" | "request" = "connect";
  const corporate = net.createServer((socket) => socket.on("data", (chunk) => {
    const text = chunk.toString("latin1");
    if (phase === "connect") {
      corporateRequest += text;
      if (!corporateRequest.includes("\r\n\r\n")) return;
      phase = "request";
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    } else if (text.includes("\r\n\r\n")) {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    }
  }));
  corporate.listen(0, "127.0.0.1");
  await once(corporate, "listening");
  const corporatePort = (corporate.address() as net.AddressInfo).port;
  const proxy = startSandboxEgressProxy({
    allowHost: () => true,
    resolve: async () => ["93.184.216.34"],
    upstreamHttpProxy: `http://127.0.0.1:${corporatePort}`,
    connect: async (address, port) => {
      const socket = net.connect(port, address);
      await once(socket, "connect");
      return socket;
    },
  });
  t.after(async () => {
    await proxy.close();
    await new Promise<void>((resolve) => corporate.close(() => resolve()));
  });
  await proxy.listen();
  const client = net.createConnection(proxy.address()!.port, proxy.address()!.host);
  await once(client, "connect");
  const response = once(client, "data");
  client.end("GET http://allowed.example/pkg HTTP/1.1\r\nHost: allowed.example\r\n\r\n");
  const [chunk] = await Promise.race([response, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("corporate HTTP response timed out")), 3000))]);
  assert.match(String(chunk), /^HTTP\/1\.1 200 OK/);
  assert.match(corporateRequest, /^CONNECT 93\.184\.216\.34:80 HTTP\/1\.1\r\n/m);
});

test("proxy validates CONNECT policy and pins only safe DNS answers before SNI", async (t) => {
  const upstream = net.createServer((socket) => socket.on("data", (data) => socket.write(data)));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamPort = (upstream.address() as net.AddressInfo).port;
  let resolved = 0;
  let dialedAddress = "";
  const proxy = startSandboxEgressProxy({
    allowHost: (host) => host === "allowed.example",
    resolve: async () => { resolved++; return ["93.184.216.34"]; },
    connect: async (address) => { dialedAddress = address; return net.connect(upstreamPort, "127.0.0.1"); },
  });
  t.after(async () => { await proxy.close(); await new Promise<void>((resolve) => upstream.close(() => resolve())); });
  await proxy.listen();
  const addr = proxy.address();
  assert.ok(addr);

  const denied = net.connect(addr.port, addr.host);
  await once(denied, "connect");
  denied.write("CONNECT denied.example:443 HTTP/1.1\r\nHost: denied.example:443\r\n\r\n");
  const deniedData = await once(denied, "data");
  assert.match(String(deniedData[0]), /^HTTP\/1\.1 403/);
  denied.destroy();
  assert.equal(resolved, 0);

  const client = net.connect(addr.port, addr.host);
  await once(client, "connect");
  client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n");
  const response = await once(client, "data");
  assert.match(String(response[0]), /^HTTP\/1\.1 200/);
  const postTunnelData: Buffer[] = [];
  client.on("data", (data) => postTunnelData.push(data));
  client.write(clientHello("other.example"));
  await once(client, "close");
  assert.equal(resolved, 1);
  assert.equal(dialedAddress, "");
  assert.deepEqual(postTunnelData, []);
});

test("proxy connects to the checked numeric DNS answer after matching SNI", async (t) => {
  const upstream = net.createServer((socket) => socket.on("data", (data) => socket.write(data)));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  let dialed: [string, number, number] | undefined;
  const proxy = startSandboxEgressProxy({
    allowHost: () => true,
    resolve: async () => ["93.184.216.34"],
    connect: async (address, port, family) => { dialed = [address, port, family]; return net.connect((upstream.address() as net.AddressInfo).port, "127.0.0.1"); },
  });
  t.after(async () => { await proxy.close(); await new Promise<void>((resolve) => upstream.close(() => resolve())); });
  await proxy.listen();
  const addr = proxy.address()!;
  const client = net.connect(addr.port, addr.host);
  await once(client, "connect");
  client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n");
  await once(client, "data");
  const hello = clientHello("allowed.example");
  const firstFragment = Math.floor(hello.length / 2);
  client.write(hello.subarray(0, firstFragment));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(dialed, undefined, "proxy must wait for the complete ClientHello before dialing");
  client.write(hello.subarray(firstFragment));
  const [echoedHello] = await once(client, "data");
  assert.deepEqual(echoedHello, hello, "inspected ClientHello bytes must be forwarded unchanged");
  client.destroy();
  assert.deepEqual(dialed, ["93.184.216.34", 443, 4]);
});

test("proxy closes cleanly when the upstream dial rejects", async (t) => {
  const proxy = startSandboxEgressProxy({
    allowHost: () => true,
    resolve: async () => ["93.184.216.34"],
    timeoutMs: 2_000,
    connect: async () => { throw new Error("simulated upstream dial failure"); },
  });
  t.after(() => proxy.close());
  await proxy.listen();
  const addr = proxy.address()!;
  const client = net.connect(addr.port, addr.host);
  await once(client, "connect");
  client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n");
  await once(client, "data");
  client.write(clientHello("allowed.example"));
  const closed = await Promise.race([
    once(client, "close").then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 250)),
  ]);
  client.destroy();
  assert.equal(closed, true, "a failed upstream dial should close the client promptly");
});

test("proxy preserves client payload arriving while the upstream dial is pending", async (t) => {
  const upstream = net.createServer((socket) => socket.on("data", (data) => socket.write(data)));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  let allowDial!: () => void;
  const dialGate = new Promise<void>((resolve) => { allowDial = resolve; });
  let dialStarted!: () => void;
  const dialStartedPromise = new Promise<void>((resolve) => { dialStarted = resolve; });
  const proxy = startSandboxEgressProxy({
    allowHost: () => true,
    resolve: async () => ["93.184.216.34"],
    connect: async () => {
      dialStarted();
      await dialGate;
      return net.connect((upstream.address() as net.AddressInfo).port, "127.0.0.1");
    },
  });
  t.after(async () => { await proxy.close(); await new Promise<void>((resolve) => upstream.close(() => resolve())); });
  await proxy.listen();
  const addr = proxy.address()!;
  const client = net.connect(addr.port, addr.host);
  await once(client, "connect");
  client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n");
  await once(client, "data");
  const echoed: Buffer[] = [];
  client.on("data", (chunk) => echoed.push(chunk));
  const hello = clientHello("allowed.example");
  const payload = Buffer.from("pipelined TLS record bytes");
  client.write(hello);
  await dialStartedPromise;
  client.write(payload);
  await new Promise((resolve) => setTimeout(resolve, 200));
  allowDial();
  const deadline = Date.now() + 500;
  while (Buffer.concat(echoed).length < hello.length + payload.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  client.destroy();
  assert.deepEqual(Buffer.concat(echoed), Buffer.concat([hello, payload]));
});

test("proxy cancels a client that disconnects before ClientHello without dialing", async (t) => {
  let dialed = false;
  const proxy = startSandboxEgressProxy({ allowHost: () => true, resolve: async () => ["93.184.216.34"], connect: async () => { dialed = true; throw new Error("unexpected dial"); } });
  t.after(() => proxy.close());
  await proxy.listen();
  const addr = proxy.address()!;
  const client = net.connect(addr.port, addr.host);
  await once(client, "connect");
  client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n");
  await once(client, "data");
  client.destroy();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(dialed, false);
});

test("proxy times out an incomplete CONNECT header", async (t) => {
  const proxy = startSandboxEgressProxy({ allowHost: () => true, resolve: async () => ["93.184.216.34"], timeoutMs: 50 });
  t.after(() => proxy.close());
  await proxy.listen();
  const addr = proxy.address()!;
  const client = net.connect(addr.port, addr.host);
  await once(client, "connect");
  client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost:");
  await once(client, "close");
});

test("proxy refuses private and special DNS answers before opening tunnel", async (t) => {
  for (const answers of [["93.184.216.34", "127.0.0.1"], ["::ffff:7f00:1"], ["::7f00:1"], ["fe80::1"], ["fc00::1"], ["100::1"], ["100:0:0:1::1"], ["3fff::1"], ["5f00::1"], ["192.88.99.2"], ["4000::1"], ["3ffe::1"], ["2d00::1"], ["2e00::1"], ["3000::1"]]) {
    const proxy = startSandboxEgressProxy({ allowHost: () => true, resolve: async () => answers });
    t.after(() => proxy.close());
    await proxy.listen();
    const addr = proxy.address()!;
    const client = net.connect(addr.port, addr.host);
    await once(client, "connect");
    client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n");
    const response = await once(client, "data");
    assert.match(String(response[0]), /^HTTP\/1\.1 502/);
    client.destroy();
  }
});

test("proxy accepts an IPv6 global-unicast DNS answer", async (t) => {
  const proxy = startSandboxEgressProxy({ allowHost: () => true, resolve: async () => ["2606:4700:4700::1111"], connect: async () => { throw new Error("must wait for and validate SNI before dialing"); } });
  t.after(() => proxy.close());
  await proxy.listen();
  const addr = proxy.address()!;
  const client = net.connect(addr.port, addr.host);
  await once(client, "connect");
  client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n");
  const response = await once(client, "data");
  assert.match(String(response[0]), /^HTTP\/1\.1 200/);
  client.destroy();
});

test("proxy chains allowlisted CONNECT tunnels through the configured corporate proxy", async (t) => {
  let corporateRequest = "";
  let tunnel = false;
  const corporate = net.createServer((socket) => {
    let header = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      if (tunnel) return socket.write(chunk);
      header = Buffer.concat([header, chunk]);
      const marker = header.indexOf("\r\n\r\n");
      if (marker < 0) return;
      corporateRequest = header.subarray(0, marker + 4).toString("latin1");
      tunnel = true;
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      const tail = header.subarray(marker + 4);
      if (tail.length) socket.write(tail);
    });
  });
  corporate.listen(0, "127.0.0.1");
  await once(corporate, "listening");
  const corporatePort = (corporate.address() as net.AddressInfo).port;
  const proxy = startSandboxEgressProxy({
    allowHost: (host) => host === "allowed.example",
    resolve: async () => ["93.184.216.34"],
    upstreamProxy: `http://user:secret@127.0.0.1:${corporatePort}`,
  });
  t.after(async () => {
    await proxy.close();
    await new Promise<void>((resolve) => corporate.close(() => resolve()));
  });
  await proxy.listen();

  const client = net.createConnection(proxy.address()!.port, proxy.address()!.host);
  await once(client, "connect");
  client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n");
  const [connected] = await once(client, "data");
  assert.match(String(connected), /^HTTP\/1\.1 200/);
  const hello = clientHello("allowed.example");
  const echoed = once(client, "data");
  client.write(hello);
  const [echo] = await echoed;
  assert.deepEqual(echo, hello);
  assert.match(corporateRequest, /^CONNECT 93\.184\.216\.34:443 HTTP\/1\.1\r\n/m);
  assert.match(corporateRequest, /Proxy-Authorization: Basic dXNlcjpzZWNyZXQ=/i);
  client.destroy();
});

test("an https upstream proxy that never completes the TLS handshake is abandoned within the timeout", async (t) => {
  const held = new Set<net.Socket>();
  const silent = net.createServer((socket) => { held.add(socket); socket.resume(); /* accept and say nothing, but read so a FIN is noticed */ });
  silent.listen(0, "127.0.0.1");
  await once(silent, "listening");
  const silentPort = (silent.address() as net.AddressInfo).port;
  const proxy = startSandboxEgressProxy({
    allowHost: (host) => host === "allowed.example",
    resolve: async () => ["93.184.216.34"],
    upstreamProxy: `https://127.0.0.1:${silentPort}`,
    timeoutMs: 300,
  });
  t.after(async () => {
    await proxy.close();
    await new Promise<void>((resolve) => { silent.close(() => resolve()); for (const socket of held) socket.destroy(); });
  });
  await proxy.listen();
  const client = net.createConnection(proxy.address()!.port, proxy.address()!.host);
  await once(client, "connect");
  client.write("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n");
  await once(client, "data");
  client.write(clientHello("allowed.example"));
  const started = Date.now();
  const closed = once(client, "close");
  const outcome = await Promise.race([closed.then(() => "closed"), new Promise((resolve) => setTimeout(() => resolve("hung"), 3000))]);
  assert.equal(outcome, "closed", "the half-open upstream handshake must not hold the client open");
  assert.ok(Date.now() - started < 2500);
  const [upstream] = [...held];
  const upstreamClosed = upstream.destroyed ? "closed" : await Promise.race([once(upstream, "close").then(() => "closed"), new Promise((resolve) => setTimeout(() => resolve("leaked"), 1500))]);
  assert.equal(upstreamClosed, "closed", "the half-open upstream socket must be destroyed, not left to leak");
  client.destroy();
});
