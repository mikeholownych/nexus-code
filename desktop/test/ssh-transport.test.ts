import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, connect } from "node:net";
import { HostSupervisor } from "../src/host/supervisor.js";
import { sshLaunch } from "../src/ssh/transport.js";
import { shellQuote, scanHostKey } from "../src/ssh/profiles.js";
import { workspaceUri } from "../src/contracts/uri.js";

const exec = promisify(execFile);
const sshTestUser = process.env.NEXUS_DESKTOP_SSH_TEST_USER;
const sshTestHome = process.env.NEXUS_DESKTOP_SSH_TEST_HOME;
let sshIsolationSkip: string | false = false;
if (process.platform !== "linux") sshIsolationSkip = "Linux sshd fixture required";
else if (process.getuid?.() !== 0 || !sshTestUser || !sshTestHome) sshIsolationSkip = "requires root and NEXUS_DESKTOP_SSH_TEST_USER / NEXUS_DESKTOP_SSH_TEST_HOME for an isolated SSH account";
else {
  try {
    const { stdout } = await exec("getent", ["passwd", sshTestUser]);
    if (stdout.trim().split(":")[5] !== sshTestHome) sshIsolationSkip = "configured SSH test account home does not match its isolated home";
  } catch { sshIsolationSkip = "configured isolated SSH test account is unavailable"; }
}
test("one persistent SSH transport multiplexes scoped requests", { skip: sshIsolationSkip, timeout: 30000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus ssh server "));
  const hostKey = path.join(dir, "host"), clientKey = path.join(dir, "client");
  const reserve = createServer();
  await new Promise<void>(resolve => reserve.listen(0, "127.0.0.1", resolve));
  const addr = reserve.address();
  assert.ok(addr && typeof addr !== "string");
  const port = addr.port;
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  let daemon: ReturnType<typeof spawn> | undefined, host: HostSupervisor | undefined;
  let cleanup: (() => Promise<void>) | undefined, logs = "";
  try {
    for (const key of [hostKey, clientKey]) await exec("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    const key = (await fs.readFile(hostKey + ".pub", "utf8")).trim().split(" ").slice(0, 2).join(" ");
    await fs.copyFile(clientKey + ".pub", path.join(dir, "authorized_keys"));
    await exec("chown", ["-R", sshTestUser!, dir]);
    const cfg = path.join(dir, "sshd_config");
    await fs.writeFile(cfg, [
      `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey "${hostKey}"`,
      `AuthorizedKeysFile "${path.join(dir, "authorized_keys")}"`, `AllowUsers ${sshTestUser}`, "PasswordAuthentication no",
      "KbdInteractiveAuthentication no", "UsePAM no", "StrictModes no", "PermitUserRC no", "LogLevel VERBOSE",
      `PidFile "${path.join(dir, "pid")}"`, "AllowTcpForwarding no", "PermitTTY no",
    ].join("\n") + "\n");
    daemon = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", cfg], { stdio: ["ignore", "ignore", "pipe"] });
    daemon.stderr!.on("data", b => { logs = (logs + b.toString()).slice(-8192); });
    for (let i = 0; ; i++) {
      if (daemon.exitCode !== null) throw new Error("Fixture SSH server failed to start");
      const ready = await new Promise<boolean>(resolve => {
        const s = connect(port, "127.0.0.1");
        s.once("connect", () => { s.destroy(); resolve(true); });
        s.once("error", () => resolve(false));
      });
      if (ready) break;
      if (i >= 50) throw new Error("Fixture SSH server timed out");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const profile = { id: "00000000-0000-4000-8000-000000000001", name: "Fixture", host: "127.0.0.1",
      user: sshTestUser!, port, identity: clientKey, directory: dir, key };
    assert.ok((await scanHostKey(profile, "/usr/bin/ssh-keyscan")).some(k => k.key === key));
    const cmd = ["HOME=" + shellQuote(dir), "exec", shellQuote(process.execPath), shellQuote(path.resolve("dist/host.cjs"))].join(" ");
    const connection = await sshLaunch("/usr/bin/ssh", profile, undefined, cmd, dir);
    cleanup = connection.cleanup;
    host = new HostSupervisor(connection.launch);
    const opened = await host.open(dir, true);
    await fs.writeFile(path.join(dir, "one"), "one"); await fs.writeFile(path.join(dir, "two"), "two");
    const scope = { workspaceId: opened.workspaceId, generation: opened.generation };
    const reads = await Promise.all(["one", "two"].map(name => host!.rpc.request("fs.read", { ...scope, uri: workspaceUri(scope.workspaceId, [name]) })));
    assert.deepEqual(reads.map(r => r.text), ["one", "two"]);
    await host.rpc.request("health.heartbeat", scope);
    assert.equal((logs.match(/Accepted publickey/g) ?? []).length, 1);
    const bad = await sshLaunch("/usr/bin/ssh", { ...profile, key: "ssh-ed25519 YWJjZA==" }, undefined, "true", dir);
    try {
      await assert.rejects(exec(bad.launch.executable, bad.launch.args, { timeout: 5000 }));
    } finally { await bad.cleanup(); }
  } finally {
    await host?.stop(); await cleanup?.();
    if (daemon && daemon.exitCode === null) {
      const exited = new Promise<void>(resolve => daemon!.once("exit", () => resolve()));
      daemon.kill(); await exited;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});
