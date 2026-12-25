import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { generateKeyPairSync, sign } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sha256, signedManifest } from "../src/host/runtime.js";
import { activateRemote, provisionRemote, remoteCommand, remoteHostCommand, previousRemote } from "../src/ssh/provision.js";

const exec = promisify(execFile);
test("offline bootstrap verifies, serializes, repairs and retains prior generations", { skip: process.platform !== "linux" }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus provision "));
  const home = path.join(tmp, "home"), source = path.join(tmp, "source");
  await fs.mkdir(home); await fs.mkdir(source);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust = publicKey.export({ type: "spki", format: "pem" }).toString();
  const files = [];
  for (const name of ["node", "host.cjs", "sidecar.js", "harness-core"]) {
    const bytes = Buffer.from("fixture " + name);
    await fs.writeFile(path.join(source, name), bytes);
    files.push({ path: name, sha256: sha256(bytes), size: bytes.length, executable: name === "node" });
  }
  const manifest = Buffer.from(JSON.stringify({ version: 1, desktop: "1.4.2", protocol: 1, platform: "linux", arch: process.arch, files }));
  const signature = sign(null, manifest, privateKey);
  const mp = path.join(source, "manifest.json"), sp = path.join(source, "manifest.sig"), archive = path.join(tmp, "runtime.tar");
  await fs.writeFile(mp, manifest); await fs.writeFile(sp, signature);
  await exec("tar", ["-cf", archive, "-C", source, "manifest.json", "manifest.sig", ...files.map(f => f.path)]);
  const runtime = { manifest: mp, signature: sp, archive, publicKey: trust };
  const launch = async (command: string) => ({ launch: { executable: "/bin/sh", args: ["-c", command], env: { ...process.env, HOME: home } }, cleanup: async () => {} });
  try {
    assert.throws(() => signedManifest(manifest, Buffer.alloc(64), trust), /signature/);
    const [a, b] = await Promise.all([provisionRemote(runtime, launch), provisionRemote(runtime, launch)]);
    assert.equal(a, b);
    assert.match(remoteHostCommand(a), /host\.cjs/);
    const base = path.join(home, ".nexus", "desktop-runtime");
    await fs.chmod(path.join(base, a, "node"), 0o600);
    const modeRepaired = await provisionRemote(runtime, launch);
    assert.notEqual(modeRepaired, a);
    assert.ok((await fs.stat(path.join(base, modeRepaired, "node"))).mode & 0o111);
    await activateRemote(modeRepaired, trust, launch);
    assert.equal(await fs.readlink(path.join(base, "active")), modeRepaired);
    await fs.writeFile(path.join(base, modeRepaired, "host.cjs"), "tampered");
    const repaired = await provisionRemote(runtime, launch);
    assert.notEqual(repaired, modeRepaired);
    assert.equal(await fs.readFile(path.join(base, modeRepaired, "host.cjs"), "utf8"), "tampered");
    await activateRemote(repaired, trust, launch);
    assert.equal(await fs.readlink(path.join(base, "active")), repaired);
    await assert.rejects(previousRemote(repaired, trust, launch), /unavailable/);
    await fs.writeFile(path.join(base, modeRepaired, "host.cjs"), "fixture host.cjs");
    assert.equal(await previousRemote(repaired, trust, launch), modeRepaired);
    await activateRemote(modeRepaired, trust, launch);
    assert.equal(await fs.readlink(path.join(base, "active")), modeRepaired);
    await fs.writeFile(sp, Buffer.alloc(64));
    await assert.rejects(provisionRemote(runtime, launch), /signature/);
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

test("remote provisioning keeps a valid reply when the receiver closes the archive pipe early", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-provision-pipe-"));
  const archive = path.join(tmp, "archive"); await fs.writeFile(archive, Buffer.alloc(1024 * 1024));
  try {
    const reply = await remoteCommand({ executable: "/bin/sh", args: ["-c", "printf '{\"ok\":true,\"state\":\"match\"}'"] }, archive);
    assert.deepEqual(reply, { ok: true, state: "match" });
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});
