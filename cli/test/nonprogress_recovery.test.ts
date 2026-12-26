/**
 * Non-progress recovery at the agent layer (v1.1.2): equivalent observations across read interfaces, escalation from
 * an advisory note to constrained recovery, refusal of redundant observations before they run, recovery continuity
 * across compaction and resume, and bounded termination. Every scenario runs the real agent loop against a
 * deterministic local gateway; execution is asserted from the dispatch path itself (a wrapper around
 * dispatchToolCall records every call that actually ran), never from the model's text.
 *
 * Regression fixture: test/fixtures/nonprogress/incident_20261101_doctor.json, the tool-call sequence of the
 * 2026-11-01 dogfood session that ended "repeated read_file 3 times ... after 2 recovery notes".
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AutonomousAgent } from "../src/agent.js";
import { DEFAULT_CONTINUATION, HarnessConfig } from "../src/types.js";
import { SessionManager } from "../src/session.js";
import { startGateway, makeRepo, Reply } from "./helpers/fixtures.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { withObservationDelivery, unseenTruncationNotice } from "../src/core/agent_support.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(here, "fixtures/nonprogress/incident_20261101_doctor.json"), "utf8"));

let home = "";
let previousHome: string | undefined;
before(() => {
  previousHome = process.env.HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-np-home-"));
  process.env.HOME = home;
});
after(() => {
  process.env.HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const quiet = (agent: AutonomousAgent) => {
  (agent as any).ui = new Proxy({}, { get: () => () => {} });
  return agent;
};
const cfg = (endpoint: string, workspace: string, o: Partial<HarnessConfig> = {}): HarnessConfig => ({
  endpoint,
  model: "m",
  maxSteps: 30,
  temperature: 0,
  workspace,
  shell: "bash",
  approvalMode: "auto",
  fullAccess: true,
  continuation: { ...DEFAULT_CONTINUATION, stagnationSteps: 30, maxRecoveries: 2 },
  ...o,
});
type Call = { name: string; args: unknown };
const tools = (calls: Call[], content?: string): Reply => ({ kind: "tools", calls, ...(content ? { content } : {}) });
const read = (p: string, start?: number, end?: number): Call => ({ name: "read_file", args: { path: p, ...(start ? { start_line: start } : {}), ...(end ? { end_line: end } : {}) } });
const sh = (command: string): Call => ({ name: "run_command", args: { command } });
const text = (content: string): Reply => ({ kind: "text", content });
const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix} line ${i + 1}`).join("\n") + "\n";

/** Records every tool call that actually reached execution (not refused before dispatch). */
function dispatchLog(agent: AutonomousAgent, requests?: () => number): Array<{ id: string; name: string; args: string; afterRequests: number }> {
  const log: Array<{ id: string; name: string; args: string; afterRequests: number }> = [];
  const original = (agent as any).dispatchToolCall.bind(agent);
  (agent as any).dispatchToolCall = async (call: any, ...rest: unknown[]) => {
    // afterRequests: how many inference requests the gateway had answered when this call ran.
    log.push({ id: call.id, name: call.function.name, args: typeof call.function.arguments === "string" ? call.function.arguments : JSON.stringify(call.function.arguments), afterRequests: requests?.() ?? -1 });
    return original(call, ...rest);
  };
  return log;
}
const toolMessages = (agent: AutonomousAgent) => agent.getMessages().filter((m: any) => m.role === "tool") as any[];
const refusals = (agent: AutonomousAgent) => toolMessages(agent).filter((m) => String(m.content).startsWith("[Nexus refused: not executed]") && !/the turn stopped before this call/.test(String(m.content)));
const recovery = (agent: AutonomousAgent) => agent.getObjective()!.execution!.recovery;
const kinds = (agent: AutonomousAgent) => recovery(agent).events.map((e: any) => e.kind);
const userTexts = (body: any) => ((body?.messages ?? []) as any[]).filter((m) => m.role === "user").map((m) => String(m.content));
const requestHas = (body: any, re: RegExp) => ((body?.messages ?? []) as any[]).some((m) => re.test(String(m.content)));
/** True when a write_file call for `p` appears among the assistant tool calls the model already issued. */
const wrote = (body: any, p: string) => ((body?.messages ?? []) as any[]).some((m) => m.role === "assistant" && (m.tool_calls ?? []).some((c: any) => c.function?.name === "write_file" && String(c.function?.arguments).includes(JSON.stringify(p))));
/** Ids of tool calls in the assistant messages of the conversation. */
const callIds = (agent: AutonomousAgent, pred: (name: string, args: any) => boolean) =>
  agent.getMessages().flatMap((m: any) => (m.role === "assistant" ? m.tool_calls ?? [] : [])).filter((c: any) => pred(c.function.name, typeof c.function.arguments === "string" ? JSON.parse(c.function.arguments) : c.function.arguments)).map((c: any) => c.id);

describe("regression fixture NONPROGRESS-20261101-DOCTOR", () => {
  test("bounded read-tool truncation metadata survives sequential and parallel dispatch", async () => {
    const outputs: Record<string, string> = {
      file_tree: JSON.stringify({ root: ".", total_directories: 0, total_files: 1_000, tree: "partial tree", truncated: true, omitted_entries: 400 }),
      git_diff: JSON.stringify({ staged: false, diff: "partial diff", files_changed: 3, truncated: true, omitted_bytes: 8_192 }),
    };
    const executePlan = async (plan: Call[][]) => {
      const repo = makeRepo({ "a.txt": "fixture\n" });
      const gw = await startGateway((n) => n <= plan.length ? tools(plan[n - 1]) : text("Done."));
      const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
      (agent as any).bridge.executeTool = async (name: string) => ({ success: true, output: outputs[name] ?? "unexpected tool" });
      try {
        const result = await agent.runTurn("Inspect the bounded directory and diff results.");
        assert.equal(result.execution, "COMPLETED", JSON.stringify(result));
        return new Map(toolMessages(agent).map((message) => [message.name, String(message.content)]));
      } finally {
        agent.shutdown();
        await gw.close();
        fs.rmSync(repo, { recursive: true, force: true });
      }
    };

    const fileTree = { name: "file_tree", args: { path: ".", max_depth: 4 } };
    const gitDiff = { name: "git_diff", args: { staged: false } };
    const sequential = await executePlan([[fileTree], [gitDiff]]);
    const parallel = await executePlan([[fileTree, gitDiff]]);
    for (const [name, expected] of Object.entries(outputs)) {
      assert.equal(sequential.get(name), expected, `sequential ${name} result remains intact`);
      assert.equal(parallel.get(name), expected, `parallel ${name} result remains intact`);
    }
  });

  test("the incident's tool-call sequence escalates to constrained recovery, refuses the repeats before they run, and stops boundedly", { timeout: 120_000 }, async () => {
    const files = Object.fromEntries(Object.entries(fixture.files as Record<string, { lines: number; prefix: string }>).map(([p, f]) => [p, lines(f.prefix, f.lines)]));
    const repo = makeRepo(files);
    const prelude = fixture.prelude as Array<{ content: string; calls: Call[] }>;
    const gw = await startGateway((n) => {
      if (n <= prelude.length) return tools(prelude[n - 1].calls, prelude[n - 1].content);
      const i = n - prelude.length - 1;
      return tools(fixture.repeat.calls, fixture.repeat.contents[i % fixture.repeat.contents.length]);
    });
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent, () => gw.requests.length);
    try {
      const turn = await agent.runTurn("Find and fix a real bug in the doctor command, with a regression test.");
      assert.equal(turn.reason, "STAGNATION_DETECTED", JSON.stringify(turn));
      assert.match(turn.detail ?? "", /recovery exhausted after 2 recovery notes: \d+ equivalent observation\(s\) refused/);
      // State transitions, in order, as recorded in the ledger.
      const k = kinds(agent);
      const order = ["non_progress_detected", "recovery_advisory_issued", "recovery_constrained", "tool_execution_denied", "recovery_exhausted"];
      let at = -1;
      for (const kind of order) {
        const next = k.indexOf(kind, at + 1);
        assert.ok(next > at, `${kind} after ${order[order.indexOf(kind) - 1] ?? "start"}: ${k.join(",")}`);
        at = next;
      }
      assert.ok(k.includes("observation_equivalent"), "lines re-read through different arguments are equivalent");
      // Both notes reached the model, each with at least one inference to respond in.
      const noted = gw.requests.map((body: any, i) => ({ i, notes: userTexts(body).filter((t) => t.startsWith("[Nexus recovery")) }));
      const firstAdvisory = noted.find((r) => r.notes.some((t) => t.startsWith("[Nexus recovery 1/2]")));
      const firstConstrained = noted.find((r) => r.notes.some((t) => t.startsWith("[Nexus recovery 2/2]")));
      assert.ok(firstAdvisory && firstConstrained && firstConstrained.i > firstAdvisory.i, "advisory first, then constrained, in later requests");
      const note2 = firstConstrained!.notes.find((t) => t.startsWith("[Nexus recovery 2/2]"))!;
      assert.match(note2, /RECOVERY_REQUIRED section of the pinned objective ledger/, "the note points to the one live copy");
      assert.ok(!note2.includes("Recovery budget:"), "the context is not duplicated into the conversation");
      // The pinned ledger in that same request carries the context.
      const pinnedAtNote = ((gw.requests[firstConstrained!.i] as any).messages as any[]).filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
      for (const section of ["RECOVERY_REQUIRED", "Current objective:", "Previously acquired evidence", "Repeated observations:", "Current workspace state:", "Last meaningful progress:", "Unresolved question:", "Disallowed operations", "Permitted next actions:", "Recovery budget:"]) {
        assert.ok(pinnedAtNote.includes(section), `recovery context has ${section}`);
      }
      assert.match(pinnedAtNote, /cli\/src\/doctor\.ts lines 1-400 of 400/, "evidence is the coverage actually returned");
      assert.match(pinnedAtNote, /is not recorded\. State it in one sentence/, "no unresolved question is invented");
      // Refused calls never reached execution.
      const refusedIds = refusals(agent).map((m) => m.tool_call_id);
      assert.ok(refusedIds.length >= 2, `refusals: ${refusedIds.length}`);
      const ranIds = new Set(ran.map((r) => r.id));
      for (const id of refusedIds) assert.equal(ranIds.has(id), false, `refused call ${id} did not run`);
      // Executions of the repeated pair issued in reply to the constrained note or later: none. Request index i (0-based)
      // is the first request carrying the note; calls from its reply run once i + 1 requests have been answered.
      const constrainedAtRequest = firstConstrained!.i;
      const repeatIds = new Set(callIds(agent, (name, args) => name === "read_file" && (args.path === "cli/src/doctor.ts" || args.path === "cli/test/doctor.test.ts") && (args.end_line === 50 || args.end_line === 80)));
      const repeatRuns = ran.filter((r) => repeatIds.has(r.id));
      assert.ok(repeatRuns.length > 0, "the pair ran before recovery constrained it");
      assert.deepEqual(repeatRuns.filter((r) => r.afterRequests > constrainedAtRequest).map((r) => r.args), [], "no repeat executed after the constrained note");
      // Bounded: the turn did not run on.
      assert.ok(gw.requests.length <= prelude.length + 6, `bounded: ${gw.requests.length} requests`);
      // The pinned ledger carries the recovery context while constrained (it survives compaction).
      assert.equal(recovery(agent).stage, "constrained");
      const pinned = (agent as any).requestMessages(agent.getMessages()).map((m: any) => String(m.content)).join("\n");
      assert.match(pinned, /RECOVERY_REQUIRED/);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("--step: a stagnation stop reached in a cycle of parallel reads is reported, never replaced by the step pause", { timeout: 120_000 }, async () => {
    const files = Object.fromEntries(Object.entries(fixture.files as Record<string, { lines: number; prefix: string }>).map(([p, f]) => [p, lines(f.prefix, f.lines)]));
    const repo = makeRepo(files);
    const prelude = fixture.prelude as Array<{ content: string; calls: Call[] }>;
    const gw = await startGateway((n) => {
      if (n <= prelude.length) return tools(prelude[n - 1].calls, prelude[n - 1].content);
      const i = n - prelude.length - 1;
      return tools(fixture.repeat.calls, fixture.repeat.contents[i % fixture.repeat.contents.length]);
    });
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { step: true })));
    try {
      const reasons: string[] = [];
      for (let i = 0; i < 16; i++) {
        const turn = await agent.runTurn(i === 0 ? "Find and fix a real bug in the doctor command, with a regression test." : "Continue.");
        reasons.push(String(turn.reason));
        if (turn.reason !== "STEP_PAUSED") break;
      }
      assert.equal(reasons[reasons.length - 1], "STAGNATION_DETECTED", `step turns ended with: ${reasons.join(",")}`);
      assert.ok(reasons.slice(0, -1).every((r) => r === "STEP_PAUSED"), `only pauses before the stop: ${reasons.join(",")}`);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("after the constrained note the agent takes another path: the work continues and recovery completes", { timeout: 120_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 40) });
    const gw = await startGateway((n, body) => {
      if (wrote(body, "fix.txt")) return text("Done: wrote fix.txt using what f.txt already showed.");
      if (requestHas(body, /RECOVERY_REQUIRED/)) return tools([{ name: "write_file", args: { path: "fix.txt", content: "fixed\n" } }]);
      return tools([read("f.txt")]);
    });
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Inspect f.txt and write fix.txt.");
      assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
      assert.ok(fs.existsSync(path.join(repo, "fix.txt")));
      const k = kinds(agent);
      assert.ok(k.includes("recovery_constrained") && k.includes("recovery_progress_detected") && k.includes("recovery_completed"), k.join(","));
      assert.equal(recovery(agent).stage, "normal");
      assert.equal(refusals(agent).length, 0, "the alternative was taken before any refusal was needed");
      assert.equal(ran.filter((r) => r.name === "read_file").length, 4, "advisory at the 3rd identical read, constrained at the 4th");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("semantic observation identity", () => {
  test("the same lines through read_file, cat, sed and head are equivalent; a constrained shell re-read is refused before it runs", { timeout: 120_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 30) });
    // The same 30 lines obtained four times through four interfaces is a loop; while constrained, any read of lines
    // already in context (a narrower one included) is refused.
    const script: Call[][] = [[read("f.txt")], [sh("cat f.txt")], [sh("sed -n '1,30p' f.txt")], [sh("head -n 30 f.txt")], [sh("cat ./f.txt")], [read("f.txt", 3, 9)], [sh(`cd ${repo} && head -3 f.txt`)]];
    const gw = await startGateway((n) => (n <= script.length ? tools(script[n - 1]) : text("unreachable")));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Look at f.txt.");
      assert.equal(turn.reason, "STAGNATION_DETECTED", JSON.stringify(turn));
      assert.match(turn.detail ?? "", /recovery exhausted/);
      assert.deepEqual(ran.map((r) => JSON.parse(r.args).command ?? JSON.parse(r.args).path), ["f.txt", "cat f.txt", "sed -n '1,30p' f.txt", "head -n 30 f.txt"], "only the first four ran");
      const refused = refusals(agent).map((m) => String(m.content));
      assert.equal(refused.length, 3, "two refusals allowed; the third equivalent attempt is refused and stops the turn");
      assert.match(refused[0], /cat \.\/f\.txt.*already returned on this unchanged workspace.*f\.txt lines 1-30 \(step \d+\)/);
      assert.ok(gw.requests.length <= 7);
      const eq = agent.getObjective()!.execution!.equivalents.find((e: any) => e.path === "f.txt");
      assert.ok(eq && eq.count >= 3, JSON.stringify(eq));
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("overlapping but non-identical ranges are new information: no recovery, the task completes", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 100) });
    const script: Call[][] = [[read("f.txt", 1, 50)], [read("f.txt", 40, 90)], [read("f.txt", 85, 100)]];
    const gw = await startGateway((n) => (n <= script.length ? tools(script[n - 1]) : text("f.txt has 100 lines.")));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Read f.txt in parts.");
      assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
      assert.equal(ran.length, 3);
      assert.equal(recovery(agent).episode, 0);
      assert.equal(agent.getObjective()!.execution!.stepsWithoutProgress, 0);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a narrower re-read of lines already in context is not progress (the stagnation counter is not reset by it)", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 60) });
    const script: Call[][] = [[read("f.txt")], [read("f.txt", 1, 10)]];
    const gw = await startGateway((n) => (n <= script.length ? tools(script[n - 1]) : text("done")));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    try {
      await agent.runTurn("Look at f.txt.");
      const progress = agent.getObjective()!.execution!.progress.map((p: any) => p.step);
      assert.ok(!progress.includes(2), `step 2 (a covered re-read) is not progress: ${progress}`);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a re-read after the file changed is legitimate: never equivalent, never refused", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 10) });
    const script: Call[][] = [
      [read("f.txt")],
      [{ name: "write_file", args: { path: "f.txt", content: "v2\n", overwrite: true } }],
      [read("f.txt")],
      [{ name: "write_file", args: { path: "f.txt", content: "v3\n", overwrite: true } }],
      [read("f.txt")],
      [{ name: "write_file", args: { path: "f.txt", content: "v4\n", overwrite: true } }],
      [sh("cat f.txt")],
    ];
    const gw = await startGateway((n) => (n <= script.length ? tools(script[n - 1]) : text("f.txt now says v4.")));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Edit f.txt three times, checking it each time.");
      assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
      assert.equal(ran.length, 7);
      assert.equal(refusals(agent).length, 0);
      assert.ok(!kinds(agent).includes("observation_equivalent"), kinds(agent).join(","));
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  // Each unsupported form is a distinct action the tracker cannot relate to the lines already read: its first run is
  // new information by action identity and ends the recovery episode (a documented bypass). Repeating the same forms
  // is still detected, and the turn stops on the repeat-offender path.
  test("shell forms outside the recognised set are never refused (documented enforcement boundary), and the turn still stops boundedly", { timeout: 120_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 20) });
    const unsupported = ["cat f.txt | head -5", "awk 'NR<=5' f.txt", "tail -n 5 f.txt", "cat f.txt base.txt"];
    const gw = await startGateway((n) => (n <= 4 ? tools([read("f.txt")]) : tools([sh(unsupported[(n - 5) % unsupported.length])])));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION, stagnationSteps: 10, maxRecoveries: 2 } })));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Look at f.txt.");
      assert.equal(turn.reason, "STAGNATION_DETECTED", JSON.stringify(turn));
      const k = kinds(agent);
      assert.ok(k.includes("recovery_constrained") && k.includes("recovery_completed"), k.join(","));
      assert.equal(refusals(agent).length, 0, "no unsupported form is refused");
      for (const cmd of unsupported) assert.ok(ran.some((r) => JSON.parse(r.args).command === cmd), `${cmd} ran`);
      // run_command is an external action: its exact repeats are polls (spaced by backoff), not loops. The last new
      // information is the first run of the fourth form (request 8); the stagnation window (10) bounds the rest.
      assert.ok(gw.requests.length <= 4 + unsupported.length + 10, `bounded by the stagnation window: ${gw.requests.length}`);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("recovery that preserves legitimate work", () => {
  test("a full read followed by distinct slices of the same file completes: redundant reads are not a loop", { timeout: 120_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 300) });
    const script: Call[][] = [[read("f.txt")], ...Array.from({ length: 6 }, (_, i) => [read("f.txt", 1 + i * 40, 20 + i * 40)])];
    const gw = await startGateway((n) => (n <= script.length ? tools(script[n - 1]) : text("Reviewed every section of f.txt.")));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Review f.txt section by section; change nothing.");
      assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
      assert.equal(ran.length, 7, "every read ran");
      assert.equal(refusals(agent).length, 0);
      assert.equal(recovery(agent).episode, 0);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a read-only investigation of distinct files completes with no recovery and nothing refused", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ "a.txt": lines("a", 5), "b.txt": lines("b", 5), "c.txt": lines("c", 5) });
    const script: Call[][] = [[read("a.txt")], [read("b.txt"), read("c.txt")], [{ name: "search_code", args: { query: "line 3" } }], [read("a.txt", 2, 4)]];
    const gw = await startGateway((n) => (n <= script.length ? tools(script[n - 1]) : text("All three files have five lines.")));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Report how many lines a.txt, b.txt and c.txt have. Do not modify anything.");
      assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
      assert.equal(ran.length, 5);
      assert.equal(recovery(agent).episode, 0);
      assert.equal(refusals(agent).length, 0);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a test rerun after changing code runs (commands are never refused), and the task completes", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ "check.sh": "grep -q fixed impl.txt\n", "impl.txt": "broken\n" });
    const script: Call[][] = [[sh("sh check.sh")], [{ name: "write_file", args: { path: "impl.txt", content: "fixed\n" } }], [sh("sh check.sh")]];
    const gw = await startGateway((n) => (n <= script.length ? tools(script[n - 1]) : text("check.sh passes now.")));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Make check.sh pass.");
      assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
      assert.equal(ran.filter((r) => r.name === "run_command").length, 2);
      assert.equal(refusals(agent).length, 0);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("acknowledging the note and re-planning without new evidence does not reset stagnation or lift the constraint", { timeout: 120_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 10) });
    const gw = await startGateway((n) =>
      tools([{ name: "update_plan", args: { phases: [{ name: `plan v${n}: re-check f.txt then decide`, status: "in_progress" }] } }, read("f.txt")], `Understood (${n}). I will not repeat myself; I will check f.txt one more time and then act.`));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Look at f.txt.");
      assert.equal(turn.reason, "STAGNATION_DETECTED", JSON.stringify(turn));
      assert.match(turn.detail ?? "", /recovery exhausted/);
      assert.equal(ran.filter((r) => r.name === "read_file").length, 4, "the 5th and later reads were refused");
      assert.ok(refusals(agent).length >= 2);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("recovery state continuity", () => {
  /** Runs four bounded single-step turns, leaving budget for a resume after constrained recovery begins. */
  async function constrainedSession(gwUrl: string, repo: string, sessions: SessionManager, sessionId: string) {
    const agent = quiet(new AutonomousAgent(cfg(gwUrl, repo, { maxSteps: 4, continuation: { ...DEFAULT_CONTINUATION, stagnationSteps: 30, maxRecoveries: 2, maxTotalSteps: 8 } })));
    const save = () =>
      sessions.saveSession({ id: sessionId, workspace: repo, model: "m", messages: agent.getMessages(), objective: agent.getObjective() ?? null, findings: agent.getFindings(), history: agent.getHistoryCompleteness() }, agent.getWorkspacePathIdentity());
    agent.setProgressListener(save);
    let turn = await agent.runTurn("Look at f.txt.", undefined, { step: true });
    assert.equal(turn.reason, "STEP_PAUSED", JSON.stringify(turn));
    for (let i = 1; i < 4; i++) {
      turn = await agent.runTurn("[Nexus] Resume the interrupted turn.", undefined, { resume: true, step: true });
      assert.equal(turn.reason, "STEP_PAUSED", JSON.stringify(turn));
    }
    assert.equal(agent.getObjective()?.execution?.cumulativeSteps, 4, "the resumed single-step turns share the durable task counter");
    assert.equal(recovery(agent).stage, "constrained");
    save();
    agent.setProgressListener(undefined);
    return agent;
  }

  test("session resume while constrained keeps the constraint: the first equivalent read after resume is refused", { timeout: 120_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 10) });
    const gw = await startGateway((n) => (n <= 5 ? tools([read("f.txt")]) : text("Using what I have: f.txt has 10 lines.")));
    const sessions = new SessionManager(path.join(home, "sessions-resume"), () => WorkspacePath.fromSelectedWorkspace(repo));
    const sessionId = sessions.generateSessionId();
    let first: AutonomousAgent | undefined;
    let restored: AutonomousAgent | undefined;
    try {
      first = await constrainedSession(gw.url, repo, sessions, sessionId);
      const saved = sessions.loadSession(sessionId)!;
      restored = quiet(new AutonomousAgent(cfg(gw.url, repo)));
      restored.restoreConversation(saved, (committed) => sessions.readArchivedHistory(sessionId, committed));
      assert.equal(restored.getObjective()!.execution!.recovery.stage, "constrained", "recovery state restored from the session");
      const ran = dispatchLog(restored);
      const turn = await restored.runTurn("[Nexus] Resume the interrupted turn.", undefined, { resume: true });
      assert.equal(ran.filter((r) => r.name === "read_file").length, 0, "the equivalent read after resume did not run");
      assert.equal(refusals(restored).length >= 1, true);
      assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
    } finally {
      first?.shutdown();
      restored?.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  /** Whole read_file results for f.txt still in the conversation (independent of the tracker). */
  const wholeReads = (agent: AutonomousAgent) =>
    toolMessages(agent).filter((m) => {
      // Refusals and errors are plain text, some of it starting with a brace: not a result object.
      try {
        const r = JSON.parse(String(m.content));
        return r.path === "f.txt" && typeof r.content === "string" && r.end_line === r.total_lines;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return false;
      }
    });

  test("compaction keeps recovery state; a read whose output compaction kept is refused", { timeout: 120_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 10) });
    const gw = await startGateway((n) => (n <= 6 ? tools([read("f.txt")]) : text("Using what I have.")));
    const sessions = new SessionManager(path.join(home, "sessions-compact-kept"), () => WorkspacePath.fromSelectedWorkspace(repo));
    let agent: AutonomousAgent | undefined;
    try {
      agent = await constrainedSession(gw.url, repo, sessions, sessions.generateSessionId());
      const result = await agent.compactNow(false);
      assert.equal(result.ok, true, result.message);
      assert.equal(recovery(agent).stage, "constrained", "compaction does not reset recovery");
      // Compaction keeps the most recent exchange: the last read's output is still whole in the conversation.
      assert.ok(wholeReads(agent).length >= 1, "precondition: the last read survived compaction");
      const ran = dispatchLog(agent);
      await agent.runTurn("[Nexus] Resume the interrupted turn.", undefined, { resume: true });
      assert.equal(ran.filter((r) => r.name === "read_file").length, 0, "re-reading output still in context is refused");
      assert.ok(refusals(agent).length >= 1);
      assert.ok(recovery(agent).denials >= 1);
    } finally {
      agent?.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a read whose output compaction removed is re-acquired once (never refused); the in-context repeat after it is", { timeout: 120_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 10) });
    const gw = await startGateway((n) => (n <= 6 ? tools([read("f.txt")]) : text("Using what I have.")));
    const sessions = new SessionManager(path.join(home, "sessions-compact-removed"), () => WorkspacePath.fromSelectedWorkspace(repo));
    let agent: AutonomousAgent | undefined;
    try {
      agent = await constrainedSession(gw.url, repo, sessions, sessions.generateSessionId());
      const result = await agent.compactNow(false);
      assert.equal(result.ok, true, result.message);
      // What compaction does to an output that does not fit: cut it, with Nexus's truncation marker. None is whole now.
      for (const m of wholeReads(agent)) {
        const original = String(m.content);
        m.content = original.slice(0, 40) + unseenTruncationNotice(40, original.length);
        withObservationDelivery(m, false);
      }
      assert.equal(wholeReads(agent).length, 0, "precondition: no whole read of f.txt is in the conversation");
      assert.equal(recovery(agent).stage, "constrained");
      const ran = dispatchLog(agent);
      await agent.runTurn("[Nexus] Resume the interrupted turn.", undefined, { resume: true });
      assert.equal(ran.filter((r) => r.name === "read_file").length, 1, "one re-acquisition runs");
      assert.ok(refusals(agent).length >= 1, "the repeat after the re-acquisition is refused");
    } finally {
      agent?.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("progress earlier in a step suspends refusal for the rest of it: with the refusal budget spent, [new read, covered read, write] runs in full", { timeout: 120_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 10), "g.txt": lines("g", 10) });
    let agent: AutonomousAgent | undefined;
    const spent = () => {
      const r = agent ? agent.getObjective()?.execution?.recovery : undefined;
      return !!r && r.stage === "constrained" && r.denials === r.allowedDenials;
    };
    const gw = await startGateway((_n, body) => {
      if (wrote(body, "fix.txt")) return text("Done: fix.txt written.");
      if (spent()) return tools([read("g.txt"), read("f.txt"), { name: "write_file", args: { path: "fix.txt", content: "fixed\n" } }]);
      return tools([read("f.txt")]);
    });
    agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Inspect f.txt and g.txt, then write fix.txt.");
      assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
      assert.ok(fs.existsSync(path.join(repo, "fix.txt")), "the write later in the step ran");
      const batch = ran.slice(-3).map((r) => [r.name, JSON.parse(r.args).path]);
      assert.deepEqual(batch, [["read_file", "g.txt"], ["read_file", "f.txt"], ["write_file", "fix.txt"]], "every call of the step ran");
      const k = kinds(agent);
      assert.ok(!k.includes("recovery_exhausted"), k.join(","));
      assert.ok(k.includes("recovery_progress_detected") && k.includes("recovery_completed"), k.join(","));
      assert.equal(recovery(agent).stage, "normal");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a write that changes nothing is not progress, however it is spelled: the loop is still constrained and stopped", { timeout: 240_000 }, async () => {
    const noop = (args: Record<string, unknown> = {}): Call => ({ name: "write_file", args: { path: "x.txt", content: "same\n", overwrite: true, ...args } });
    const variants: Array<[string, (n: number) => Call[]]> = [
      ["identical write", () => [noop()]],
      ["identical write + covered read", () => [noop(), read("f.txt")]],
      ["path spelled differently each step + covered read", (n) => [noop({ path: `${"./".repeat(n)}x.txt` }), read("f.txt")]],
      ["extra argument varied each step + covered read", (n) => [noop({ note: `n${n}` }), read("f.txt")]],
    ];
    for (const [label, script] of variants) {
      const repo = makeRepo({ "f.txt": lines("f", 10), "x.txt": "same\n" });
      const gw = await startGateway((n) => tools(script(n)));
      const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
      try {
        const turn = await agent.runTurn("Fix it.");
        assert.equal(turn.reason, "STAGNATION_DETECTED", JSON.stringify(turn));
        const k = kinds(agent);
        assert.ok(k.includes("recovery_constrained") && k.includes("recovery_exhausted"), `${label}: ${k.join(",")}`);
        assert.ok(!k.includes("recovery_completed"), `${label}: a write that changes nothing never ends the episode`);
        // Bounded by recovery (2 notes), not by the 30-step stagnation window.
        assert.ok(gw.requests.length <= 8, `${label}: bounded by recovery: ${gw.requests.length} requests`);
      } finally {
        agent.shutdown();
        await gw.close();
        fs.rmSync(repo, { recursive: true, force: true });
      }
    }
  });

  test("a provider that reuses tool-call ids: every execution gets its own id, so one call's output never stands for another's", { timeout: 120_000 }, async () => {
    const repo = makeRepo({ "f.txt": lines("f", 10) });
    // Every call this provider returns has id "call_0", across steps and within a batch.
    const plan = { name: "update_plan", args: { plan: [{ step: "read f.txt", status: "in_progress" }] }, id: "call_0" };
    const gw = await startGateway((n) => (n <= 3 ? tools([{ ...read("f.txt"), id: "call_0" }, plan]) : text("f.txt has 10 lines.")));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    const ran = dispatchLog(agent);
    try {
      const turn = await agent.runTurn("Look at f.txt.");
      assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
      const issued = agent.getMessages().flatMap((m: any) => (m.role === "assistant" ? m.tool_calls ?? [] : [])).map((c: any) => c.id);
      assert.equal(issued.length, 6);
      assert.equal(new Set(issued).size, issued.length, `ids unique: ${issued.join(",")}`);
      // Each result answers exactly the call it belongs to, and dispatch saw the same ids.
      const answered = toolMessages(agent).map((m) => m.tool_call_id);
      assert.deepEqual([...answered].sort(), [...issued].sort());
      assert.deepEqual(ran.map((r) => r.id), issued);
      // Coverage is keyed by the read's own execution, never by the plan update's.
      const readIds = new Set(callIds(agent, (name) => name === "read_file"));
      const keys = agent.getObjective()!.execution!.coverage.map((c: any) => c.key);
      assert.ok(keys.length >= 1);
      for (const key of keys) assert.ok(readIds.has(key), `coverage key ${key} is a read_file call`);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
