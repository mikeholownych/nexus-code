/**
 * The trusted-workspaces list under several Nexus processes: no trusted folder is lost, no withdrawn trust comes back,
 * and a list that cannot be read is reported and kept instead of being replaced.
 */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { getTrustStorePath, isWorkspaceListed, listTrustedWorkspaces, setWorkspaceTrusted } from "../src/workspace_trust.js";

const cli = path.resolve(import.meta.dirname, "..");

async function withHome(run: (home: string, folder: (name: string) => string) => Promise<void> | void): Promise<void> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nx-trust-store-")));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    await run(home, (name) => {
      const dir = path.join(root, "work", name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

type Change = [folder: string, trusted: boolean];

/** Applies each list of changes in a process of its own. All of them are loaded and waiting before the first one writes. */
async function inParallel(home: string, work: Change[][]): Promise<void> {
  const source = `
    import { setWorkspaceTrusted } from "./src/workspace_trust.ts";
    process.once("message", (changes) => {
      for (const [folder, trusted] of changes) setWorkspaceTrusted(folder, trusted);
      process.disconnect();
    });
    process.send("ready");
  `;
  const workers = work.map(() => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: cli,
      env: { ...process.env, HOME: home },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    const closed = once(child, "close").then(([code]) => assert.equal(code, 0, stderr));
    // A worker that dies while loading fails the test instead of leaving it waiting.
    return { child, ready: Promise.race([once(child, "message"), closed.then(() => assert.fail("a worker ended before it was ready"))]), closed };
  });
  try {
    await Promise.all(workers.map((worker) => worker.ready));
    workers.forEach((worker, index) => worker.child.send(work[index]));
    await Promise.all(workers.map((worker) => worker.closed));
  } finally {
    for (const { child } of workers) if (child.exitCode === null) child.kill("SIGKILL");
  }
}

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

test("folders trusted by several processes at once are all recorded, with their project policy approvals", () => withHome(async (home, folder) => {
  const batches = names("p", 4).map((worker) => names(`${worker}-`, 10).map((name) => {
    const dir = folder(name);
    fs.writeFileSync(path.join(dir, ".nexus-security.json"), "{}");
    return dir;
  }));
  await inParallel(home, batches.map((batch) => batch.map((dir): Change => [dir, true])));

  assert.deepEqual(listTrustedWorkspaces().sort(), batches.flat().sort());
  const approvals = JSON.parse(fs.readFileSync(path.join(home, ".config", "nexus", "policy_trust.json"), "utf8"));
  assert.deepEqual(Object.keys(approvals.workspaces).sort(), batches.flat().sort());
}));

test("trust withdrawn while other processes trust folders stays withdrawn", () => withHome(async (home, folder) => {
  const withdrawn = names("old-", 10).map(folder);
  for (const dir of withdrawn) setWorkspaceTrusted(dir, true);
  const added = names("p", 3).map((worker) => names(`${worker}-`, 10).map(folder));

  await inParallel(home, [
    withdrawn.map((dir): Change => [dir, false]),
    ...added.map((batch) => batch.map((dir): Change => [dir, true])),
  ]);

  assert.deepEqual(withdrawn.filter((dir) => isWorkspaceListed(dir)), [], "no withdrawn folder is trusted again");
  assert.deepEqual(listTrustedWorkspaces().sort(), added.flat().sort());
}));

test("a lock left by a process that is gone does not block a change", { skip: process.platform !== "linux" && "elsewhere a lock's holder cannot be identified and is waited for" }, () => withHome((_home, folder) => {
  const store = getTrustStorePath();
  fs.mkdirSync(path.dirname(store), { recursive: true });
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  fs.writeFileSync(`${store}.lock`, JSON.stringify({ pid: gone, started: "1" }));
  const dir = folder("a");
  setWorkspaceTrusted(dir, true);
  assert.deepEqual(listTrustedWorkspaces(), [dir]);
  assert.deepEqual(fs.readdirSync(path.dirname(store)), ["trusted_workspaces.json"], "no lock is left behind");
}));

for (const [what, content] of [
  ["is cut off", '{ "trustedPaths": ["/work/a", '],
  ["is empty", ""],
  ["is another document", '{ "workspaces": [] }'],
] as const) {
  test(`a list that ${what} trusts nothing, and is reported and kept by every change`, () => withHome((_home, folder) => {
    const store = getTrustStorePath();
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.writeFileSync(store, content);
    const dir = folder("a");
    const problem = (error: Error) => error.message.includes(store) && /cannot be used/.test(error.message) && /fix or remove/i.test(error.message);

    assert.equal(isWorkspaceListed(dir), false);
    assert.throws(() => setWorkspaceTrusted(dir, true), problem);
    assert.throws(() => setWorkspaceTrusted(dir, false), problem);
    assert.throws(() => listTrustedWorkspaces(), problem);
    assert.equal(fs.readFileSync(store, "utf8"), content, "the file is as it was");
    assert.deepEqual(fs.readdirSync(path.dirname(store)), ["trusted_workspaces.json"]);
  }));
}

test("the older list form, a plain array, is still read and keeps its entries", () => withHome((_home, folder) => {
  const store = getTrustStorePath();
  const [first, second] = [folder("a"), folder("b")];
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(store, JSON.stringify([first]));
  setWorkspaceTrusted(second, true);
  assert.deepEqual(listTrustedWorkspaces(), [first, second]);
}));

test("nexus trust says what is wrong with the list, without a stack trace, and exits 1", () => withHome((home, folder) => {
  const store = getTrustStorePath();
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(store, "{");
  const dir = folder("a");
  for (const args of [[dir], ["--remove", dir], ["--list"]]) {
    const run = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "trust", ...args], { cwd: cli, env: { ...process.env, HOME: home }, encoding: "utf8" });
    assert.equal(run.status, 1, run.stderr);
    assert.ok(run.stderr.includes(store), run.stderr);
    assert.doesNotMatch(run.stderr, /^\s+at /m);
    assert.equal(run.stdout, "");
  }
}));
