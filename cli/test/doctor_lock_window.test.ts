/**
 * doctor --fix's lock: a lock file that is empty or unreadable but recent belongs to a writer between "create" and
 * "write pid", not to a dead process, so it is not taken over; an old one is (docs/INVARIANTS.md I-LIFE-3, EI-4).
 */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireLock } from "../src/doctor.js";

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-dlock-"));
  const dir = path.join(home, ".nexus");
  fs.mkdirSync(dir, { mode: 0o700 });
  return { home, lock: path.join(dir, "doctor.lock") };
}

test("a fresh empty lock is held by a writer mid-write and is not stolen", () => {
  const { home, lock } = setup();
  try {
    fs.writeFileSync(lock, "", { mode: 0o600 });
    assert.equal(acquireLock(home, lock), undefined);
    assert.equal(fs.existsSync(lock), true, "the lock is left alone");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("an old empty lock, and a lock naming a dead pid, are taken over", () => {
  const { home, lock } = setup();
  try {
    fs.writeFileSync(lock, "", { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    assert.ok(acquireLock(home, lock), "an old empty lock is stale");
    fs.rmSync(lock);
    fs.writeFileSync(lock, "999999", { mode: 0o600 });
    assert.ok(acquireLock(home, lock), "a dead pid is stale");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("a lock naming a live process is held", () => {
  const { home, lock } = setup();
  try {
    fs.writeFileSync(lock, String(process.ppid), { mode: 0o600 });
    assert.equal(acquireLock(home, lock), undefined);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
