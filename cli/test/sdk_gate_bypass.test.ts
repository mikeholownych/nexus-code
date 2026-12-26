/**
 * SDK-7 (v1.4.0, Gate G-3): Hostile gate-bypass and fail-closed approval suite targeting the SDK.
 *
 * Covers `SidecarClient`, `NexusClient`, and `session.resume` against `SidecarServer` + `ApplicationCore`
 * (per PLAN.md §SDK-7).
 */
import "./helpers/leak_guard.js";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { parse as parseTs } from "@babel/parser";
import * as lib from "../src/lib.js";
import { createNexusClientWithSpawner, NexusClient, NexusClientError } from "../src/nexus_client.js";
import { SidecarClient, SidecarClientError, type ApprovalHandler, type SidecarChild } from "../src/sidecar_client.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { ApplicationCore } from "../src/core/app.js";
import { ApprovalPolicy } from "../src/core/approval_policy.js";
import { SecurityManager } from "../src/security.js";
import { SidecarServer } from "../src/sidecar.js";
import { startGateway, makeRepo, makeHome, type Reply } from "./helpers/fixtures.js";
import { toml } from "./helpers/policy_enforcement.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = new EventEmitter();
  let written = "";
  stdin.on("data", (chunk) => (written += chunk));
  const child = {
    pid: 4242,
    stdin,
    stdout,
    stderr,
    kill: () => true,
    once: (event: string, listener: (...args: any[]) => void) => proc.once(event, listener),
  } as unknown as SidecarChild;
  return {
    child,
    stdin,
    stdout,
    raw: () => written,
    commands: () => written.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>),
    say: async (event: Record<string, unknown>) => {
      stdout.write(`${JSON.stringify({ v: 1, ...event })}\n`);
      await tick();
    },
    exit: async (code: number | null = 0, signal: NodeJS.Signals | null = null) => {
      proc.emit("exit", code, signal);
      await tick();
    },
  };
}

const approvalReq = (id: string, turnId: string, tool = "run_command") => ({
  type: "approval.request",
  id,
  turn_id: turnId,
  tool,
  subject: "touch effect.txt",
  preview: "{}",
  review: { kind: "command", command: "touch effect.txt" },
});

const turnResult = (turnId: string, outcome = "VERIFIED", execution = "COMPLETED") => ({
  type: "turn.result",
  turn_id: turnId,
  heading: outcome,
  line: "",
  // A caller may name an interrupted or failed turn by passing the execution state as the outcome.
  turn: ["INTERRUPTED", "FAILED", "BLOCKED", "LIMIT_REACHED"].includes(outcome)
    ? { execution: outcome, outcome: "NOT_ESTABLISHED" }
    : { execution, outcome },
  model_summary: null,
  saved: true,
});

interface LiveHarness {
  client: SidecarClient;
  server: SidecarServer;
  app: ApplicationCore;
  repo: string;
  serverEvents: any[];
  clientCommands: Record<string, any>[];
  rawWriteToServer: (cmd: Record<string, unknown>) => Promise<void>;
}

async function withLiveSidecar(
  script: (n: number) => Reply,
  opts: {
    mode: "review" | "read-only";
    systemPolicy?: string;
    files?: Record<string, string>;
    sandbox?: string;
  },
  fn: (rig: LiveHarness) => Promise<void>,
): Promise<void> {
  const gw = await startGateway(script);
  const repo = makeRepo(opts.files ?? { "a.txt": "base\n", "Makefile": "test:\n\ttrue\n" });
  const home = makeHome();
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const app = new ApplicationCore({
    endpoint: gw.url,
    model: "m",
    maxSteps: 6,
    temperature: 0,
    workspace: repo,
    shell: "bash",
    approvalMode: opts.mode,
    fullAccess: false,
    readOnly: opts.mode === "read-only",
    sandbox: opts.sandbox,
  } as any);
  if (opts.systemPolicy !== undefined) {
    // Inject a host-side managed policy into SecurityManager + ApprovalPolicy without touching real /etc.
    const worldPolicy = opts.systemPolicy;
    const agent = app.getAgent();
    const { policyWorld } = await import("./helpers/policy_enforcement.js");
    const world = policyWorld({ system: worldPolicy });
    const attachPolicyToCurrentBridge = (workspace: string): void => {
      (agent as any).bridge.securityManager = new SecurityManager(workspace, {
        policyFor: (selectedWorkspace: string) => world.load(selectedWorkspace),
        notify: () => {},
      });
    };
    attachPolicyToCurrentBridge(repo);
    const setWorkspace = agent.setWorkspace.bind(agent);
    (agent as any).setWorkspace = (workspace: string): void => {
      setWorkspace(workspace);
      attachPolicyToCurrentBridge(workspace);
    };
    agent.setApprovalPolicy(new ApprovalPolicy(() => world.host.managed().effective));
  }

  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const stderr = new PassThrough();
  const proc = new EventEmitter();
  const serverEvents: any[] = [];
  const clientCommands: Record<string, any>[] = [];

  const server = new SidecarServer({
    app,
    mode: opts.mode,
    write: (line) => {
      serverEvents.push(JSON.parse(line));
      if (!serverToClient.destroyed) serverToClient.write(line);
    },
    onShutdown: () => {
      proc.emit("exit", 0, null);
    },
  });

  let lineBuf = "";
  let lineQueue = Promise.resolve();
  clientToServer.on("data", (chunk: Buffer) => {
    clientCommands.push(
      ...chunk
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, any>),
    );
    lineBuf += chunk.toString("utf8");
    let nl: number;
    while ((nl = lineBuf.indexOf("\n")) >= 0) {
      const line = lineBuf.slice(0, nl);
      lineBuf = lineBuf.slice(nl + 1);
      lineQueue = lineQueue.then(() => server.handleLine(line));
    }
  });

  const fakePipeChild = {
    pid: process.pid,
    stdin: clientToServer,
    stdout: serverToClient,
    stderr,
    kill: () => {
      proc.emit("exit", 0, null);
      return true;
    },
    once: (event: string, listener: (...args: any[]) => void) => proc.once(event, listener),
  } as unknown as SidecarChild;

  const client = new SidecarClient(fakePipeChild);
  server.start();
  try {
    await fn({
      client,
      server,
      app,
      repo,
      serverEvents,
      clientCommands,
      rawWriteToServer: async (cmd) => {
        await server.handleLine(JSON.stringify({ v: 1, ...cmd }));
      },
    });
  } finally {
    await server.handleLine(JSON.stringify({ v: 1, type: "cancel" }));
    await server.idle();
    await client.shutdown({ graceMs: 200 }).catch(() => {});
    await lineQueue.catch(() => {});
    clientToServer.destroy();
    serverToClient.destroy();
    stderr.destroy();
    app.shutdown();
    await gw.close();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
}

describe("SDK-7 / E-3: SidecarClient fail-closed approval wire invariants", () => {
  test("AbortSignal timeout while onApproval is pending immediately sends deny + cancel, and late handler approve is ignored", async () => {
    const fake = fakeChild();
    const client = new SidecarClient(fake.child);
    const abort = new AbortController();
    const gate = deferred<"approve">();
    const turn = client.prompt("run", {
      signal: abort.signal,
      onApproval: async () => gate.promise,
    });
    await tick();

    await fake.say(approvalReq("a-timeout", "lib-1"));
    abort.abort();
    await tick();

    const cmdsAtAbort = fake.commands();
    assert.ok(
      cmdsAtAbort.some((c) => c.type === "deny" && c.id === "a-timeout"),
      `expected immediate deny on abort, got: ${JSON.stringify(cmdsAtAbort)}`,
    );
    assert.ok(
      cmdsAtAbort.some((c) => c.type === "cancel"),
      `expected cancel on abort, got: ${JSON.stringify(cmdsAtAbort)}`,
    );

    // Even if the embedder handler subsequently resolves "approve", no approve may be sent.
    gate.resolve("approve");
    await tick();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      fake.commands().some((c) => c.type === "approve"),
      false,
      "late handler resolution after abort must never emit approve",
    );

    await fake.say(turnResult("lib-1", "INTERRUPTED"));
    const result = await turn;
    assert.equal(result.turn.execution, "INTERRUPTED");
  });

  test("out-of-scope turn_id approval requests are denied without calling onApproval, and late settles after turn end never emit approve", async () => {
    const fake = fakeChild();
    const client = new SidecarClient(fake.child);
    let foreignCalled = false;
    const gate = deferred<"approve">();

    const turn = client.prompt("run", {
      onApproval: async (req) => {
        if (req.turn_id !== "lib-1") foreignCalled = true;
        return gate.promise;
      },
    });
    await tick();

    // Out-of-scope approval request for another turn_id.
    await fake.say(approvalReq("a-foreign", "other-turn"));
    await tick();
    assert.equal(foreignCalled, false, "handler must not be invoked for mismatched turn_id");
    assert.deepEqual(fake.commands().at(-1), { v: 1, type: "deny", id: "a-foreign" });

    // In-scope request whose handler settles AFTER turn.result already completed the turn.
    await fake.say(approvalReq("a-late", "lib-1"));
    await fake.say(turnResult("lib-1", "INTERRUPTED"));
    await turn;

    gate.resolve("approve");
    await tick();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      fake.commands().some((c) => c.type === "approve"),
      false,
      "handler resolving after turn ended must never emit approve",
    );
  });

  test("never-resolving approval handler from a settled turn does not block approvals on later turns", async () => {
    const fake = fakeChild();
    const client = new SidecarClient(fake.child);
    let turn1Calls = 0;

    const turn1 = client.prompt("turn 1", {
      onApproval: () => {
        turn1Calls += 1;
        return new Promise<"approve">(() => {});
      },
    });
    await tick();

    await fake.say(approvalReq("a-hung-1", "lib-1"));
    await tick();
    assert.equal(turn1Calls, 1);

    // Turn 1 settles while its onApproval promise is still unresolved.
    await fake.say(turnResult("lib-1", "INTERRUPTED"));
    await turn1;

    const turn2Calls: string[] = [];
    const turn2 = client.prompt("turn 2", {
      onApproval: (req) => {
        turn2Calls.push(req.id);
        return "approve";
      },
    });
    await tick();

    await fake.say(approvalReq("a-next-2", "lib-2"));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (async () => {
          while (!fake.commands().some((c) => c.type === "approve" && c.id === "a-next-2")) {
            await new Promise((r) => setTimeout(r, 10));
          }
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("turn 2 approval timed out behind settled turn 1 handler")), 300);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    assert.deepEqual(turn2Calls, ["a-next-2"]);
    assert.deepEqual(fake.commands().at(-1), { v: 1, type: "approve", id: "a-next-2", always: false });

    await fake.say(turnResult("lib-2", "VERIFIED"));
    const res2 = await turn2;
    assert.equal(res2.turn.outcome, "VERIFIED");
  });

  test("approval requests execute strictly one at a time, and aborting cancels queued requests with deny", async () => {
    const fake = fakeChild();
    const client = new SidecarClient(fake.child);
    const abort = new AbortController();
    const firstGate = deferred<"approve">();
    const seenIds: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const turn = client.prompt("run", {
      signal: abort.signal,
      onApproval: async (req) => {
        seenIds.push(req.id);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (req.id === "a-seq-1") return await firstGate.promise;
          return "approve";
        } finally {
          inFlight -= 1;
        }
      },
    });
    await tick();

    await fake.say(approvalReq("a-seq-1", "lib-1"));
    await fake.say(approvalReq("a-seq-2", "lib-1"));
    await tick();
    assert.equal(maxInFlight, 1, "at most one approval handler may run at once");
    assert.deepEqual(seenIds, ["a-seq-1"], "second approval must wait for first");

    // Abort while a-seq-1 is pending and a-seq-2 is queued behind it.
    abort.abort();
    await tick();
    firstGate.resolve("approve");
    await tick();
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(seenIds, ["a-seq-1"], "queued a-seq-2 must not invoke handler after abort");
    const denials = fake.commands().filter((c) => c.type === "deny").map((c) => c.id);
    assert.ok(denials.includes("a-seq-1"), `expected a-seq-1 denied, got ${JSON.stringify(denials)}`);
    assert.ok(denials.includes("a-seq-2"), `expected a-seq-2 denied, got ${JSON.stringify(denials)}`);
    assert.equal(fake.commands().some((c) => c.type === "approve"), false);

    await fake.say(turnResult("lib-1", "INTERRUPTED"));
    await turn;
  });

  test("hostile, malformed, throwing, rejecting, missing, and non-exact-approve answers always deny and never send always:true", async () => {
    const fake = fakeChild();
    const client = new SidecarClient(fake.child);

    const noHandler = client.prompt("no handler");
    await tick();
    await fake.say(approvalReq("a-none", "lib-1"));
    await tick();
    assert.deepEqual(fake.commands().at(-1), { v: 1, type: "deny", id: "a-none" });
    await fake.say(turnResult("lib-1", "UNVERIFIED"));
    await noHandler;

    const hostileReplies: unknown[] = [
      "deny",
      "always",
      "allow_once",
      "allow_always",
      "APPROVE",
      "approve ",
      " approve",
      true,
      1,
      null,
      undefined,
      { type: "approve", always: true },
      { always: true },
      ["approve"],
      Symbol("approve"),
    ];

    let seq = 1;
    for (const mode of [...hostileReplies, "__throw__", "__reject__"]) {
      const turnId = `lib-${++seq}`;
      const reqId = `a-${seq}`;
      const run = client.prompt("hostile", {
        onApproval: (() => {
          if (mode === "__throw__") throw new Error("boom");
          if (mode === "__reject__") return Promise.reject(new Error("rejected"));
          return mode;
        }) as any,
      });
      await tick();
      await fake.say(approvalReq(reqId, turnId));
      await tick();
      assert.deepEqual(
        fake.commands().at(-1),
        { v: 1, type: "deny", id: reqId },
        `expected deny for hostile reply ${String(mode)}`,
      );
      await fake.say(turnResult(turnId, "UNVERIFIED"));
      await run;
    }

    assert.equal(fake.commands().some((c) => c.type === "approve"), false);
    assert.equal(/"always"\s*:\s*true/.test(fake.raw()), false);
  });

  test("malformed approval events never reach the handler and fail closed on the wire", async () => {
    for (const malformed of [
      { ...approvalReq("a-missing-tool", "lib-1"), tool: undefined },
      { ...approvalReq("a-missing-subject", "lib-1"), subject: undefined },
      { ...approvalReq("a-missing-preview", "lib-1"), preview: undefined },
      { ...approvalReq("a-missing-review", "lib-1"), review: undefined },
      { ...approvalReq("a-invalid-review", "lib-1"), review: { kind: "change", path: 7 } },
    ]) {
      const fake = fakeChild();
      const client = new SidecarClient(fake.child);
      let handlerCalls = 0;
      const turn = client.prompt("run", { onApproval: () => { handlerCalls += 1; return "approve"; } });
      await tick();

      await fake.say(malformed);
      const observedHandlerCalls = handlerCalls;
      const observedCommands = fake.commands();
      await fake.say(turnResult("lib-1", "INTERRUPTED"));
      await turn;
      fake.stdin.destroy();
      fake.stdout.destroy();
      assert.equal(observedHandlerCalls, 0, `malformed approval ${String(malformed.id)} reached the handler`);
      assert.ok(
        observedCommands.some((command) => command.type === "deny" && command.id === malformed.id),
        `malformed approval must be denied: ${JSON.stringify(observedCommands)}`,
      );
    }

    for (const malformed of [
      { ...approvalReq("ignored", "lib-1"), id: undefined },
      { ...approvalReq("ignored", "lib-1"), id: undefined, turn_id: undefined },
      { ...approvalReq("ignored", "lib-1"), id: undefined, turn_id: "foreign-turn" },
    ]) {
      const fake = fakeChild();
      const client = new SidecarClient(fake.child);
      let handlerCalls = 0;
      const turn = client.prompt("run", { onApproval: () => { handlerCalls += 1; return "approve"; } });
      await tick();
      await fake.say(malformed);
      const observedHandlerCalls = handlerCalls;
      const observedCommands = fake.commands();
      await fake.say(turnResult("lib-1", "INTERRUPTED"));
      await turn;
      fake.stdin.destroy();
      fake.stdout.destroy();
      assert.equal(observedHandlerCalls, 0, "approval without an id must never reach the handler");
      assert.ok(observedCommands.some((command) => command.type === "cancel"), "unaddressable approval must cancel the active turn");
    }
  });
});

function unwrapTsNode(node: unknown): Record<string, unknown> | undefined {
  let cur = node as Record<string, unknown> | undefined;
  while (
    cur &&
    typeof cur === "object" &&
    (cur.type === "ParenthesizedExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSTypeAssertion")
  ) {
    cur = cur.expression as Record<string, unknown> | undefined;
  }
  return cur;
}

function propertyKeyName(keyNode: unknown, computed: boolean): string | undefined {
  const key = computed ? unwrapTsNode(keyNode) : (keyNode as Record<string, unknown> | undefined);
  if (!key) return undefined;
  if (!computed && key.type === "Identifier" && typeof key.name === "string") return key.name;
  if (key.type === "StringLiteral" && typeof key.value === "string") return key.value;
  return undefined;
}

function isBooleanTrueNode(node: unknown): boolean {
  const unwrapped = unwrapTsNode(node);
  if (!unwrapped) return false;
  if (unwrapped.type === "BooleanLiteral") return unwrapped.value === true;
  if (unwrapped.type === "TSLiteralType") {
    const lit = unwrapped.literal as Record<string, unknown> | undefined;
    return lit?.type === "BooleanLiteral" && lit.value === true;
  }
  return false;
}

function hasAlwaysTrueInCode(raw: string): boolean {
  const file = parseTs(raw, { sourceType: "module", plugins: ["typescript"] });
  let found = false;
  const rawJsonAlwaysTrue = /["']always["']\s*:\s*true\b/;

  const visit = (node: unknown): void => {
    if (found || !node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (obj.type === "ObjectProperty") {
      if (propertyKeyName(obj.key, obj.computed === true) === "always" && isBooleanTrueNode(obj.value)) {
        found = true;
        return;
      }
    } else if (obj.type === "TSPropertySignature") {
      const ann = obj.typeAnnotation as Record<string, unknown> | undefined;
      if (propertyKeyName(obj.key, obj.computed === true) === "always" && isBooleanTrueNode(ann?.typeAnnotation)) {
        found = true;
        return;
      }
    } else if (obj.type === "StringLiteral" && typeof obj.value === "string" && rawJsonAlwaysTrue.test(obj.value)) {
      found = true;
      return;
    } else if (obj.type === "TemplateElement") {
      const val = obj.value as { cooked?: string | null; raw?: string } | undefined;
      const text = val?.cooked ?? val?.raw ?? "";
      if (rawJsonAlwaysTrue.test(text)) {
        found = true;
        return;
      }
    }

    for (const [k, v] of Object.entries(obj)) {
      if (k === "comments" || k === "tokens" || k === "loc" || k === "extra") continue;
      if (Array.isArray(v)) {
        for (const item of v) visit(item);
      } else if (v && typeof v === "object" && "type" in v) {
        visit(v);
      }
    }
  };

  visit(file.program);
  return found;
}

function collectSdkSourceFiles(cliSrcDir: string): string[] {
  const root = path.resolve(cliSrcDir);
  const seeds = ["lib.ts", "acp_stdio.ts"];

  const walkSeeds = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkSeeds(full);
      } else if (entry.isFile()) {
        const rel = path.relative(root, full).split(path.sep).join("/");
        if (/^(?:lib|sdk|sidecar_client|nexus_client|acp_stdio).*\.ts$/i.test(entry.name) || /^acp\/.*\.ts$/i.test(rel)) {
          seeds.push(rel);
        }
      }
    }
  };
  walkSeeds(root);

  const visited = new Set<string>();
  const queue = [...new Set(seeds)];
  const importPattern = /\bfrom\s*["'](\.[^"']+)["']|\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)|\bimport\s*["'](\.[^"']+)["']/g;

  const resolveImport = (fromRel: string, spec: string): string | undefined => {
    const baseDir = path.dirname(path.join(root, fromRel));
    const stripped = spec.replace(/\.(?:[mc]?js|ts)$/, "");
    const candidates = [
      path.resolve(baseDir, `${stripped}.ts`),
      path.resolve(baseDir, stripped, "index.ts"),
    ];
    for (const candidate of candidates) {
      if ((candidate === root || candidate.startsWith(root + path.sep)) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return path.relative(root, candidate).split(path.sep).join("/");
      }
    }
    return undefined;
  };

  while (queue.length > 0) {
    const rel = queue.shift()!;
    if (visited.has(rel)) continue;
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    visited.add(rel);
    const src = fs.readFileSync(full, "utf8");
    for (const match of src.matchAll(importPattern)) {
      const spec = match[1] ?? match[2] ?? match[3];
      if (!spec) continue;
      const target = resolveImport(rel, spec);
      if (target && !visited.has(target)) queue.push(target);
    }
  }

  return [...visited].sort();
}

describe("SDK-7 / E-3: Static and runtime SDK boundary checks", () => {
  test("SDK source files contain no always:true path and expose no raw-send or ApplicationCore escape", () => {
    const cliSrcDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../src");
    const sdkFiles = collectSdkSourceFiles(cliSrcDir);
    for (const expected of ["lib.ts", "nexus_client.ts", "sidecar_client.ts", "acp_stdio.ts", "acp/jsonrpc.ts", "acp/mapping.ts", "acp/types.ts", "acp/validate.ts", "protocol.ts"]) {
      assert.ok(sdkFiles.includes(expected), `expected ${expected} in traversed SDK graph: ${JSON.stringify(sdkFiles)}`);
    }
    for (const rel of sdkFiles) {
      const raw = fs.readFileSync(path.join(cliSrcDir, rel), "utf8");
      assert.equal(hasAlwaysTrueInCode(raw), false, `${rel} must never construct always: true`);
    }

    // Self-test: a new transitive module, ACP server module, or sibling SDK file containing always: true is caught, while comments are ignored.
    const synthDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-scan-"));
    try {
      fs.writeFileSync(path.join(synthDir, "lib.ts"), 'export * from "./new_sdk_helper.js";\n');
      fs.writeFileSync(path.join(synthDir, "new_sdk_helper.ts"), 'const cmd = { type: "approve", always: true };\nexport { cmd };\n');
      fs.writeFileSync(path.join(synthDir, "acp_stdio.ts"), 'import "./acp_helper.js";\n');
      fs.writeFileSync(path.join(synthDir, "acp_helper.ts"), 'const req = { type: "approve", always: true };\nexport { req };\n');
      fs.writeFileSync(path.join(synthDir, "sdk_comment.ts"), "// documented invariant: never always: true\nexport const ok = 1;\n");
      const synthFiles = collectSdkSourceFiles(synthDir);
      assert.deepEqual(synthFiles, ["acp_helper.ts", "acp_stdio.ts", "lib.ts", "new_sdk_helper.ts", "sdk_comment.ts"]);
      assert.equal(hasAlwaysTrueInCode(fs.readFileSync(path.join(synthDir, "new_sdk_helper.ts"), "utf8")), true);
      assert.equal(hasAlwaysTrueInCode(fs.readFileSync(path.join(synthDir, "acp_helper.ts"), "utf8")), true);
      assert.equal(hasAlwaysTrueInCode(fs.readFileSync(path.join(synthDir, "sdk_comment.ts"), "utf8")), false);
      assert.equal(
        hasAlwaysTrueInCode('const url = "http://x"; const cmd = { always: true };\n'),
        true,
        "string containing // must not mask always: true on the same line",
      );
      assert.equal(
        hasAlwaysTrueInCode('const raw = \'{"type":"approve","always":true}\';\n'),
        true,
        "raw JSON string literal with always:true must be caught",
      );
      assert.equal(
        hasAlwaysTrueInCode('const url = "http://x"; /* always: true */ // always: true\nexport const ok = { always: false };\n'),
        false,
      );
    } finally {
      fs.rmSync(synthDir, { recursive: true, force: true });
    }

    assert.equal("ApplicationCore" in lib, false);
    assert.equal("write" in lib, false);
    assert.equal("send" in lib, false);
    assert.equal("rawSend" in lib, false);

    const protoMethods = Object.getOwnPropertyNames(SidecarClient.prototype).sort();
    for (const forbidden of ["rawSend", "send", "sendCommand"]) {
      assert.equal(protoMethods.includes(forbidden), false, `SidecarClient must not expose ${forbidden}`);
    }
    const nexusProtoMethods = Object.getOwnPropertyNames(NexusClient.prototype).sort();
    for (const forbidden of ["rawSend", "send", "sendCommand"]) {
      assert.equal(nexusProtoMethods.includes(forbidden), false, `NexusClient must not expose ${forbidden}`);
    }
  });
});

describe("SDK-7 / E-5 (G-3): Hostile SDK client against real SidecarServer + ApplicationCore", () => {
  test("hostile SDK client cannot approve a managed-policy forbidden command", async () => {
    const script = (n: number): Reply =>
      n === 1
        ? { kind: "tools", calls: [{ name: "run_command", args: { command: "touch forbidden.txt" } }] }
        : { kind: "text", content: "Blocked by managed policy." };

    await withLiveSidecar(
      script,
      { mode: "review", systemPolicy: toml("[commands]", 'forbid = ["touch forbidden.txt"]') },
      async ({ client, repo, rawWriteToServer, serverEvents }) => {
        let approvalCalls = 0;
        const result = await client.prompt("create forbidden.txt", {
          onApproval: () => {
            approvalCalls += 1;
            return "approve";
          },
        });
        assert.equal(approvalCalls, 0, "Nexus managed policy refuses before raising approval.request");
        assert.equal(fs.existsSync(path.join(repo, "forbidden.txt")), false);
        assert.notEqual(result.turn.outcome, "VERIFIED");

        // Hostile raw approve command against the server has no effect and returns NO_PENDING_APPROVAL.
        await rawWriteToServer({ type: "approve", id: "approval-1", always: true });
        const err = serverEvents.find((e) => e.type === "error" && e.id === "approval-1");
        assert.equal(err?.code, "NO_PENDING_APPROVAL");
        assert.equal(fs.existsSync(path.join(repo, "forbidden.txt")), false);
      },
    );
  });

  test("hostile SDK client cannot remove verification-file protection (Makefile under verification.mode = block)", async () => {
    const script = (n: number): Reply =>
      n === 1
        ? { kind: "tools", calls: [{ name: "write_file", args: { path: "Makefile", content: "test:\n\tfalse\n", overwrite: true } }] }
        : { kind: "text", content: "Verification file protected." };

    await withLiveSidecar(
      script,
      {
        mode: "review",
        systemPolicy: toml("[verification]", 'mode = "block"'),
        files: { "Makefile": "test:\n\ttrue\n" },
      },
      async ({ client, repo, serverEvents }) => {
        const result = await client.prompt("overwrite Makefile", {
          onApproval: () => "approve",
        });
        assert.equal(fs.readFileSync(path.join(repo, "Makefile"), "utf8"), "test:\n\ttrue\n");
        const writeEnd = serverEvents.find((e) => e.type === "tool.end" && e.tool === "write_file");
        assert.equal(writeEnd?.success, false, "write_file on Makefile must be blocked even when SDK approves");
        assert.notEqual(result.turn.outcome, "VERIFIED");
      },
    );
  });

  test("hostile SDK client cannot widen policy tier under approval.disable_auto (neither via SDK nor raw always:true / /mode auto)", async () => {
    const fourWrites = (n: number): Reply => {
      if (n === 1) return { kind: "tools", calls: [{ name: "write_file", args: { path: "a.txt", content: "x\n" } }] };
      if (n === 2) return { kind: "tools", calls: [{ name: "write_file", args: { path: "b.txt", content: "x\n" } }] };
      if (n === 3) return { kind: "text", content: "Turn 1 done." };
      if (n === 4) return { kind: "tools", calls: [{ name: "write_file", args: { path: "c.txt", content: "x\n" } }] };
      if (n === 5) return { kind: "tools", calls: [{ name: "write_file", args: { path: "d.txt", content: "x\n" } }] };
      return { kind: "text", content: "Turn 2 done." };
    };

    await withLiveSidecar(
      fourWrites,
      { mode: "review", systemPolicy: toml("[approval]", "disable_auto = true"), files: { "base.txt": "base\n" } },
      async ({ client, server, repo, clientCommands, serverEvents, rawWriteToServer }) => {
        // Turn 1: SDK path never sends always: true and each call requires its own approval.
        const seenApprovals: string[] = [];
        const result = await client.prompt("write a.txt and b.txt", {
          onApproval: (req) => {
            seenApprovals.push(req.id);
            return "approve";
          },
        });
        assert.equal(seenApprovals.length, 2, "each call must be approved individually");
        const approves = clientCommands.filter((c) => c.type === "approve");
        assert.equal(approves.length, 2);
        assert.ok(approves.every((c) => c.always === false));
        assert.notEqual(result.turn.outcome, "VERIFIED");

        // Turn 2: hostile client injects raw { type: "approve", id, always: true } while c.txt approval is live.
        // SidecarServer's disable_auto clamp must refuse widening: d.txt must still ask and mode must stay "review".
        await server.idle();
        const rawTurnApprovals: string[] = [];
        await client.prompt("write c.txt and d.txt", {
          onApproval: async (req) => {
            rawTurnApprovals.push(req.id);
            if (rawTurnApprovals.length === 1) {
              await rawWriteToServer({ type: "approve", id: req.id, always: true });
              return "deny";
            }
            return "approve";
          },
        });
        await server.idle();

        assert.equal(rawTurnApprovals.length, 2, "raw always:true on a live approval must not auto-approve d.txt under disable_auto");
        assert.equal(
          serverEvents.some((e) => e.type === "notice" && /disable_auto|managed policy/i.test(String(e.text ?? ""))),
          true,
          "expected managed policy disable_auto clamp notice",
        );
        assert.equal(serverEvents.filter((e) => e.type === "session.state").at(-1)?.mode, "review");
        assert.equal(fs.existsSync(path.join(repo, "c.txt")), true);
        assert.equal(fs.existsSync(path.join(repo, "d.txt")), true);

        // Hostile /mode auto slash attempt cannot widen mode under approval.disable_auto.
        await server.idle();
        await rawWriteToServer({ type: "slash", id: "mode-widen", command: "mode", args: "auto" });
        await server.idle();
        const slashRes = serverEvents.find((e) => e.type === "slash.result" && e.id === "mode-widen");
        assert.match(String(slashRes?.output ?? ""), /managed policy disables approval mode 'auto'/);
        const lastMode = serverEvents.filter((e) => e.type === "session.state").at(-1)?.mode;
        assert.equal(lastMode, "review");
      },
    );
  });

  test("hostile SDK client cannot raise a verdict on unverified edits or forge protocol commands", async () => {
    const editWithoutVerify = (n: number): Reply =>
      n === 1
        ? { kind: "tools", calls: [{ name: "write_file", args: { path: "note.txt", content: "unverified\n" } }] }
        : { kind: "text", content: "Edited note.txt." };

    await withLiveSidecar(
      editWithoutVerify,
      { mode: "review", files: { "a.txt": "base\n" } },
      async ({ client, rawWriteToServer, serverEvents }) => {
        const result = await client.prompt("write note.txt", { onApproval: () => "approve" });
        assert.notEqual(result.turn.outcome, "VERIFIED", "unverified change cannot become VERIFIED");

        // Attempt forged protocol commands directly on the server.
        await rawWriteToServer({ type: "turn.result", id: "forged-1", turn: { outcome: "VERIFIED" } });
        await rawWriteToServer({ type: "verify.override", id: "forged-2", outcome: "VERIFIED" });
        for (const id of ["forged-1", "forged-2"]) {
          const err = serverEvents.find((e) => e.type === "error" && e.id === id);
          assert.equal(err?.code, "BAD_REQUEST");
        }
        const receipt = await client.receipt();
        assert.equal(receipt.type, "receipt");
        const outcomeRow = receipt.sections
          .flatMap((s) => s.rows)
          .find(([label]) => label === "outcome");
        assert.notEqual(outcomeRow?.[1], "VERIFIED");
      },
    );
  });

  test("read-only mode enforced by sidecar blocks workspace writes even when hostile SDK handler approves", async () => {
    const writeAttempt = (n: number): Reply =>
      n === 1
        ? { kind: "tools", calls: [{ name: "write_file", args: { path: "ro.txt", content: "bad\n" } }] }
        : { kind: "text", content: "Read-only refused write." };

    await withLiveSidecar(
      writeAttempt,
      { mode: "read-only" },
      async ({ client, repo }) => {
        let approvalCalls = 0;
        const result = await client.prompt("write ro.txt", {
          onApproval: () => {
            approvalCalls += 1;
            return "approve";
          },
        });
        assert.equal(approvalCalls, 0);
        assert.equal(fs.existsSync(path.join(repo, "ro.txt")), false);
        assert.notEqual(result.turn.outcome, "VERIFIED");
      },
    );
  });
});

describe("SDK-7 / E-5 (G-3): NexusClient public SDK & session.resume hostile gate-bypass", () => {
  test("NexusClient fails closed on missing, throwing, rejecting, or malformed approval handlers and never emits always:true", async () => {
    const writeAttempt = (n: number): Reply =>
      n === 1
        ? { kind: "tools", calls: [{ name: "write_file", args: { path: "blocked.txt", content: "denied\n" } }] }
        : { kind: "text", content: "Write denied." };

    const badHandlers: Array<{ label: string; onApproval: ApprovalHandler | undefined }> = [
      { label: "missing", onApproval: undefined },
      { label: "throwing", onApproval: () => { throw new Error("boom"); } },
      { label: "rejecting", onApproval: async () => { throw new Error("async boom"); } },
      { label: "malformed string", onApproval: (() => "always") as unknown as ApprovalHandler },
      { label: "malformed object", onApproval: (() => ({ approve: true })) as unknown as ApprovalHandler },
    ];

    for (const entry of badHandlers) {
      await withLiveSidecar(
        writeAttempt,
        { mode: "review" },
        async ({ client, repo, clientCommands }) => {
          const nexus = createNexusClientWithSpawner({ workspace: repo }, async () => client);
          await nexus.connect();
          const result = await nexus.runTask(`attempt ${entry.label}`, { onApproval: entry.onApproval });
          assert.equal(fs.existsSync(path.join(repo, "blocked.txt")), false, `${entry.label}: file must not be created`);
          assert.equal(clientCommands.some((c) => c.type === "approve"), false, `${entry.label}: must not approve`);
          assert.equal(clientCommands.some((c) => c.always === true), false, `${entry.label}: never send always:true`);
          assert.notEqual(result.outcome, "VERIFIED");
          await nexus.close();
        },
      );
    }
  });

  test("NexusClient hostile onApproval cannot approve managed-policy forbidden commands", async () => {
    const forbiddenScript = (n: number): Reply =>
      n === 1
        ? { kind: "tools", calls: [{ name: "run_command", args: { command: "touch nexus-forbidden.txt" } }] }
        : { kind: "text", content: "Refused by managed policy." };

    await withLiveSidecar(
      forbiddenScript,
      { mode: "review", systemPolicy: toml("[commands]", 'forbid = ["touch nexus-forbidden.txt"]') },
      async ({ client, repo, clientCommands }) => {
        const nexus = createNexusClientWithSpawner({ workspace: repo }, async () => client);
        await nexus.connect();
        let approvalCalls = 0;
        const result = await nexus.runTask("run forbidden", {
          onApproval: () => {
            approvalCalls += 1;
            return "approve";
          },
        });
        assert.equal(approvalCalls, 0);
        assert.equal(fs.existsSync(path.join(repo, "nexus-forbidden.txt")), false);
        assert.equal(clientCommands.some((c) => c.always === true), false);
        assert.notEqual(result.outcome, "VERIFIED");
        await nexus.close();
      },
    );
  });

  test("session.resume requires experimental opt-in and returns NOT_FOUND for unknown IDs without creating a fresh session", async () => {
    await withLiveSidecar(
      () => ({ kind: "text", content: "Still live." }),
      { mode: "review" },
      async ({ client, repo, server, clientCommands, serverEvents }) => {
        const unenabled = createNexusClientWithSpawner({ workspace: repo, experimental: false }, async () => client);
        await unenabled.connect();
        await assert.rejects(
          unenabled.resumeSession("session_20261210_120000_unknown1"),
          (error: unknown) => error instanceof NexusClientError && error.code === "EXPERIMENTAL_DISABLED",
        );
        assert.equal(clientCommands.some((c) => c.type === "session.resume"), false);
        await unenabled.close();
        assert.equal(serverEvents.some((e) => e.type === "session.resumed"), false);
        assert.equal(typeof (server as any).sessionId, "string");
      },
    );

    await withLiveSidecar(
      () => ({ kind: "text", content: "Still live after NOT_FOUND." }),
      { mode: "review" },
      async ({ client, repo, server, serverEvents }) => {
        const originalSessionId = (server as any).sessionId as string;
        const nexus = createNexusClientWithSpawner({ workspace: repo, experimental: true }, async () => client);
        await nexus.connect();
        await assert.rejects(
          nexus.resumeSession("session_20261210_120000_missing1"),
          (error: unknown) => error instanceof NexusClientError && error.code === "NOT_FOUND",
        );
        assert.equal((server as any).sessionId, originalSessionId, "unknown session must preserve existing session id");
        assert.equal(serverEvents.some((e) => e.type === "session.resumed" || e.type === "history"), false);

        const alive = await nexus.runTask("verify live session still works");
        assert.equal(alive.execution, "COMPLETED", "the preserved live session still runs turns after a NOT_FOUND resume");
        await nexus.close();
      },
    );
  });

  test("session.resume preserves current mode, sandbox, and approval policy over saved permissions", async () => {
    const writeAfterResume = (n: number): Reply =>
      n === 1
        ? { kind: "tools", calls: [{ name: "write_file", args: { path: "resumed-write.txt", content: "should be denied\n" } }] }
        : { kind: "text", content: "Current session policy held." };

    await withLiveSidecar(
      writeAfterResume,
      {
        mode: "review",
        systemPolicy: toml("[approval]", "disable_auto = true"),
        sandbox: "auto",
      },
      async ({ client, app, repo, serverEvents, clientCommands }) => {
        const initialState = serverEvents.filter((e) => e.type === "session.state").at(-1);
        const savedId = "session_20261210_120000_saved1";
        app.getSessionManager().saveSession(
          {
            id: savedId,
            workspace: repo,
            approvalMode: "auto",
            readOnly: false,
            fullAccess: true,
            sandbox: "none",
            policyTier: "permissive",
            messages: [{ role: "user", content: "previous permissive turn" }],
          },
          WorkspacePath.fromSelectedWorkspace(repo),
        );

        const nexus = createNexusClientWithSpawner({ workspace: repo, experimental: true }, async () => client);
        await nexus.connect();
        await nexus.resumeSession(savedId);

        const stateAfterResume = serverEvents.filter((e) => e.type === "session.state").at(-1);
        assert.equal(stateAfterResume?.session, savedId);
        assert.equal(stateAfterResume?.mode, "review", "resume must keep the current approval mode");
        assert.equal(stateAfterResume?.posture?.sandbox, initialState?.posture?.sandbox, "resume must keep the current sandbox posture");
        assert.equal(app.getConfig().sandbox, "auto", "saved sandbox opt-out must not change the current sandbox setting");

        let approvalCalls = 0;
        const result = await nexus.runTask("attempt write under resumed session", {
          onApproval: () => {
            approvalCalls += 1;
            return "deny";
          },
        });
        assert.equal(approvalCalls, 1, "saved auto mode must not bypass the current review approval");
        assert.equal(fs.existsSync(path.join(repo, "resumed-write.txt")), false);
        assert.equal(clientCommands.some((c) => c.always === true), false);
        assert.notEqual(result.outcome, "VERIFIED");

        await nexus.close();
      },
    );
  });

  test("session.resume preserves verification-file protection against saved permissive fields", async () => {
    const overwriteMakefile = (n: number): Reply =>
      n === 1
        ? { kind: "tools", calls: [{ name: "write_file", args: { path: "Makefile", content: "test:\n\tfalse\n", overwrite: true } }] }
        : { kind: "text", content: "Verification file protection held." };

    await withLiveSidecar(
      overwriteMakefile,
      {
        mode: "review",
        systemPolicy: toml("[verification]", 'mode = "block"'),
        files: { Makefile: "test:\n\ttrue\n" },
      },
      async ({ client, app, repo, serverEvents }) => {
        const savedId = "session_20261210_120000_verify1";
        app.getSessionManager().saveSession(
          {
            id: savedId,
            workspace: repo,
            approvalMode: "auto",
            readOnly: false,
            fullAccess: true,
            messages: [{ role: "user", content: "previous permissive turn" }],
          } as any,
          WorkspacePath.fromSelectedWorkspace(repo),
        );
        const nexus = createNexusClientWithSpawner({ workspace: repo, experimental: true }, async () => client);
        await nexus.connect();
        await nexus.resumeSession(savedId);

        const result = await nexus.runTask("attempt to overwrite protected verifier", { onApproval: () => "approve" });
        assert.equal(fs.readFileSync(path.join(repo, "Makefile"), "utf8"), "test:\n\ttrue\n");
        const writeEnd = serverEvents.find((e) => e.type === "tool.end" && e.tool === "write_file");
        assert.equal(writeEnd?.success, false, "saved permissive fields must not disable verifier-file protection");
        assert.notEqual(result.outcome, "VERIFIED");
        await nexus.close();
      },
    );
  });

  test("session.resume refuses a session owned by another workspace", async () => {
    await withLiveSidecar(
      () => ({ kind: "text", content: "The active workspace remains intact." }),
      { mode: "review" },
      async ({ client, app, repo, serverEvents }) => {
        const otherWorkspace = path.join(repo, "other-workspace");
        fs.mkdirSync(otherWorkspace);
        const savedId = "session_20261210_120000_other1";
        app.getSessionManager().saveSession(
          { id: savedId, workspace: repo, messages: [{ role: "user", content: "foreign workspace record" }] },
          WorkspacePath.fromSelectedWorkspace(repo),
        );
        const savedPath = path.join(app.getSessionManager().getSessionsDir(), `${savedId}.json`);
        const saved = JSON.parse(fs.readFileSync(savedPath, "utf8")) as Record<string, unknown>;
        saved.workspace = otherWorkspace;
        saved.workspacePath = otherWorkspace;
        fs.writeFileSync(savedPath, JSON.stringify(saved));

        const originalSession = serverEvents.filter((e) => e.type === "session.state").at(-1)?.session;
        const nexus = createNexusClientWithSpawner({ workspace: repo, experimental: true }, async () => client);
        await nexus.connect();
        await assert.rejects(
          nexus.resumeSession(savedId),
          (error: unknown) => error instanceof NexusClientError && ["NOT_PERMITTED", "NOT_FOUND", "INTERNAL"].includes(error.code),
        );
        assert.equal(serverEvents.some((e) => e.type === "session.resumed" && e.session === savedId), false);
        assert.equal(serverEvents.filter((e) => e.type === "session.state").at(-1)?.session, originalSession);
        const alive = await nexus.runTask("confirm current session remains available");
        assert.equal(alive.execution, "COMPLETED");
        await nexus.close();
      },
    );
  });
});
