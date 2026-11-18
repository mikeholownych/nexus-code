/**
 * Refreshing Nexus's own sign-in across processes (docs/INVARIANTS.md I-AUTH-5). A guard beside the credential store
 * serialises refreshes and the store is re-read after the guard is taken: a sign-in another process just refreshed is
 * used as it is, and the consumed refresh token is not used again (EI-3).
 */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { refreshStoredSignIn } from "../src/oauth_shared_refresh.js";

const cred = (access: string, refresh: string, expiresAt: number) => ({ type: "oauth" as const, access, refresh, expiresAt, label: "x", savedAt: "t" }) as any;

test("a sign-in another process refreshed while we waited is used, and no second refresh is made", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-shared-refresh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const guardPath = path.join(dir, "credentials.json.refresh.lock");
  fs.writeFileSync(guardPath, "", { mode: 0o600 }); // the guard file the real code creates (private)
  // The "other process": holds the guard, publishes a refreshed credential to the store (a file), then lets go. The wait
  // for the guard blocks this process, so the publication must come from the other side.
  const storeFile = path.join(dir, "store.json");
  fs.writeFileSync(storeFile, JSON.stringify(cred("old", "r0", 1)));
  const fresh = JSON.stringify(cred("fresh-from-other", "r1", Date.now() + 3_600_000));
  const holder = spawn("/usr/bin/flock", ["-x", guardPath, "-c", `echo held; sleep 1; printf '%s' '${fresh}' > ${storeFile}`], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
  let refreshes = 0;
  const out = await refreshStoredSignIn("chatgpt", cred("old", "r0", 1), "old", {
    guardPath,
    readStored: () => JSON.parse(fs.readFileSync(storeFile, "utf8")),
    refresh: async () => { refreshes++; throw new Error("must not refresh with a consumed token"); },
    save: () => { throw new Error("must not save"); },
  });
  assert.equal(out.access, "fresh-from-other");
  assert.equal(refreshes, 0);
});

test("when nobody else refreshed, the stored credential is refreshed once and saved", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-shared-refresh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved: any[] = [];
  const stored = cred("old", "r0", 1);
  const out = await refreshStoredSignIn("chatgpt", stored, "old", {
    guardPath: path.join(dir, "g.lock"),
    readStored: () => stored,
    refresh: async (_id, c) => cred("new", `${c.refresh}-rotated`, Date.now() + 3_600_000),
    save: (_id, c) => { saved.push(c); },
  });
  assert.equal(out.access, "new");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].refresh, "r0-rotated");
});

test("a forced refresh (the token was rejected) refreshes even though the stored token looks unexpired", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-shared-refresh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stored = cred("rejected", "r0", Date.now() + 3_600_000);
  let refreshes = 0;
  const out = await refreshStoredSignIn("chatgpt", stored, "rejected", {
    guardPath: path.join(dir, "g.lock"),
    readStored: () => stored,
    refresh: async () => { refreshes++; return cred("new", "r1", Date.now() + 3_600_000); },
    save: () => {},
  });
  assert.equal(refreshes, 1);
  assert.equal(out.access, "new");
});
