import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { isBwrapAvailable, wrapSandboxedCommand } from "../src/sandbox.js";
import { quoteForShell } from "../src/sandbox.js";
import { proxyEnvironment, startSandboxProxyBridge } from "../src/sandbox_network_bridge.js";

test("loopback proxy bridge forwards bytes to the private Unix socket", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-network-bridge-"));
  const socketPath = path.join(root, "proxy.sock");
  const forwarded: Buffer[] = [];
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk) => {
      forwarded.push(chunk);
    });
    socket.on("end", () => socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
  });
  await new Promise<void>((resolve, reject) => upstream.once("error", reject).listen(socketPath, resolve));
  const bridge = await startSandboxProxyBridge(socketPath);
  t.after(async () => {
    await bridge.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const client = net.createConnection(bridge.address);
  await once(client, "connect");
  const response = once(client, "data");
  client.end("CONNECT denied.example:443 HTTP/1.1\r\nHost: denied.example:443\r\n\r\n");
  const [chunk] = await response;
  assert.match(String(chunk), /^HTTP\/1\.1 403/);
  assert.match(Buffer.concat(forwarded).toString(), /^CONNECT denied\.example:443/);
  client.destroy();
});

test("proxy environment overrides bypass variables and sets all proxy aliases", () => {
  assert.deepEqual(proxyEnvironment({ NO_PROXY: "*", no_proxy: "localhost", HTTP_PROXY: "attacker" }, { host: "127.0.0.1", port: 4321 }), {
    NO_PROXY: "", no_proxy: "", HTTP_PROXY: "http://127.0.0.1:4321", HTTPS_PROXY: "http://127.0.0.1:4321",
    http_proxy: "http://127.0.0.1:4321", https_proxy: "http://127.0.0.1:4321",
    ALL_PROXY: "http://127.0.0.1:4321", all_proxy: "http://127.0.0.1:4321",
  });
});

test("Bubblewrap network opt-in blocks direct TCP, IPv6, UDP and DNS inside the namespace", { skip: !isBwrapAvailable() || !fs.existsSync(new URL("../dist/sandbox_network_bridge.js", import.meta.url)) }, (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-network-bypass-"));
  const source = `const net=require('node:net');const dgram=require('node:dgram');const dns=require('node:dns').promises;const {spawnSync}=require('node:child_process');const attempt=(fn)=>Promise.race([fn(),new Promise(r=>setTimeout(()=>r('timeout'),1200))]);(async()=>{const tcp=await attempt(()=>new Promise(r=>{const s=net.connect({host:'1.1.1.1',port:80,timeout:700});s.once('connect',()=>{s.destroy();r('connected')});s.once('error',e=>r(e.code));s.once('timeout',()=>{s.destroy();r('timeout')})}));const ipv6=await attempt(()=>new Promise(r=>{const s=net.connect({host:'2606:4700:4700::1111',port:80,family:6,timeout:700});s.once('connect',()=>{s.destroy();r('connected')});s.once('error',e=>r(e.code));s.once('timeout',()=>{s.destroy();r('timeout')})}));const udp=await attempt(()=>new Promise(r=>{const s=dgram.createSocket('udp4');s.once('error',e=>{s.close();r(e.code)});s.send(Buffer.from('x'),53,'8.8.8.8',e=>{if(e){s.close();r(e.code)}else{setTimeout(()=>{s.close();r('sent')},300)}})}));const lookup=await attempt(()=>dns.lookup('registry.npmjs.org').then(()=> 'resolved',e=>e.code));const noProxy=spawnSync('curl',['--noproxy','*','--max-time','2','-fsS','http://1.1.1.1/']).status;const denied=spawnSync('curl',['--max-time','3','-fsS','http://not-allowlisted.invalid/']).status;console.log(JSON.stringify({tcp,ipv6,udp,lookup,noProxy,denied,proxy:process.env.HTTPS_PROXY,allProxy:process.env.ALL_PROXY,bypass:process.env.NO_PROXY}));})().catch(e=>{console.error(e);process.exitCode=1})`;
  const launch = wrapSandboxedCommand(`${quoteForShell(process.execPath)} -e ${quoteForShell(source)}`, workspace, { mode: "bwrap", network: true });
  t.after(() => { launch.cleanup?.(); fs.rmSync(workspace, { recursive: true, force: true }); });
  assert.equal(launch.sandboxed, true, launch.warning);
  const output = execFileSync(launch.argv![0]!, launch.argv!.slice(1), { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe", launch.seccompFd!] });
  const result = JSON.parse(output.trim()) as Record<string, string>;
  t.diagnostic(`bypass probe results: ${JSON.stringify(result)}`);
  assert.notEqual(result.tcp, "connected");
  assert.notEqual(result.ipv6, "connected");
  assert.notEqual(result.udp, "sent");
  assert.notEqual(result.lookup, "resolved");
  assert.notEqual(result.noProxy, 0, "curl --noproxy must not create a route around the network namespace");
  assert.equal(result.denied, 22, "the mounted proxy should reject a non-allowlisted request");
  assert.match(result.proxy, /^http:\/\/127\.0\.0\.1:/);
  assert.equal(result.allProxy, result.proxy);
  assert.equal(result.bypass, "");
});

test("allowlisted HTTPS and HTTP requests work through proxy-only Bubblewrap", { skip: process.env.NEXUS_TEST_LIVE_SANDBOX_EGRESS !== "1" || !isBwrapAvailable() || !fs.existsSync(new URL("../dist/sandbox_network_bridge.js", import.meta.url)) }, (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-network-allow-"));
  const source = `const {spawnSync}=require('node:child_process');for(const url of ['https://registry.npmjs.org/','http://registry.npmjs.org/']){const r=spawnSync('curl',['-L','--max-time','15','-fsS','-o','/dev/null',url],{encoding:'utf8'});if(r.status!==0){console.error(url+': '+r.stderr);process.exit(r.status||1)}}console.log('allowlisted HTTP and HTTPS passed')`;
  const launch = wrapSandboxedCommand(`${quoteForShell(process.execPath)} -e ${quoteForShell(source)}`, workspace, { mode: "bwrap", network: true });
  t.after(() => { launch.cleanup?.(); fs.rmSync(workspace, { recursive: true, force: true }); });
  assert.equal(launch.sandboxed, true, launch.warning);
  const output = execFileSync(launch.argv![0]!, launch.argv!.slice(1), { encoding: "utf8", timeout: 45_000, stdio: ["ignore", "pipe", "pipe", launch.seccompFd!] });
  assert.match(output, /allowlisted HTTP and HTTPS passed/);
});

test("installed bridge starts under masked HOME without exposing its installation directory", {
  skip: !isBwrapAvailable() || !fs.existsSync(new URL("../dist/sandbox.js", import.meta.url)),
}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-installed-"));
  const previous = process.env.HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  const installed = path.join(home, ".local/lib/nexus/example/lib/cli");
  const workspace = path.join(home, "project");
  fs.mkdirSync(workspace);
  fs.mkdirSync(installed, { recursive: true });
  fs.cpSync(new URL("../dist/", import.meta.url), path.join(installed, "dist"), { recursive: true });
  fs.copyFileSync(new URL("../package.json", import.meta.url), path.join(installed, "package.json"));
  fs.symlinkSync(fs.realpathSync(new URL("../node_modules", import.meta.url)), path.join(installed, "node_modules"));
  const sentinel = path.join(installed, "dist/private-sibling");
  fs.writeFileSync(sentinel, "hidden");
  const api: typeof import("../src/sandbox.js") = await import(path.join(installed, "dist/sandbox.js"));
  const launch = api.wrapSandboxedCommand(
    `test ! -e ${quoteForShell(sentinel)} && printf %s "$HTTPS_PROXY"`, workspace, { mode: "bwrap", network: true },
  );
  t.after(() => launch.cleanup?.());
  assert.ok(launch.sandboxed && launch.argv, launch.warning);
  const output = execFileSync(launch.argv[0]!, launch.argv.slice(1), {
    encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe", launch.seccompFd!],
  });
  assert.match(output, /^http:\/\/127\.0\.0\.1:\d+$/);
});
