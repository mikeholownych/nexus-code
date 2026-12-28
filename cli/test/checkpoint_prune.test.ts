/**
 * D01: `/checkpoint prune` must tell an omitted count from a bad one. Junk, fractions, negatives, surplus arguments,
 * unsafe integers, NaN and infinity are rejected by both command routers and by the manager, and a rejection leaves
 * every checkpoint record, Git ref and snapshot byte untouched.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CheckpointManager } from "../src/checkpoint.js";
import { ApplicationCore } from "../src/core/app.js";
import { SlashHost, SlashReply } from "../src/slash/catalog.js";
import { routeSlash } from "../src/slash/router.js";
import { receiptSections } from "../src/evidence.js";

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Fixture { home: string; workspace: string; manager: CheckpointManager; git: boolean }

let previousHome: string | undefined;
const cleanup: string[] = [];

beforeEach(() => { previousHome = process.env.HOME; });
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function sleep(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/** A disposable HOME and workspace holding `count` checkpoints, optionally backed by a Git repository. */
function fixture(git: boolean, count = 3): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-prune-"));
  cleanup.push(root);
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  process.env.HOME = home;
  if (git) {
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["config", "user.email", "t@t.invalid"], { cwd: workspace });
    execFileSync("git", ["config", "user.name", "t"], { cwd: workspace });
    fs.writeFileSync(path.join(workspace, "tracked.txt"), "base\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: workspace });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: workspace });
  }
  const manager = new CheckpointManager(workspace);
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(path.join(workspace, "tracked.txt"), `revision ${i}\n`);
    manager.createCheckpoint(`cp ${i}`);
    sleep(5);
  }
  return { home, workspace, manager, git };
}

function files(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? files(full) : [full];
  }).sort();
}

/** Identifiers, Git refs and the hash of every stored byte: equal before and after means nothing was deleted. */
function state(fx: Fixture): { ids: string[]; refs: string[]; hashes: Record<string, string> } {
  const store = path.join(fx.home, ".nexus", "checkpoints");
  const hashes: Record<string, string> = {};
  for (const file of files(store)) hashes[path.relative(store, file)] = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const refs = fx.git
    ? execFileSync("git", ["for-each-ref", "--format=%(refname) %(objectname)", "refs/nexus/checkpoints"], { cwd: fx.workspace, encoding: "utf8" }).split("\n").filter(Boolean).sort()
    : [];
  return { ids: fx.manager.listCheckpoints().map((cp) => cp.id), refs, hashes };
}

const INVALID = ["oops", "1.5", "-1", "2 3", "9007199254740993", "9007199254740992", "1e3", "0x2", "+2", "2junk", "NaN", "Infinity", "-0", "٣"];

async function slashRig(fx: Fixture): Promise<{ run(args: string): Promise<SlashReply>; shutdown(): void }> {
  const app = new ApplicationCore({ endpoint: "http://127.0.0.1:9/v1", model: "m", maxSteps: 4, temperature: 0, workspace: fx.workspace, shell: "bash" } as any);
  const host: SlashHost = {
    app,
    mode: () => "auto",
    setMode: () => {},
    sessionId: () => "session-1",
    setSessionId: () => {},
    checkpoints: () => fx.manager,
    setWorkspace: () => {},
    saveSession: () => {},
    resumeSession: () => ({ ok: false, message: "none" }),
    history: () => [],
    confirm: () => undefined,
    receipt: () => receiptSections(null, null),
  };
  return {
    run: async (args) => (await routeSlash(host, "checkpoint", `prune ${args}`.trimEnd(), new AbortController().signal)) as SlashReply,
    shutdown: () => app.shutdown(),
  };
}

/** The parent's environment without any colour forcing, so a CI that exports FORCE_COLOR cannot change the child's output. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.FORCE_COLOR;
  delete env.CLICOLOR_FORCE;
  return env;
}

/** Remove CSI and OSC escape sequences so the helper reads the same text with or without colour. */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

/** Drive the real interactive REPL one line at a time and return everything it printed. */
async function replSession(fx: Fixture, lines: string[]): Promise<string> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "repl", "--workspace", fx.workspace, "--endpoint", "http://127.0.0.1:9/v1", "--model", "m"], {
    cwd: cliRoot,
    env: childEnv({ HOME: fx.home, XDG_CONFIG_HOME: path.join(fx.home, ".config"), NODE_ENV: "test", NEXUS_GC: "", NO_COLOR: "1" }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  const plain = () => stripAnsi(out);
  const prompts = () => plain().split("❯ ").length - 1;
  const waitForPrompts = async (n: number) => {
    const deadline = Date.now() + 60_000;
    while (prompts() < n) {
      if (Date.now() > deadline) { child.kill("SIGKILL"); throw new Error(`REPL did not reach prompt ${n}:\n${plain()}`); }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  await waitForPrompts(1);
  let seen = 1;
  for (const line of lines) {
    child.stdin.write(`${line}\n`);
    await waitForPrompts(++seen);
  }
  child.stdin.write("/exit\n");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 15_000))]);
  if (child.exitCode === null) child.kill("SIGKILL");
  return plain();
}

for (const git of [false, true]) {
  describe(`D01 checkpoint prune (${git ? "Git-backed" : "snapshot"} set)`, () => {
    test("omission keeps the default of 20, so three checkpoints are untouched", async () => {
      const fx = fixture(git);
      const before = state(fx);
      assert.equal(before.ids.length, 3);
      assert.equal(fx.manager.pruneCheckpoints().prunedCount, 0);
      assert.equal(fx.manager.pruneCheckpoints(undefined).prunedCount, 0);
      assert.deepEqual(state(fx), before);
      const rig = await slashRig(fx);
      try {
        const reply = await rig.run("");
        assert.equal(reply.success, true);
        assert.deepEqual(state(fx), before, "/checkpoint prune with no count must keep the default 20");
      } finally { rig.shutdown(); }
    });

    test("an explicit 2 keeps exactly the newest two; explicit 0 prunes all", () => {
      const fx = fixture(git);
      const before = state(fx);
      const res = fx.manager.pruneCheckpoints(2);
      assert.equal(res.prunedCount, 1);
      const after = state(fx);
      assert.deepEqual(after.ids, before.ids.slice(0, 2), "the two newest survive");
      if (git) assert.equal(after.refs.length, 2, "the pruned checkpoint's ref is gone");
      assert.equal(Object.keys(after.hashes).some((name) => name.includes(before.ids[2])), false);
      assert.equal(fx.manager.pruneCheckpoints(0).prunedCount, 2);
      assert.deepEqual(state(fx).ids, []);
      if (git) assert.deepEqual(state(fx).refs, []);
    });

    test("the manager rejects NaN, infinity, negatives, fractions, unsafe integers and non-numbers without deleting", () => {
      const fx = fixture(git);
      const before = state(fx);
      for (const bad of [NaN, Infinity, -Infinity, -1, 1.5, 2 ** 53, Number.MAX_VALUE, "2", null, {}, true] as unknown[]) {
        assert.throws(() => fx.manager.pruneCheckpoints(bad as number), /keep count|invalid/i, `pruneCheckpoints(${String(bad)})`);
        assert.deepEqual(state(fx), before, `pruneCheckpoints(${String(bad)}) must delete nothing`);
      }
    });

    test("/checkpoint prune (slash router) rejects bad counts and surplus arguments and deletes nothing", async () => {
      const fx = fixture(git);
      const before = state(fx);
      const rig = await slashRig(fx);
      try {
        for (const bad of INVALID) {
          const reply = await rig.run(bad);
          assert.equal(reply.success, false, `prune ${JSON.stringify(bad)} must fail: ${reply.output}`);
          assert.match(reply.output, /invalid|usage/i, `prune ${JSON.stringify(bad)}: ${reply.output}`);
          assert.deepEqual(state(fx), before, `prune ${JSON.stringify(bad)} must delete nothing`);
        }
        const ok = await rig.run("2");
        assert.equal(ok.success, true);
        assert.deepEqual(state(fx).ids, before.ids.slice(0, 2));
        const zero = await rig.run("0");
        assert.equal(zero.success, true);
        assert.deepEqual(state(fx).ids, []);
      } finally { rig.shutdown(); }
    });

    test("/checkpoint prune (REPL) rejects bad counts and surplus arguments, echoes each rejection, and deletes nothing", { timeout: 180_000 }, async () => {
      const fx = fixture(git);
      const before = state(fx);
      const bad = ["oops", "1.5", "-1", "2 3", "9007199254740993"];
      const out = await replSession(fx, bad.map((arg) => `/checkpoint prune ${arg}`));
      assert.deepEqual(state(fx), before, `the REPL deleted checkpoints for a bad count:\n${out}`);
      for (const arg of bad) {
        const expected = arg.includes(" ")
          ? `Invalid arguments: expected at most one keep count, got ${arg.split(" ").length}: ${JSON.stringify(arg)}`
          : `Invalid keep count ${JSON.stringify(arg)}`;
        assert.equal(out.split(expected).length - 1, 1, `exactly one rejection line for ${JSON.stringify(arg)} (${expected}):\n${out}`);
      }
      assert.equal((out.match(/Invalid (keep count|arguments)/g) ?? []).length, bad.length, `one rejection line per bad input:\n${out}`);
      assert.doesNotMatch(out, /Pruned \d+ old checkpoints/, out);
    });

    test("rejection messages quote the input, strip control characters and truncate a huge argument", async () => {
      const fx = fixture(git);
      const before = state(fx);
      const rig = await slashRig(fx);
      try {
        for (const hostile of ["\u001b[31mred\u009b2J\u001b]0;title\u0007", "A".repeat(10 * 1024), `${"B".repeat(100)} 2`]) {
          const reply = await rig.run(hostile);
          assert.equal(reply.success, false);
          assert.doesNotMatch(reply.output, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/, "no control character is echoed");
          assert.ok(reply.output.length < 400, `message must not echo a huge argument in full (${reply.output.length} chars)`);
          if (hostile.length > 64) assert.match(reply.output, /…/);
          assert.deepEqual(state(fx), before);
        }
      } finally { rig.shutdown(); }
      for (const hostile of ["\u001b[2J", "C".repeat(10 * 1024)]) {
        assert.throws(() => fx.manager.pruneCheckpoints(hostile as unknown as number), (error: Error) => {
          assert.doesNotMatch(error.message, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
          assert.ok(error.message.length < 400);
          return error instanceof RangeError && error.message.startsWith("Invalid keep count ");
        });
      }
      assert.deepEqual(state(fx), before);
    });

    test("/checkpoint prune (REPL) keeps the default with no count and the newest two with 2", { timeout: 180_000 }, async () => {
      const fx = fixture(git);
      const before = state(fx);
      await replSession(fx, ["/checkpoint prune"]);
      assert.deepEqual(state(fx), before, "omission keeps the default of 20");
      const fresh = new CheckpointManager(fx.workspace);
      await replSession(fx, ["/checkpoint prune 2"]);
      assert.deepEqual(fresh.listCheckpoints().map((cp) => cp.id), before.ids.slice(0, 2));
    });
  });
}

for (const count of [1, 2]) {
  test(`DR120 prune reports failed IDs and retained records in both routers with ${count} selected`, async () => {
    const fx = fixture(true, count);
    const [cp] = fx.manager.listCheckpoints();
    const ref = "refs/nexus/checkpoints/" + cp.id;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.workspace, encoding: "utf8" }).trim();
    git("update-ref", ref, "HEAD");
    const initial = state(fx);
    const rig = await slashRig(fx);
    try {
      const reply = await rig.run("0");
      assert.equal(reply.success, false);
      assert.match(reply.output, new RegExp(cp.id));
      assert.match(reply.output, /retained 1/);
      assert.match(reply.output, /conflict|changed/);
      assert.equal(git("rev-parse", ref), git("rev-parse", "HEAD"));
      assert.deepEqual(state(fx).ids, [cp.id]);
      if (count === 1) assert.deepEqual(state(fx), initial);
      const retry = fx.manager.pruneCheckpoints(0);
      assert.equal(retry.prunedCount, 0);
      assert.equal(retry.retainedCount, 1);
      assert.deepEqual(retry.failedIds, [cp.id]);
      git("update-ref", ref, cp.gitRef!);
      assert.equal((await rig.run("0")).success, true);
      assert.equal((await rig.run("0")).success, true);
      assert.deepEqual(state(fx).refs, []);
    } finally { rig.shutdown(); }

    const repl = fixture(true, count);
    const [moved] = repl.manager.listCheckpoints();
    execFileSync("git", ["update-ref", "refs/nexus/checkpoints/" + moved.id, "HEAD"], { cwd: repl.workspace });
    const output = await replSession(repl, ["/checkpoint prune 0"]);
    assert.match(output, /✖ .*retained 1/);
    assert.doesNotMatch(output, /✔ Pruned/);
    assert.deepEqual(state(repl).ids, [moved.id]);
  });
}
