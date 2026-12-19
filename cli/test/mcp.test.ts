/**
 * Persisting an MCP server definition: a server's `env` may carry its own token, so the file is owner-only, and an
 * unparseable existing config is never replaced (that would silently discard every other server).
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getBuildIdentity } from "../src/build_identity.js";
import { McpClientManager, McpConnection, McpServer } from "../src/mcp.js";

const FAKE_SERVER = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const result = msg.method === "initialize"
    ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
    : msg.method === "tools/list" ? { tools: [] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
rl.on("close", () => process.exit(0));
`;

async function withHome(run: (home: string, server: string) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-mcp-home-"));
  const server = path.join(home, "fake-mcp-server.cjs");
  fs.writeFileSync(server, FAKE_SERVER);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const umask = process.umask(0o022);
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  try {
    await run(home, server);
  } finally {
    process.env.HOME = saved.HOME;
    if (saved.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME;
    process.umask(umask);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function configPaths(home: string): { dir: string; file: string } {
  const dir = path.join(home, ".config", "nexus");
  return { dir, file: path.join(dir, "mcp.json") };
}

function connectFake(manager: McpClientManager, server: string) {
  return manager.addServer("fake", {
    command: process.execPath,
    args: [server],
    env: { FAKE_TOKEN: "s3cr3t-value" },
  });
}

describe("MCP server configuration persistence", () => {
  test("writes a server with a token owner-only, keeping other servers", async () => {
    await withHome(async (home, server) => {
      const { dir, file } = configPaths(home);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ mcpServers: { keep: { command: "keep-me" } } }, null, 2));

      const manager = new McpClientManager(home);
      try {
        const result = await connectFake(manager, server);
        assert.equal(result.success, true);

        const mode = fs.statSync(file).mode & 0o777;
        assert.equal(mode, 0o600, `config mode ${mode.toString(8)} leaks a server token to other users`);
        const dirMode = fs.statSync(dir).mode & 0o777;
        assert.equal(dirMode, 0o700, `config directory mode ${dirMode.toString(8)} is not owner-only`);

        const saved = JSON.parse(fs.readFileSync(file, "utf8"));
        assert.equal(saved.mcpServers.keep.command, "keep-me", "an existing server was dropped");
        assert.equal(saved.mcpServers.fake.env.FAKE_TOKEN, "s3cr3t-value");
        assert.equal(result.persisted, true, `persist result: ${JSON.stringify(result)}`);
      } finally {
        manager.shutdownAll();
      }
    });
  });

  test("refuses to replace an unparseable config instead of dropping its servers", async () => {
    await withHome(async (home, server) => {
      const { dir, file } = configPaths(home);
      fs.mkdirSync(dir, { recursive: true });
      // Unquoted value: V8's parse error quotes the surrounding input, including the token, so this discriminates
      // between reporting the path and echoing the parser message.
      const broken = '{ "mcpServers": { "keep": { "command": "keep-me", "env": { "TOKEN": ghp_s3cr3tvalue0123456789 } } } }';
      fs.writeFileSync(file, broken);

      const manager = new McpClientManager(home);
      try {
        const result = await connectFake(manager, server);
        assert.equal(result.success, true, "the connection itself still succeeded");
        assert.equal(result.persisted, false);
        assert.match(result.persistError || "", /not valid JSON|left untouched/i);
        assert.doesNotMatch(result.persistError || "", /ghp_|s3cr3t/, "the parser message echoed config content");
        assert.equal(fs.readFileSync(file, "utf8"), broken, "the unparseable config was overwritten");
      } finally {
        manager.shutdownAll();
      }
    });
  });

  test("creates a fresh home's config directory and file owner-only", async () => {
    await withHome(async (home, server) => {
      const { dir, file } = configPaths(home);
      assert.equal(fs.existsSync(path.dirname(dir)), false, "the test home must not have ~/.config yet");

      const manager = new McpClientManager(home);
      try {
        const result = await connectFake(manager, server);
        assert.equal(result.success, true);
        assert.equal(result.persisted, true, `persist result: ${JSON.stringify(result)}`);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      } finally {
        manager.shutdownAll();
      }
    });
  });

  test("refuses a config whose mcpServers is not an object", async () => {
    await withHome(async (home, server) => {
      const { dir, file } = configPaths(home);
      fs.mkdirSync(dir, { recursive: true });
      const shape = JSON.stringify({ mcpServers: ["not", "a", "map"] });
      fs.writeFileSync(file, shape);

      const manager = new McpClientManager(home);
      try {
        const result = await connectFake(manager, server);
        assert.equal(result.success, true);
        assert.equal(result.persisted, false);
        assert.match(result.persistError || "", /mcpServers is not an object/i);
        assert.equal(fs.readFileSync(file, "utf8"), shape, "a config with an unusable shape was replaced");
      } finally {
        manager.shutdownAll();
      }
    });
  });
});

describe("DR49 MCP transport ownership", () => {
  const command = (source: string) => ({ command: process.execPath, args: ["-e", source] });

  test("decodes split UTF-8 and CRLF frames and drains the final reply before exit", async t => {
    const server = FAKE_SERVER.replace('  const result =', `
      if (msg.method === "tools/call") {
        const frame = Buffer.from(JSON.stringify({jsonrpc:"2.0", id:msg.id, result:{content:[{type:"text", text:"雪🌐"}]}}) + "\\r\\n");
        const begin = frame.indexOf(Buffer.from("雪"));
        const split = begin + msg.params.arguments.at;
        process.stdout.write(frame.subarray(0, split));
        setTimeout(() => process.stdout.write(frame.subarray(split, -1)), 8);
        setTimeout(() => process.stdout.write("\\n", () => {
          if (msg.params.arguments.at === 6) process.exit(0);
        }), 16);
        return;
      }
      const result =`);
    const conn = new McpConnection("split", command(server));
    t.after(() => conn.disconnect());
    assert.equal(await conn.connect(), true);
    for (let at = 1; at <= 6; at++) {
      const reply = await conn.callTool("read", { at }, 1500);
      assert.equal(reply.output, "雪🌐", reply.error);
    }
  });

  test("a lost child settles dispatched calls without waiting for their deadline", async t => {
    const server = FAKE_SERVER.replace('  const result =', '  if (msg.method === "tools/call") process.exit(0); const result =');
    const conn = new McpConnection("exit", command(server));
    t.after(() => conn.disconnect());
    assert.equal(await conn.connect(), true);
    const reply = await conn.callTool("save", {}, 1000);
    assert.equal(reply.outcomeUnknown, true);
    assert.doesNotMatch(reply.error ?? "", /timed out/);
    assert.equal(conn["pendingRequests"].size, 0);
  });

  test("startup drains sustained stderr without parsing it as protocol data", async t => {
    const server = 'require("node:fs").writeFileSync(2, Buffer.alloc(1024 * 1024, 65));\n' + FAKE_SERVER;
    const conn = new McpConnection("logging", command(server));
    t.after(() => conn.disconnect());
    const connecting = conn.connect();
    const timer = setTimeout(() => conn["child"]?.stderr?.resume(), 2000);
    t.after(() => clearTimeout(timer));
    const drained = conn["child"]?.stderr?.readableFlowing;
    assert.equal(await connecting, true);
    assert.equal(drained, true);
  });

  test("failed init closes the attempt, replacement retains the old connection until success", async t => {
    const manager = new McpClientManager(process.cwd());
    const attempts: McpConnection[] = [];
    const original = McpConnection.prototype.connect;
    t.mock.method(McpConnection.prototype, "connect", function (this: McpConnection) {
      attempts.push(this);
      return original.call(this);
    });
    t.after(() => { manager.shutdownAll(); for (const c of attempts) c.disconnect(); });
    const add = (source: string) => manager.addServer("demo", command(source), false);
    assert.equal((await add(FAKE_SERVER)).success, true);
    assert.equal((await add(FAKE_SERVER.replace("id: msg.id, result", "id: msg.id, result: null"))).success, false);
    assert.equal(attempts[0].connected, true);
    assert.equal(attempts[1]["child"] === null, true);
    assert.equal((await add(FAKE_SERVER)).success, true);
    assert.equal(attempts[0].connected, false);
    assert.equal(attempts[2].connected, true);
  });

  test("reload and reuse stay registered for global shutdown and dispose displaced transports once", async t => {
    await withHome(async home => {
      const manager = new McpClientManager(home);
      const counts = [0, 0, 0];
      const add = (i: number) => {
        const conn = new McpConnection("x", command(""));
        t.mock.method(conn, "disconnect", () => { counts[i]++; });
        manager.addConnection("x", conn);
      };
      add(0);
      await manager.loadAndConnect();
      add(1);
      add(2);
      McpClientManager.shutdownAllGlobal();
      McpClientManager.shutdownAllGlobal();
      assert.deepEqual(counts, [1, 1, 1]);
    });
  });

  test("socket close settles a pending effect and stale socket callbacks cannot complete new calls", async t => {
    class Socket {
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (event: {data: string}) => void;
      constructor() { queueMicrotask(() => this.onopen?.()); }
      close() { this.onclose?.(); }
      send(text: string) {
        const msg = JSON.parse(text);
        if (msg.method === "initialize") this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } }) });
      }
    }
    const prior = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: Socket });
    const conn = new McpConnection("socket", { url: "ws://fixture", transport: "websocket" });
    t.after(() => {
      conn.disconnect();
      if (prior) Object.defineProperty(globalThis, "WebSocket", prior);
      else Reflect.deleteProperty(globalThis, "WebSocket");
    });
    assert.equal(await conn.connect(), true);
    const old: Socket = conn["ws"];
    const pending = conn.callTool("save", {}, 500);
    old.close();
    const lost = await pending;
    assert.equal(lost.outcomeUnknown, true);
    assert.doesNotMatch(lost.error ?? "", /timed out/);
    assert.equal(conn.connected, false);
    assert.equal(await conn.connect(), true);
    const next = conn.callTool("save", {}, 500);
    const event = (result: string) => ({ data: JSON.stringify({ jsonrpc: "2.0", id: 4, result }) });
    old.onmessage?.(event("stale"));
    conn["ws"].onmessage(event("fresh"));
    assert.equal((await next).output, "fresh");
  });
});

test("DR49 reconnect discards an incomplete line and decoder state from the old child", async t => {
  const conn = new McpConnection("fresh", {
    command: process.execPath, args: ["-e", FAKE_SERVER.replace('  const result =', `
      if (msg.method === "tools/call") {
        process.stdout.write(Buffer.from([123, 34, 0xe9]), () => process.exit(0));
        return;
      }
      const result =`)],
  });
  t.after(() => conn.disconnect());
  assert.equal(await conn.connect(), true);
  assert.equal((await conn.callTool("read", {}, 1000)).outcomeUnknown, true);
  assert.equal(conn["stdoutBuffer"], "");
  assert.equal(await conn.connect(), true);
});

test("DR49 global shutdown owns pending initialization and prevents late installation", async () => {
  const manager = new McpClientManager(process.cwd());
  const pending = manager.addServer("demo", { command: process.execPath, args: ["-e", FAKE_SERVER] }, false);
  McpClientManager.shutdownAllGlobal();
  assert.equal((await pending).success, false);
  assert.equal(manager["connections"].size, 0);
});

describe("DR50 MCP discovery", () => {
  for (const scenario of ["complete", "cycle", "endless", "failure", "malformed"]) {
    test("independent inventories: " + scenario, async t => {
      const conn = new McpConnection("inventory", { url: "http://fixture", transport: "http" });
      const manager = new McpClientManager(process.cwd());
      t.after(() => manager.shutdownAll());
      const calls: Record<string, unknown[]> = { tools: [], resources: [], prompts: [] };
      t.mock.method(conn, "sendNotification", () => {});
      t.mock.method(conn, "sendRequest", async (method: string, params: {cursor?: string}) => {
        if (method === "initialize") return { capabilities: { tools: {}, resources: {}, prompts: {} } };
        const kind = method.split("/")[0];
        const page = calls[kind].push(params.cursor);
        if (kind === "tools" && page > 1) {
          if (scenario === "failure") throw new Error("unavailable");
          if (scenario === "malformed") return { tools: "invalid" };
          if (scenario === "cycle") return { tools: [], nextCursor: "tools-1" };
          if (scenario === "endless") {
            if (page > 101) throw new Error("test safety stop");
            return { tools: [], nextCursor: kind + "-" + page };
          }
        }
        return {
          [kind]: page === 2 ? [] : [{ name: kind + page, uri: "fixture:" + page, inputSchema: { type: "object" } }],
          ...(page < 3 ? { nextCursor: kind + "-" + page } : {}),
        };
      });
      assert.ok(await conn.connect());
      manager.addConnection("inventory", conn);
      assert.deepEqual(calls.resources, [undefined, "resources-1", "resources-2"]);
      assert.deepEqual(calls.prompts, [undefined, "prompts-1", "prompts-2"]);
      assert.equal(conn.getResources().length, 2);
      assert.equal(conn.getPrompts().length, 2);
      assert.equal(calls.tools.length, scenario === "complete" ? 3 : scenario === "endless" ? 100 : 2);
      assert.equal(conn.getTools().length, scenario === "complete" ? 2 : 0);
      assert.deepEqual(manager.listServers()[0].discoveryIncomplete, scenario === "complete" ? undefined : ["tools"]);
    });
  }

  for (const terminal of [null, ""]) {
    test("a " + JSON.stringify(terminal) + " nextCursor on the last page ends the list", async t => {
      const conn = new McpConnection("terminal", { url: "http://fixture", transport: "http" });
      const manager = new McpClientManager(process.cwd());
      t.after(() => manager.shutdownAll());
      const calls: Record<string, unknown[]> = { tools: [], resources: [], prompts: [] };
      t.mock.method(conn, "sendNotification", () => {});
      t.mock.method(conn, "sendRequest", async (method: string, params: {cursor?: string}) => {
        if (method === "initialize") return { capabilities: { tools: {}, resources: {}, prompts: {} } };
        const kind = method.split("/")[0];
        const page = calls[kind].push(params.cursor);
        return {
          [kind]: [{ name: kind + page, uri: "fixture:" + page, inputSchema: { type: "object" } }],
          nextCursor: page < 2 ? kind + "-" + page : terminal,
        };
      });
      assert.ok(await conn.connect());
      manager.addConnection("terminal", conn);
      assert.deepEqual(calls.tools, [undefined, "tools-1"]);
      assert.equal(conn.getTools().length, 2);
      assert.equal(conn.getResources().length, 2);
      assert.equal(conn.getPrompts().length, 2);
      assert.equal(manager.listServers()[0].discoveryIncomplete, undefined);
    });
  }

  test("a non-string, non-null nextCursor is malformed", async t => {
    const conn = new McpConnection("badcursor", { url: "http://fixture", transport: "http" });
    const manager = new McpClientManager(process.cwd());
    t.after(() => manager.shutdownAll());
    t.mock.method(conn, "sendNotification", () => {});
    t.mock.method(conn, "sendRequest", async (method: string) => {
      if (method === "initialize") return { capabilities: { tools: {} } };
      return { tools: [{ name: "t", inputSchema: { type: "object" } }], nextCursor: 7 };
    });
    assert.ok(await conn.connect());
    manager.addConnection("badcursor", conn);
    assert.equal(conn.getTools().length, 0);
    assert.deepEqual(manager.listServers()[0].discoveryIncomplete, ["tools"]);
  });

  test("ordered text, empty and binary resources", async t => {
    const conn = new McpConnection("resource", {});
    const text = { uri: "a", text: "first" };
    const second = { uri: "b", text: "second" };
    const blob = { uri: "c", blob: "AAE=" };
    let contents: unknown[] = [];
    t.mock.method(conn, "sendRequest", async () => ({ contents }));
    for (const [items, expected] of [
      [[text], "first"], [[{ text: "" }], ""], [[blob], "AAE="],
      [[text, second], JSON.stringify([text, second])],
      [[text, blob, second], JSON.stringify([text, blob, second])],
    ] as const) {
      contents = [...items];
      assert.equal(await conn.readResource("a"), expected);
    }
  });

  test("client and server advertise the running build", async t => {
    const server = new McpServer(process.cwd());
    t.after(() => server.shutdown());
    const conn = new McpConnection("identity", { url: "http://fixture", transport: "http" });
    t.after(() => conn.disconnect());
    const version = getBuildIdentity().version;
    let clientVersion: string | undefined;
    let serverVersion: string | undefined;
    t.mock.method(conn, "sendNotification", () => {});
    t.mock.method(conn, "sendRequest", async (method: string, params: {clientInfo: {version: string}}) => {
      if (method !== "initialize") return {};
      clientVersion = params.clientInfo.version;
      const response = await server.handleMessage({ jsonrpc: "2.0", id: 1, method, params });
      serverVersion = response.result.serverInfo.version;
      return response.result;
    });
    assert.ok(await conn.connect());
    assert.equal(serverVersion, version);
    assert.equal(clientVersion, version);
  });
});

for (const order of [["alpha", "alpha__beta"], ["alpha__beta", "alpha"]]) {
  test("DR51 route by owner in order " + order.join(", "), async t => {
    const manager = new McpClientManager(process.cwd());
    t.after(() => manager.shutdownAll());
    const calls: string[] = [];
    const ambiguous = "mcp__alpha__beta__echo";
    const connections = new Map<string, McpConnection>();
    for (const owner of order) {
      const c = new McpConnection(owner, { command: "fixture" });
      c.connected = true;
      connections.set(owner, c);
      c.getTools().push({ name: owner === "alpha" ? "beta__echo" : "echo" }, { name: "unique" });
      c.getResources().push({ name: "note", uri: "test://note" });
      c.getPrompts().push({ name: "intro" });
      t.mock.method(c, "callTool", async () => { calls.push(owner); return { success: true, output: owner }; });
      t.mock.method(c, "readResource", async () => { calls.push(owner); return owner; });
      t.mock.method(c, "getPrompt", async () => { calls.push(owner); return { description: owner, messages: [] }; });
      manager.addConnection(owner, c);
    }
    assert.equal(manager.isMcpTool(ambiguous), false);
    assert.equal(manager.getToolServer(ambiguous), undefined);
    assert.ok(!manager.getToolDefinitions().some(d => d.function.name === ambiguous));
    assert.match((await manager.executeMcpTool(ambiguous, {})).error ?? "", /ambiguous/i);
    assert.match((await manager.readResource("test://note")).error ?? "", /ambiguous/i);
    assert.match((await manager.getPrompt("intro")).error ?? "", /ambiguous/i);
    assert.equal((await manager.readResource("test://note", "absent")).success, false);
    assert.equal((await manager.getPrompt("intro", {}, "absent")).success, false);
    assert.deepEqual(calls, []);
    const { EXTENSION_HANDLERS } = await import("../src/slash/extension_commands.js");
    const host = { app: { getAgent: () => ({ initExtensibility: async () => {}, getMcpManager: () => manager }) } };
    const invoke = (args: string) => EXTENSION_HANDLERS.mcp({
      host: host as unknown as import("../src/slash/catalog.js").SlashHost, args, signal: new AbortController().signal,
    });
    for (const owner of order) {
      assert.equal((await manager.executeMcpTool("mcp__" + owner + "__unique", {})).output, owner);
      assert.equal((await manager.readResource("test://note", owner)).content, owner);
      assert.equal((await manager.getPrompt("intro", {}, owner)).description, owner);
      await invoke("resource --server " + owner + " test://note");
      await invoke("prompt --server " + owner + " intro");
      assert.deepEqual(calls.splice(0), Array(5).fill(owner));
    }
    const first = connections.get(order[0])!;
    await manager.loadAndConnect();
    first.connected = true;
    manager.addConnection(order[0], first);
    assert.equal((await manager.executeMcpTool(ambiguous, {})).output, order[0]);
    assert.equal((await manager.readResource("test://note")).content, order[0]);
    assert.equal((await manager.getPrompt("intro")).description, order[0]);
    assert.deepEqual(calls, Array(3).fill(order[0]));
  });
}
