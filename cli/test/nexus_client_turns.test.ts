import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { SidecarClient, type SidecarChild, type SpawnSidecarOptions } from "../src/sidecar_client.js";
import { createNexusClientWithSpawner, NexusClient, NexusClientError } from "../src/nexus_client.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

type Say = (event: Record<string, unknown>) => Promise<void>;
function fixture(initialized: Record<string, unknown> = {}, hello: Record<string, unknown> = {}, onInit?: (command: any, say: Say, raw: (text: string) => void) => void) {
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
  const seen: Array<{ type: string; text?: string; turn_id?: string }> = [(await first).value as any];
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) seen.push(next.value as any);
  assert.deepEqual(seen.map((event) => [event.type, event.turn_id]), [["assistant.delta", turnId], ["turn.result", turnId]]);
  assert.equal(seen[0].text, "real");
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
          ? { type: "gate.status.result", id: gate.id, status: { ok: true } }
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
      assert.deepEqual([(await first).value?.type, ((await first).value as any)?.text], ["assistant.delta", "d0"]);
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
const submitted = (f: ReturnType<typeof fixture>) => f.commands().find((command) => command.type === "prompt.submit");
const isCode = (code: string) => (error: unknown) => error instanceof NexusClientError && error.code === code;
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
  void promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < ticks && !settled; i += 1) await tick();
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
