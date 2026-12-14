#!/usr/bin/env node
// S-2 qualification helper: runs a lockfile install per ecosystem through the production sandbox path
// (`nexus verify --sandbox bwrap --sandbox-network`), optionally behind a local corporate-style CONNECT proxy,
// and records exit status and duration. A matching unsandboxed install gives the overhead baseline.
// Fixtures are prepared by the operator: <fixtures>/<name> is a Git repository with a committed lockfile and an
// untracked file named `change.*` (verify needs a change). Nothing here is shipped; it produces evidence only.
//
//   node scripts/s2_install_matrix.mjs --nexus cli/dist/index.js --fixtures DIR [--proxy] [--runs 3] [--only npm,pip]
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]; };
const nexus = path.resolve(arg("--nexus", "cli/dist/index.js"));
const fixtures = path.resolve(arg("--fixtures", "."));
const runs = Number(arg("--runs", "1"));
const only = arg("--only")?.split(",");
const behindProxy = process.argv.includes("--proxy");
// Extra toolchain prefixes (a Go tree, for example), exposed under the throwaway HOME and on PATH like ~/.cargo.
const toolchains = (arg("--toolchains") ?? "").split(",").filter(Boolean);
// Operator additions to the sandbox allowlist for this pass (NEXUS_SANDBOX_NETWORK_ALLOWLIST).
const allow = arg("--allow");

const COMMANDS = {
  npm: "npm ci --ignore-scripts --no-audit --no-fund --cache ./.cache/npm",
  pip: "python3 -m pip install --no-deps --target ./.deps --cache-dir ./.cache/pip -r requirements.txt",
  uv: "UV_CACHE_DIR=$PWD/.cache/uv uv sync --frozen --no-install-project",
  poetry: "POETRY_CACHE_DIR=$PWD/.cache/poetry POETRY_VIRTUALENVS_IN_PROJECT=true poetry install --no-root",
  cargo: "CARGO_HOME=$PWD/.cargo-home cargo fetch --locked",
  pnpm: "XDG_CACHE_HOME=$PWD/.cache XDG_DATA_HOME=$PWD/.data XDG_STATE_HOME=$PWD/.state pnpm install --frozen-lockfile --ignore-scripts --store-dir ./.cache/pnpm-store",
  yarn: "COREPACK_HOME=$PWD/.corepack yarn install --frozen-lockfile --ignore-scripts --cache-folder ./.cache/yarn",
  go: "GOMODCACHE=$PWD/.gomod GOCACHE=$PWD/.gocache GOPATH=$PWD/.gopath GOFLAGS=-mod=mod go mod download",
};

// A forward proxy that only tunnels CONNECT and records the target it was asked for. It runs in its own process:
// the sandboxed runs below block this one while they work, and an in-process proxy would never answer.
if (process.argv.includes("--proxy-server")) {
  const log = arg("--proxy-server");
  const server = http.createServer((_, res) => { res.statusCode = 405; res.end(); });
  server.on("connect", (req, client, head) => {
    fs.appendFileSync(log, req.url + "\n");
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port) || 443, host, () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); upstream.write(head); upstream.pipe(client); client.pipe(upstream); });
    const end = () => { upstream.destroy(); client.destroy(); };
    upstream.on("error", end); client.on("error", end);
  });
  server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port) + "\n"));
} else {

function now() { return Number(process.hrtime.bigint() / 1_000_000n); }

// A throwaway HOME that still exposes the operator's toolchains (rustup, cargo, user-level binaries) the way the
// sandbox expects to find them: under HOME, and on PATH from there.
function throwawayHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "s2-home-"));
  const dirs = [];
  const extra = [];
  for (const rel of [".cargo", ".rustup", ".local"]) {
    const real = path.join(os.homedir(), rel);
    if (fs.existsSync(real)) { fs.symlinkSync(real, path.join(home, rel)); if (rel !== ".rustup") dirs.push(path.join(home, rel, "bin")); }
  }
  toolchains.forEach((prefix, i) => { fs.symlinkSync(path.resolve(prefix), path.join(home, `toolchain-${i}`)); extra.push(path.join(home, `toolchain-${i}`, "bin")); });
  // Explicit toolchains come first, so a user-level shim (a Corepack proxy in ~/.local/bin) does not shadow them.
  return { home, path: [...extra, ...dirs, process.env.PATH].join(path.delimiter) };
}

function sandboxed(dir, command, env) {
  const { home, path: PATH } = throwawayHome();
  const started = now();
  const result = spawnSync(process.execPath, [nexus, "verify", "--worktree", dir, "--verifier", command, "--deliverable-file", fs.readdirSync(dir).find((f) => f.startsWith("change.")),
    "--sandbox", "bwrap", "--sandbox-network", "--timeout-secs", "300", ...(process.env.S2_DEBUG ? [] : ["--json"])], { env: { ...process.env, ...env, HOME: home, PATH }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  fs.rmSync(home, { recursive: true, force: true });
  if (process.env.S2_DEBUG) process.stderr.write((result.stdout || "").split("\n").filter((l) => /^\s+\| |run  /.test(l)).slice(0, 14).join("\n") + "\n");
  let doc; try { doc = JSON.parse(result.stdout); } catch { /* not JSON */ }
  const run = doc?.runs?.find((r) => r.phase === "head");
  return { wallMs: now() - started, exitCode: run?.exitCode ?? null, passed: run?.passed ?? false, runMs: run?.durationMs ?? null, sandboxed: run?.sandboxed ?? false, reason: doc?.reason ?? null, stderr: run ? "" : (result.stderr || result.stdout || "").slice(0, 300) };
}

function unsandboxed(dir, command) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "s2-plain-"));
  fs.cpSync(dir, copy, { recursive: true });
  const started = now();
  const plainPath = [...toolchains.map((t) => path.join(path.resolve(t), "bin")), process.env.PATH].join(path.delimiter);
  const result = spawnSync("bash", ["-c", command], { cwd: copy, encoding: "utf8", env: { ...process.env, PATH: plainPath }, timeout: 300_000 });
  const wallMs = now() - started;
  spawnSync("chmod", ["-R", "u+w", copy]); // a Go module cache is read-only
  fs.rmSync(copy, { recursive: true, force: true });
  return { wallMs, exitCode: result.status };
}

const proxyLog = path.join(os.tmpdir(), `s2-proxy-${process.pid}.log`);
const proxy = behindProxy ? spawn(process.execPath, [process.argv[1], "--proxy-server", proxyLog], { stdio: ["ignore", "pipe", "inherit"] }) : undefined;
const proxyPort = proxy ? await new Promise((resolve) => proxy.stdout.once("data", (d) => resolve(Number(String(d).trim())))) : undefined;
const env = { ...(allow ? { NEXUS_SANDBOX_NETWORK_ALLOWLIST: allow } : {}), ...(proxy ? { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, HTTP_PROXY: `http://127.0.0.1:${proxyPort}` } : {}) };
const out = [];
for (const [name, command] of Object.entries(COMMANDS)) {
  if (only && !only.includes(name)) continue;
  const dir = path.join(fixtures, name);
  if (!fs.existsSync(dir)) { out.push({ ecosystem: name, status: "NOT RUN", note: "no fixture" }); continue; }
  const rows = [];
  for (let i = 0; i < runs; i++) rows.push({ plain: unsandboxed(dir, command), sandbox: sandboxed(dir, command, env) });
  out.push({ ecosystem: name, configuration: [behindProxy ? "corporate upstream proxy" : "default", allow ? `allowlist +${allow}` : ""].filter(Boolean).join(", "), rows });
  process.stderr.write(`${name}: ${JSON.stringify(rows.at(-1))}\n`);
}
if (proxy) {
  const targets = fs.existsSync(proxyLog) ? fs.readFileSync(proxyLog, "utf8").split("\n").filter(Boolean) : [];
  out.push({ upstreamProxyConnectTargets: [...new Set(targets)].sort(), connectCount: targets.length });
  proxy.kill();
}
process.stdout.write(JSON.stringify({ host: { node: process.version, platform: `${os.platform()} ${os.release()}`, bwrap: spawnSync("bwrap", ["--version"], { encoding: "utf8" }).stdout.trim() }, results: out }, null, 2) + "\n");
}
