/**
 * SDK-3 (G-6 / E-2 / E-9): a runnable example drives a verified task through `NexusClient`
 * (`examples/sdk/sdk.mjs`) against the built library entry point (`cli/dist/lib.js`).
 */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startGateway, type Reply } from "./helpers/fixtures.js";
import { trackResource } from "./helpers/leak_registry.js";

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(CLI_DIR, "..");
const LIB = path.join(CLI_DIR, "dist", "lib.js");
const EXAMPLE = path.join(ROOT, "examples", "sdk", "sdk.mjs");

function requireBuild(): void {
  for (const file of ["lib.js", "nexus_client.js", "sidecar_client.js", "sidecar.js", path.join("types", "lib.d.ts")]) {
    assert.ok(fs.existsSync(path.join(CLI_DIR, "dist", file)), `cli/dist/${file} is missing: run \`npm --prefix cli run build\``);
  }
}

interface Run {
  code: number | null;
  out: string;
  err: string;
}

/** Runs node with a throwaway HOME and clean product env; kills the child by pid on timeout. */
async function runNode(args: string[], cwd: string, env: Record<string, string>): Promise<Run> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sdk-example-home-"));
  const clean: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(clean)) if (/^(LOCAL_LLM_|LOCAL_HARNESS_|NEXUS_)/.test(key)) delete clean[key];
  delete clean.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, args, {
    cwd,
    env: {
      ...clean,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
  try {
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, out, err };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function runExample(replies: Reply[], env: Record<string, string> = {}): Promise<Run & { gatewayRequests: number; requests: unknown[] }> {
  const gateway = await startGateway((n) => replies[Math.min(n, replies.length) - 1]);
  try {
    const run = await runNode([EXAMPLE], ROOT, {
      NEXUS_LIB: LIB,
      NEXUS_ENDPOINT: gateway.url,
      NEXUS_MODEL: "m",
      NEXUS_ARGS: "--no-continuation -s 8",
      ...env,
    });
    return { ...run, gatewayRequests: gateway.requests.length, requests: gateway.requests };
  } finally {
    await gateway.close();
  }
}

/** Local gateway that attaches explicit OpenAI usage chunks per reply for E-2 provenance testing. */
async function startUsageGateway(
  replies: Array<Reply & { usage?: { prompt_tokens: number; completion_tokens: number; cost?: number } }>,
): Promise<{ url: string; get requests(): number; close: () => Promise<void> }> {
  let requests = 0;
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "m" }] }));
      return;
    }
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body: { stream?: boolean; messages?: unknown[] } = {};
      try {
        body = JSON.parse(raw) as { stream?: boolean; messages?: unknown[] };
      } catch {}
      if (!req.url?.endsWith("/chat/completions") && !Array.isArray(body.messages)) {
        res.statusCode = 404;
        res.end("{}");
        return;
      }
      requests++;
      const r = replies[Math.min(requests, replies.length) - 1];
      if (r.kind === "http") {
        res.statusCode = r.status;
        res.end(r.body ?? "{}");
        return;
      }
      const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        let out = "";
        if (r.kind === "text") {
          out += sse({ choices: [{ index: 0, delta: { content: r.content } }] });
          out += sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        } else {
          r.calls.forEach((c, i) => {
            out += sse({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        id: c.id ?? `call_${i}_${requests}`,
                        type: "function",
                        function: { name: c.name, arguments: JSON.stringify(c.args) },
                      },
                    ],
                  },
                },
              ],
            });
          });
          out += sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
        }
        if (r.usage) out += sse({ id: `chat-${requests}`, model: "m", choices: [], usage: r.usage });
        res.end(`${out}data: [DONE]\n\n`);
        return;
      }
      res.setHeader("content-type", "application/json");
      const message = r.kind === "text"
        ? { role: "assistant", content: r.content }
        : {
            role: "assistant",
            content: r.content ?? null,
            tool_calls: r.calls.map((c, i) => ({
              id: c.id ?? `call_${i}_${requests}`,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          };
      res.end(JSON.stringify({
        id: `chat-${requests}`,
        model: "m",
        choices: [{ message, finish_reason: r.kind === "tools" ? "tool_calls" : "stop" }],
        ...(r.usage ? { usage: r.usage } : {}),
      }));
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  trackResource("gateway", `SDK-3 usage gateway on port ${addr.port}`, () => server.listening, close);
  return { url: `http://127.0.0.1:${addr.port}/v1`, get requests() { return requests; }, close };
}

const fixAndComplete: Reply[] = [
  { kind: "tools", calls: [{ name: "run_command", args: { command: "printf 'exports.add = (a, b) => a + b;\\n' > add.js" } }] },
  { kind: "tools", calls: [{ name: "run_command", args: { command: "node --test" } }] },
  { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Fixed add()" } }] },
  { kind: "text", content: "Done." },
];

const claimWithoutFixing: Reply[] = [
  { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Fixed add() (unfixed)" } }] },
  { kind: "text", content: "Done." },
];

test("examples/sdk: verified fix through NexusClient exits 0, matches receipt(), and omits unreported usage", { timeout: 280_000 }, async () => {
  requireBuild();
  const run = await runExample(fixAndComplete);
  assert.equal(run.code, 0, `${run.out}\n${run.err}`.slice(-1500));
  assert.match(run.out, /^outcome: VERIFIED$/m);
  assert.match(run.out, /^execution: COMPLETED$/m);
  assert.match(run.out, /^receipt_id: none$/m);
  assert.match(run.out, /^receipt_match: yes$/m);
  assert.doesNotMatch(run.out, /^usage:/m, "usage must be omitted when provider reported none");
  assert.doesNotMatch(run.out, /^chain:/m, "experimental chain check must not run by default");
  assert.ok(run.gatewayRequests >= 3, "sidecar performed work through NexusClient");
});

test("examples/sdk: worktree-isolated verified fix binds non-null TaskResult.receiptId to client.receipt()", { timeout: 280_000 }, async () => {
  requireBuild();
  const run = await runExample(fixAndComplete, { NEXUS_ARGS: "--worktree --no-continuation -s 8" });
  assert.equal(run.code, 0, `${run.out}\n${run.err}`.slice(-1500));
  assert.match(run.out, /^outcome: VERIFIED$/m);
  assert.match(run.out, /^execution: COMPLETED$/m);
  assert.match(run.out, /^receipt_id: rcpt-[^\s]+$/m);
  assert.match(run.out, /^receipt_match: yes$/m);
});

test("examples/sdk: provider-reported usage is printed accurately through TaskResult.usage", { timeout: 280_000 }, async () => {
  requireBuild();
  const gateway = await startUsageGateway([
    { ...fixAndComplete[0], usage: { prompt_tokens: 10, completion_tokens: 4, cost: 0.001 } } as Reply & { usage: { prompt_tokens: number; completion_tokens: number; cost: number } },
    { ...fixAndComplete[1], usage: { prompt_tokens: 12, completion_tokens: 3, cost: 0.002 } } as Reply & { usage: { prompt_tokens: number; completion_tokens: number; cost: number } },
    { ...fixAndComplete[2], usage: { prompt_tokens: 8, completion_tokens: 2, cost: 0.001 } } as Reply & { usage: { prompt_tokens: number; completion_tokens: number; cost: number } },
    { kind: "text", content: "Done.", usage: { prompt_tokens: 5, completion_tokens: 1, cost: 0.001 } },
  ]);
  try {
    const run = await runNode([EXAMPLE], ROOT, {
      NEXUS_LIB: LIB,
      NEXUS_ENDPOINT: gateway.url,
      NEXUS_MODEL: "m",
      NEXUS_ARGS: "--no-continuation -s 8",
    });
    assert.equal(run.code, 0, `${run.out}\n${run.err}`.slice(-1500));
    assert.equal(gateway.requests, 3);
    assert.match(run.out, /^outcome: VERIFIED$/m);
    assert.match(run.out, /^usage: input=30 output=9 cost=0\.004$/m);
  } finally {
    await gateway.close();
  }
});

test("examples/sdk: unverified completion claim fails verifier gate and exits non-zero", { timeout: 280_000 }, async () => {
  requireBuild();
  const run = await runExample(claimWithoutFixing);
  assert.notEqual(run.code, 0, "the authoritative verifier is the gate");
  assert.match(run.out, /^outcome: (?!VERIFIED)\w+$/m, `${run.out}\n${run.err}`.slice(-1500));
  assert.match(run.out, /^receipt_id: none$/m);
});

test("examples/sdk: model-declared verifier is denied while configured verifier succeeds", { timeout: 280_000 }, async () => {
  requireBuild();
  const marker = "NEXUS_SDK_MODEL_VERIFIER_DENIED";
  const run = await runExample([
    { kind: "tools", calls: [{ name: "verifier", args: { command: `printf ${marker}`, detail: "model-declared" } }] },
    ...fixAndComplete,
  ]);
  assert.equal(run.code, 0, `${run.out}\n${run.err}`.slice(-1500));
  assert.match(run.out, /^outcome: VERIFIED$/m);
  const messages = run.requests.flatMap((request: unknown) => (request as { messages?: unknown[] }).messages ?? []);
  const attempted = messages
    .flatMap((message: unknown) => (message as { tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> }).tool_calls ?? [])
    .find((call) => {
      if (call.function?.name !== "verifier") return false;
      try {
        return String((JSON.parse(call.function.arguments ?? "{}") as { command?: string }).command ?? "").includes(marker);
      } catch {
        return false;
      }
    });
  assert.ok(attempted, "model-declared verifier request reached the sidecar");
  const toolResult = messages.find(
    (message: unknown) => (message as { role?: string; tool_call_id?: string }).role === "tool" && (message as { tool_call_id?: string }).tool_call_id === attempted.id,
  ) as { content?: unknown } | undefined;
  assert.ok(toolResult, "model-declared verifier received a tool result");
  assert.ok(!String(toolResult.content ?? "").includes(marker), "denied model-declared verifier did not run");
});

test("examples/sdk: NEXUS_EXPERIMENTAL=1 prints sidecar verifyReceiptChain verdict", { timeout: 280_000 }, async () => {
  requireBuild();
  const run = await runExample(fixAndComplete, { NEXUS_EXPERIMENTAL: "1" });
  assert.equal(run.code, 0, `${run.out}\n${run.err}`.slice(-1500));
  assert.match(run.out, /^outcome: VERIFIED$/m);
  assert.match(run.out, /^chain: intact$/m);
});

test("examples/sdk: VERIFIED turn with mismatched receiptId fails with non-zero exit", { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sdk-mismatch-"));
  try {
    for (const [label, receiptId] of [
      ["different receipt id", '"rcpt-turn-1"'],
      ["missing turn receipt id", "null"],
    ] as const) {
      const stubPath = path.join(dir, `stub-${label.replace(/\s+/g, "-")}.mjs`);
      fs.writeFileSync(
        stubPath,
        `export class NexusClient {
  async connect() {}
  async runTask() {
    return {
      execution: "COMPLETED",
      outcome: "VERIFIED",
      finalResponse: "Done.",
      turnId: "t1",
      receiptId: ${receiptId},
      deliverableFiles: ["add.js"],
    };
  }
  async receipt() {
    return {
      type: "receipt",
      id: "r1",
      sections: [{ title: "Validation receipt", rows: [["receipt", "rcpt-other"]] }],
    };
  }
  async close() {}
}
`,
      );
      const run = await runNode([EXAMPLE], ROOT, { NEXUS_LIB: pathToFileURL(stubPath).href });
      assert.notEqual(run.code, 0, `${label}: VERIFIED with mismatched receipt must fail`);
      assert.match(run.out, /^outcome: VERIFIED$/m, label);
      assert.match(run.out, /^receipt_match: no$/m, label);
      assert.match(run.err, /receipt mismatch/i, label);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("docs/SDK.md and examples/README.md document the runnable SDK example and residual network limits", () => {
  const sdkDoc = fs.readFileSync(path.join(ROOT, "docs", "SDK.md"), "utf8");
  const examplesReadme = fs.readFileSync(path.join(ROOT, "examples", "README.md"), "utf8");
  assert.match(sdkDoc, /examples\/sdk\/sdk\.mjs/);
  assert.match(sdkDoc, /--sandbox-network/);
  assert.match(sdkDoc, /Linux Bubblewrap's allowlisted network profile routes traffic through the host proxy/);
  assert.match(sdkDoc, /Docker and Seatbelt network opt-ins fail closed/);
  assert.match(sdkDoc, /NEXUS_SANDBOX_NETWORK_ALLOWLIST/);
  assert.match(sdkDoc, /Off-list destinations remain blocked/);
  assert.match(sdkDoc, /authenticated upload or publish to an allowed registry host can send data to that host/);
  assert.match(sdkDoc, /full ecosystem and platform matrix remains pending/);
  assert.match(examplesReadme, /\[`sdk\/`\]\(sdk\/\)/);
});
