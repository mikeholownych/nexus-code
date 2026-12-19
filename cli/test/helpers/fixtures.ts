import { test } from "node:test";
import http from "node:http";
import type { Socket } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { trackResource } from "./leak_registry.js";

export const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Newest modification time of what a build is made from: every file under `src` (a symlink counts as the file it
 * points to; one that points nowhere is skipped), `package.json` and the `tsconfig*.json` files. 0 when none exist.
 */
function newestInputMtime(cliDir: string): number {
  let newest = 0;
  const consider = (file: string): void => {
    try {
      const stat = fs.statSync(file);
      if (!stat.isDirectory()) newest = Math.max(newest, stat.mtimeMs);
    } catch { /* a dangling link or a file that went away is not an input */ }
  };
  const src = path.join(cliDir, "src");
  for (const entry of fs.existsSync(src) ? fs.readdirSync(src, { withFileTypes: true, recursive: true }) : []) {
    if (!entry.isDirectory()) consider(path.join(entry.parentPath, entry.name));
  }
  for (const name of fs.existsSync(cliDir) ? fs.readdirSync(cliDir) : []) {
    if (name === "package.json" || /^tsconfig.*\.json$/.test(name)) consider(path.join(cliDir, name));
  }
  return newest;
}

let entry: string[] | undefined;
/**
 * How to start the CLI of the package at `cliDir`: the built entry (`dist/index.js`) when it is newer than every
 * file under `src`, `package.json` and `tsconfig*.json` (`forceSource` skips it), otherwise the source entry through tsx. The source entry loads the whole CLI through the TypeScript
 * loader on every start (about 3 s here against 0.65 s for the build), which over a suite's process starts can exceed
 * the 300 s per-file limit on a CI runner. CI builds before it tests; a checkout whose build is missing or older than
 * its source runs the source, so a stale build is never what is tested.
 *
 * The loader and the source entry are absolute and resolved from `cliDir`, so the child may run in any working
 * directory (an example's fixture repository, which has no `node_modules`).
 */
export function resolveCliEntry(cliDir: string = CLI_DIR, options: { forceSource?: boolean } = {}): string[] {
  const built = path.join(cliDir, "dist", "index.js");
  if (!options.forceSource && fs.existsSync(built) && fs.statSync(built).mtimeMs > newestInputMtime(cliDir)) return [built];
  let loader: string;
  try {
    loader = pathToFileURL(createRequire(path.join(cliDir, "package.json")).resolve("tsx/esm")).href;
  } catch (error) {
    throw new Error("tsx is not installed for the CLI package; run npm ci in cli/", { cause: error });
  }
  return ["--import", loader, path.join(cliDir, "src", "index.ts")];
}

export function cliEntry(): string[] {
  return (entry ??= resolveCliEntry());
}

export type Reply =
  /** `truncated`: the reply hits the output limit (finish_reason=length) partway through its tool calls' arguments. */
  | { kind: "tools"; calls: Array<{ name: string; args: unknown; id?: string }>; content?: string; delayMs?: number; truncated?: boolean }
  /** `chunks`: stream the text in these pieces, `gapMs` apart (the default sends it in one delta). `truncated`: finish_reason=length. */
  | { kind: "text"; content: string; delayMs?: number; chunks?: string[]; gapMs?: number; truncated?: boolean }
  | { kind: "http"; status: number; body?: string; delayMs?: number };

export interface Gateway {
  url: string;
  requests: unknown[];
  /** X-Request-ID values received for chat-completion requests. */
  requestIds: string[];
  /** Bodies of /tokenize requests (only with `options.tokenize`). */
  tokenizeRequests: any[];
  /** Authenticated GET /models requests from the test client; unrelated unauthenticated host health checks are excluded. */
  modelRequests: number;
  /** Authorization headers seen, per path kind. */
  authSeen: Array<{ path: string; authorization?: string }>;
  close(): Promise<void>;
}

/** Optional gateway capabilities (homelab-ai contract shape): catalog entries, request counting, admission headers. */
export interface GatewayOptions {
  /** `data` entries for GET /models (default: [{ id: "m" }]). Called per request, so tests can change capacity. */
  models?: () => any[];
  /** Answer to POST /tokenize; absent: 404. */
  tokenize?: (body: any, n: number) => { status: number; body: unknown; delayMs?: number };
  /** Response headers for the n-th chat request (e.g. X-AIHost-* admission headers). */
  headers?: (n: number, body: any) => Record<string, string>;
}

function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

/** A tool call's arguments as sent: whole, or cut off partway like a reply that hit the output limit. */
function wireArguments(args: unknown, truncated?: boolean): string {
  const json = JSON.stringify(args);
  return truncated ? json.slice(0, Math.max(1, Math.floor(json.length / 2))) : json;
}

function finishReason(r: Extract<Reply, { kind: "tools" | "text" }>): string {
  return r.truncated ? "length" : r.kind === "tools" ? "tool_calls" : "stop";
}

function streamBody(r: Extract<Reply, { kind: "tools" | "text" }>): string {
  let out = "";
  if (r.kind === "text") out += sse({ choices: [{ index: 0, delta: { content: r.content } }] });
  else {
    if (r.content) out += sse({ choices: [{ index: 0, delta: { content: r.content } }] });
    r.calls.forEach((c, i) => {
      out += sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: c.id ?? `call_${i}_${Math.random().toString(36).slice(2, 7)}`, type: "function", function: { name: c.name, arguments: wireArguments(c.args, r.truncated) } }] } }] });
    });
  }
  out += sse({ choices: [{ index: 0, delta: {}, finish_reason: finishReason(r) }] });
  return out + "data: [DONE]\n\n";
}

/** Deterministic OpenAI-compatible gateway. `script(n, body)` decides the reply to the n-th chat request (1-based). */
export async function startGateway(script: (n: number, body?: any) => Reply, options: GatewayOptions = {}): Promise<Gateway> {
  const requests: unknown[] = [];
  const requestIds: string[] = [];
  const tokenizeRequests: any[] = [];
  const authSeen: Array<{ path: string; authorization?: string }> = [];
  let modelRequests = 0;
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    authSeen.push({ path: req.url ?? "", authorization: req.headers.authorization });
    if (req.url?.endsWith("/models")) {
      if (req.headers.authorization || req.headers["x-api-key"]) modelRequests++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: options.models ? options.models() : [{ id: "m" }] }));
      return;
    }
    if (req.url?.endsWith("/tokenize")) {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        let body: any = {};
        try { body = JSON.parse(raw); } catch {}
        tokenizeRequests.push(body);
        if (!options.tokenize) {
          res.statusCode = 404;
          res.end(JSON.stringify({ status: "not_found", message: "no tokenize" }));
          return;
        }
        const answer = options.tokenize(body, tokenizeRequests.length);
        const send = () => {
          if (res.writableEnded || res.destroyed) return;
          res.statusCode = answer.status;
          res.setHeader("content-type", "application/json");
          res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
        };
        if (answer.delayMs) setTimeout(send, answer.delayMs); else send();
      });
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any = {};
      try { body = JSON.parse(raw); } catch {}
      // Count only chat-completion requests as "requests" for test assertions; probes/models/tokenize are tracked separately.
      const isChat = req.url?.endsWith("/chat/completions") || Array.isArray(body?.messages);
      if (!isChat) {
        res.statusCode = 404;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { message: "scripted gateway route not found" } }));
        return;
      }
      requests.push(body);
      if (typeof req.headers["x-request-id"] === "string") requestIds.push(req.headers["x-request-id"]);
      const chatN = requests.length;
      const extraHeaders = options.headers ? options.headers(chatN, body) : {};
      for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
      const r = script(requests.length, body);
      const respond = () => {
        if (res.writableEnded || res.destroyed) return;
        if (r.kind === "http") {
          res.statusCode = r.status;
          res.end(r.body ?? "{}");
        } else if (body.stream && r.kind === "text" && r.chunks?.length) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const pieces = [...r.chunks];
          const next = () => {
            if (res.writableEnded || res.destroyed) return;
            const piece = pieces.shift();
            if (piece === undefined) {
              res.end(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
              return;
            }
            res.write(sse({ choices: [{ index: 0, delta: { content: piece } }] }));
            setTimeout(next, r.gapMs ?? 50);
          };
          next();
        } else if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(streamBody(r));
        } else {
          res.setHeader("content-type", "application/json");
          const message = r.kind === "text"
            ? { role: "assistant", content: r.content }
            : { role: "assistant", content: r.content ?? null, tool_calls: r.calls.map((c, i) => ({ id: c.id ?? `call_${i}`, type: "function", function: { name: c.name, arguments: wireArguments(c.args, r.truncated) } })) };
          res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: r.truncated ? "length" : "stop" }] }));
        }
      };
      if (r.delayMs) setTimeout(respond, r.delayMs); else respond();
    });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as any).port;
  trackResource("gateway", `scripted gateway on port ${port} not closed`, () => server.listening, () => close());
  const close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    requestIds,
    tokenizeRequests,
    get modelRequests() {
      return modelRequests;
    },
    authSeen,
    close,
  };
}

/** Temporary git repository with one committed file. */
export function makeRepo(files: Record<string, string> = {}): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sidecar-"));
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(repo, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  execSync("git init -q && git config user.name t && git config user.email t@t.invalid && git add . && git commit -qm base", { cwd: repo, stdio: "ignore" });
  return repo;
}

export function makeHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-home-"));
}

/** Seed an isolated HOME with explicit trust for a PTY test that needs to reach the REPL. */
export function trustWorkspace(home: string, workspace: string): void {
  const trustDir = path.join(home, ".config", "nexus");
  fs.mkdirSync(trustDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(trustDir, "trusted_workspaces.json"),
    JSON.stringify({ trustedPaths: [fs.realpathSync(workspace)] }, null, 2),
    { mode: 0o600 },
  );
}

export async function waitUntil(cond: () => boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * True once `pid` has terminated. A zombie counts as terminated: under a PID 1 that does not reap (some containers), a
 * killed process stays a zombie, and `kill(pid, 0)` still succeeds on it.
 */
export function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException)?.code === "ESRCH";
  }
  // The process exists or is a zombie. `ps -p` exits 1 with no output once the pid is gone; if ps cannot run, the
  // process is not proven gone.
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  if (ps.error || (ps.status !== 0 && ps.status !== 1)) return false;
  const stat = ps.stdout.trim();
  return stat === "" || stat.startsWith("Z");
}

export async function waitForEvent(events: any[], pred: (e: any) => boolean, timeoutMs = 10000): Promise<any> {
  try {
    await waitUntil(() => events.some(pred), timeoutMs);
  } catch {
    throw new Error(`timed out waiting for event; saw: ${events.map((e) => e.type).join(", ")}`);
  }
  return events.find(pred);
}

/**
 * Pseudo-terminal scenarios measure timing (spinner frames, idle redraws, approval grace) and drive real processes;
 * run concurrently by the test runner they starve each other and keys arrive late. `ptyTest` holds a cross-process
 * lock (a directory under the system temp dir, taken over when its owner is gone) so they run one at a time.
 */
export async function acquirePtyLock(timeoutMs = 15 * 60_000): Promise<() => void> {
  const dir = path.join(os.tmpdir(), "nexus-pty-test.lock");
  const owner = path.join(dir, "pid");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(owner, String(process.pid));
      return () => fs.rmSync(dir, { recursive: true, force: true });
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      let pid = 0;
      try {
        pid = Number(fs.readFileSync(owner, "utf8"));
      } catch (readErr: any) {
        if (readErr?.code === "ENOENT") continue;
      }
      let alive = false;
      try {
        if (pid > 0) {
          process.kill(pid, 0);
          alive = true;
        }
      } catch {}
      // A lock without a live owner (crashed run, or an owner not yet written for a while) is taken over.
      let ageMs = 0;
      try {
        ageMs = Date.now() - fs.statSync(dir).mtimeMs;
      } catch (statErr: any) {
        if (statErr?.code === "ENOENT") continue;
        throw statErr;
      }
      if (!alive && (pid > 0 || ageMs > 5_000)) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch (rmErr: any) {
          if (rmErr?.code !== "ENOENT") throw rmErr;
        }
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for the PTY test lock held by pid ${pid}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

export function ptyTest(name: string, options: { timeout?: number }, fn: () => Promise<void>): void {
  test(name, { ...options, timeout: (options.timeout ?? 120_000) + 15 * 60_000 }, async () => {
    const release = await acquirePtyLock();
    try {
      await fn();
    } finally {
      release();
    }
  });
}
