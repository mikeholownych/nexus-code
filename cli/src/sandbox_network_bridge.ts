import { spawn } from "node:child_process";
import { once } from "node:events";
import { lookup } from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface SandboxProxyBridge {
  address: { host: string; port: number };
  close(): Promise<void>;
}

/** A loopback-only listener inside the network namespace; all upstream bytes go through the mounted UDS. */
export async function startSandboxProxyBridge(socketPath: string): Promise<SandboxProxyBridge> {
  const clients = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    const upstream = net.createConnection({ path: socketPath });
    upstream.once("error", () => client.destroy());
    client.once("error", () => upstream.destroy());
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("sandbox proxy bridge did not bind loopback TCP");
  let closed: Promise<void> | undefined;
  return {
    address: { host: "127.0.0.1", port: address.port },
    close() {
      if (closed) return closed;
      clients.forEach((socket) => socket.destroy());
      closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      return closed;
    },
  };
}

export function proxyEnvironment(_source: NodeJS.ProcessEnv, address: { host: string; port: number }): Record<string, string> {
  const proxy = `http://${address.host}:${address.port}`;
  return {
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
    ALL_PROXY: proxy, all_proxy: proxy,
    NO_PROXY: "", no_proxy: "",
  };
}

/** Host-side proxy factory used by the wrapper process before Bubblewrap enters its isolated network namespace. */
export async function startSandboxNetworkProxy(socketPath: string, configuredHosts: unknown = []): Promise<{ close(): Promise<void> }> {
  // Only the host loads policy code. Inside Bubblewrap this module runs alone with Node built-ins.
  const { parseSandboxNetworkAllowlist, isSandboxNetworkHostAllowed } = await import("./sandbox_network_allowlist.js");
  const { startSandboxEgressProxy } = await import("./sandbox_network_proxy.js");
  const policy = parseSandboxNetworkAllowlist(configuredHosts);
  const upstreamHttpProxy = process.env.HTTP_PROXY || process.env.http_proxy;
  const upstreamHttpsProxy = process.env.HTTPS_PROXY || process.env.https_proxy || upstreamHttpProxy;
  const proxy = startSandboxEgressProxy({
    allowHost: (host) => isSandboxNetworkHostAllowed(host, policy),
    resolve: async (host) => (await lookup(host, { all: true, verbatim: true })).map((answer) => answer.address),
    ...(upstreamHttpProxy ? { upstreamHttpProxy } : {}),
    ...(upstreamHttpsProxy ? { upstreamHttpsProxy } : {}),
  });
  await proxy.listenUnix(socketPath);
  return { close: () => proxy.close() };
}

async function runInside(socketPath: string, command: string, args: string[]): Promise<number> {
  const bridge = await startSandboxProxyBridge(socketPath);
  const child = spawn(command, args, {
    stdio: "inherit",
    env: { ...process.env, ...proxyEnvironment(process.env, bridge.address) },
  });
  const forwardSignal = (signal: NodeJS.Signals) => { if (child.pid) process.kill(child.pid, signal); };
  process.on("SIGINT", forwardSignal);
  process.on("SIGTERM", forwardSignal);
  try {
    const [code, signal] = await once(child, "exit") as [number | null, NodeJS.Signals | null];
    return code ?? (signal ? 128 + (signal === "SIGINT" ? 2 : 15) : 1);
  } finally {
    process.off("SIGINT", forwardSignal);
    process.off("SIGTERM", forwardSignal);
    await bridge.close();
  }
}

async function runHost(socketPath: string, configuredHostsJson: string, bwrap: string, args: string[]): Promise<number> {
  let configuredHosts: unknown;
  try { configuredHosts = JSON.parse(configuredHostsJson); } catch { throw new Error("invalid sandbox proxy allowlist configuration"); }
  const proxy = await startSandboxNetworkProxy(socketPath, configuredHosts);
  const child = spawn(bwrap, args, { stdio: ["inherit", "inherit", "inherit", 3], env: { PATH: process.env.PATH || "/usr/bin:/bin" } });
  const forwardSignal = (signal: NodeJS.Signals) => { if (child.pid) process.kill(child.pid, signal); };
  process.on("SIGINT", forwardSignal);
  process.on("SIGTERM", forwardSignal);
  try {
    const [code, signal] = await once(child, "exit") as [number | null, NodeJS.Signals | null];
    return code ?? (signal ? 128 + (signal === "SIGINT" ? 2 : 15) : 1);
  } finally {
    process.off("SIGINT", forwardSignal);
    process.off("SIGTERM", forwardSignal);
    await proxy.close();
    try { fs.unlinkSync(socketPath); } catch { /* cleanup is best effort after proxy shutdown */ }
  }
}

async function main(argv: string[]): Promise<number> {
  const mode = argv.shift();
  if (mode === "--inside") {
    const socket = argv.shift();
    const command = argv.shift();
    if (!socket || !command) throw new Error("invalid sandbox bridge invocation");
    if (argv[0] === "--") argv.shift();
    return runInside(socket, command, argv);
  }
  if (mode === "--host") {
    const socket = argv.shift();
    const configuredHostsJson = argv.shift();
    const bwrap = argv.shift();
    if (!socket || !configuredHostsJson || !bwrap) throw new Error("invalid sandbox proxy host invocation");
    if (argv[0] === "--") argv.shift();
    return runHost(socket, configuredHostsJson, bwrap, argv);
  }
  throw new Error("sandbox network bridge mode is required");
}

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === modulePath) {
  void main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: unknown) => {
    process.stderr.write(`sandbox network bridge failed closed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 125;
  });
}
