import { test } from "node:test";
import assert from "node:assert/strict";
import { readResponseBodyWithSignal, readSse } from "../src/protocols/common.js";
import { chatStreamParser, readChatStream } from "../src/protocols/openai_chat.js";
import { readEventStream } from "../src/protocols/aws_eventstream.js";

// On Node 22, a `fetch` made with `redirect: "error"` can lose its link to the abort signal once garbage collection
// runs, so aborting no longer ends a pending body read. These bodies have no link to the signal at all, which is that
// state without depending on when the collector runs.
function quietBody(first?: string): { body: ReadableStream<Uint8Array>; cancelled: () => unknown } {
  let reason: unknown;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (first) controller.enqueue(new TextEncoder().encode(first));
    },
    cancel(why) {
      reason = why;
    },
  });
  return { body, cancelled: () => reason };
}

const readers: Array<[string, (body: ReadableStream<Uint8Array>, signal: AbortSignal) => Promise<void>, string]> = [
  ["readSse", (body, signal) => readSse(body, () => {}, undefined, signal), "data: {}\n\n"],
  ["readChatStream", (body, signal) => readChatStream(body, chatStreamParser(), undefined, signal), ": heartbeat\n\n"],
  ["readEventStream", (body, signal) => readEventStream(body, () => {}, undefined, signal), ""],
];

for (const [name, read, first] of readers) {
  test(`${name}: an abort ends a read that is waiting on a quiet stream, and closes the stream`, { timeout: 5_000 }, async () => {
    const { body, cancelled } = quietBody(first);
    const ac = new AbortController();
    const why = new DOMException("Idle inference timeout", "TimeoutError");
    setTimeout(() => ac.abort(why), 20);
    await assert.rejects(read(body, ac.signal), (error: unknown) => error === why);
    assert.equal(cancelled(), why, "the connection is released, not left open");
  });

  test(`${name}: a finished read leaves no abort listener behind`, async () => {
    const ac = new AbortController();
    let listeners = 0;
    const add = ac.signal.addEventListener.bind(ac.signal);
    const remove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((...args: Parameters<typeof add>) => { listeners++; add(...args); }) as typeof add;
    ac.signal.removeEventListener = ((...args: Parameters<typeof remove>) => { listeners--; remove(...args); }) as typeof remove;
    await read(new ReadableStream({ start: (controller) => controller.close() }), ac.signal);
    assert.equal(listeners, 0);
  });
}

for (const as of ["json", "text"] as const) {
  test(`readResponseBodyWithSignal: an abort ends a ${as} read that never finishes, and closes the stream`, { timeout: 5_000 }, async () => {
    const { body, cancelled } = quietBody("{");
    const ac = new AbortController();
    const why = new Error("cancelled");
    setTimeout(() => ac.abort(why), 20);
    await assert.rejects(readResponseBodyWithSignal(new Response(body), as, ac.signal), (error: unknown) => error === why);
    assert.equal(cancelled(), why, "the connection is released, not left open");
  });
}

test("readResponseBodyWithSignal: a signal that has already aborted closes the stream", { timeout: 5_000 }, async () => {
  const { body, cancelled } = quietBody();
  const why = new Error("cancelled");
  await assert.rejects(readResponseBodyWithSignal(new Response(body), "text", AbortSignal.abort(why)), (error: unknown) => error === why);
  assert.equal(cancelled(), why);
  await assert.rejects(readResponseBodyWithSignal(new Response(null), "text", AbortSignal.abort(why)), (error: unknown) => error === why);
});

test("readResponseBodyWithSignal: reads the same value as Response.text and Response.json", async () => {
  const { signal } = new AbortController();
  const bytes = new TextEncoder().encode('\uFEFF{"price":"5 €"}');
  // One byte per chunk splits the byte order mark and the euro sign.
  const split = () => new Response(new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); } }));
  assert.equal(await readResponseBodyWithSignal(split(), "text", signal), await split().text());
  assert.deepEqual(await readResponseBodyWithSignal(split(), "json", signal), { price: "5 €" });
  assert.equal(await readResponseBodyWithSignal(new Response(null), "text", signal), "");
  await assert.rejects(readResponseBodyWithSignal(new Response("not json"), "json", signal), SyntaxError);
});
