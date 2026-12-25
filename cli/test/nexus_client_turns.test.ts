import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { SidecarClient, type SidecarChild, type SpawnSidecarOptions } from "../src/sidecar_client.js";
import { createNexusClientWithSpawner, NexusClient, NexusClientError, type TurnEvent } from "../src/nexus_client.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

type CommandHook = (command: { type: string; id: string }, raw: (text: string) => void) => void;
function fixture(initialized: Record<string, unknown> = {}, hello: Record<string, unknown> = {}, onCommand?: CommandHook) {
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
      if (command.type === "initialize") void say({ type: "initialized", id: command.id, protocol: 1, capabilities: [], experimental: [], ...initialized });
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

const wire = (event: Record<string, unknown>) => `${JSON.stringify({ v: 1, ...event })}\n`;
const cancelCount = (f: ReturnType<typeof fixture>) => f.commands().filter((command) => command.type === "cancel").length;

test("a stream sees events a transport delivers while the prompt is still being written", async () => {
  const f = fixture({}, {}, (command, raw) => {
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
