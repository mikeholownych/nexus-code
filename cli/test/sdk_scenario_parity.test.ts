import "./helpers/leak_guard.js";
import { test } from "node:test";
import * as assert from "node:assert/strict";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "../src/protocol.js";
import { samplesFile, schemaFile } from "../scripts/gen_protocol_samples.mjs";
import { SidecarClient, type SidecarChild } from "../src/sidecar_client.js";
import { validate, type Schema } from "./helpers/json_schema.js";

// SDK-9 / NF-11 / E-6, scenario parity (Q19): approval, denial, sandbox denial, verdict, cancel, resume.
//
// The TypeScript client and the Rust TUI are two clients of one protocol. The Rust side is represented by the
// checked-in fixture of the exact command lines its client serializes (protocol_v1_rust_commands.jsonl, kept exact by
// a Rust test) and by the checked-in event samples its `Event` enum parses (protocol_v1_schema_samples.jsonl, kept
// exact by a Rust test). Each scenario drives SidecarClient and compares what it writes, or how it consumes the same
// event, with that shared artifact. Where the two clients differ on purpose the difference is asserted exactly, so a
// change on either side fails here instead of drifting.
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const schema: Schema = JSON.parse(fs.readFileSync(schemaFile(PROTOCOL_VERSION), "utf8"));
const commandSchema = { $ref: "#/$defs/SidecarCommand" };
const eventSchema = { $ref: "#/$defs/SidecarEvent" };

type Wire = Record<string, unknown>;
const rustCommands: Wire[] = fs
  .readFileSync(fileURLToPath(new URL(`./fixtures/protocol_v${PROTOCOL_VERSION}_rust_commands.jsonl`, import.meta.url)), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Wire);
const eventSamples = fs
  .readFileSync(samplesFile(PROTOCOL_VERSION), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as { direction: string; name: string; shape: string; json: string });

const rustSends = (type: string): Wire | undefined => rustCommands.find((command) => command.type === type);
const fullEvent = (name: string): Wire => {
  const sample = eventSamples.find((entry) => entry.direction === "event" && entry.name === name && entry.shape === "full");
  assert.ok(sample, `the checked-in samples hold a full ${name} event`);
  return JSON.parse(sample.json) as Wire;
};
/** A command with its request id removed: the two clients number their requests differently by design. */
const withoutId = (command: Wire): Wire => {
  const { id: _id, ...rest } = command;
  return rest;
};

function fakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = new EventEmitter();
  let written = "";
  stdin.on("data", (chunk) => (written += chunk));
  const child = {
    pid: 4343,
    stdin,
    stdout,
    stderr,
    kill: () => true,
    once: (event: string, listener: (...args: unknown[]) => void) => proc.once(event, listener),
  } as unknown as SidecarChild;
  return {
    child,
    commands: () => written.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Wire),
    say: async (event: Wire) => {
      stdout.write(`${JSON.stringify(event)}\n`);
      await tick();
    },
  };
}

/** The prompt id SidecarClient uses for its first request. */
const TURN = "lib-1";

const SANDBOX_DENIAL_FIXTURE = new URL("./fixtures/sdk_scenario_sandbox_denial.jsonl", import.meta.url);
const sandboxDenialEvents: Wire[] = fs
  .readFileSync(SANDBOX_DENIAL_FIXTURE, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Wire);

test("approval: the SDK one-time approve matches the Rust TUI one-time outcome and has no session-wide path", async () => {
  const fake = fakeChild();
  const client = new SidecarClient(fake.child);
  const turn = client.prompt("go", { onApproval: () => "approve" });
  await tick();
  const request = { ...fullEvent("approval.request"), id: "a1", turn_id: TURN };
  assert.deepEqual(validate(request, eventSchema, schema), [], "the request is a schema-valid approval.request");
  await fake.say(request);
  const sdk = fake.commands().find((command) => command.type === "approve");
  assert.ok(sdk, "the SDK wrote an approve");
  assert.deepEqual(validate(sdk, commandSchema, schema), []);

  const rust = rustSends("approve");
  assert.ok(rust, "the Rust client serializes approve");
  // protocol_v1_rust_commands.jsonl uses the Command::Approve { always: true } serialization representative
  // (protocol.rs:1585-1588); for a one-time Verdict::Approved decision the Rust TUI sets always:false
  // (live_state.rs:2191). Compare the SDK one-time approval against that equivalent one-time outcome.
  const rustOneTime = { ...withoutId(rust), always: false };
  assert.deepEqual(withoutId(sdk), rustOneTime, "one-time approval matches Rust Verdict::Approved");
  assert.equal(sdk.always, false, "the SDK only sends one-time always:false");

  // Separately verify the SDK exposes no session-wide (always:true) approval path, unlike TUI ApprovedForSession.
  assert.equal(rust.always, true, "Rust protocol representative exercises TUI-only ApprovedForSession");
  assert.equal(
    fake.commands().some((command) => command.type === "approve" && command.always === true),
    false,
    "the SDK never emits always:true",
  );

  await fake.say({ ...fullEvent("turn.result"), turn_id: TURN });
  await turn;
});

test("denial: the SDK denies with exactly the command the Rust TUI sends", async () => {
  const fake = fakeChild();
  const client = new SidecarClient(fake.child);
  const turn = client.prompt("go"); // no handler: Nexus's rule is that no answer is a denial
  await tick();
  await fake.say({ ...fullEvent("approval.request"), id: "a2", turn_id: TURN });
  const sdk = fake.commands().find((command) => command.type === "deny");
  assert.ok(sdk, "the SDK wrote a deny");
  assert.deepEqual(validate(sdk, commandSchema, schema), []);
  const rust = rustSends("deny");
  assert.ok(rust, "the Rust client serializes deny");
  assert.deepEqual(withoutId(sdk), withoutId(rust));
  assert.equal(fake.commands().some((command) => command.type === "approve"), false);
  await fake.say({ ...fullEvent("turn.result"), turn_id: TURN });
  await turn;
});

test("cancel: the SDK cancels with exactly the command the Rust TUI sends", async () => {
  const fake = fakeChild();
  const client = new SidecarClient(fake.child);
  const abort = new AbortController();
  const turn = client.prompt("go", { signal: abort.signal });
  await tick();
  abort.abort();
  await tick();
  const sdk = fake.commands().find((command) => command.type === "cancel");
  assert.ok(sdk, "the SDK wrote a cancel");
  assert.deepEqual(validate(sdk, commandSchema, schema), []);
  const rust = rustSends("cancel");
  assert.ok(rust, "the Rust client serializes cancel");
  assert.deepEqual(sdk, rust);
  await fake.say({ ...fullEvent("turn.result"), turn_id: TURN });
  await turn;
});

test("verdict: both clients read the same turn.result sample, and the SDK returns it unchanged", async () => {
  const fake = fakeChild();
  const client = new SidecarClient(fake.child);
  const turn = client.prompt("go");
  await tick();
  const result = { ...fullEvent("turn.result"), turn_id: TURN };
  assert.deepEqual(validate(result, eventSchema, schema), []);
  await fake.say(result);
  const received = await turn;
  assert.deepEqual(received, result, "the SDK adds, drops and rewrites nothing in the verdict");
  assert.ok(received.turn.outcome, "the outcome is the sidecar's own");
});

test("sandbox denial: shared scenario fixture reaches the SDK unchanged with matching denied outcome", async () => {
  assert.equal(sandboxDenialEvents.length, 3, "shared fixture has tool.start, tool.end, turn.result");
  for (const event of sandboxDenialEvents) {
    assert.deepEqual(validate(event, eventSchema, schema), [], `fixture event ${String(event.type)} is schema-valid`);
  }
  const fake = fakeChild();
  const client = new SidecarClient(fake.child);
  const seen: Wire[] = [];
  client.on("event", (event) => seen.push(event as unknown as Wire));
  const turn = client.prompt("go");
  await tick();
  for (const event of sandboxDenialEvents) {
    await fake.say(event);
  }
  const received = await turn;
  const toolEnd = seen.find((event) => event.type === "tool.end");
  assert.deepEqual(toolEnd, sandboxDenialEvents[1], "the denied tool.end is observable and not rewritten");
  assert.equal(toolEnd?.denied, true);
  assert.equal(toolEnd?.success, false);
  assert.equal(fake.commands().some((command) => command.type === "approve"), false, "a denial is never answered with an approval");
  assert.deepEqual(received, sandboxDenialEvents[2], "turn.result matches the shared fixture");
  assert.equal(received.turn.execution, "COMPLETED");
  assert.equal(received.turn.outcome, "NOT_REQUIRED");
});

test("resume: the SDK sends session.resume, which the Rust TUI does not send (a recorded, one-sided scenario)", async () => {
  const fake = fakeChild();
  const client = new SidecarClient(fake.child);
  const resumed = client.resumeSession("session_20261210_120000_abcd1234");
  await tick();
  const sdk = fake.commands().find((command) => command.type === "session.resume");
  assert.ok(sdk, "the SDK wrote a session.resume");
  assert.deepEqual(validate(sdk, commandSchema, schema), []);
  await fake.say({ ...fullEvent("session.resumed"), id: sdk.id, session: "session_20261210_120000_abcd1234" });
  await resumed;

  // The two-sided comparison the other scenarios make is not possible for resume yet: the Rust client has no
  // session.resume command (core/src/bin/nexus_tui/protocol.rs lists it in COMMANDS_NOT_SENT). The fixture is the
  // proof. When the TUI gains resume this assertion fails and must become a command-shape comparison like the above.
  assert.equal(rustSends("session.resume"), undefined, "the Rust TUI does not send session.resume");
  // The Rust side does read the answer, so the event half of the scenario is shared.
  assert.ok(
    fs.readFileSync(fileURLToPath(new URL("../../core/src/bin/nexus_tui/protocol.rs", import.meta.url)), "utf8").includes("SessionResumed"),
    "the Rust client parses session.resumed",
  );
});
