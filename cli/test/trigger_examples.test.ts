/** BG-3: the documented example runs through the real CLI and runner against a scripted gateway, for a file change and for a signed webhook. */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CLI_DIR, cliEntry, intoSpacedDir, resolveCliEntry } from "./helpers/audit_fixture.js";
import { makeRepo, startGateway } from "./helpers/fixtures.js";
import { readReceipt, runnerAlive } from "../src/core/job_runner.js";
import { listJobs } from "../src/core/runner_store.js";
import { runnerWorld } from "./helpers/runner_fixture.js";
import { approveInRepo } from "./helpers/trigger_fixture.js";
import { trustRepo } from "./helpers/schedule_fixture.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXAMPLE = path.join(ROOT, "examples", "triggers");
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

async function runExample(mode: "file" | "webhook", entry: string[], spaced = false) {
  const world = runnerWorld();
  const made = fs.realpathSync(makeRepo({ "README.md": "This example is run by a trigger.\n" }));
  const spacedDir = spaced ? intoSpacedDir(made) : undefined;
  const repo = spacedDir?.repo ?? made;
  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "read_file", args: { path: "README.md" } }] }
    : { kind: "tools", calls: [{ name: "task_completed", args: { summary: "The first line says it is run by a trigger." } }] });
  const shim = path.join(world.root, "nexus");
  fs.writeFileSync(shim, `#!/usr/bin/env bash\nexec ${quote(process.execPath)} ${entry.map(quote).join(" ")} "$@"\n`, { mode: 0o700 });
  let stdout = "";
  let stderr = "";
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await trustRepo(world, repo);
    // What a person does in a terminal: read the file, then `nexus triggers approve` and type yes. The test records the same approvals directly.
    approveInRepo(world, repo, { copyFrom: path.join(EXAMPLE, "triggers.json") });
    child = spawn("bash", [path.join(EXAMPLE, "run.sh"), mode], {
      cwd: repo,
      env: { ...world.env, NEXUS_BIN: shim, LOCAL_LLM_ENDPOINT: gateway.url, LOCAL_LLM_MODEL: "m", NEXUS_TRIGGER_EXAMPLE_HOOK: "0123456789abcdef0123" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk) => { stdout += chunk; });
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise<number | null>((resolve, reject) => { child!.once("error", reject); child!.once("close", resolve); });
    assert.equal(code, 0, `${stdout}\n${stderr}`.slice(-3000));
    const id = /^started (job-[0-9a-f]{12})$/m.exec(stdout)?.[1];
    assert.ok(id, stdout);
    const receipt = readReceipt(world.paths, id!);
    assert.equal(receipt?.outcome, "COMPLETE");
    assert.equal(receipt?.unattended, true);
    assert.equal(receipt?.approval_mode, "read-only");
    assert.equal(receipt?.schedule_id, null);
    assert.equal(receipt?.trigger_id, mode === "file" ? "example-readme" : "example-hook");
    assert.equal(receipt?.trigger_event?.kind, mode === "file" ? "file-change" : "webhook");
    assert.match(receipt?.trigger_event?.id ?? "", mode === "file" ? /^fc-/ : /^wh-/);
    assert.equal(listJobs(world.paths).jobs.length, 1, "one event, one job");
    assert.match(stdout, /fired: 1/);
    assert.equal(gateway.requests.length, 2);
    assert.match(JSON.stringify(gateway.requests[0]), /UNTRUSTED EVENT DATA BEGIN/);
    if (mode === "file") assert.match(JSON.stringify(gateway.requests[0]), /README\.md/);
    else assert.match(stdout, /^202 /m);
    assert.equal(runnerAlive(world.paths), false, "the script stops the runner it started");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await world.cleanup();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
    spacedDir?.cleanup();
  }
}

test("examples/triggers: a README change fires the approved file-change trigger and the receipt names the trigger and event", { timeout: 240_000 }, () => runExample("file", cliEntry()));
test("examples/triggers: a signed webhook delivery to the loopback listener fires the approved webhook trigger", { timeout: 240_000 }, () => runExample("webhook", cliEntry()));

// Forced to the source entry, so a build in `cli/dist` cannot mask a broken loader or entry path; the child runs in a repository with spaces in its path and no node_modules.
const source = () => resolveCliEntry(CLI_DIR, { forceSource: true });
test("examples/triggers: the file-change example through the source entry, in a fixture repository with spaces in its path", { timeout: 240_000 }, () => runExample("file", source(), true));
test("examples/triggers: the webhook example through the source entry, in a fixture repository with spaces in its path", { timeout: 240_000 }, () => runExample("webhook", source(), true));

for (const mode of ["file", "webhook"]) {
  const scenarios = ["fresh", "unchanged", "reset", "malformed", "refused", "concurrent", "same event", "same job"];
  if (mode === "webhook") scenarios.push("late listener");
  for (const scenario of scenarios) {
    test("DR08 " + mode + " " + scenario, t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "trigger-status-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
      const oldJob = "job-aaaaaaaaaaaa";
      const newJob = "job-bbbbbbbbbbbb";
      const prefix = mode === "file" ? "fc-" : "wh-";
      const prior = prefix + "a".repeat(24);
      const event = prefix + "b".repeat(24);
      const fired = (count: number, job: string, id: string) =>
        "  fired: " + count + "; last 2026-01-01T00:00:00Z job " + job + " event " + id;
      const initial = fired(4, oldJob, prior);
      const next = {
        fresh: fired(5, newJob, event), unchanged: initial, reset: "  fired: 0",
        malformed: "  fired: 5; last unknown job " + newJob + " event invalid",
        refused: initial, concurrent: fired(6, newJob, event),
        "same event": fired(5, newJob, prior), "same job": fired(5, oldJob, event),
        "late listener": fired(5, newJob, event),
      }[scenario];
      const script = path.join(root, "example.sh");
      fs.writeFileSync(script, fs.readFileSync(path.join(EXAMPLE, "run.sh"), "utf8")
        .replace("{1..600}", "{1..5}").replaceAll("sleep 0.2", ":"));
      fs.writeFileSync(path.join(root, "deliver.mjs"), 'import fs from "node:fs"; fs.writeFileSync("delivered", "ok");');
      const shim = path.join(root, "fixture");
      fs.writeFileSync(shim, `#!/usr/bin/env bash
case "$1 $2" in
  "runner status") exit 0 ;;
  "triggers status")
    echo "  may run: yes"
    echo "  last recorded armed: yes"
    n=$(wc -l < calls 2>/dev/null || echo 0)
    echo x >> calls
    if [[ '${scenario}' == "late listener" && "$n" -lt 2 ]]; then
      echo "  webhook: POST /hook/example (the runner has no listener open)"
    else
      echo "  webhook: POST /hook/example on 127.0.0.1:1"
    fi
    if [[ ! -f README.md && ! -f delivered ]]; then
      echo '${initial}'
    elif [[ ! -f observed ]]; then
      touch observed
      echo '${initial}'
    else
      echo '${next}'
      if [[ '${scenario}' == refused ]]; then echo '  refused: 1; last now: denied'; exit 0; fi
    fi
    echo '  refused: 0' ;;
  "job logs"|"job status") echo "$*" >>jobs ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
      const result = spawnSync("bash", [script, mode], { cwd: root, encoding: "utf8", timeout: 10000,
        env: { ...process.env, NEXUS_BIN: shim, NEXUS_TRIGGER_EXAMPLE_HOOK: "0123456789abcdef" } });
      assert.ifError(result.error);
      const jobs = path.join(root, "jobs");
      if (scenario === "fresh" || scenario === "late listener") {
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^started job-bbbbbbbbbbbb$/m);
        assert.equal(fs.readFileSync(jobs, "utf8"), "job logs --follow " + newJob + "\njob status " + newJob + "\n");
      } else {
        assert.notEqual(result.status, 0);
        assert.equal(fs.existsSync(jobs), false);
        assert.doesNotMatch(result.stdout, /started /);
      }
      assert.doesNotMatch(result.stdout + result.stderr, /job-aaaaaaaaaaaa/);
    });
  }
}
