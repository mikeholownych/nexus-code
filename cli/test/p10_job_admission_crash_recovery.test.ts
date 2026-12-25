import "./helpers/leak_guard.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { OperationStore } from "../src/core/operation_runner.js";
import { planOperationGit } from "../src/core/operation_git.js";
import { makeRepo, startGateway } from "./helpers/fixtures.js";
import { runnerWorld, startedJobId, until } from "./helpers/runner_fixture.js";

test("detached job durably admits its effective policy before worktree creation and recovers it after process death", { timeout: 180_000, skip: process.platform === "linux" ? false : "process-tree fault injection requires Linux" }, async () => {
  const world = runnerWorld();
  const repo = makeRepo({ "README.md": "recovery target\n" });
  const faultDir = path.join(world.root, "git-fault");
  const marker = path.join(world.root, "worktree-created.marker");
  fs.mkdirSync(faultDir, { mode: 0o700 });
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const wrapper = path.join(faultDir, "git");
  fs.writeFileSync(wrapper, `#!/bin/sh
"${realGit}" "$@"
status=$?
if [ "$status" -eq 0 ] && [ ! -e "${marker}" ]; then
  worktree=0
  add=0
  integration=0
  for arg in "$@"; do
    [ "$arg" = "worktree" ] && worktree=1
    [ "$arg" = "add" ] && add=1
    case "$arg" in */integration) integration=1 ;; esac
  done
  if [ "$worktree" -eq 1 ] && [ "$add" -eq 1 ] && [ "$integration" -eq 1 ]; then
    runner_pid=$(ps -o ppid= -p "$PPID" | tr -d ' ')
    printf '%s %s\\n' "$PPID" "$runner_pid" > "${marker}"
    kill -KILL "$PPID"
    kill -KILL "$runner_pid"
  fi
fi
exit "$status"
`, { mode: 0o700 });

  let operationId: string | undefined;
  let effectiveInferenceCapAtDispatch: number | undefined;
  const store = new OperationStore(repo, path.join(world.stateDir, "tasks"), world.home);
  const gateway = await startGateway(() => {
    assert.ok(operationId, "the provider cannot be called before the job ID is known");
    effectiveInferenceCapAtDispatch = store.load(operationId).policy.maxInferenceCalls;
    return { kind: "tools", calls: [{ name: "task_completed", args: { summary: "The detached job recovered after its integration worktree was created." } }] };
  });
  try {
    const runner = await world.startRunner([], { PATH: `${faultDir}${path.delimiter}${process.env.PATH ?? ""}`, NEXUS_OPERATION_MAX_INFERENCE_CALLS: "1" });
    const start = await world.run(["job", "start", "--prompt", "Inspect the repository and report that it is ready.", "-w", repo, "-e", gateway.url, "-m", "m"]);
    assert.equal(start.code, 0, start.stderr);
    const id = startedJobId(start.stdout);
    operationId = world.job(id)!.operationId;
    await until(() => fs.existsSync(marker), 60_000, () => `the worker's integration worktree creation fault point\n${world.job(id) ? JSON.stringify(world.job(id)) : "job not yet accepted"}`);
    const [workerPid, runnerPid] = fs.readFileSync(marker, "utf8").trim().split(/\s+/).map(Number);
    assert.equal(workerPid, world.job(id)?.attempts[0]?.pid, "fault injection killed the recorded worker");
    assert.equal(runnerPid, runner.proc.pid, "fault injection killed the runner that owned that attempt");
    assert.deepEqual(await runner.exited, { code: null, signal: "SIGKILL" });

    const interrupted = world.job(id)!;
    assert.ok(interrupted.state === "STARTING" || interrupted.state === "RUNNING", `the job remains nonterminal at the fault point: ${interrupted.state}`);
    assert.equal(store.has(interrupted.operationId), true, "operation admission precedes Git worktree setup");
    const admitted = store.load(interrupted.operationId);
    assert.equal(admitted.policy.maxInferenceCalls, 1, "the effective operation limit is durable before the worktree side effect");
    assert.equal(admitted.origin?.kind, "job");
    const plan = planOperationGit(repo, interrupted.operationId, interrupted.baseCommit);
    assert.equal(fs.existsSync(plan.integrationWorktree), true, "Git completed the side effect before the injected process death");
    assert.equal(gateway.requests.length, 0, "no provider request occurred before durable operation admission");

    await world.startRunner([], { NEXUS_OPERATION_MAX_INFERENCE_CALLS: "5" });
    const ended = await world.waitJob(id, ["COMPLETE", "BLOCKED", "FAILED", "CANCELLED", "TIMED_OUT"], 120_000);
    assert.equal(ended.state, "COMPLETE", JSON.stringify(ended));
    assert.equal(ended.attempts.length, 2);
    assert.equal(ended.autoResumes, 1);
    assert.equal(ended.attempts[0].end?.reason, "crashed");
    assert.equal(ended.attempts[0].end?.code, null);
    assert.equal(ended.attempts[0].end?.signal, null, "the runner was killed before it could observe the worker's signal");
    assert.equal(gateway.requests.length, 1, "the provider is called only after recovery persists the operation");
    assert.equal(effectiveInferenceCapAtDispatch, 1, "the effective operation limit at job submission must survive restart");
    const recovered = store.load(interrupted.operationId);
    assert.equal(recovered.git?.integrationWorktree, plan.integrationWorktree);
    assert.equal(recovered.origin?.kind, "job");
    assert.equal(recovered.status, "COMPLETE");
  } finally {
    await world.cleanup();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});


test("replaying a committed start never launches a second worker", async () => {
  const { bench } = await import("./helpers/runner_fixture.js");
  const { makeRepo } = await import("./helpers/fixtures.js");
  const { submitRequest } = await import("../src/core/job_runner.js");
  const fs = await import("node:fs");
  const repo = makeRepo(), b = bench(repo);
  try {
    const runner = b.runner(); runner.start();
    const submission = b.submission();
    submitRequest(b.paths, { kind: "start", ...submission }); runner.tick();
    assert.equal(b.workers.length, 1);
    const replay = submitRequest(b.paths, { kind: "start", ...submission }); runner.tick();
    assert.equal(b.workers.length, 1);
    const { requestRefusal } = await import("../src/core/job_runner.js");
    assert.equal(requestRefusal(b.paths, replay), undefined);
  } finally { await b.cleanup(); fs.rmSync(repo, { recursive: true, force: true }); }
});
