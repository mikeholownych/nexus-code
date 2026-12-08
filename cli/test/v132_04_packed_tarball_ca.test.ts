/**
 * V132-04 acceptance closure test:
 * Packs `cli/` via `npm pack` into a disposable directory, unpacks the tarball into a disposable
 * install prefix (offline, using already-installed runtime deps), verifies `package.json#bin.nexus`
 * resolves to the CA-aware launcher (`bin/nexus.js`), and runs the installed `nexus` command
 * against a private-CA HTTPS server:
 *   - without CA config: fails before an HTTP request reaches the server;
 *   - with ~/.config/nexus/config.env NODE_EXTRA_CA_CERTS: succeeds with exit 0.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const haveOpenssl = spawnSync("openssl", ["version"]).status === 0;
const haveDist = fs.existsSync(path.join(cliDir, "dist", "index.js"));

test("V132-04: packed npm tarball resolves to CA-aware launcher and enforces private-CA HTTPS config", {
  timeout: 60_000,
  skip: (!haveOpenssl && "openssl not available") || (!haveDist && "cli/dist not built"),
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13204-packed-ca-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Pack the CLI tarball into a disposable directory without mutating the repo.
  const packDir = path.join(root, "pack");
  fs.mkdirSync(packDir, { recursive: true });
  const packOut = execFileSync("npm", ["pack", "--pack-destination", packDir, "--silent"], {
    cwd: cliDir,
    encoding: "utf8",
    env: { ...process.env, HOME: root, npm_config_cache: path.join(root, "npm-cache") },
  }).trim();
  const tarballName = packOut.split(/\r?\n/).filter(Boolean).pop()!;
  const tarballPath = path.join(packDir, tarballName);
  assert.ok(fs.existsSync(tarballPath), `expected packed tarball at ${tarballPath}`);

  // 2. Unpack into a disposable install prefix and wire runtime dependencies offline.
  const prefix = path.join(root, "prefix");
  const pkgRoot = path.join(prefix, "node_modules", "@nexus-code-ai", "nexus-code");
  fs.mkdirSync(pkgRoot, { recursive: true });
  execFileSync("tar", ["-xzf", tarballPath, "-C", pkgRoot, "--strip-components=1"]);

  const unpackedPkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
  assert.equal(unpackedPkg.bin?.nexus, "./bin/nexus.js", "packed package.json bin.nexus must resolve to CA-aware launcher");
  const installedLauncher = path.resolve(pkgRoot, unpackedPkg.bin.nexus);
  assert.ok(fs.existsSync(installedLauncher), `installed launcher missing at ${installedLauncher}`);

  // Link runtime dependencies from cli/node_modules into disposable prefix/node_modules (100% offline).
  const prefixNodeModules = path.join(prefix, "node_modules");
  for (const dep of Object.keys(unpackedPkg.dependencies ?? {})) {
    const srcDep = path.join(cliDir, "node_modules", dep);
    const dstDep = path.join(prefixNodeModules, dep);
    if (fs.existsSync(srcDep) && !fs.existsSync(dstDep)) {
      fs.mkdirSync(path.dirname(dstDep), { recursive: true });
      fs.symlinkSync(srcDep, dstDep, "dir");
    }
  }

  // Create a prefix/bin/nexus symlink just like `npm install --prefix` does.
  const binDir = path.join(prefix, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const installedNexusBin = path.join(binDir, "nexus");
  fs.symlinkSync(installedLauncher, installedNexusBin);

  // 3. Spin up a private-CA HTTPS server on 127.0.0.1.
  const tlsDir = path.join(root, "tls");
  fs.mkdirSync(tlsDir, { recursive: true });
  const o = (args: string[]) => execFileSync("openssl", args, { cwd: tlsDir, stdio: "pipe" });
  o(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=Nexus Packed Test Root", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"]);
  o(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=127.0.0.1"]);
  fs.writeFileSync(path.join(tlsDir, "ext.cnf"), "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
  o(["x509", "-req", "-in", "srv.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.crt", "-days", "2", "-extfile", "ext.cnf"]);

  let receivedHttpRequests = 0;
  const server = https.createServer(
    { key: fs.readFileSync(path.join(tlsDir, "srv.key")), cert: fs.readFileSync(path.join(tlsDir, "srv.crt")) },
    (req, res) => {
      receivedHttpRequests++;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "packed-ca-model" }] }));
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const runInstalledNexus = async (homeDir: string) => {
    const child = spawn(process.execPath, [installedNexusBin, "models", "--endpoint", `${base}/v1`, "--api-key", "local"], {
      cwd: homeDir,
      env: {
        PATH: process.env.PATH,
        HOME: homeDir,
        XDG_CONFIG_HOME: path.join(homeDir, ".config"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += String(c); });
    child.stderr.on("data", (c) => { stderr += String(c); });
    const status = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    return { status, stdout, stderr };
  };

  // 4. Without CA config: must fail before any HTTP request reaches the server.
  const untrustedHome = path.join(root, "home-untrusted");
  fs.mkdirSync(untrustedHome, { recursive: true });
  const untrusted = await runInstalledNexus(untrustedHome);
  assert.match(`${untrusted.stdout}\n${untrusted.stderr}`, /Error: fetch failed/);
  assert.equal(receivedHttpRequests, 0, "untrusted private CA must fail TLS handshake before any HTTP request");

  // 5. With documented ~/.config/nexus/config.env NODE_EXTRA_CA_CERTS: must succeed.
  const trustedHome = path.join(root, "home-trusted");
  const configDir = path.join(trustedHome, ".config", "nexus");
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(configDir, "config.env"),
    `NODE_EXTRA_CA_CERTS=${path.join(tlsDir, "ca.crt")}\n`,
    { mode: 0o600 },
  );
  const trusted = await runInstalledNexus(trustedHome);
  assert.equal(trusted.status, 0, `packed nexus bin failed with configured CA:\n${trusted.stdout}\n${trusted.stderr}`);
  assert.match(trusted.stdout, /Available Models \(1\)/);
  assert.match(trusted.stdout, /packed-ca-model/);
  assert.ok(receivedHttpRequests >= 1, "installed packed nexus bin established TLS and reached private-CA server");
});
