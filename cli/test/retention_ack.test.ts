// DR107: deliberate acknowledgement and a bounded first-run estimate (D216, D217, D218). Disposable HOME only.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { maybeRunDailyGc, getGcState } from "../src/core/retention.js";

const cliRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DAY = 24 * 60 * 60 * 1000;

function home(): { home: string; session: string; state: string } {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-dr107-"));
  const sessions = path.join(h, ".nexus", "sessions");
  fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const session = path.join(sessions, "aged.json");
  const at = new Date(Date.now() - 200 * DAY);
  fs.writeFileSync(session, JSON.stringify({ schemaVersion: 1, sessionId: "aged", taskId: "aged", id: "aged", title: "aged", workspace: "/home/user/w", messages: [], updatedAt: at.toISOString(), createdAt: at.toISOString(), status: "completed" }));
  fs.utimesSync(session, at, at);
  return { home: h, session, state: path.join(h, ".nexus", "gc_state.json") };
}

function withGc<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const before = process.env.NEXUS_GC;
  if (value === undefined) delete process.env.NEXUS_GC; else process.env.NEXUS_GC = value;
  return run().finally(() => { if (before === undefined) delete process.env.NEXUS_GC; else process.env.NEXUS_GC = before; });
}

const sha = (file: string): string => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

describe("DR107 D216: only a literal true acknowledges", () => {
  const BAD: Array<[string, unknown]> = [
    ["the string false", "false"], ["the string true", "true"], ["an object", { enabled: true }], ["an array", [true]],
    ["the number 1", 1], ["null", null], ["a non-empty string", "yes"],
  ];
  for (const [label, value] of BAD) {
    test(`acknowledged = ${label} does not enable deletion without NEXUS_GC=auto`, async () => {
      const fx = home();
      try {
        fs.writeFileSync(fx.state, JSON.stringify({ version: 1, acknowledged: value }));
        const before = sha(fx.state);
        assert.equal(getGcState(fx.home).acknowledged, false);
        const result = await withGc(undefined, () => maybeRunDailyGc({ home: fx.home }));
        assert.equal(result.status, "needs_acknowledgement");
        assert.ok(fs.existsSync(fx.session), "the aged session survives");
        assert.equal(sha(fx.state), before, "the state file is not rewritten");
      } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
    });
  }

  test("controls: literal true runs, a missing file asks, explicit NEXUS_GC=auto opts in, NEXUS_GC=off disables", async () => {
    const fx = home();
    try {
      assert.equal((await withGc(undefined, () => maybeRunDailyGc({ home: fx.home }))).status, "needs_acknowledgement");
      assert.ok(fs.existsSync(fx.session));
      fs.writeFileSync(fx.state, JSON.stringify({ version: 1, acknowledged: true }));
      assert.equal((await withGc("off", () => maybeRunDailyGc({ home: fx.home }))).status, "disabled");
      assert.ok(fs.existsSync(fx.session));
      assert.equal((await withGc(undefined, () => maybeRunDailyGc({ home: fx.home }))).status, "ran");
      assert.equal(fs.existsSync(fx.session), false);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
    const auto = home();
    try {
      fs.writeFileSync(auto.state, JSON.stringify({ version: 1, acknowledged: "false" }));
      assert.equal((await withGc("auto", () => maybeRunDailyGc({ home: auto.home }))).status, "ran");
      assert.equal(getGcState(auto.home).acknowledged, true, "the explicit opt-in is recorded as a literal true");
    } finally { fs.rmSync(auto.home, { recursive: true, force: true }); }
  });
});

describe("DR107 D217: --ack never combines with a preview or a run", () => {
  function gc(fx: { home: string }, ...args: string[]): { status: number | null; out: string; stdout: string } {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: fx.home, XDG_CONFIG_HOME: path.join(fx.home, ".config"), NODE_ENV: "test" };
    delete env.NEXUS_GC; delete env.NEXUS_STATE_DIR;
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "gc", ...args], { cwd: cliRoot, encoding: "utf8", timeout: 120_000, env });
    return { status: r.status, stdout: r.stdout, out: `${r.stdout}${r.stderr}` };
  }

  for (const args of [["--dry-run", "--ack", "--json"], ["--ack", "--dry-run", "--json"], ["--dry-run", "--ack"], ["--ack", "--only-test-pollution"], ["--ack", "--max-age-days", "3"]]) {
    test(`gc ${args.join(" ")} fails clearly and acknowledges nothing`, { timeout: 180_000 }, () => {
      const fx = home();
      try {
        const r = gc(fx, ...args);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /--ack/);
        if (args.includes("--json")) assert.equal(typeof JSON.parse(r.stdout).error, "string", r.stdout);
        assert.equal(fs.existsSync(fx.state), false, "no acknowledgement was persisted");
        assert.ok(fs.existsSync(fx.session));
      } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
    });
  }

  test("controls: a standalone --ack acknowledges; a plain --dry-run previews without acknowledging", { timeout: 180_000 }, () => {
    const fx = home();
    try {
      const preview = gc(fx, "--dry-run", "--json");
      assert.equal(preview.status, 0, preview.out);
      assert.equal(fs.existsSync(fx.state), false);
      assert.ok(fs.existsSync(fx.session));
      const ack = gc(fx, "--ack");
      assert.equal(ack.status, 0, ack.out);
      assert.equal(JSON.parse(fs.readFileSync(fx.state, "utf8")).acknowledged, true);
      assert.ok(fs.existsSync(fx.session), "acknowledging does not delete anything");
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });
});

describe("DR107 D218: the first-run estimate honours the caller's deadline", () => {
  function countSessionReads<T>(directory: string, run: () => Promise<T>): Promise<{ result: T; reads: number }> {
    let reads = 0;
    const originals = { stat: fs.statSync, read: fs.readFileSync, open: fs.openSync, lstat: fs.lstatSync };
    const touches = (file: unknown) => typeof file === "string" && file.startsWith(directory) && file.endsWith(".json");
    (fs as any).statSync = (file: any, ...rest: any[]) => { if (touches(file)) reads++; return (originals.stat as any)(file, ...rest); };
    (fs as any).lstatSync = (file: any, ...rest: any[]) => { if (touches(file)) reads++; return (originals.lstat as any)(file, ...rest); };
    (fs as any).readFileSync = (file: any, ...rest: any[]) => { if (touches(file)) reads++; return (originals.read as any)(file, ...rest); };
    (fs as any).openSync = (file: any, ...rest: any[]) => { if (touches(file)) reads++; return (originals.open as any)(file, ...rest); };
    syncBuiltinESMExports();
    return run().then((result) => ({ result, reads })).finally(() => {
      (fs as any).statSync = originals.stat; (fs as any).lstatSync = originals.lstat; (fs as any).readFileSync = originals.read; (fs as any).openSync = originals.open;
      syncBuiltinESMExports();
    });
  }

  test("an already expired deadline does no record work and says the estimate is incomplete", async () => {
    const fx = home();
    try {
      const { result, reads } = await countSessionReads(path.join(fx.home, ".nexus", "sessions"), () => withGc(undefined, () => maybeRunDailyGc({ home: fx.home, deadline: Date.now() - 1 })));
      assert.equal(result.status, "needs_acknowledgement");
      assert.equal(reads, 0, "no session record was opened before acknowledgement");
      assert.match(result.notice ?? "", /incomplete|not finished|time budget/i);
      assert.doesNotMatch(result.notice ?? "", /\b1 items\b/);
      assert.ok(fs.existsSync(fx.session));
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("control: with time to spare the estimate is complete and counts the reclaimable item", async () => {
    const fx = home();
    try {
      const result = await withGc(undefined, () => maybeRunDailyGc({ home: fx.home, timeBudgetMs: 60_000 }));
      assert.equal(result.status, "needs_acknowledgement");
      assert.match(result.notice ?? "", /\b1 items\b/);
      assert.doesNotMatch(result.notice ?? "", /incomplete/i);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("the default 2 s budget bounds the estimate: a clock that advances 1 s per reading stops the scan of a large store", async () => {
    const fx = home();
    try {
      const sessions = path.dirname(fx.session);
      for (let i = 0; i < 4000; i++) fs.writeFileSync(path.join(sessions, `bulk-${i}.json`), JSON.stringify({ schemaVersion: 1, id: `bulk-${i}`, pad: "x".repeat(512) }));
      const realNow = Date.now;
      let clock = realNow.call(Date);
      let readings = 0;
      Date.now = () => { readings++; return (clock += 1000); };
      let result;
      try { result = await withGc(undefined, () => maybeRunDailyGc({ home: fx.home })); } finally { Date.now = realNow; }
      assert.equal(result.status, "needs_acknowledgement");
      assert.match(result.notice ?? "", /incomplete/i);
      assert.ok(readings < 200, `the scan stopped after ${readings} clock readings instead of walking 4000 records`);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });
});
