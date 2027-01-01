import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as isolation from "./isolate.mjs";

const root = path.resolve(import.meta.dirname, "..");
const core = process.env.NEXUS_CORE_BIN ?? path.join(root, "core/target/release/harness-core");
const supervisor = path.join(root, "eval/agent_sandbox.mjs");
const dist = path.join(root, "cli/dist");
const candidate = `
import { sandboxStartupRefusal } from "/cli/dist/sandbox.js";
import { RustCoreBridge } from "/cli/dist/tools.js";
import assert from "node:assert/strict";
assert.equal(sandboxStartupRefusal("bwrap"), undefined, "confined evaluator admission refused");
assert.ok(sandboxStartupRefusal("docker", false));
const bridge = new RustCoreBridge("/workspace", "/bin/sh", "/core", false, false, "bwrap");
try {
  assert.ok(bridge.workerLaunch(["call","--tool","write_file","--args","{}"], "files").refused, "one-shot fallback allowed");
  const write = await bridge.executeTool("write_file", {path:"proof", content:"isolated"});
  assert.ok(write.success, JSON.stringify(write));
  const result = await bridge.executeTool("run_command", {command:"if test -w .git/config; then echo git-''writable; fi; if grep -qx marker /run/eval-proxy/probe 2>/dev/null; then echo proxy-''visible; fi; test -e .git/config && test ! -e /home/eval/private && test -z \\"$LOCAL_LLM_API_KEY\\" && ! unshare -Ur true && cat proof"});
  assert.ok(!result.output.includes("git-writable"), "Git settings writable");
  assert.ok(!result.output.includes("proxy-visible"), "worker can see evaluator proxy");
  assert.ok(result.success && result.output.includes("isolated"), JSON.stringify(result));
  const fs = await import("node:fs");
  const {setTimeout: delay} = await import("node:timers/promises");
  const active = bridge.executeTool("run_command",{command:"touch started; sleep 1; touch late"});
  const deadline = performance.now() + 4000;
  while (!fs.existsSync("started") && performance.now() < deadline) await delay(10);
  assert.ok(fs.existsSync("started"),"command never started");
  await bridge.shutdown();
  await active;
  await delay(1400);
  assert.equal(fs.existsSync("late"), false, "command survived relay retirement");
  const other = new RustCoreBridge("/workspace", "/bin/sh", "/core", false, false, "bwrap");
  assert.ok(other.workerLaunch(["rpc"],"commands").refused,"channel reused after retirement");
  await other.shutdown();
  console.log("isolated RPC completed");
} finally { bridge.shutdown(); }
`;

test("installed evaluator uses networkless sibling RPC without nested user namespaces", { timeout: 30000, skip: process.platform === "linux" ? false : "Linux Bubblewrap transport" }, () => {
  if (process.env.NEXUS_WORKER_MUTATION === "1") {
    assert.equal(process.env.MUTATION_PARENT_SENTINEL, undefined);
    assert.equal(os.homedir(), "/home/test");
    assert.equal(fs.statfsSync("/tmp").type, 0x01021994);
    assert.throws(() => fs.writeFileSync(path.join(root,"cli/dist/write-probe"), "no"), {code:"EROFS"});
    assert.throws(() => fs.writeFileSync(path.join(root,"cli/node_modules/write-probe"), "no"), {code:"EROFS"});
  }
  assert.ok(core && fs.existsSync(core), "matching worker required");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workers-"));
  try {
    for (const part of ["ws", "ws/.git", "proxy", "home"]) fs.mkdirSync(path.join(dir, part));
    // Descriptor admission is captured at import. Start a new process without worker channels.
    const forged = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { evaluatorPipes, sandboxStartupRefusal } from "./sandbox.js";
      console.log(JSON.stringify([evaluatorPipes(), Boolean(sandboxStartupRefusal("bwrap", false))]));
    `], {
      cwd: dist, encoding: "utf8", timeout: 5000,
      env: { HOME: path.join(dir, "home"), NEXUS_EVALUATOR_PIPES: "1" },
    });
    assert.ifError(forged.error);
    assert.equal(forged.status, 0, forged.stderr);
    const [admitted, refused] = JSON.parse(forged.stdout);
    assert.ok(admitted === false && refused === true, "forged startup accepted");
    fs.writeFileSync(path.join(dir, "ws/.git/HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(dir, "ws/.git/config"), "");
    fs.writeFileSync(path.join(dir, "proxy/probe"), "marker");
    fs.writeFileSync(path.join(dir, "home/private"), "fixture");
    const common = [
      "--unshare-user",
      "--unshare-pid",
      "--unshare-net",
      "--disable-userns",
      "--die-with-parent",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--ro-bind",
      "/usr/bin",
      "/usr/bin",
      "--ro-bind",
      "/usr/lib",
      "/usr/lib",
      "--ro-bind",
      "/lib64",
      "/lib64",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/bin",
      "/bin",
      "--bind",
      dir + "/ws",
      "/workspace",
      "--tmpfs",
      "/home",
      "--dir",
      "/home/eval",
      "--tmpfs",
      "/run",
    ];
    const agent = [
      ...common,
      "--bind",
      dir + "/home",
      "/home/eval",
      "--ro-bind",
      dir + "/proxy",
      "/run/eval-proxy",
      "--ro-bind",
      supervisor,
      "/runner/agent_sandbox.mjs",
      "--ro-bind",
      process.execPath,
      "/runner/node",
      "--ro-bind",
      dist,
      "/cli/dist",
      "--ro-bind",
      root + "/cli/node_modules",
      "/cli/node_modules",
      "--ro-bind",
      root + "/cli/package.json",
      "/cli/package.json",
      "--ro-bind",
      core,
      "/core",
      "--chdir",
      "/workspace",
      "--clearenv",
      "--",
      "/runner/node",
      "/runner/agent_sandbox.mjs",
      "--worker-fds",
    ];
    const spec = isolation.evaluatorWorkerSpec({ agent, common, core, workspace: dir + "/ws", supervisor, dist });
    const launch = (script) =>
      spawnSync(spec.cmd, spec.argv, {
        cwd: "/",
        env: {},
        encoding: "utf8",
        timeout: 20000,
        input: JSON.stringify({
          command: "/runner/node",
          argv: ["--input-type=module", "-e", script],
          env: { HOME: "/home/eval", PATH: "/usr/bin:/bin", LOCAL_LLM_API_KEY: "fixture" },
        }),
      });
    const child = launch(candidate);
    assert.equal(child.status, 0, child.stderr || String(child.error));
    assert.match(child.stdout, /isolated RPC completed/);
    assert.equal(fs.readFileSync(dir + "/ws/proof", "utf8"), "isolated");
    fs.writeFileSync(dir + "/ws/.git/config", "[include]\n path = ../included.cfg\n");
    fs.writeFileSync(dir + "/ws/included.cfg", "");
    const unsafe = launch("console.log('unexpected launch')");
    assert.equal(unsafe.error, undefined);
    assert.equal(unsafe.signal, null);
    assert.ok(!unsafe.stdout.includes("unexpected launch"), "external Git settings accepted");
    assert.equal(unsafe.status, 1);
    assert.match(unsafe.stderr, /cannot pin evaluator Git settings/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("only the installed Nexus launcher may select sibling RPC without an account switch", () => {
  const select = config => isolation.siblingRuntime(config, "/package/bin/nexus", "/package");
  assert.equal(select({}), "/package");
  assert.equal(select({agent:"nexus"}), "/package");
  assert.equal(select({agent:"goose"}), undefined);
  assert.equal(select({agent:"nexus", runAs:"fixture"}), undefined);
  assert.equal(isolation.siblingRuntime({}, "/other/bin/nexus", "/package"), undefined);
});
