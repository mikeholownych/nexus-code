import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { SidecarClient, type SidecarChild, type SpawnSidecarOptions } from "../src/sidecar_client.js";
import { createNexusClientWithSpawner, NexusClient, NexusClientError, type TurnEvent } from "../src/nexus_client.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

type Say = (event: Record<string, unknown>) => Promise<void>;
type CommandHook = (command: { type: string; id: string }, raw: (text: string) => void) => void;
function fixture(initialized: Record<string, unknown> = {}, hello: Record<string, unknown> = {}, onInit?: (command: { type: string; id: string }, say: Say, raw: (text: string) => void) => void, onCommand?: CommandHook) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const process_ = new EventEmitter();
  let written = "";
  stdin.on("data", (chunk) => { written += chunk; });
  const child = {
    pid: 4000,
    stdin,
    stdout,
    stderr,
    kill: () => true,
    once: (name: string, listener: (...args: any[]) => void) => process_.once(name, listener),
  } as unknown as SidecarChild;
  const commands = () => written.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const say = async (event: Record<string, unknown>) => {
    stdout.write(`${JSON.stringify({ v: 1, ...event })}\n`);
    await tick();
  };
  const sidecar = new SidecarClient(child);
  let commandText = "";
  stdin.on("data", (chunk) => {
    commandText += chunk.toString();
    for (const line of commandText.split("\n").slice(0, -1)) {
      const command = JSON.parse(line);
      onCommand?.(command, (text) => { stdout.write(text); });
      if (command.type === "initialize" && onInit) onInit(command, say, (text) => { stdout.write(text); });
      else if (command.type === "initialize") void say({ type: "initialized", id: command.id, protocol: 1, capabilities: [], experimental: [], ...initialized });
      if (command.type === "shutdown") setImmediate(() => process_.emit("exit", 0, null));
    }
    commandText = commandText.slice(commandText.lastIndexOf("\n") + 1);
  });
  const client: NexusClient = createNexusClientWithSpawner({ workspace: "/w" }, async (_opts: SpawnSidecarOptions) => {
    await say({ type: "hello", protocol: 1, pid: 4000, commands: [], ...hello });
    return sidecar;
  });
  return {
    client,
    commands,
    say,
    raw: (text: string) => { stdout.write(text); },
    sidecar,
    listeners: () => {
      const emitter = (sidecar as unknown as { emitter: EventEmitter }).emitter;
      return { event: emitter.listenerCount("event"), protocolError: emitter.listenerCount("protocol-error") };
    },
    exit: async () => { process_.emit("exit", 1, null); await tick(); },
  };
}

const resultEvent = (turnId: string, turn: Record<string, unknown> = {}) => ({
  type: "turn.result", turn_id: turnId, heading: "Done", line: "result text", saved: true,
  model_summary: null, turn: { execution: "INTERRUPTED", outcome: "NOT_ESTABLISHED", ...turn },
});

test("runTask copies every sidecar execution and outcome combination unchanged", async (t) => {
  const executions = ["COMPLETED", "INTERRUPTED", "FAILED", "BLOCKED", "LIMIT_REACHED"];
  const outcomes = ["VERIFIED", "REGRESSION_FREE", "UNVERIFIED", "NOT_ESTABLISHED", "NOT_REQUIRED"];
  for (const execution of executions) {
    for (const outcome of outcomes) {
      await t.test(`${execution}/${outcome}`, async () => {
  const f = fixture();
  await f.client.connect();
  const running = f.client.runTask("do work");
  await tick();
  const prompt = f.commands().find((command) => command.type === "prompt.submit");
  assert.ok(prompt);
  await f.say(resultEvent(prompt.id, { execution, outcome }));
  const result = await running;
  assert.equal(result.execution, execution);
  assert.equal(result.outcome, outcome);
  assert.equal(result.finalResponse, "result text");
  assert.equal(result.turnId, prompt.id);
  await f.client.close();
      });
    }
  }
});

test("runTask is single-flight and cancel resolves with the sidecar interrupted result", async () => {
  const f = fixture();
  await f.client.connect();
  const running = f.client.runTask("do work");
  await tick();
  const prompt = f.commands().find((command) => command.type === "prompt.submit");
  await assert.rejects(f.client.runTask("second"), (error: unknown) => error instanceof NexusClientError && error.code === "BUSY");
  f.client.cancel();
  await tick();
  assert.ok(f.commands().some((command) => command.type === "cancel"));
  await f.say(resultEvent(prompt.id));
  assert.equal((await running).execution, "INTERRUPTED");
  await f.client.close();
});

test("runTask and streamTurns reject each other with BUSY while one turn is active", async (t) => {
  const cases = [
    { name: "runTask then streamTurns", first: "runTask", second: "streamTurns" },
    { name: "streamTurns then runTask", first: "streamTurns", second: "runTask" },
    { name: "streamTurns then streamTurns", first: "streamTurns", second: "streamTurns" },
  ] as const;
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const f = fixture();
      await f.client.connect();
      const firstIterator = scenario.first === "streamTurns"
        ? f.client.streamTurns("first")[Symbol.asyncIterator]()
        : undefined;
      const firstTask = scenario.first === "runTask" ? f.client.runTask("first") : undefined;
      const firstRead = firstIterator?.next();
      await tick();
      const prompt = f.commands().find((command) => command.type === "prompt.submit");
      assert.ok(prompt);

      const second = scenario.second === "runTask"
        ? f.client.runTask("second")
        : f.client.streamTurns("second")[Symbol.asyncIterator]().next();
      await assert.rejects(second, (error: unknown) => error instanceof NexusClientError && error.code === "BUSY");
      assert.equal(f.commands().filter((command) => command.type === "prompt.submit").length, 1);

      await f.say(resultEvent(prompt.id));
      if (firstTask) await firstTask;
      if (firstRead) {
        assert.equal((await firstRead).value?.type, "turn.result");
        assert.equal((await firstIterator?.next()).done, true);
      }
      await f.client.close();
    });
  }
});

test("an already-aborted turn rejects before writing a prompt", async () => {
  const f = fixture();
  await f.client.connect();
  await assert.rejects(f.client.runTask("do work", { signal: AbortSignal.abort() }),
    (error: unknown) => error instanceof NexusClientError && error.code === "ABORTED");
  assert.equal(f.commands().some((command) => command.type === "prompt.submit"), false);
  await f.client.close();
});

test("approval callback only permits exact approve and never sends always true", async () => {
  const f = fixture();
  await f.client.connect();
  const running = f.client.runTask("do work", { onApproval: () => "approve" });
  await tick();
  const prompt = f.commands().find((command) => command.type === "prompt.submit");
  await f.say({ type: "approval.request", id: "approval-1", turn_id: prompt.id, tool: "run_command", subject: "x", preview: "x", review: { kind: "command", command: "echo x" } });
  await tick();
  assert.deepEqual(f.commands().find((command) => command.type === "approve"), { v: 1, type: "approve", id: "approval-1", always: false });
  await f.say(resultEvent(prompt.id));
  await running;
  await f.client.close();
});

test("missing, throwing, rejected and non-approve handlers deny", async (t) => {
  const handlers = [undefined, () => { throw new Error("no"); }, async () => { throw new Error("no"); }, () => "approve-ish"] as const;
  for (const handler of handlers) {
    await t.test(String(handler), async () => {
      const f = fixture();
      await f.client.connect();
      const running = f.client.runTask("do work", handler ? { onApproval: handler as any } : {});
      await tick();
      const prompt = f.commands().find((command) => command.type === "prompt.submit");
      await f.say({ type: "approval.request", id: "approval-2", turn_id: prompt.id, tool: "run_command", subject: "x", preview: "x", review: { kind: "command", command: "echo x" } });
      await tick();
      assert.ok(f.commands().some((command) => command.type === "deny" && command.id === "approval-2"));
      await f.say(resultEvent(prompt.id));
      await running;
      await f.client.close();
    });
  }
});

test("approval callbacks are serialized and an aborted callback denies before the cancelled result", async () => {
  const f = fixture();
  await f.client.connect();
  let release!: () => void;
  const first = new Promise<void>((resolve) => { release = resolve; });
  const called: string[] = [];
  const abort = new AbortController();
  const running = f.client.runTask("do work", {
    signal: abort.signal,
    onApproval: async (request) => {
      called.push(request.id);
      if (request.id === "approval-1") await first;
      return "approve";
    },
  });
  await tick();
  const prompt = f.commands().find((command) => command.type === "prompt.submit");
  const approval = (id: string) => ({ type: "approval.request", id, turn_id: prompt.id, tool: "run_command", subject: "x", preview: "x", review: { kind: "command", command: "echo x" } });
  await f.say(approval("approval-1"));
  await f.say(approval("approval-2"));
  assert.deepEqual(called, ["approval-1"]);
  abort.abort();
  await tick();
  assert.ok(f.commands().some((command) => command.type === "cancel"));
  release();
  await tick();
  assert.deepEqual(called, ["approval-1"]);
  assert.ok(f.commands().some((command) => command.type === "deny" && command.id === "approval-1"));
  assert.ok(f.commands().some((command) => command.type === "deny" && command.id === "approval-2"));
  await f.say(resultEvent(prompt.id));
  await running;
  await f.client.close();
});

test("streamTurns preserves event order and ends at turn.result", async () => {
  const f = fixture();
  await f.client.connect();
  const stream = f.client.streamTurns("do work");
  const iterator = stream[Symbol.asyncIterator]();
  const first = iterator.next();
  await tick();
  const prompt = f.commands().find((command) => command.type === "prompt.submit");
  await f.say({ type: "assistant.delta", turn_id: prompt.id, text: "hello" });
  await f.say(resultEvent(prompt.id));
  await f.say({ type: "assistant.delta", turn_id: prompt.id, text: "after result" });
  assert.equal((await first).value?.type, "assistant.delta");
  assert.equal((await iterator.next()).value?.type, "turn.result");
  assert.equal((await iterator.next()).done, true);
  assert.equal((f.sidecar as unknown as { emitter: EventEmitter }).emitter.listenerCount("event"), 0);
  await f.client.close();
});

test("streamTurns cancels when the consumer exits before turn.result", async () => {
  const f = fixture();
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const first = iterator.next();
  await tick();
  const prompt = f.commands().find((command) => command.type === "prompt.submit");
  await f.say({ type: "assistant.delta", turn_id: prompt.id, text: "hello" });
  assert.equal((await first).value?.type, "assistant.delta");
  await iterator.return?.();
  assert.ok(f.commands().some((command) => command.type === "cancel"));
  assert.equal((f.sidecar as unknown as { emitter: EventEmitter }).emitter.listenerCount("event"), 0);
  await f.say(resultEvent(prompt.id));
  await f.client.close();
});

test("streamTurns fails closed and cancels when its bounded buffer overflows", async () => {
  const f = fixture();
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const first = iterator.next();
  await tick();
  const prompt = f.commands().find((command) => command.type === "prompt.submit");
  await f.say({ type: "assistant.delta", turn_id: prompt.id, text: "first" });
  assert.equal((await first).value?.type, "assistant.delta");
  for (let i = 0; i < 257; i += 1) {
    await f.say({ type: "assistant.delta", turn_id: prompt.id, text: String(i) });
  }
  await assert.rejects(iterator.next(), (error: unknown) => error instanceof NexusClientError && error.code === "PROTOCOL_ERROR");
  assert.ok(f.commands().some((command) => command.type === "cancel"));
  await f.say(resultEvent(prompt.id));
  await f.client.close();
});

test("runTask propagates a sidecar exit as CHILD_EXITED", async () => {
  const f = fixture();
  await f.client.connect();
  const pending = f.client.runTask("do work");
  const rejected = assert.rejects(pending, (error: unknown) => error instanceof NexusClientError && error.code === "CHILD_EXITED");
  await tick();
  await f.exit();
  await rejected;
});

test("streamTurns propagates sidecar failure, removes its listener, and releases the turn slot", async () => {
  const f = fixture();
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const pending = iterator.next();
  const rejected = assert.rejects(pending, (error: unknown) => error instanceof NexusClientError && error.code === "CHILD_EXITED");
  await tick();
  await f.exit();
  await rejected;
  assert.equal((f.sidecar as unknown as { emitter: EventEmitter }).emitter.listenerCount("event"), 0);
  await tick();
  assert.equal((f.client as unknown as { activeTurn: boolean }).activeTurn, false);
  await assert.rejects(f.client.runTask("after exit"),
    (error: unknown) => error instanceof NexusClientError && error.code === "CHILD_EXITED");
});

test("connect fails closed on a missing, non-integer or out-of-range protocol and on a malformed experimental list", async (t) => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["missing protocol", { protocol: undefined }],
    ["null protocol", { protocol: null }],
    ["string protocol", { protocol: "1" }],
    ["fractional protocol", { protocol: 1.5 }],
    ["out-of-range protocol", { protocol: 99 }],
    ["string experimental", { experimental: "abc" }],
    ["non-string experimental entry", { experimental: [1] }],
  ];
  for (const [name, initialized] of cases) {
    await t.test(name, async () => {
      const f = fixture(initialized);
      await assert.rejects(f.client.connect(), (error: unknown) => error instanceof NexusClientError && error.code === "PROTOCOL_ERROR");
    });
  }
});

test("a stream read to completion frees the turn slot before the loop returns", async () => {
  const f = fixture();
  await f.client.connect();
  const drained = (async () => { for await (const event of f.client.streamTurns("first")) void event; })();
  await tick();
  const first = f.commands().find((command) => command.type === "prompt.submit");
  assert.ok(first);
  await f.say(resultEvent(first.id));
  await drained;
  const second = f.client.runTask("second");
  await tick();
  const submits = f.commands().filter((command) => command.type === "prompt.submit");
  assert.equal(submits.length, 2, "the follow-up turn must be submitted, not rejected as BUSY");
  await f.say(resultEvent(submits[1].id));
  assert.equal((await second).execution, "INTERRUPTED");
  await f.client.close();
});

test("deliverable identity is captured at connection and every result owns its copy", async () => {
  const f = fixture();
  const files = ["first.txt"];
  let forwarded: readonly string[] | undefined;
  const options = { workspace: "/w", deliverableFiles: files };
  const client = createNexusClientWithSpawner(options, async opts => {
    forwarded = opts.deliverableFiles;
    return f.sidecar;
  });
  await client.connect();
  options.deliverableFiles = ["next.txt"];
  files[0] = "changed.txt";
  assert.deepEqual(forwarded, ["first.txt"]);
  const run = async () => {
    const pending = client.runTask("work");
    await tick();
    const command = f.commands().filter(c => c.type === "prompt.submit").at(-1);
    await f.say(resultEvent(command.id));
    return pending;
  };
  const first = await run();
  assert.deepEqual(first.deliverableFiles, ["first.txt"]);
  first.deliverableFiles.push("other.txt");
  assert.deepEqual((await run()).deliverableFiles, ["first.txt"]);
  await client.close();
  const absent = fixture();
  await absent.client.connect();
  const pending = absent.client.runTask("work");
  await tick();
  await absent.say(resultEvent(absent.commands().find(c => c.type === "prompt.submit").id));
  assert.deepEqual((await pending).deliverableFiles, []);
  await absent.client.close();
});

test("gate inspection during a turn requires a valid versioned result", async () => {
  const f = fixture();
  await f.say({ type: "hello", protocol: 1, pid: 4000, commands: [], capabilities: ["gate.status"] });
  await f.client.connect();
  const turn = f.client.runTask("work");
  await tick();
  const gate = { schema_version: 1, valid: false, reason: "absent", branch: null, head: null, tree: null, checked_at: "now" };
  for (const status of [undefined, { ...gate, valid: "false" }, { ...gate, schema_version: 2 }, gate, { ...gate, valid: true, reason: "match" }]) {
    const pending = f.client.gateStatus({ cwd: "/w" });
    const result = pending.then(v => v, e => e);
    const command = f.commands().filter(c => c.type === "gate.status").at(-1);
    await f.say({ type: "gate.status.result", id: command.id, status });
    const value = await result;
    if (status && typeof status.valid === "boolean" && status.schema_version === 1) assert.deepEqual(value, status);
    else assert.ok(value instanceof NexusClientError && value.code === "PROTOCOL_ERROR");
  }
  await f.say(resultEvent(f.commands().find(c => c.type === "prompt.submit").id));
  await turn;
  await f.client.close();
});

const submitted = (f: ReturnType<typeof fixture>) => f.commands().find((command) => command.type === "prompt.submit");
const isCode = (code: string) => (error: unknown) => error instanceof NexusClientError && error.code === code;
const delta = (turnId: string, text: string) => ({ type: "assistant.delta", turn_id: turnId, text });
const activeStream = async (f: ReturnType<typeof fixture>) => {
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const first = iterator.next();
  await tick();
  const prompt = f.commands().find((command) => command.type === "prompt.submit");
  assert.ok(prompt);
  return { iterator, first, turnId: prompt.id as string };
};

test("streamTurns yields only the submitted turn: a stale delta and result for another turn are dropped", async () => {
  const f = fixture();
  const { iterator, first, turnId } = await activeStream(f);
  await f.say(delta("lib-99", "stale"));
  await f.say(resultEvent("lib-99"));
  await f.say(delta(turnId, "real"));
  await f.say(resultEvent(turnId, { execution: "COMPLETED", outcome: "VERIFIED" }));
  const seen: TurnEvent[] = [];
  const head = await first;
  if (!head.done) seen.push(head.value);
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) seen.push(next.value);
  assert.deepEqual(seen.map((event) => [event.type, "turn_id" in event ? event.turn_id : undefined]), [["assistant.delta", turnId], ["turn.result", turnId]]);
  assert.equal(seen[0].type === "assistant.delta" ? seen[0].text : undefined, "real");
  assert.equal(f.commands().some((command) => command.type === "cancel"), false);
  await f.client.close();
});

test("streamTurns ignores a late duplicate result and the client is reusable for the next turn", async () => {
  const f = fixture();
  const { iterator, first, turnId } = await activeStream(f);
  await f.say(resultEvent(turnId, { execution: "COMPLETED", outcome: "VERIFIED" }));
  assert.equal((await first).value?.type, "turn.result");
  assert.equal((await iterator.next()).done, true);
  await f.say(resultEvent(turnId));
  const second = f.client.runTask("again");
  await tick();
  const submits = f.commands().filter((command) => command.type === "prompt.submit");
  assert.equal(submits.length, 2);
  await f.say(resultEvent(turnId));
  await f.say(resultEvent(submits[1].id, { execution: "COMPLETED", outcome: "VERIFIED" }));
  const result = await second;
  assert.equal(result.turnId, submits[1].id);
  assert.equal(result.execution, "COMPLETED");
  await f.client.close();
});

test("streamTurns neither yields nor answers an approval request that belongs to another turn", async () => {
  const f = fixture();
  const { iterator, first, turnId } = await activeStream(f);
  await f.say({ type: "approval.request", id: "approval-x", turn_id: "lib-99", tool: "run_command", subject: "x", preview: "x", review: { kind: "command", command: "echo x" } });
  await f.say({ type: "error", id: "lib-99", code: "NOT_FOUND", message: "other request" });
  await f.say(delta(turnId, "mine"));
  assert.equal((await first).value?.type, "assistant.delta");
  await f.say(resultEvent(turnId));
  assert.equal((await iterator.next()).value?.type, "turn.result");
  assert.equal((await iterator.next()).done, true);
  assert.ok(f.commands().some((command) => command.type === "deny" && command.id === "approval-x"));
  await f.client.close();
});

test("gate inspection replies and errors reach only their caller and use no stream buffer", async (t) => {
  for (const outcome of ["success", "failure"] as const) {
    await t.test(outcome, async () => {
      const f = fixture({}, { capabilities: ["gate.status"] });
      const { iterator, first, turnId } = await activeStream(f);
      const gateReply = async () => {
        const gate = f.commands().filter((command) => command.type === "gate.status").at(-1);
        await f.say(outcome === "success"
          ? { type: "gate.status.result", id: gate.id, status: { schema_version: 1, valid: false, reason: "absent", branch: null, head: null, tree: null, checked_at: "now" } }
          : { type: "error", id: gate.id, code: "NOT_FOUND", message: "no such workspace" });
      };
      const inspect = async () => {
        const pending = f.client.gateStatus({ cwd: "/w" });
        const settled = pending.then(() => "resolved", (error: unknown) => (error instanceof NexusClientError ? error.code : "other"));
        await tick();
        await gateReply();
        assert.equal(await settled, outcome === "success" ? "resolved" : "NOT_FOUND");
      };
      await inspect(); // before the first delta
      await f.say(delta(turnId, "d0"));
      const head = await first;
      assert.deepEqual([head.value?.type, head.value?.type === "assistant.delta" ? head.value.text : undefined], ["assistant.delta", "d0"]);
      await inspect(); // between deltas
      for (let i = 0; i < 255; i += 1) await f.say(delta(turnId, `d${i + 1}`));
      for (let i = 0; i < 20; i += 1) await inspect();
      await f.say(resultEvent(turnId));
      const rest: string[] = [];
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value.type);
      assert.equal(rest.length, 256, "255 deltas plus the result; no gate reply and no overflow");
      assert.equal(rest.filter((type) => type !== "assistant.delta" && type !== "turn.result").length, 0);
      assert.equal(f.commands().some((command) => command.type === "cancel"), false);
      await f.client.close();
    });
  }
});

const goodResult = (turnId: string) => resultEvent(turnId, { execution: "COMPLETED", outcome: "VERIFIED" });
const badLines: Array<[string, () => string]> = [
  ["invalid JSON", () => "this is not json\n"],
  ["a line without a type", () => "{\"v\":1,\"text\":\"x\"}\n"],
  ["an event of another protocol version", () => "{\"v\":2,\"type\":\"notice\",\"text\":\"x\"}\n"],
];

test("runTask rejects with PROTOCOL_ERROR when a line is discarded, even if a valid result follows", async (t) => {
  for (const [name, line] of badLines) {
    await t.test(name, async () => {
      const f = fixture();
      await f.client.connect();
      const running = f.client.runTask("do work");
      const rejected = assert.rejects(running, isCode("PROTOCOL_ERROR"));
      await tick();
      const prompt = submitted(f);
      f.raw(line());
      await rejected;
      assert.equal(f.commands().filter((command) => command.type === "cancel").length, 1);
      assert.deepEqual(f.listeners(), { event: 0, protocolError: 0 });
      await f.say(goodResult(prompt.id));
      const next = f.client.runTask("after");
      await tick();
      const submits = f.commands().filter((command) => command.type === "prompt.submit");
      assert.equal(submits.length, 2, "the settled turn frees the slot");
      await f.say(goodResult(submits[1].id));
      assert.equal((await next).execution, "COMPLETED");
      await f.client.close();
    });
  }
});

test("runTask rejects when an oversized line is discarded", async () => {
  const f = fixture();
  await f.client.connect();
  const rejected = assert.rejects(f.client.runTask("do work"), isCode("PROTOCOL_ERROR"));
  await tick();
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  for (let sent = 0; sent <= 16 * 1024 * 1024; sent += chunk.length) f.raw(chunk.toString());
  f.raw("\n");
  await rejected;
  await f.say(goodResult(submitted(f).id));
  await f.client.close();
});

test("streamTurns settles a pending read with PROTOCOL_ERROR on a discarded line and cleans up", async () => {
  const f = fixture();
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const read = iterator.next();
  const rejected = assert.rejects(read, isCode("PROTOCOL_ERROR"));
  await tick();
  f.raw("not json\n");
  await rejected;
  assert.equal(f.commands().filter((command) => command.type === "cancel").length, 1);
  assert.deepEqual(f.listeners(), { event: 0, protocolError: 0 });
  await f.say(goodResult(submitted(f).id));
  await f.client.close();
});

test("streamTurns yields the events before a discarded line, then fails", async () => {
  const f = fixture();
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const first = iterator.next();
  await tick();
  const prompt = submitted(f);
  await f.say(delta(prompt.id, "kept"));
  assert.equal((await first).value?.type, "assistant.delta");
  f.raw("not json\n");
  await assert.rejects(iterator.next(), isCode("PROTOCOL_ERROR"));
  await f.say(goodResult(prompt.id));
  await f.client.close();
});

const brokenResults: Array<[string, Record<string, unknown>]> = [
  ["an empty object for the turn", { turn: {} }],
  ["a missing turn", { turn: undefined }],
  ["a non-object turn", { turn: "COMPLETED" }],
  ["a missing execution", { turn: { outcome: "VERIFIED" } }],
  ["a missing outcome", { turn: { execution: "COMPLETED" } }],
  ["a wrong-typed execution", { turn: { execution: 3, outcome: "VERIFIED" } }],
  ["an unsupported outcome", { turn: { execution: "COMPLETED", outcome: "MOSTLY_VERIFIED" } }],
  ["an unsupported execution", { turn: { execution: "PAUSED", outcome: "VERIFIED" } }],
  ["a non-string line", { line: 7 }],
  ["a non-string receipt id", { receipt_id: 7 }],
  ["a non-object usage", { usage: "lots" }],
  ["a null heading", { heading: null }],
  ["a missing heading", { heading: undefined }],
  ["a non-boolean saved", { saved: "yes" }],
  ["a numeric model_summary", { model_summary: 5 }],
  ["a model_summary without text", { model_summary: { notes: "n" } }],
  ["string token counts", { usage: { inputTokens: "1", outputTokens: 2 } }],
  ["an array for output tokens", { usage: { inputTokens: 1, outputTokens: [2] } }],
  ["a non-numeric cost", { usage: { costUsd: "free" } }],
];

test("runTask rejects a turn.result whose required fields are missing or unsupported", async (t) => {
  for (const [name, patch] of brokenResults) {
    await t.test(name, async () => {
      const f = fixture();
      await f.client.connect();
      const running = f.client.runTask("do work");
      const rejected = assert.rejects(running, isCode("PROTOCOL_ERROR"));
      await tick();
      await f.say({ ...goodResult(submitted(f).id), ...patch });
      await rejected;
      await f.client.close();
    });
  }
});

test("streamTurns never yields a malformed turn.result", async (t) => {
  for (const [name, patch] of brokenResults) {
    await t.test(name, async () => {
      const f = fixture();
      await f.client.connect();
      const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
      const read = iterator.next();
      const rejected = assert.rejects(read, isCode("PROTOCOL_ERROR"));
      await tick();
      await f.say({ ...goodResult(submitted(f).id), ...patch });
      await rejected;
      await f.client.close();
    });
  }
});

test("a malformed approval for a foreign turn does not fail the active stream", async () => {
  const f = fixture();
  const { iterator, first, turnId } = await activeStream(f);
  await f.say({ type: "approval.request", id: "approval-foreign", turn_id: "lib-foreign", tool: "run_command", subject: "x", preview: "{}", review: {} });
  assert.equal(cancelCount(f), 0);
  await f.say(resultEvent(turnId));
  assert.equal((await first).value?.type, "turn.result");
  await iterator.return?.();
  await f.client.close();
});

test("a malformed approval without a usable turn ID still fails the active stream", async () => {
  const f = fixture();
  const { iterator, first } = await activeStream(f);
  const rejected = assert.rejects(first, isCode("PROTOCOL_ERROR"));
  await f.say({ type: "approval.request", id: "approval-empty-turn", turn_id: "", tool: "run_command", subject: "x", preview: "{}", review: {} });
  await rejected;
  assert.equal(cancelCount(f), 1);
  await iterator.return?.();
  await f.client.close();
});

test("a valid turn.result with additive fields still resolves and is yielded", async () => {
  const f = fixture();
  await f.client.connect();
  const running = f.client.runTask("do work");
  await tick();
  await f.say({ ...goodResult(submitted(f).id), receipt_id: "r-1", usage: { inputTokens: 1 }, future_field: { a: 1 }, turn: { execution: "COMPLETED", outcome: "VERIFIED", future: true } });
  const result = await running;
  assert.equal(result.receiptId, "r-1");
  assert.equal(result.execution, "COMPLETED");
  await f.client.close();
});

test("connect rejects with PROTOCOL_ERROR and stops the child when initialization input is discarded", async (t) => {
  const inputs: Array<[string, (raw: (text: string) => void) => void]> = [
    ["invalid JSON", (raw) => raw("not json\n")],
    ["another protocol version", (raw) => raw("{\"v\":2,\"type\":\"initialized\",\"protocol\":1}\n")],
    ["an oversized line", (raw) => { const chunk = "a".repeat(1024 * 1024); for (let sent = 0; sent <= 16 * 1024 * 1024; sent += chunk.length) raw(chunk); raw("\n"); }],
  ];
  for (const [name, send] of inputs) {
    await t.test(name, async () => {
      const f = fixture({}, {}, (_command, _say, raw) => send(raw));
      await assert.rejects(f.client.connect(), isCode("PROTOCOL_ERROR"));
      assert.ok(f.commands().some((command) => command.type === "shutdown"), "the child is stopped");
      assert.deepEqual(f.listeners(), { event: 0, protocolError: 0 });
    });
  }
});

test("a discarded line rejects a pending gate inspection or receipt request", async () => {
  const f = fixture({}, { capabilities: ["gate.status"] });
  await f.client.connect();
  const gate = f.client.gateStatus({ cwd: "/w" });
  const rejectedGate = assert.rejects(gate, isCode("PROTOCOL_ERROR"));
  await tick();
  f.raw("not json\n");
  await rejectedGate;
  const receipt = f.client.receipt();
  const rejectedReceipt = assert.rejects(receipt, isCode("PROTOCOL_ERROR"));
  await tick();
  f.raw("{\"v\":2,\"type\":\"receipt\"}\n");
  await rejectedReceipt;
  assert.deepEqual(f.listeners(), { event: 0, protocolError: 0 });
  await f.client.close();
});

const cancels = (f: ReturnType<typeof fixture>) => f.commands().filter((command) => command.type === "cancel").length;
const burst = (f: ReturnType<typeof fixture>, events: Array<Record<string, unknown>>) => f.raw(events.map((event) => `${JSON.stringify({ v: 1, ...event })}\n`).join(""));
const settledWithin = async (promise: Promise<unknown>, ticks = 5): Promise<boolean> => {
  let settled = false;
  let failure: { error: unknown } | undefined;
  void promise.then(() => { settled = true; }, (error: unknown) => { failure = { error }; settled = true; });
  for (let i = 0; i < ticks && !settled; i += 1) await tick();
  if (failure) throw failure.error;
  return settled;
};
const busy = (f: ReturnType<typeof fixture>) => f.client.runTask("busy?").then(() => "ran", (error: unknown) => (error instanceof NexusClientError ? error.code : "other"));

test("return() interrupts a pending first read, cancels once and keeps the client busy until the sidecar settles", async () => {
  const f = fixture();
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const read = iterator.next();
  await tick();
  const prompt = submitted(f);
  const returned = iterator.return?.();
  assert.equal(await settledWithin(read), true, "the pending read settles without a frame from the sidecar");
  assert.equal((await read).done, true);
  assert.equal(await settledWithin(returned as Promise<unknown>), true);
  assert.equal(cancels(f), 1);
  assert.deepEqual(f.listeners(), { event: 0, protocolError: 0 });
  assert.equal(await busy(f), "BUSY");
  await f.say(resultEvent(prompt.id));
  await tick();
  const next = f.client.runTask("after");
  await tick();
  const submits = f.commands().filter((command) => command.type === "prompt.submit");
  assert.equal(submits.length, 2);
  await f.say(goodResult(submits[1].id));
  await next;
  assert.equal(cancels(f), 1);
  await f.client.close();
});

test("return() while a second read stalls cancels once", async () => {
  const f = fixture();
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const first = iterator.next();
  await tick();
  const prompt = submitted(f);
  await f.say(delta(prompt.id, "one"));
  assert.equal((await first).value?.type, "assistant.delta");
  const second = iterator.next();
  await tick();
  const returned = iterator.return?.();
  assert.equal(await settledWithin(second), true);
  assert.equal(await settledWithin(returned as Promise<unknown>), true);
  assert.equal(cancels(f), 1);
  await f.say(resultEvent(prompt.id));
  await f.client.close();
});

test("break after a delta cancels once and a return after completion cancels nothing", async () => {
  const f = fixture();
  await f.client.connect();
  const stream = (async () => { for await (const event of f.client.streamTurns("one")) { void event; break; } })();
  await tick();
  const prompt = submitted(f);
  await f.say(delta(prompt.id, "one"));
  await stream;
  assert.equal(cancels(f), 1);
  await f.say(resultEvent(prompt.id));
  await tick();

  const iterator = f.client.streamTurns("two")[Symbol.asyncIterator]();
  const read = iterator.next();
  await tick();
  const second = f.commands().filter((command) => command.type === "prompt.submit")[1];
  await f.say(goodResult(second.id));
  assert.equal((await read).value?.type, "turn.result");
  await iterator.return?.();
  assert.equal(cancels(f), 1, "no cancel for a turn that already ended");
  await f.client.close();
});

test("a burst past the buffer limit sends one cancel and one PROTOCOL_ERROR and the next turn is clean", async () => {
  const f = fixture();
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const read = iterator.next();
  const rejected = assert.rejects(read, isCode("PROTOCOL_ERROR"));
  await tick();
  const prompt = submitted(f);
  burst(f, [...Array.from({ length: 1100 }, (_, i) => delta(prompt.id, String(i))), goodResult(prompt.id)]);
  await rejected;
  assert.equal(cancels(f), 1);
  assert.deepEqual(f.listeners(), { event: 0, protocolError: 0 });
  await f.say(goodResult(prompt.id));
  await tick();
  const next = f.client.runTask("after");
  await tick();
  const submits = f.commands().filter((command) => command.type === "prompt.submit");
  assert.equal(submits.length, 2);
  await f.say(goodResult(submits[1].id));
  assert.equal((await next).turnId, submits[1].id);
  assert.equal(cancels(f), 1);
  await f.client.close();
});

test("exactly 256 buffered events are delivered; the 257th overflows", async (t) => {
  for (const [count, overflows] of [[256, false], [257, true]] as const) {
    await t.test(`${count} events in one burst`, async () => {
      const f = fixture();
      await f.client.connect();
      const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
      const read = iterator.next();
      await tick();
      const prompt = submitted(f);
      burst(f, Array.from({ length: count }, (_, i) => delta(prompt.id, String(i))));
      if (overflows) {
        await assert.rejects(read, isCode("PROTOCOL_ERROR"));
        assert.equal(cancels(f), 1);
      } else {
        let seen = (await read).done ? 0 : 1;
        while (seen < count && !(await iterator.next()).done) seen += 1;
        assert.equal(seen, count);
        assert.equal(cancels(f), 0);
        await iterator.return?.();
      }
      await f.say(goodResult(prompt.id));
      await f.client.close();
    });
  }
});

const wire = (event: Record<string, unknown>) => `${JSON.stringify({ v: 1, ...event })}\n`;
const cancelCount = (f: ReturnType<typeof fixture>) => f.commands().filter((command) => command.type === "cancel").length;

test("a stream sees events a transport delivers while the prompt is still being written", async () => {
  const f = fixture({}, {}, undefined, (command, raw) => {
    if (command.type === "prompt.submit") raw(wire(delta(command.id, "early")) + wire(resultEvent(command.id, { execution: "COMPLETED", outcome: "VERIFIED" })));
  });
  await f.client.connect();
  const seen: string[] = [];
  for await (const event of f.client.streamTurns("do work")) seen.push(event.type);
  assert.deepEqual(seen, ["assistant.delta", "turn.result"]);
  assert.equal(cancelCount(f), 0);
  await f.client.close();
});

test("a checkpoint request for another turn does not cancel the active turn, and a refused BUSY stream sends no cancel", async () => {
  const f = fixture();
  const { iterator, first, turnId } = await activeStream(f);
  await f.say({ type: "checkpoint.choice.request", id: "cp-stale", turn_id: "lib-99", message: "stale" });
  assert.equal(cancelCount(f), 0, "a foreign checkpoint request is not this turn's");
  await assert.rejects(f.client.streamTurns("second")[Symbol.asyncIterator]().next(), isCode("BUSY"));
  assert.equal(cancelCount(f), 0, "a stream that never owned a turn cancels nothing");
  await f.say({ type: "checkpoint.choice.request", id: "cp-own", turn_id: turnId, message: "own" });
  assert.equal(cancelCount(f), 1, "the turn's own checkpoint request is still cancelled");
  await f.say(delta(turnId, "x"));
  void first; void iterator;
  await f.say(resultEvent(turnId));
  await f.client.close();
});

test("an error answering the prompt stays terminal when a result follows in the same chunk", async () => {
  const f = fixture();
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const first = iterator.next();
  const rejected = (async () => {
    const seen: string[] = [];
    try {
      for (let next = await first; !next.done; next = await iterator.next()) seen.push(next.value.type);
      return { seen, error: undefined as unknown };
    } catch (error) { return { seen, error }; }
  })();
  await tick();
  const prompt = submitted(f);
  f.raw(wire({ type: "error", id: prompt.id, code: "INTERNAL", message: "boom" }) + wire(resultEvent(prompt.id, { execution: "COMPLETED", outcome: "VERIFIED" })));
  const outcome = await rejected;
  assert.ok(outcome.error instanceof NexusClientError && outcome.error.code === "INTERNAL", "the prompt's error is the outcome");
  assert.equal(outcome.seen.includes("turn.result"), false);
  const next = f.client.runTask("after");
  await tick();
  const submits = f.commands().filter((command) => command.type === "prompt.submit");
  assert.equal(submits.length, 2);
  await f.say(resultEvent(submits[1].id, { execution: "COMPLETED", outcome: "VERIFIED" }));
  assert.equal((await next).execution, "COMPLETED");
  await f.client.close();
});

const pendingCount = (f: ReturnType<typeof fixture>) => (f.sidecar as unknown as { pending: Map<string, unknown> }).pending.size;
const gateIds = (f: ReturnType<typeof fixture>) => f.commands().filter((command) => command.type === "gate.status").map((command) => command.id as string);
const gateOk = (id: string) => ({ type: "gate.status.result", id, status: { schema_version: 1, valid: false, reason: "absent", branch: null, head: null, tree: null, checked_at: "now" } });

test("a malformed result for another turn fails neither the live task nor a concurrent gate inspection", async () => {
  const f = fixture({}, { capabilities: ["gate.status"] });
  await f.client.connect();
  const running = f.client.runTask("do work");
  await tick();
  const prompt = submitted(f);
  const gate = f.client.gateStatus({ cwd: "/w" });
  await tick();
  await f.say({ ...goodResult("lib-99"), turn: {} });
  await f.say(gateOk(gateIds(f)[0]));
  await f.say(goodResult(prompt.id));
  assert.equal((await running).execution, "COMPLETED");
  assert.deepEqual(await gate, gateOk("").status);
  assert.equal(cancelCount(f), 0);
  await f.client.close();
});

test("streamTurns ignores an attributable malformed result for another turn", async () => {
  const f = fixture();
  await f.client.connect();
  const iterator = f.client.streamTurns("do work")[Symbol.asyncIterator]();
  const first = iterator.next();
  await tick();
  const prompt = submitted(f);
  await f.say({ ...goodResult("lib-99"), turn: {} });
  await f.say(goodResult(prompt.id));
  const result = await first;
  assert.equal(result.done, false);
  assert.equal(result.value.type, "turn.result");
  assert.equal(result.value.turn_id, prompt.id);
  assert.equal((await iterator.next()).done, true);
  assert.equal(cancelCount(f), 0);
  await f.client.close();
});

test("a malformed result for the active turn fails that turn only", async () => {
  const f = fixture({}, { capabilities: ["gate.status"] });
  await f.client.connect();
  const running = f.client.runTask("do work");
  const rejected = assert.rejects(running, isCode("PROTOCOL_ERROR"));
  await tick();
  const gate = f.client.gateStatus({ cwd: "/w" });
  await tick();
  await f.say({ ...goodResult(submitted(f).id), turn: {} });
  await rejected;
  await f.say(gateOk(gateIds(f)[0]));
  assert.deepEqual(await gate, gateOk("").status);
  await f.client.close();
});

test("a valid result followed by a bad line in the same chunk is still the turn's outcome", async () => {
  const f = fixture();
  await f.client.connect();
  const running = f.client.runTask("do work");
  await tick();
  f.raw(wire(goodResult(submitted(f).id)) + "not json\n");
  assert.equal((await running).execution, "COMPLETED");
  assert.equal(cancelCount(f), 0);
  await f.client.close();
});

test("a bad line followed by a terminal result in the same chunk rejects the turn", async () => {
  const f = fixture();
  await f.client.connect();
  const running = f.client.runTask("do work");
  const rejected = assert.rejects(running, isCode("PROTOCOL_ERROR"));
  await tick();
  f.raw("not json\n" + wire(goodResult(submitted(f).id)));
  await rejected;
  await f.client.close();
});

test("failed requests are retired at once and a rejected turn can no longer be approved", async () => {
  const f = fixture({}, { capabilities: ["gate.status"] });
  await f.client.connect();
  for (let i = 0; i < 5; i += 1) {
    const gate = f.client.gateStatus({ cwd: "/w" });
    const rejected = assert.rejects(gate, isCode("PROTOCOL_ERROR"));
    await tick();
    f.raw("not json\n");
    await rejected;
  }
  assert.equal(pendingCount(f), 0, "no abandoned request stays registered");

  let asked = 0;
  const running = f.client.runTask("do work", { onApproval: () => { asked += 1; return "approve"; } });
  const rejected = assert.rejects(running, isCode("PROTOCOL_ERROR"));
  await tick();
  const prompt = submitted(f);
  f.raw("not json\n");
  await rejected;
  await f.say({ type: "approval.request", id: "late-1", turn_id: prompt.id, tool: "run_command", subject: "x", preview: "x", review: { kind: "command", command: "echo x" } });
  assert.equal(asked, 0, "the handler is not called after the turn failed");
  assert.ok(f.commands().some((command) => command.type === "deny" && command.id === "late-1"));
  assert.equal(await busyProbe(f), "BUSY", "the prompt keeps the slot until the sidecar settles it");
  await f.say(goodResult(prompt.id));
  await tick();
  assert.equal(await busyProbe(f, true), "ran");
  await f.client.close();
});

async function busyProbe(f: ReturnType<typeof fixture>, finish = false): Promise<string> {
  const attempt = f.client.runTask("probe");
  if (!finish) return attempt.then(() => "ran", (error: unknown) => (error instanceof NexusClientError ? error.code : "other"));
  await tick();
  const submits = f.commands().filter((command) => command.type === "prompt.submit");
  await f.say(goodResult(submits[submits.length - 1].id));
  return attempt.then(() => "ran", (error: unknown) => (error instanceof NexusClientError ? error.code : "other"));
}

test("a line discarded before or beside the greeting fails connect() with PROTOCOL_ERROR and stops the child", async (t) => {
  for (const [name, bad] of [["before", "not json\n"], ["wrong version", "{\"v\":2,\"type\":\"notice\",\"text\":\"x\"}\n"]] as const) {
    await t.test(name, async () => {
      const f = fixture();
      f.raw(bad);
      await tick();
      await assert.rejects(f.client.connect(), isCode("PROTOCOL_ERROR"));
      assert.ok(f.commands().some((command) => command.type === "shutdown"));
    });
  }
});

test("a turn.result whose turn id cannot be read ends the connection instead of leaving the client busy", async () => {
  const f = fixture();
  await f.client.connect();
  const running = f.client.runTask("do work");
  const rejected = assert.rejects(running, isCode("PROTOCOL_ERROR"));
  await tick();
  await f.say({ type: "turn.result", heading: "x", line: "", turn: {} });
  await rejected;
  assert.ok(f.commands().some((command) => command.type === "shutdown"), "ownership of the reply is unknown: the child is stopped");
  await tick();
  await tick();
  await assert.rejects(f.client.runTask("after"), (error: unknown) => error instanceof NexusClientError && error.code !== "BUSY");
});

test("after return() cancels a turn, an approval it still raises is denied and never reaches the handler", async () => {
  const f = fixture();
  await f.client.connect();
  let asked = 0;
  const iterator = f.client.streamTurns("do work", { onApproval: () => { asked += 1; return "approve"; } })[Symbol.asyncIterator]();
  const read = iterator.next();
  await tick();
  const prompt = submitted(f);
  await iterator.return?.();
  await read;
  await f.say({ type: "approval.request", id: "late-2", turn_id: prompt.id, tool: "run_command", subject: "x", preview: "x", review: { kind: "command", command: "echo x" } });
  assert.equal(asked, 0);
  assert.ok(f.commands().some((command) => command.type === "deny" && command.id === "late-2"));
  assert.equal(f.commands().some((command) => command.type === "approve"), false);
  assert.equal(cancels(f), 1);
  await f.say(goodResult(prompt.id));
  await f.client.close();
});

// An unusable frame decides the turn: a good result behind it in the same chunk is not a success.
const unusableBeforeResult: Array<[string, (turnId: string) => string]> = [
  ["a malformed matching result", (turnId) => wire({ ...goodResult(turnId), turn: {} })],
  ["invalid JSON", () => "not json\n"],
  ["another protocol version", () => "{\"v\":2,\"type\":\"notice\",\"text\":\"x\"}\n"],
];

test("an unusable frame followed by a good result in one chunk never yields success", async (t) => {
  for (const [name, bad] of unusableBeforeResult) {
    for (const delivery of ["inside the prompt write", "after the write"] as const) {
      for (const mode of ["runTask", "streamTurns"] as const) {
        await t.test(`${name}, ${delivery}, ${mode}`, async () => {
          const chunk = (turnId: string) => bad(turnId) + wire(goodResult(turnId));
          const f = fixture({}, {}, undefined, delivery === "inside the prompt write"
            ? (command, raw) => { if (command.type === "prompt.submit") raw(chunk(command.id)); }
            : undefined);
          await f.client.connect();
          const yielded: string[] = [];
          const run = mode === "runTask"
            ? f.client.runTask("do work").then(() => { yielded.push("turn.result"); })
            : (async () => { for await (const event of f.client.streamTurns("do work")) yielded.push(event.type); })();
          const rejected = assert.rejects(run, isCode("PROTOCOL_ERROR"));
          await tick();
          if (delivery === "after the write") f.raw(chunk(submitted(f).id));
          await rejected;
          assert.deepEqual(yielded, []);
          await f.client.close();
        });
      }
    }
  }
});

// The approval handler is user code: it must not start once the turn is over, however the turn ended.
test("an approval handler queued behind a cancellation is never invoked after it", async (t) => {
  const endings = ["return()", "cancel()", "abort"] as const;
  for (const ending of endings) {
    // Each depth lands the cancellation at a different point between the request arriving and the handler starting.
    for (let depth = 0; depth <= 6; depth += 1) {
      await t.test(`${ending} after ${depth} microtasks`, async () => {
        const f = fixture();
        await f.client.connect();
        const abort = new AbortController();
        let ended = false;
        let invokedAfterEnd = false;
        const options = { signal: abort.signal, onApproval: () => { invokedAfterEnd ||= ended; return "approve" as const; } };
        const iterator = f.client.streamTurns("do work", options)[Symbol.asyncIterator]();
        const reads = (async () => { while (!(await iterator.next()).done); })();
        await tick();
        const prompt = submitted(f);
        f.raw(wire({ type: "approval.request", id: "queued-1", turn_id: prompt.id, tool: "run_command", subject: "x", preview: "x", review: { kind: "command", command: "echo x" } }));
        for (let i = 0; i < depth; i += 1) await Promise.resolve();
        ended = true;
        if (ending === "return()") void iterator.return?.();
        else if (ending === "cancel()") f.client.cancel();
        else abort.abort();
        await tick();
        assert.equal(invokedAfterEnd, false);
        assert.ok(f.commands().some((command) => command.id === "queued-1" && (command.type === "deny" || command.type === "approve")), "the request is answered");
        await f.say(goodResult(prompt.id));
        await reads;
        await f.client.close();
      });
    }
  }
});
