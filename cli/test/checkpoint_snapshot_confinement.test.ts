/**
 * Checkpoint JSON is untrusted local state. A malformed or edited record must not crash lookups,
 * make Git execute shell text, delete a directory outside the checkpoint store, or restore outside
 * content into the workspace.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import mutableFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { CheckpointManager } from "../src/checkpoint.js";

function setup(git = false): { root: string; home: string; ws: string; cpDir: string; cm: CheckpointManager } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkpoint-confine-"));
  const home = path.join(root, "home");
  const ws = path.join(root, "ws");
  fs.mkdirSync(home);
  fs.mkdirSync(ws);
  if (git) {
    execFileSync("git", ["init", "-q"], { cwd: ws });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: ws });
    execFileSync("git", ["config", "user.name", "test"], { cwd: ws });
  }
  process.env.HOME = home;
  const cm = new CheckpointManager(ws);
  const hash = crypto.createHash("sha256").update(ws).digest("hex").slice(0, 12);
  return { root, home, ws, cpDir: path.join(home, ".nexus", "checkpoints", hash), cm };
}

function writeRecord(cpDir: string, name: string, record: Record<string, unknown>): string {
  fs.mkdirSync(cpDir, { recursive: true });
  const file = path.join(cpDir, name);
  fs.writeFileSync(file, JSON.stringify(record));
  return file;
}

function withSetup(git: boolean, run: (s: ReturnType<typeof setup>) => void): void {
  const previousHome = process.env.HOME;
  const s = setup(git);
  try {
    run(s);
  } finally {
    process.env.HOME = previousHome;
    fs.rmSync(s.root, { recursive: true, force: true });
  }
}

test("a malformed record cannot crash list or lookup", () => {
  withSetup(false, ({ cpDir, cm }) => {
    writeRecord(cpDir, "bad.json", { name: "no id", timestamp: "0" });
    writeRecord(cpDir, "bad2.json", { id: "cp_1_abcd", name: 123, timestamp: {} });
    assert.deepEqual(cm.listCheckpoints(), []);
    assert.equal(cm.getCheckpoint("nope"), null);
  });
});

test("malicious id and gitRef text is never executed", () => {
  withSetup(false, ({ root, cpDir, cm }) => {
    const marker = path.join(root, "PWNED");
    writeRecord(cpDir, "inj.json", {
      id: `cp_x; touch ${marker}`,
      name: "inj",
      timestamp: "1",
      gitRef: `HEAD; touch ${marker}2`,
    });
    writeRecord(cpDir, "cp_1_abcd.json", {
      id: "cp_1_abcd",
      name: "inj2",
      timestamp: "2",
      gitRef: `HEAD; touch ${marker}3`,
    });
    assert.deepEqual(cm.listCheckpoints().map((c) => c.id), ["cp_1_abcd"]);
    cm.pruneCheckpoints(0);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.existsSync(`${marker}2`), false);
    assert.equal(fs.existsSync(`${marker}3`), false);
  });
});

test("prune cannot delete a directory outside the checkpoint snapshots", () => {
  withSetup(false, ({ root, cpDir, cm }) => {
    const victim = path.join(root, "victim");
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, "keep.txt"), "keep");
    writeRecord(cpDir, "cp_1_abcd.json", { id: "cp_1_abcd", name: "old", timestamp: "1", snapshotDir: victim });
    cm.pruneCheckpoints(0);
    assert.equal(fs.existsSync(path.join(victim, "keep.txt")), true);
  });
});

test("restore cannot copy a directory outside the checkpoint snapshots", () => {
  withSetup(false, ({ root, ws, cpDir, cm }) => {
    const victim = path.join(root, "victim");
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, "secret.txt"), "outside");
    writeRecord(cpDir, "cp_1_abcd.json", { id: "cp_1_abcd", name: "old", timestamp: "1", snapshotDir: victim });
    const result = cm.restore("cp_1_abcd");
    assert.equal(result.success, false);
    assert.equal(fs.existsSync(path.join(ws, "secret.txt")), false);
  });
});

test("git-backed prune, diff and restore never execute state text", () => {
  withSetup(true, ({ root, cpDir, cm }) => {
    const marker = path.join(root, "PWNED");
    writeRecord(cpDir, "inj.json", {
      id: `cp_x; touch ${marker}`,
      name: "inj",
      timestamp: "1",
      gitRef: "HEAD",
    });
    writeRecord(cpDir, "cp_1_abcd.json", {
      id: "cp_1_abcd",
      name: "inj",
      timestamp: "2",
      gitRef: `HEAD; touch ${marker}2`,
    });
    cm.pruneCheckpoints(0);
    assert.equal(fs.existsSync(marker), false, "id text must not reach a shell");
    assert.equal(fs.existsSync(`${marker}2`), false, "prune must not use a non-hex gitRef");

    writeRecord(cpDir, "cp_1_abcd.json", {
      id: "cp_1_abcd",
      name: "inj",
      timestamp: "2",
      gitRef: `HEAD; touch ${marker}3`,
    });
    cm.getDiff("cp_1_abcd");
    assert.equal(fs.existsSync(`${marker}3`), false, "diff must not use a non-hex gitRef");

    writeRecord(cpDir, "cp_1_abcd.json", {
      id: "cp_1_abcd",
      name: "inj",
      timestamp: "2",
      gitRef: `HEAD; touch ${marker}4`,
    });
    cm.restore("cp_1_abcd");
    assert.equal(fs.existsSync(`${marker}4`), false, "restore must not use a non-hex gitRef");
  });
});

test("a record id that does not match its filename is ignored", () => {
  withSetup(false, ({ cpDir, cm }) => {
    writeRecord(cpDir, "evil.json", { id: "cp_1_abcd", name: "evil", timestamp: "1" });
    assert.deepEqual(cm.listCheckpoints(), []);
    assert.equal(cm.getCheckpoint("cp_1_abcd"), null);
  });
});

test("terminal controls in a checkpoint name and timestamp are stripped", () => {
  withSetup(false, ({ cpDir, cm }) => {
    writeRecord(cpDir, "cp_1_abcd.json", {
      id: "cp_1_abcd",
      name: "evil\u001b]0;x\u0007",
      timestamp: "1\u009b2J",
    });
    const [checkpoint] = cm.listCheckpoints();
    assert.equal(checkpoint.name, "evil]0;x");
    assert.equal(checkpoint.timestamp, "12J");
  });
});

test("a legitimate snapshot is still pruned", () => {
  withSetup(false, ({ cpDir, cm }) => {
    const snapshot = path.join(cpDir, "snapshots", "cp_1_abcd");
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(path.join(snapshot, "file.txt"), "old");
    writeRecord(cpDir, "cp_1_abcd.json", { id: "cp_1_abcd", name: "old", timestamp: "1", snapshotDir: snapshot });
    assert.equal(cm.listCheckpoints().length, 1);
    cm.pruneCheckpoints(0);
    assert.equal(fs.existsSync(snapshot), false);
    assert.equal(fs.existsSync(path.join(cpDir, "cp_1_abcd.json")), false);
  });
});

for (const git of [false, true]) {
  for (const phase of ["before rename", "after rename", "directory sync"] as const) {
    test(`DR119 ${git ? "Git" : "plain"} publication failure ${phase} preserves exactly the published resources`, () => {
      withSetup(git, ({ ws, cm, cpDir }) => {
        const run = (...args: string[]) => execFileSync("git", args, { cwd: ws, encoding: "utf8" }).trim();
        if (git) run("commit", "--allow-empty", "-qm", "base");
        const file = path.join(ws, "draft");
        fs.writeFileSync(file, "first");
        const first = cm.createCheckpoint("first");
        const original = fs.readFileSync(path.join(cpDir, first.id + ".json"));
        fs.writeFileSync(file, "second");
        const rename = mutableFs.renameSync;
        const sync = mutableFs.fsyncSync;
        let published = false;
        const fail = () => { throw Object.assign(new Error("injected publication failure"), { code: "EIO" }); };
        try {
          mutableFs.renameSync = (from, to) => {
            if (path.dirname(String(to)) !== cpDir || !String(to).endsWith(".json")) return rename(from, to);
            if (phase === "before rename") fail();
            rename(from, to);
            published = true;
            if (phase === "after rename") fail();
          };
          mutableFs.fsyncSync = fd => {
            if (published && phase === "directory sync" && fs.fstatSync(fd).isDirectory()) fail();
            sync(fd);
          };
          syncBuiltinESMExports();
          assert.throws(() => cm.createCheckpoint("second"),
            phase === "before rename" ? /injected publication failure/ : /published.*durability/i);
        } finally {
          mutableFs.renameSync = rename;
          mutableFs.fsyncSync = sync;
          syncBuiltinESMExports();
        }
        const reopened = new CheckpointManager(ws);
        const records = reopened.listCheckpoints();
        const ids = records.map(record => record.id).sort();
        assert.equal(ids.length, phase === "before rename" ? 1 : 2);
        assert.deepEqual(fs.readdirSync(path.join(cpDir, "snapshots")).sort(), ids);
        if (git) assert.deepEqual(run("for-each-ref", "--format=%(refname:strip=3)", "refs/nexus/checkpoints/").split("\n").sort(), ids);
        assert.deepEqual(fs.readFileSync(path.join(cpDir, first.id + ".json")), original);
        for (const record of records) {
          const result = reopened.restore(record.id);
          assert.ok(result.success, result.message);
          assert.equal(fs.readFileSync(file, "utf8"), record.name);
        }
        assert.ok(reopened.createCheckpoint("retry").id);
      });
    });
  }
}

test("DR120 a failed snapshot removal leaves a record for exactly one successful retry", () => {
  withSetup(true, ({ ws, cm, cpDir }) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: ws, encoding: "utf8" }).trim();
    git("commit", "--allow-empty", "-qm", "base");
    fs.writeFileSync(path.join(ws, "draft"), "draft");
    const cp = cm.createCheckpoint("retry");
    const rm = mutableFs.rmSync;
    try {
      mutableFs.rmSync = (file, options) => {
        if (String(file) === cp.snapshotDir) throw new Error("injected snapshot removal failure");
        rm(file, options);
      };
      syncBuiltinESMExports();
      const result = cm.pruneCheckpoints(0);
      assert.equal(result.prunedCount, 0);
      assert.ok(fs.existsSync(path.join(cpDir, cp.id + ".json")));
      assert.deepEqual(result.failedIds, [cp.id]);
    } finally {
      mutableFs.rmSync = rm;
      syncBuiltinESMExports();
    }
    assert.equal(git("rev-parse", "refs/nexus/checkpoints/" + cp.id), cp.gitRef);
    assert.equal(fs.readFileSync(path.join(cp.snapshotDir!, "draft"), "utf8"), "draft");
    const retry = new CheckpointManager(ws).pruneCheckpoints(0);
    assert.equal(retry.prunedCount, 1, retry.message);
    assert.equal(retry.retainedCount, 0);
    assert.equal(git("for-each-ref", "refs/nexus/checkpoints"), "");
    assert.equal(fs.existsSync(cp.snapshotDir!), false);
    assert.equal(new CheckpointManager(ws).pruneCheckpoints(0).prunedCount, 0);
  });
});

test("DR120 unavailable Git retains its record while independent plain snapshots prune", () => {
  withSetup(true, ({ root, ws, cm }) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: ws, encoding: "utf8" }).trim();
    git("commit", "--allow-empty", "-qm", "base");
    const cp = cm.createCheckpoint("git");
    fs.renameSync(path.join(ws, ".git"), path.join(root, "hidden"));
    const plain = new CheckpointManager(ws);
    const other = plain.createCheckpoint("plain");
    const result = plain.pruneCheckpoints(0);
    assert.equal(result.prunedCount, 1);
    assert.deepEqual(result.failedIds, [cp.id]);
    assert.equal(fs.existsSync(other.snapshotDir!), false);
    assert.deepEqual(plain.listCheckpoints().map(item => item.id), [cp.id]);
    fs.renameSync(path.join(root, "hidden"), path.join(ws, ".git"));
    assert.equal(git("rev-parse", "refs/nexus/checkpoints/" + cp.id), cp.gitRef);
    assert.equal(plain.pruneCheckpoints(0).prunedCount, 1);
    assert.equal(git("for-each-ref", "refs/nexus/checkpoints"), "");
    assert.equal(plain.pruneCheckpoints(0).prunedCount, 0);
  });
});
