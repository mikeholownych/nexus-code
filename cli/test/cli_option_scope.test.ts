/**
 * Option scope on the command line (REQ-REL-102): options after a subcommand are that subcommand's. The top-level
 * launch options (--provider, -m, …, for `nexus` opening the TUI) used to swallow them, so the documented
 * `nexus providers verify --provider <id> -m <model>` reported --provider as missing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
const nexus = (...args: string[]) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-optscope-"));
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") }, timeout: 30_000 });
};

async function runWithMockModel(args: string[]): Promise<string[]> {
  const models: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "server-model" }] }));
        return;
      }
      if (req.url?.endsWith("/chat/completions")) {
        const body = JSON.parse(raw);
        models.push(body.model);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end('data: {"choices":[{"index":0,"delta":{"content":"done","finish_reason":"stop"}}]}\n\ndata: [DONE]\n\n');
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-optscope-run-"));
  const child = spawn(process.execPath, [CLI, ...args, "-e", `${url}/v1`, "-s", "1", "--no-continuation", "--mode", "read-only", "synthetic option probe"], {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), NEXUS_TRUST_WORKSPACE: "1", NO_COLOR: "1" },
    timeout: 30_000,
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
  assert.equal(status, 0, `${stdout}${stderr}`);
  return models;
}

async function callWithMockModels(args: string[]): Promise<{ stdout: string; paths: string[]; status: number | null }> {
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url ?? "");
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "server-model" }] }));
    } else {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-optscope-models-"));
  const child = spawn(process.execPath, [CLI, ...args.map((arg) => arg === "LOCAL" ? `${url}/v1` : arg)], {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), NEXUS_TRUST_WORKSPACE: "1", NO_COLOR: "1" },
    timeout: 30_000,
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
  return { stdout, paths, status };
}

test("a subcommand receives its own --provider and -m", { skip: fs.existsSync(CLI) ? false : "cli/dist is not built" }, () => {
  const r = nexus("providers", "verify", "--provider", "no-such-provider", "-m", "m");
  const out = `${r.stdout}${r.stderr}`;
  assert.doesNotMatch(out, /required option '--provider <id>' not specified/);
  assert.match(out, /Unknown provider '\(unrecognized provider\)'/, out);
  assert.doesNotMatch(out, /no-such-provider/);
});

test("explicit run options override conflicting global options", { skip: fs.existsSync(CLI) ? false : "cli/dist is not built" }, async () => {
  assert.deepEqual(await runWithMockModel(["-m", "global", "run", "-m", "local"]), ["local"]);
});

test("global-only run options are preserved", { skip: fs.existsSync(CLI) ? false : "cli/dist is not built" }, async () => {
  assert.deepEqual(await runWithMockModel(["-m", "global", "run"]), ["global"]);
});

test("models uses the local endpoint when global and local endpoints conflict", { skip: fs.existsSync(CLI) ? false : "cli/dist is not built" }, async () => {
  const result = await callWithMockModels(["-e", "http://127.0.0.1:9/v1", "models", "-e", "LOCAL"]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /server-model/);
  assert.deepEqual(result.paths, ["/v1/models"]);
});

test("models preserves a global-only endpoint", { skip: fs.existsSync(CLI) ? false : "cli/dist is not built" }, async () => {
  const result = await callWithMockModels(["-e", "LOCAL", "models"]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /server-model/);
  assert.deepEqual(result.paths, ["/v1/models"]);
});

test("doctor uses the local model when global and local models conflict", { skip: fs.existsSync(CLI) ? false : "cli/dist is not built" }, async () => {
  const result = await callWithMockModels(["-m", "global", "doctor", "-m", "local", "--json", "-e", "LOCAL", "--timeout", "1000"]);
  assert.ok(result.status === 0 || result.status === 1, result.stdout);
  const config = JSON.parse(result.stdout).findings.find((finding: any) => finding.id === "config.valid");
  assert.match(config.evidence.join(" "), /model local/);
  assert.doesNotMatch(config.evidence.join(" "), /model global/);
});

test("doctor preserves a global-only model", { skip: fs.existsSync(CLI) ? false : "cli/dist is not built" }, async () => {
  const result = await callWithMockModels(["-m", "global", "doctor", "--json", "-e", "LOCAL", "--timeout", "1000"]);
  assert.ok(result.status === 0 || result.status === 1, result.stdout);
  const config = JSON.parse(result.stdout).findings.find((finding: any) => finding.id === "config.valid");
  assert.match(config.evidence.join(" "), /model global/);
});

test("explicit repl options override conflicting global options without starting inference", { skip: fs.existsSync(CLI) ? false : "cli/dist is not built" }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-optscope-repl-"));
  const record = path.join(home, "repl.log");
  const r = spawnSync(process.execPath, [CLI, "-m", "global", "repl", "-m", "local"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), NEXUS_TEST_RECORD_REPL: record },
    timeout: 30_000,
  });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(fs.readFileSync(record, "utf8").trim(), "repl -m local");
});

test("global-only repl options are preserved without starting inference", { skip: fs.existsSync(CLI) ? false : "cli/dist is not built" }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-optscope-global-repl-"));
  const record = path.join(home, "repl.log");
  const r = spawnSync(process.execPath, [CLI, "-m", "global", "repl"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), NEXUS_TEST_RECORD_REPL: record },
    timeout: 30_000,
  });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(fs.readFileSync(record, "utf8").trim(), "repl -m global");
});

test("top-level options before a subcommand are still accepted", { skip: fs.existsSync(CLI) ? false : "cli/dist is not built" }, () => {
  const r = nexus("--provider", "openrouter", "providers", "--help");
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /verify/);
});
