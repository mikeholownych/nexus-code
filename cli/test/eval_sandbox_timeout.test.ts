// A sandbox timeout must end the whole sandbox, including when it fires while bwrap is still setting up.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { agentSandboxArgv, isolatedArgv, isolatedProcessArgv, runIsolatedProcess, sandboxAvailable } from "../../eval/isolate.mjs";

const skip = process.platform !== "linux" || !sandboxAvailable() ? "bubblewrap is unavailable on this host" : false;

/** Run `action`, tolerating only the codes a process that already exited (or is not ours) produces. */
function unlessGone<T>(action: () => T, gone: T): T {
  try { return action(); }
  catch (error) {
    if (["ENOENT", "ESRCH", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return gone;
    throw error;
  }
}

/** Pids whose command line names `marker`. */
function processesNaming(marker: string): number[] {
  return fs.readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).map(Number)
    .filter((pid) => unlessGone(() => fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(marker), false));
}

test("a timeout at any point of sandbox start-up returns and leaves no process behind", { skip, timeout: 240_000 }, async () => {
  for (const timeoutMs of [1, 3, 5, 10, 20, 40]) {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "eval-sandbox-timeout-"));
    let watchdog: NodeJS.Timeout | undefined;
    try {
      fs.writeFileSync(path.join(workspace, "solution.mjs"), "while (true) {}\n");
      const spec = isolatedProcessArgv({
        cwd: workspace, command: process.execPath, argv: ["/workspace/solution.mjs"],
        readOnlyPaths: [process.execPath], allowedFiles: [process.execPath], workspaceReadOnly: true, timeoutMs,
      });
      const result = await Promise.race([
        runIsolatedProcess(spec),
        new Promise<null>((resolve) => { watchdog = setTimeout(() => resolve(null), 20_000); }),
      ]);
      assert.ok(result, `the run with timeoutMs ${timeoutMs} never returned`);
      assert.equal(result.timedOut, true);
      // Exit of the namespace init is asynchronous: allow it a moment, then require an empty list.
      for (let attempt = 0; attempt < 50 && processesNaming(workspace).length; attempt++) await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(processesNaming(workspace), [], `timeoutMs ${timeoutMs} left sandbox processes running`);
    } finally {
      clearTimeout(watchdog);
      for (const pid of processesNaming(workspace)) unlessGone(() => process.kill(pid, "SIGKILL"), true);
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }
});

// The runner stops a sandbox by signalling its process group; a new session inside bwrap would leave that group.
test("sandbox commands stay in the process group the runner signals", { skip }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eval-sandbox-argv-"));
  try {
    const [cwd, home, proxyDirectory, supervisorRoot] = ["ws", "home", "proxy", "supervisor"].map((name) => {
      const directory = path.join(root, name);
      fs.mkdirSync(directory);
      return directory;
    });
    const supervisorPath = path.join(supervisorRoot, "supervisor.mjs");
    fs.writeFileSync(supervisorPath, "");
    const builders = {
      isolatedArgv: isolatedArgv({ cwd, home: false, command: "true" }),
      isolatedProcessArgv: isolatedProcessArgv({ cwd, command: "/usr/bin/true", argv: [], timeoutMs: 1000 }),
      agentSandboxArgv: agentSandboxArgv({ cwd, home, proxyDirectory, supervisorPath }),
    };
    for (const [name, spec] of Object.entries(builders)) assert.equal(spec.argv.includes("--new-session"), false, name);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
