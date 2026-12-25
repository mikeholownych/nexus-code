import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { ProfileStore, profileSchema, shellQuote, fingerprint } from "../src/ssh/profiles.js";
import { sshLaunch } from "../src/ssh/transport.js";
import { remoteHostCommand } from "../src/ssh/provision.js";

test("profiles preserve trust and reject injection and invalid jump relationships", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus ssh "));
  const store = new ProfileStore(path.join(dir, "profiles.json"));
  const p = { id: randomUUID(), name: "Example", host: "example.test", user: "dev", port: 22, directory: "/work" };
  try {
    await store.put(p);
    const copy = await store.duplicate(p.id);
    const downstream = { ...p, id: randomUUID(), name: "Downstream", jumpId: p.id };
    const alternate = { ...p, id: randomUUID(), name: "Alternate" };
    await store.put(downstream); await store.put(alternate);
    await assert.rejects(store.put({ ...p, jumpId: alternate.id }), /Invalid jump profile/);
    await store.remove(downstream.id); await store.remove(alternate.id);
    assert.notEqual(copy.id, p.id);
    await assert.rejects(store.put({ ...p, jumpId: p.id }));
    assert.ok(!profileSchema.safeParse({ ...p, host: "-oProxyCommand=bad" }).success);
    assert.ok(!profileSchema.safeParse({ ...p, user: "x\nProxyCommand bad" }).success);
    await assert.rejects(sshLaunch("/usr/bin/ssh", p, undefined, "true", dir), /Verified host keys/);
    const key = "ssh-ed25519 YWJjZA==";
    await store.put({ ...p, key });
    assert.match(fingerprint(key), /^SHA256:/);
    await assert.rejects(store.put({ ...p, host: "other.test", key }), /new host trust/);
    const connection = await sshLaunch("/usr/bin/ssh", { ...p, key }, undefined, "echo fixed", dir);
    const config = await fs.readFile(connection.launch.args[1], "utf8");
    assert.match(config, /StrictHostKeyChecking yes/); assert.match(config, /ForwardAgent no/);
    await connection.cleanup();
    await store.remove(copy.id);
    assert.equal((await store.list()).length, 1);
    assert.equal(shellQuote("a'b"), "'a'\\''b'");
    assert.throws(() => remoteHostCommand("../../bad"));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
