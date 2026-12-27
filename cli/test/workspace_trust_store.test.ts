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
import { spawnSync } from "node:child_process";
import { inParallel, whileHeldBeforeWriting } from "./helpers/parallel_processes.js";
import { startedAt } from "../src/core/process_identity.js";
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

const changeTrust = `
  import { setWorkspaceTrusted } from "./src/workspace_trust.ts";
  const apply = ([folder, trusted]) => setWorkspaceTrusted(folder, trusted);
`;

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

test("folders trusted by several processes at once are all recorded, with their project policy approvals", () => withHome(async (home, folder) => {
  const batches = names("p", 4).map((worker) => names(`${worker}-`, 10).map((name) => {
    const dir = folder(name);
    fs.writeFileSync(path.join(dir, ".nexus-security.json"), "{}");
    return dir;
  }));
  await inParallel(home, changeTrust, batches.map((batch) => batch.map((dir): Change => [dir, true])));

  assert.deepEqual(listTrustedWorkspaces().sort(), batches.flat().sort());
  const approvals = JSON.parse(fs.readFileSync(path.join(home, ".config", "nexus", "policy_trust.json"), "utf8"));
  assert.deepEqual(Object.keys(approvals.workspaces).sort(), batches.flat().sort());
}));

test("trust withdrawn while other processes trust folders stays withdrawn", () => withHome(async (home, folder) => {
  const withdrawn = names("old-", 10).map(folder);
  for (const dir of withdrawn) setWorkspaceTrusted(dir, true);
  const added = names("p", 3).map((worker) => names(`${worker}-`, 10).map(folder));

  await inParallel(home, changeTrust, [
    withdrawn.map((dir): Change => [dir, false]),
    ...added.map((batch) => batch.map((dir): Change => [dir, true])),
  ]);

  assert.deepEqual(withdrawn.filter((dir) => isWorkspaceListed(dir)), [], "no withdrawn folder is trusted again");
  assert.deepEqual(listTrustedWorkspaces().sort(), added.flat().sort());
}));

test("trust withdrawn while another process is writing the list stays withdrawn", () => withHome(async (home, folder) => {
  const [withdrawn, added] = [folder("old"), folder("new")];
  setWorkspaceTrusted(withdrawn, true);
  await whileHeldBeforeWriting<Change>(home, changeTrust, getTrustStorePath(), [added, true], [withdrawn, false]);
  assert.deepEqual(listTrustedWorkspaces(), [added]);
}));

test("a project policy approved while another process is writing the approvals is kept", () => withHome(async (home, folder) => {
  const folders = [folder("a"), folder("b")];
  for (const dir of folders) fs.writeFileSync(path.join(dir, ".nexus-security.json"), "{}");
  const store = path.join(home, ".config", "nexus", "policy_trust.json");
  await whileHeldBeforeWriting<Change>(home, changeTrust, store, [folders[0], true], [folders[1], true]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(store, "utf8")).workspaces).sort(), folders);
}));

/** Trusts `dir`, after `before`, in a process whose clock runs fast, so that the 30 seconds of waiting for a lock pass at once. */
function trustWithoutPatience(home: string, dir: string, before = "") {
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { setWorkspaceTrusted } from "./src/workspace_trust.ts";
    ${before}
    const now = Date.now;
    let skipped = 0;
    Date.now = () => now() + (skipped += 5_000);
    setWorkspaceTrusted(${JSON.stringify(dir)}, true);
  `], { cwd: cli, env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" });
}
const LOCKED = /the trusted-workspaces list is locked by another process \(.*trusted_workspaces\.json\.lock\)/;

test("a process that is still running keeps its lock, however long it has held it", () => withHome((home, folder) => {
  const store = getTrustStorePath();
  const lock = `${store}.lock`;
  const holder = JSON.stringify({ pid: process.pid, started: startedAt(process.pid) ?? "" });
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(lock, holder);
  const longAgo = new Date(Date.now() - 3_600_000);
  fs.utimesSync(lock, longAgo, longAgo);

  assert.match(trustWithoutPatience(home, folder("a")).stderr, LOCKED);
  assert.equal(fs.readFileSync(lock, "utf8"), holder);
  assert.equal(fs.existsSync(store), false, "nothing was changed");
}));

test("a lock file that is a broken link is reported after the wait, not retried for ever", () => withHome((home, folder) => {
  const store = getTrustStorePath();
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.symlinkSync(path.join(home, "nowhere"), `${store}.lock`);
  const run = trustWithoutPatience(home, folder("a"));
  assert.equal(run.signal, null, "it must not hang");
  assert.match(run.stderr, LOCKED);
  assert.equal(fs.existsSync(store), false, "nothing was changed");
}));

test("a lock left by a process that is gone does not block a change", () => withHome((_home, folder) => {
  const store = getTrustStorePath();
  fs.mkdirSync(path.dirname(store), { recursive: true });
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  fs.writeFileSync(`${store}.lock`, JSON.stringify({ pid: gone, started: "1" }));
  const dir = folder("a");
  setWorkspaceTrusted(dir, true);
  assert.deepEqual(listTrustedWorkspaces(), [dir]);
  assert.deepEqual(fs.readdirSync(path.dirname(store)), ["trusted_workspaces.json"], "no lock is left behind");
}));

test("a lock that is not a regular file is reported after the wait, not read for ever", { skip: process.platform === "win32" && "no named pipes in directories" }, () => withHome((home, folder) => {
  const store = getTrustStorePath();
  fs.mkdirSync(path.dirname(store), { recursive: true });
  const pipe = path.join(home, "pipe");
  const makePipe = (file: string) => assert.equal(spawnSync("mkfifo", [file]).status, 0);
  makePipe(pipe);
  for (const plant of [makePipe, (lock: string) => fs.symlinkSync(pipe, lock)]) {
    plant(`${store}.lock`);
    const run = trustWithoutPatience(home, folder("a"));
    assert.equal(run.signal, null, "it must not hang");
    assert.match(run.stderr, LOCKED);
    assert.deepEqual(fs.readdirSync(path.dirname(store)), [`${path.basename(store)}.lock`], "nothing was changed or left behind");
    fs.unlinkSync(`${store}.lock`);
  }
}));

test("a dead process's lock that cannot be removed is reported after the wait, not retried for ever", () => withHome((home, folder) => {
  const store = getTrustStorePath();
  const lock = `${store}.lock`;
  fs.mkdirSync(path.dirname(store), { recursive: true });
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  fs.writeFileSync(lock, JSON.stringify({ pid: gone, started: "1" }));
  // What an immutable lock file answers; file modes would not stop a test that runs as root.
  const run = trustWithoutPatience(home, folder("a"), `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (from === ${JSON.stringify(lock)}) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `);
  assert.equal(run.signal, null, "it must not hang");
  assert.match(run.stderr, LOCKED);
  assert.deepEqual(fs.readdirSync(path.dirname(store)), [path.basename(lock)], "nothing was changed or left behind");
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

test("a list that is a named pipe is reported, not waited for", { skip: process.platform === "win32" && "no named pipes in directories" }, () => withHome((home, folder) => {
  const store = getTrustStorePath();
  fs.mkdirSync(path.dirname(store), { recursive: true });
  assert.equal(spawnSync("mkfifo", [store]).status, 0);
  const run = trustWithoutPatience(home, folder("a"));
  assert.equal(run.signal, null, "it must not hang");
  assert.match(run.stderr, /trusted_workspaces\.json cannot be used \(it is not a regular file\)/);
  assert.deepEqual(fs.readdirSync(path.dirname(store)), [path.basename(store)], "no lock is left behind");
}));

test("a list that is a link to a file elsewhere is read", () => withHome((home, folder) => {
  const store = getTrustStorePath();
  const dir = folder("a");
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(path.join(home, "list.json"), JSON.stringify({ trustedPaths: [dir] }));
  fs.symlinkSync(path.join(home, "list.json"), store);
  assert.deepEqual(listTrustedWorkspaces(), [dir]);
}));

test("the older list form, a plain array, is still read and keeps its entries", () => withHome((_home, folder) => {
  const store = getTrustStorePath();
  const [first, second] = [folder("a"), folder("b")];
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(store, JSON.stringify([first]));
  setWorkspaceTrusted(second, true);
  assert.deepEqual(listTrustedWorkspaces(), [first, second]);
}));

test("nexus trust says that a folder is trusted when only its project policy could not be approved", () => withHome((home, folder) => {
  const dir = folder("a");
  fs.writeFileSync(path.join(dir, ".nexus-security.json"), "{}");
  // A directory in place of the approvals: they can be neither read nor replaced.
  fs.mkdirSync(path.join(home, ".config", "nexus", "policy_trust.json"), { recursive: true });
  const run = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "trust", dir], { cwd: cli, env: { ...process.env, HOME: home }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^Trusted: /);
  assert.ok(run.stderr.includes(`${dir} is trusted, but its project policy was not recorded as approved (`), run.stderr);
  assert.match(run.stderr, /its relaxations stay off\. Fix the cause, then run `nexus trust` for the folder again/);
  assert.deepEqual(listTrustedWorkspaces(), [dir]);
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
