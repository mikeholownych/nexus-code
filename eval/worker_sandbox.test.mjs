import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as isolation from "./isolate.mjs";
import { containmentProblem, spawnContained } from "./resources.mjs";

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
  const compilers = await bridge.executeTool("run_command", {command:"go version && rustc --version && cargo --version"});
  assert.ok(compilers.success && ["go","rustc","cargo"].every(name => compilers.output.includes("pinned " + name)), "pinned compilers not found");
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

// The evaluator account needs the sudo rule from eval/host/provision.sh, so that run is opt-in.
const evaluatorAccount = process.env.NEXUS_EVAL_TEST_ACCOUNT;
for (const runAs of [undefined, evaluatorAccount ?? "nexus-eval"]) {
const skip = process.platform !== "linux" ? "Linux Bubblewrap transport"
  : runAs && !evaluatorAccount ? "set NEXUS_EVAL_TEST_ACCOUNT to a provisioned evaluator account" : false;
test(`installed evaluator uses networkless sibling RPC without nested user namespaces${runAs ? " as the evaluator account" : ""}`, { timeout: runAs ? 60000 : 30000, skip }, async () => {
  const mutation = process.env.NEXUS_WORKER_MUTATION;
  if (mutation) {
    assert.equal(process.env.MUTATION_PARENT_SENTINEL, undefined);
    if (mutation === "1") assert.equal(os.homedir(), "/home/test");
    if (mutation === "account" && !runAs) {
      // The driver made this file in the host's home, and the host always has something in /run.
      assert.equal(path.isAbsolute(process.env.NEXUS_HOST_FIXTURE), true);
      assert.equal(fs.existsSync(process.env.NEXUS_HOST_FIXTURE), false, "host home visible");
      assert.deepEqual(fs.readdirSync("/run"), [], "host runtime directory visible");
      assert.deepEqual(Object.keys(os.networkInterfaces()).filter((name) => name !== "lo"), [], "host network visible");
    }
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
    // Stand-ins for the pinned compilers, mounted where the evaluator mounts the real ones.
    const toolchains = { goRoot: path.join(dir, "go"), rustRoot: path.join(dir, "rust") };
    for (const [toolchain, names] of [[toolchains.goRoot, ["go"]], [toolchains.rustRoot, ["rustc", "cargo"]]]) {
      fs.mkdirSync(path.join(toolchain, "bin"), { recursive: true });
      for (const name of names) fs.writeFileSync(path.join(toolchain, "bin", name), `#!/bin/sh\necho "pinned ${name}"\n`, { mode: 0o755 });
    }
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
      "--ro-bind-try",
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
      "--ro-bind",
      toolchains.goRoot,
      "/usr/local/go",
      "--ro-bind",
      toolchains.rustRoot,
      "/usr/local/nexus-qual/rust",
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
    const spec = isolation.evaluatorWorkerSpec({ agent, common, core, workspace: dir + "/ws", supervisor, dist, toolchains, proxyDirectory: dir + "/proxy", runAs });
    if (runAs) {
      fs.chmodSync(dir, 0o711);
      isolation.grantRunAsAccess(runAs, ["ws", "home", "proxy"].map((name) => path.join(dir, name)));
    }
    const launch = (script, { cmd, argv } = spec, stderr = "pipe") =>
      spawnSync(cmd, argv, {
        cwd: "/",
        env: {},
        encoding: "utf8",
        timeout: 20000,
        killSignal: "SIGKILL", // a supervisor that waits forever also outlives SIGTERM
        stdio: ["pipe", "pipe", stderr],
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
    if (runAs) assert.notEqual(fs.statSync(dir + "/ws/proof").uid, process.getuid(), "the worker ran as the operator");
    // A read-only helper gets its own files-only worker. The mounts hold even for a caller that skips the CLI's checks.
    const helpers = launch(`
      import { RustCoreBridge } from "/cli/dist/tools.js";
      import { withChildMemory } from "/cli/dist/core/child_memory.js";
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import net from "node:net";
      import { createInterface } from "node:readline";
      const socket = net.connect("/run/eval-proxy/helper.sock");
      const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
      let id = 0;
      const call = async (method, params) => {
        socket.write(JSON.stringify({ id: ++id, method, params }) + "\\n");
        return JSON.stringify(JSON.parse((await lines.next()).value));
      };
      assert.ok((await call("read_file", { path: "proof" })).includes("isolated"), "helper worker cannot read");
      fs.mkdirSync(".nexus", { recursive: true }); // the agent's state can appear after its helper starts
      fs.writeFileSync(".nexus/state.json", "parent-state");
      await call("run_command", { command: "touch /tmp/ran && echo helper-''ran", shell: "/bin/sh" }).then((reply) =>
        assert.ok(!reply.includes("helper-ran"), "helper worker runs commands"));
      await call("write_file", { path: "helper-wrote", content: "x" });
      assert.ok(!fs.existsSync("helper-wrote"), "helper worker can write");
      const search = await call("trigram_search", { query: "parent-sta" });
      assert.ok(search.includes("result"), search);
      const state = await call("read_file", { path: ".nexus/state.json" });
      assert.ok(![search, state].some((reply) => reply.includes("parent-state")), "helper worker sees .nexus");
      socket.destroy();

      const open = (readOnly) => new RustCoreBridge("/workspace", "/bin/sh", "/core", false, readOnly, "bwrap");
      const parent = open(false);
      await withChildMemory({ workspace: "/workspace" }, async () => {
        assert.ok(parent.workerLaunch(["rpc"], "files").refused, "child uses its parent's workers");
        const children = [open(true), open(true), open(true)];
        const reads = await Promise.all(children.map((child) => child.executeTool("read_file", { path: "proof" })));
        assert.ok(reads.every((read) => read.success && read.output.includes("isolated")), JSON.stringify(reads));
        assert.ok(children[0].workerLaunch(["rpc"], "commands").refused, "helper command worker allowed");
        for (const child of children) await child.shutdown();
      });
      const read = await parent.executeTool("read_file", { path: "proof" });
      assert.ok(read.success, "agent lost its worker: " + JSON.stringify(read));
      await parent.shutdown();
      console.log("helpers confined");
      process.exit(0);
    `);
    assert.equal(helpers.status, 0, helpers.stderr || String(helpers.error));
    assert.match(helpers.stdout, /helpers confined/);
    assert.ok(!fs.existsSync(dir + "/proxy/helper.sock"), "helper socket outlived the run");
    // A stopped worker cannot act on a closed channel. The supervisor still ends it, and its commands, with the run.
    const stopItsWorker = `
      import { RustCoreBridge } from "/cli/dist/tools.js";
      import fs from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      for (const file of ["stopping", "beat"]) fs.rmSync(file, { force: true }); // from an earlier launch
      const bridge = new RustCoreBridge("/workspace", "/bin/sh", "/core", false, false, "bwrap");
      void bridge.executeTool("run_command", { command: "(while :; do date +%s%N > beat; sleep 0.05; done) & touch stopping; kill -STOP $PPID; wait" });
      const deadline = performance.now() + 4000;
      while (!(fs.existsSync("stopping") && fs.existsSync("beat")) && performance.now() < deadline) await delay(10);
      if (!fs.existsSync("beat")) throw new Error("command never started");
      let answer;
      do answer = await Promise.race([bridge.executeTool("run_command", { command: "true" }), delay(500)]);
      while (answer !== undefined && performance.now() < deadline); // the signal follows the file
      if (answer !== undefined) throw new Error("worker still answers");
      console.log("worker stopped");
      process.exit(0);
    `;
    const stopped = launch(stopItsWorker);
    assert.ok(!stopped.error, "a stopped worker blocked the end of the run");
    assert.equal(stopped.status, 0, stopped.stderr || String(stopped.error));
    assert.match(stopped.stdout, /worker stopped/);
    const beat = fs.readFileSync(dir + "/ws/beat", "utf8");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    assert.equal(fs.readFileSync(dir + "/ws/beat", "utf8"), beat, "a stopped worker's command outlived the run");
    // On SIGTERM this agent needs a moment to finish. The stubborn one then stays.
    const agentBeat = (stubborn) => JSON.stringify({ command: "/runner/node", argv: ["-e", `
      const fs = require("node:fs");
      process.on("SIGTERM", () => setTimeout(() => {
        fs.writeFileSync("agent-finished", "");
        if (!${stubborn}) process.exit();
      }, 300));
      setInterval(() => fs.writeFileSync("agent-beat", String(Date.now())), 50);
    `], env: { HOME: "/home/eval", PATH: "/usr/bin:/bin" } });
    const agentStarted = async () => {
      const deadline = performance.now() + 8000;
      while (!fs.existsSync(dir + "/ws/agent-beat") && performance.now() < deadline) await delay(20);
    };
    // The operator cannot signal the account's processes: interrupting the supervisor has to pass the signal on, end them
    // and say so. With a systemd user manager the same holds inside the resource contract, which T4's SIGTERM comes from.
    const limits = { cpuPercent: 200, memoryBytes: 2 ** 31, tasks: 512 };
    for (const [resources, stubborn] of runAs ? [[null, false], [null, true], ...(process.env.XDG_RUNTIME_DIR ? [[limits, false]] : [])] : []) {
      for (const file of ["agent-beat", "agent-finished"]) fs.rmSync(path.join(dir, "ws", file), { force: true });
      const { child: interrupted, containment } = spawnContained(spec, resources, { cwd: "/", stdio: ["pipe", "ignore", "inherit"] });
      const ended = once(interrupted, "close");
      interrupted.stdin.end(agentBeat(stubborn));
      await agentStarted();
      if (containment) {
        containment.signal("SIGTERM", 5000);
        await ended;
        const final = await containment.final;
        assert.equal(containmentProblem(final), null);
        assert.equal(final.signal, "SIGTERM");
        assert.ok(final.signals[0].delivered > 0);
        assert.equal(final.signals[0].forced, false, "the grace period ran out");
      } else {
        interrupted.kill("SIGTERM");
        const end = await Promise.race([ended, delay(8000, undefined, { ref: false })]);
        if (!end) interrupted.kill("SIGKILL");
        assert.ok(end, "an interrupted run did not end");
        assert.deepEqual(end, [null, "SIGTERM"]);
      }
      assert.ok(fs.existsSync(dir + "/ws/agent-finished"), "the agent did not get the signal and time to finish");
      const last = fs.readFileSync(dir + "/ws/agent-beat", "utf8");
      await delay(300);
      assert.equal(fs.readFileSync(dir + "/ws/agent-beat", "utf8"), last, "the agent outlived its interrupted supervisor");
    }
    if (runAs) {
      // Copies of the supervisor whose kill fails: once, and then always.
      const { asUser } = await import("./validate.mjs");
      const failing = (kill, signal = "kill -s $1 $pids") => {
        const file = path.join(dir, "supervisor.mjs");
        let source = fs.readFileSync(supervisor, "utf8");
        for (const [from, to] of [[`'kill -KILL "$0"'`, kill], ["kill -s $1 $pids", signal], ['"./validate.mjs"', JSON.stringify(path.join(root, "eval/validate.mjs"))]]) {
          assert.equal(source.split(from).length, 2, from);
          source = source.replace(from, () => to);
        }
        fs.writeFileSync(file, source);
        return { ...spec, argv: spec.argv.map((arg) => (arg === supervisor ? file : arg)) };
      };
      const killLeft = (errors) => {
        for (const pid of new Set(Array.from(errors.matchAll(/^left: (\d+)$/gm), (match) => match[1]))) {
          const { cmd, argv } = asUser(runAs, "/usr/bin/bwrap", ["--ro-bind", "/", "/", "--", "/bin/sh", "-c", 'kill -KILL "$0"', pid]);
          spawnSync(cmd, argv, { env: {} });
        }
      };
      const retried = launch(stopItsWorker, failing(`attempt ? 'kill -KILL "$0"' : "exit 1"`));
      assert.ok(retried.status === 0, "one failed kill ended the run");
      // The worker stays, and holds this output open, until it is killed here.
      const log = path.join(dir, "stderr");
      const output = fs.openSync(log, "w");
      const abandoned = launch(stopItsWorker, failing(`'echo "left: $0" >&2; exit 1'`), output);
      fs.closeSync(output);
      const errors = fs.readFileSync(log, "utf8");
      killLeft(errors);
      assert.ok(!abandoned.error, "a worker that cannot be stopped blocked the end of the run");
      assert.equal(abandoned.status, 1);
      assert.match(errors, /could not stop a sandbox of the evaluator account/);
      // The same while the agent still runs: an interruption that cannot stop it, or reach it, has to say so.
      const interrupt = async ({ cmd, argv }, launched = agentBeat(true)) => {
        const again = fs.openSync(log, "w");
        fs.rmSync(dir + "/ws/agent-beat");
        const run = spawn(cmd, argv, { cwd: "/", env: {}, stdio: ["pipe", "ignore", again] });
        fs.closeSync(again);
        const exited = once(run, "exit");
        run.stdin.end(launched);
        await agentStarted();
        run.kill("SIGTERM");
        const exit = await Promise.race([exited, delay(8000, undefined, { ref: false })]);
        if (!exit) run.kill("SIGKILL");
        const errors = fs.readFileSync(log, "utf8");
        killLeft(errors);
        return { exit, errors };
      };
      const unstoppable = await interrupt(failing(`'echo "left: $0" >&2; exit 1'`));
      assert.ok(unstoppable.exit, "an interrupted run did not report a failed stop");
      assert.deepEqual(unstoppable.exit, [1, null]);
      assert.match(unstoppable.errors, /could not stop a sandbox of the evaluator account/);
      // The score of an interrupted run counts on this: only an agent that got the signal makes it end with the signal.
      const unreached = await interrupt(failing(`'kill -KILL "$0"'`, "exit 1"));
      assert.ok(unreached.exit, "an undelivered signal blocked the end of the run");
      assert.ok(unreached.exit[1] === null, "an undelivered signal was reported as delivered");
      assert.match(unreached.errors, /SIGTERM did not reach the agent/);
      // Its runner can still be there for a signal that comes as the agent ends by itself. This copy's signal goes nowhere.
      const late = await interrupt(failing(`'kill -KILL "$0"'`, ":"), JSON.stringify({
        command: "/runner/node",
        argv: ["-e", 'require("node:fs").writeFileSync("agent-beat", ""); setTimeout(() => process.exit(7), 1000)'],
        env: { HOME: "/home/eval", PATH: "/usr/bin:/bin" },
      }));
      assert.ok(late.exit?.[1] !== "SIGTERM", "an agent that ended by itself was reported as interrupted");
      assert.deepEqual(late.exit, [7, null]);
      assert.match(late.errors, /SIGTERM did not reach the agent/);
    }
    fs.writeFileSync(dir + "/ws/.git/config", "[include]\n path = ../included.cfg\n");
    fs.writeFileSync(dir + "/ws/included.cfg", "");
    const unsafe = launch("console.log('unexpected launch')");
    assert.equal(unsafe.error, undefined);
    assert.equal(unsafe.signal, null);
    assert.ok(!unsafe.stdout.includes("unexpected launch"), "external Git settings accepted");
    assert.equal(unsafe.status, 1);
    assert.match(unsafe.stderr, /cannot pin evaluator Git settings/);
  } finally {
    // Loaded only here: scripts/mutation/evaluator_workers.py runs this file with the transport's own modules alone.
    if (runAs) {
      const { normalizeRunAsPermissions } = await import("./cleanup.mjs");
      const { asUserSpec } = await import("./validate.mjs");
      for (const name of ["ws", "home"]) await normalizeRunAsPermissions(runAs, path.join(dir, name), asUserSpec);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

}

test("only the installed Nexus launcher or sidecar may select sibling RPC", () => {
  const launcher = (config, command = "/package/bin/nexus") => isolation.siblingRuntime(config, command, ["run"], "/package");
  assert.equal(launcher({}), "/package");
  assert.equal(launcher({agent:"nexus"}), "/package");
  assert.equal(launcher({agent:"goose"}), undefined);
  assert.equal(launcher({agent:"nexus", runAs:"fixture"}), "/package");
  assert.equal(launcher({}, "/other/bin/nexus"), undefined);
  const env = (config, ...argv) => isolation.siblingRuntime(config, "/usr/bin/env", argv, "/package");
  assert.equal(env({}, "node", "/package/lib/cli/dist/sidecar.js", "--yes"), "/package");
  assert.equal(env({runAs:"fixture"}, "node", "/package/lib/cli/dist/sidecar.js"), "/package");
  assert.equal(env({}, "node", "/other/lib/cli/dist/sidecar.js"), undefined);
  assert.equal(env({}, "node", "/package/lib/cli/dist/index.js"), undefined);
  assert.equal(env({}, "NODE_OPTIONS=--import=/workspace/x.mjs", "node", "/package/lib/cli/dist/sidecar.js"), undefined);
  assert.equal(env({}), undefined);
});

test("the installed worker binary must lie in a validated runtime mount", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worker-core-")));
  try {
    const installed = path.join(dir, "package");
    const coreDir = path.join(installed, "lib/core");
    const binary = path.join(coreDir, "harness-core");
    fs.mkdirSync(coreDir, { recursive: true });
    fs.writeFileSync(binary, "");
    assert.equal(isolation.installedWorkerCore(installed, [coreDir]), binary);
    assert.equal(isolation.installedWorkerCore(installed, [installed]), binary, "a mounted parent directory covers the worker");
    const outside = /outside the validated runtime/;
    assert.throws(() => isolation.installedWorkerCore(installed, []), outside);
    assert.throws(() => isolation.installedWorkerCore(installed, [path.join(installed, "lib/co")]), outside, "a shared name prefix is not a parent");
    fs.renameSync(binary, path.join(dir, "elsewhere"));
    fs.symlinkSync(path.join(dir, "elsewhere"), binary);
    assert.throws(() => isolation.installedWorkerCore(installed, [installed]), outside, "a link can lead out of the mount");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
