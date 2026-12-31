import { test } from "node:test";
import assert from "node:assert/strict";
import { StreamRegistry } from "../src/contracts/streams.js";
import { ChildWatch } from "../src/host/child-watch.js";

test("child subscriptions isolate keys, bound history and resnapshot gaps", async () => {
  const events: Record<string, unknown>[] = [];
  const scope = { workspaceId: "workspace", generation: "generation" };
  const streams = new StreamRegistry(message => {
    const p = (message as { params: { data?: string } }).params;
    if (p.data) events.push(JSON.parse(Buffer.from(p.data, "base64").toString()) as Record<string, unknown>);
  });
  const key = { session: "session", parent: "parent", child: "child" };
  const sent: string[] = [];
  const watch = new ChildWatch(key, streams.open(scope), type => { sent.push(type); }, () => {});
  const event = (seq: number, child = "child") => ({ ...key, child, seq, kind: "progress", text: "token=secretvalue" });
  try {
    watch.open();
    watch.accept("child.snapshot", { ...key, seq: 1, lost: false, events: [event(1)], decisions: { status: "running" } });
    watch.accept("child.detail", event(2, "foreign"));
    watch.accept("child.detail", event(1));
    watch.accept("child.detail", event(3));
    assert.deepEqual(sent, ["child.subscribe", "child.unsubscribe", "child.subscribe"]);
    watch.accept("child.snapshot", { ...key, seq: 3, lost: true, events: [event(3)], decisions: { status: "running" } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert(events.some(e => e.type === "gap"));
    assert(events.some(e => e.type === "snapshot" && e.lost === true));
    assert.doesNotMatch(JSON.stringify(events), /secretvalue|foreign/);
  } finally { watch.close(); streams.close(); }
  assert.equal(sent.at(-1), "child.unsubscribe");
});
