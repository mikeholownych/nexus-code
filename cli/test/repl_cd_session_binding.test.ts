import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("/cd rebinds the agent's session diff to the new session", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-repl-cd-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [home, first, second] = ["home", "first", "second"].map((name) => path.join(root, name));
  for (const dir of [home, first, second]) fs.mkdirSync(dir);
  const script = path.join(root, "driver.mts");
  fs.writeFileSync(script, `
import { ApplicationCore } from ${JSON.stringify(path.join(cli, "src/core/app.ts"))};
import { InteractiveRepl } from ${JSON.stringify(path.join(cli, "src/repl.ts"))};
const app = new ApplicationCore({ endpoint: "http://127.0.0.1:1/v1", model: "m", maxSteps: 2, temperature: 0, workspace: ${JSON.stringify(first)}, shell: "bash" });
const agent = app.getAgent();
const bound: string[] = [];
const bind = agent.bindSessionDiff.bind(agent);
agent.bindSessionDiff = (id: string, dir?: string) => { bound.push(id); bind(id, dir); };
const repl = new InteractiveRepl(app, "review") as InteractiveRepl & { currentSessionId: string };
const before = repl.currentSessionId;
process.on("exit", () => console.log("RESULT " + JSON.stringify({ before, after: repl.currentSessionId, last: bound.at(-1) })));
await repl.start();
app.shutdown();
`);
  const run = spawnSync(process.execPath, ["--import", "tsx", script], {
    cwd: cli, encoding: "utf8", timeout: 60_000, input: `/cd ${second}\n`, env: { ...process.env, HOME: home },
  });
  const result = /RESULT (\{.*\})/.exec(run.stdout);
  assert.ok(result, `the REPL did not finish (status ${run.status}, signal ${run.signal}):\n${run.stdout}\n${run.stderr}`);
  const { before, after, last } = JSON.parse(result[1]!) as { before: string; after: string; last?: string };
  assert.notEqual(after, before, "/cd starts a new session");
  assert.equal(last, after, "the agent records diffs and approvals under the session that is being saved");
});
