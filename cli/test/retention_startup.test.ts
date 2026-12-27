// DR106: the daily collection that starts with the CLI must protect the session being resumed and must run in a process
// that executes it (D214, D215). Real child processes against a disposable HOME; no network, no provider.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { maybeRunDailyGc } from "../src/core/retention.js";
import { runStartupGc, startupSessionToProtect, startupBudgetMs, STARTUP_BUDGET_ENV } from "../src/core/startup_gc.js";
import { SessionManager } from "../src/session.js";

const cliRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DAY = 24 * 60 * 60 * 1000;

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface Fixture { home: string; sessions: string; envelope: (id: string) => string; journal: (id: string) => string; bin: string; sidecar: string }

/** A disposable HOME with an expired schema-two session (envelope + message journal) and an unrelated expired one. */
function fixture(): Fixture {
  const home = tmp("nexus-dr106-");
  const sessions = path.join(home, ".nexus", "sessions");
  fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const age = (file: string, days: number) => { const at = new Date(Date.now() - days * DAY); fs.utimesSync(file, at, at); };
  for (const [id, days] of [["old-resumed", 200], ["old-unrelated", 201], ["fresh-recent", 1]] as const) {
    const envelope = path.join(sessions, `${id}.json`);
    fs.writeFileSync(envelope, JSON.stringify({
      schemaVersion: 1, sessionId: id, taskId: id, id, title: id, workspace: "/home/user/w", status: "completed",
      messages: [{ role: "user", content: "hello" }],
      updatedAt: new Date(Date.now() - days * DAY).toISOString(), createdAt: new Date(Date.now() - days * DAY).toISOString(),
    }));
    age(envelope, days);
    const journal = path.join(sessions, `${id}.messages.jsonl`);
    fs.writeFileSync(journal, `${JSON.stringify({ role: "user", content: "hello" })}\n`);
    age(journal, days);
  }
  const bin = path.join(home, "bin", "viewer");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const sidecar = path.join(home, "sidecar.js");
  fs.writeFileSync(sidecar, "// stand-in sidecar\n");
  return {
    home, sessions, bin, sidecar,
    envelope: (id) => path.join(sessions, `${id}.json`),
    journal: (id) => path.join(sessions, `${id}.messages.jsonl`),
  };
}

const UNSET = "\u0000unset";

function cli(fx: Fixture, args: string[], extraEnv: Record<string, string> = {}, input = ""): { status: number | null; out: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: fx.home, XDG_CONFIG_HOME: path.join(fx.home, ".config"), NODE_ENV: "test",
    NEXUS_TUI_BIN: fx.bin, NEXUS_SIDECAR: fx.sidecar,
    // A starved runner must not turn the bounded pass into a false failure (issue 1580); tests of the bound pass their own value.
    ...(STARTUP_BUDGET_ENV in extraEnv ? {} : { [STARTUP_BUDGET_ENV]: "60000" }), ...extraEnv,
  };
  delete env.NEXUS_STATE_DIR;
  if (!("NEXUS_GC" in extraEnv)) delete env.NEXUS_GC;
  if (env.NODE_ENV === UNSET) delete env.NODE_ENV;
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", ...args], { cwd: cliRoot, encoding: "utf8", timeout: 120_000, input, env });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function gcState(fx: Fixture): any {
  const file = path.join(fx.home, ".nexus", "gc_state.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

function withGcEnv<T>(value: string | undefined, run: () => T): T {
  const before = process.env.NEXUS_GC;
  if (value === undefined) delete process.env.NEXUS_GC; else process.env.NEXUS_GC = value;
  try { return run(); } finally { if (before === undefined) delete process.env.NEXUS_GC; else process.env.NEXUS_GC = before; }
}

describe("DR106 D214: the resumed session is protected before daily collection", () => {
  test("maybeRunDailyGc keeps the protected session and its message journal and still collects unrelated expired ones", async () => {
    const fx = fixture();
    try {
      await withGcEnv("auto", async () => {
        const result = await maybeRunDailyGc({ home: fx.home, currentSessionId: "old-resumed" });
        assert.equal(result.status, "ran");
      });
      assert.ok(fs.existsSync(fx.envelope("old-resumed")), "resumed envelope survives");
      assert.ok(fs.existsSync(fx.journal("old-resumed")), "resumed message journal survives");
      assert.ok(fs.existsSync(fx.envelope("fresh-recent")));
      assert.equal(fs.existsSync(fx.envelope("old-unrelated")), false, "unrelated expired session stays eligible");
      assert.equal(fs.existsSync(fx.journal("old-unrelated")), false);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("control: without a protected id the same expired session is collected", async () => {
    const fx = fixture();
    try {
      await withGcEnv("auto", () => maybeRunDailyGc({ home: fx.home }));
      assert.equal(fs.existsSync(fx.envelope("old-resumed")), false);
      assert.equal(fs.existsSync(fx.journal("old-resumed")), false);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("the protected id is resolved from an exact id, a unique prefix, latest and a fork source; ambiguity and absence protect nothing", () => {
    const fx = fixture();
    try {
      const sm = new SessionManager(fx.sessions);
      assert.deepEqual(startupSessionToProtect({ resume: "old-resumed" }, sm), { id: "old-resumed" });
      assert.deepEqual(startupSessionToProtect({ resume: "old-r" }, sm), { id: "old-resumed" });
      assert.deepEqual(startupSessionToProtect({ resume: true }, sm), { id: "fresh-recent" });
      assert.deepEqual(startupSessionToProtect({ forkSession: "old-resumed" }, sm), { id: "old-resumed" });
      assert.deepEqual(startupSessionToProtect({}, sm), { id: undefined });
      assert.deepEqual(startupSessionToProtect({ resume: "nonexistent" }, sm), { id: undefined });
      assert.deepEqual(startupSessionToProtect({ resume: "old-" }, sm), { skip: true }, "an ambiguous prefix cannot be resolved: collect nothing this start");
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("runStartupGc skips the pass when the resumed session cannot be identified", async () => {
    const fx = fixture();
    try {
      await withGcEnv("auto", () => runStartupGc({ resume: "old-" }, { home: fx.home, sessions: new SessionManager(fx.sessions) }));
      assert.ok(fs.existsSync(fx.envelope("old-resumed")));
      assert.ok(fs.existsSync(fx.envelope("old-unrelated")));
      assert.equal(gcState(fx), undefined, "no pass recorded");
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  for (const [label, args] of [
    ["exact id", ["repl", "--resume", "old-resumed"]],
    ["unique prefix", ["repl", "--resume", "old-r"]],
    ["fork source", ["repl", "--fork-session", "old-resumed"]],
  ] as const) {
    test(`nexus ${args.slice(1).join(" ")} (${label}) with NEXUS_GC=auto keeps both pieces of the session; unrelated expired records go`, { timeout: 180_000 }, () => {
      const fx = fixture();
      try {
        cli(fx, [...args], { NEXUS_GC: "auto" });
        assert.ok(fs.existsSync(fx.envelope("old-resumed")), "envelope survives the start-up pass");
        assert.ok(fs.existsSync(fx.journal("old-resumed")), "message journal survives the start-up pass");
        assert.equal(fs.existsSync(fx.envelope("old-unrelated")), false, "an unrelated expired session is still collected");
        assert.ok(gcState(fx)?.lastRunAt, "the daily pass ran and was recorded");
      } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
    });
  }

  test("nexus repl --continue (latest) protects the most recent session even when it is expired", { timeout: 180_000 }, () => {
    const fx = fixture();
    try {
      const selected = fx.envelope("old-resumed");
      const document = JSON.parse(fs.readFileSync(selected, "utf8"));
      document.workspace = fx.home;
      fs.writeFileSync(selected, JSON.stringify(document));
      const age = new Date(Date.now() - 200 * DAY);
      fs.utimesSync(selected, age, age);
      cli(fx, ["repl", "--continue", "--workspace", fx.home], { NEXUS_GC: "auto" });
      assert.ok(fs.existsSync(selected), "the selected workspace session is protected even when another is newer");
      assert.ok(fs.existsSync(fx.journal("old-resumed")));
      assert.equal(fs.existsSync(fx.envelope("old-unrelated")), false);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("controls: a fresh start collects the expired session, GC disabled keeps everything", { timeout: 180_000 }, () => {
    const fresh = fixture();
    try {
      cli(fresh, ["repl"], { NEXUS_GC: "auto" });
      assert.equal(fs.existsSync(fresh.envelope("old-resumed")), false);
      assert.equal(fs.existsSync(fresh.envelope("old-unrelated")), false);
      assert.ok(fs.existsSync(fresh.envelope("fresh-recent")));
    } finally { fs.rmSync(fresh.home, { recursive: true, force: true }); }
    const off = fixture();
    try {
      cli(off, ["repl", "--resume", "old-resumed"], { NEXUS_GC: "off" });
      for (const id of ["old-resumed", "old-unrelated", "fresh-recent"]) assert.ok(fs.existsSync(off.envelope(id)), id);
      assert.equal(gcState(off), undefined);
    } finally { fs.rmSync(off.home, { recursive: true, force: true }); }
  });
});

describe("DR106 D215: the daily pass runs before the viewer takes over the process", () => {
  test("nexus --live runs exactly one bounded daily pass and records it; a second launch the same day does not repeat it", { timeout: 180_000 }, () => {
    const fx = fixture();
    try {
      const first = cli(fx, ["--live"], { NEXUS_GC: "auto" });
      assert.equal(first.status, 0, first.out);
      assert.equal(fs.existsSync(fx.envelope("old-unrelated")), false, "the expired session was collected");
      const state = gcState(fx);
      assert.ok(state?.lastRunAt, "the pass is recorded");
      assert.equal(state.lastRunSummary.deletedCount, 2, "both expired sessions of an unprotected start are collected");
      const second = cli(fx, ["--live"], { NEXUS_GC: "auto" });
      assert.equal(second.status, 0, second.out);
      assert.equal(gcState(fx).lastRunAt, state.lastRunAt, "no second pass on the same day");
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("nexus --live --resume protects the resumed session in the viewer start-up too", { timeout: 180_000 }, () => {
    const fx = fixture();
    try {
      const r = cli(fx, ["--live", "--resume", "old-resumed"], { NEXUS_GC: "auto" });
      assert.equal(r.status, 0, r.out);
      assert.ok(fs.existsSync(fx.envelope("old-resumed")));
      assert.ok(fs.existsSync(fx.journal("old-resumed")));
      assert.equal(fs.existsSync(fx.envelope("old-unrelated")), false);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("nexus --live with GC disabled runs no pass", { timeout: 180_000 }, () => {
    const fx = fixture();
    try {
      const r = cli(fx, ["--live"], { NEXUS_GC: "off" });
      assert.equal(r.status, 0, r.out);
      for (const id of ["old-resumed", "old-unrelated", "fresh-recent"]) assert.ok(fs.existsSync(fx.envelope(id)), id);
      assert.equal(gcState(fx), undefined);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });
});

describe("DR106 review: the unacknowledged estimate is shown at most once a day", () => {
  test("a second launch the same day skips the estimate; a day later it is shown again; gc_state.json is never written", async () => {
    const fx = fixture();
    try {
      const first = await withGcEnv(undefined, () => maybeRunDailyGc({ home: fx.home }));
      assert.equal(first.status, "needs_acknowledgement");
      assert.match(first.notice ?? "", /reclaimable/);
      const marker = path.join(fx.home, ".nexus", "gc_notice_at");
      assert.ok(fs.existsSync(marker), "the notice time is remembered beside the GC state");
      const second = await withGcEnv(undefined, () => maybeRunDailyGc({ home: fx.home }));
      assert.equal(second.status, "needs_acknowledgement");
      assert.equal(second.notice, undefined, "no estimate and no notice the same day");
      const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
      fs.utimesSync(marker, yesterday, yesterday);
      const third = await withGcEnv(undefined, () => maybeRunDailyGc({ home: fx.home }));
      assert.match(third.notice ?? "", /reclaimable/, "shown again after a day");
      assert.equal(gcState(fx), undefined, "the acknowledgement state file is untouched");
      assert.ok(fs.existsSync(fx.envelope("old-resumed")), "nothing is deleted");
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });
});

describe("issue 1580: the start-up pass budget is deterministic for tests and bounded for operators", () => {
  test("startupBudgetMs honours only whole milliseconds from 2000 to 120000 and ignores everything else", () => {
    assert.equal(STARTUP_BUDGET_ENV, "NEXUS_GC_STARTUP_BUDGET_MS");
    for (const ok of ["2000", "30000", "120000"]) assert.equal(startupBudgetMs({ NODE_ENV: "test", [STARTUP_BUDGET_ENV]: ok }), Number(ok), ok);
    for (const env of [undefined, "production", "development", "", "Test", "testing"]) {
      assert.equal(startupBudgetMs({ ...(env === undefined ? {} : { NODE_ENV: env }), [STARTUP_BUDGET_ENV]: "60000" }), undefined, `NODE_ENV=${env}`);
    }
    for (const bad of [undefined, "", "abc", "1999", "0", "-5000", "120001", "99999999999", "1e4", "2000.5", " 5000", "5000 ", "0x7d0", "5000ms"]) {
      assert.equal(startupBudgetMs({ NODE_ENV: "test", ...(bad === undefined ? {} : { [STARTUP_BUDGET_ENV]: bad }) }), undefined, String(bad));
    }
  });

  const stalled = (fx: Fixture, extra: Record<string, string>) =>
    cli(fx, ["--live"], { NEXUS_GC: "auto", NODE_OPTIONS: `--import ${path.join(cliRoot, "test", "helpers", "stall_sessions_readdir.mjs")}`, NEXUS_TEST_STALL_MS: "2500", ...extra });

  test("control: a pass stalled past the default 2 s budget stays bounded: exit 0, nothing collected", { timeout: 180_000 }, () => {
    const fx = fixture();
    try {
      const r = stalled(fx, { [STARTUP_BUDGET_ENV]: "" });
      assert.equal(r.status, 0, r.out);
      assert.ok(fs.existsSync(fx.envelope("old-unrelated")), "the budget ran out before anything was removed");
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("the same stall with the test budget widened collects the expired sessions", { timeout: 180_000 }, () => {
    const fx = fixture();
    try {
      const r = stalled(fx, { [STARTUP_BUDGET_ENV]: "30000" });
      assert.equal(r.status, 0, r.out);
      assert.equal(fs.existsSync(fx.envelope("old-unrelated")), false);
      assert.equal(fs.existsSync(fx.envelope("old-resumed")), false);
      assert.ok(gcState(fx)?.lastRunAt);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  for (const [label, nodeEnv] of [["NODE_ENV=production", "production"], ["NODE_ENV unset", UNSET]] as const) {
    test(`production control: a valid inherited override is ignored with ${label}; the default 2 s budget still bounds the pass`, { timeout: 180_000 }, () => {
      const fx = fixture();
      try {
        const r = stalled(fx, { [STARTUP_BUDGET_ENV]: "60000", NODE_ENV: nodeEnv });
        assert.equal(r.status, 0, r.out);
        assert.ok(fs.existsSync(fx.envelope("old-unrelated")), "nothing collected: the override did not widen the budget");
        assert.ok(fs.existsSync(fx.envelope("old-resumed")));
      } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
    });
  }

  test("an out-of-range value is ignored: the default budget still applies under the same stall", { timeout: 180_000 }, () => {
    const fx = fixture();
    try {
      const r = stalled(fx, { [STARTUP_BUDGET_ENV]: "9999999" });
      assert.equal(r.status, 0, r.out);
      assert.ok(fs.existsSync(fx.envelope("old-unrelated")));
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });
});
