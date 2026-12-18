import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeHome, ptyTest } from "./helpers/fixtures.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const tui = path.resolve(here, "../../core/target/release/nexus-tui");

ptyTest("restart retries a failed spawn and waits for the replacement session before submitting", {}, async () => {
  const home = makeHome();
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), TERM: "xterm-256color" };
  const fixture = path.join(home, "startup.mjs");
  try {
    fs.writeFileSync(fixture, String.raw`
import fs from "node:fs";
import readline from "node:readline";
const restarted = fs.existsSync("trace");
const log = value => fs.appendFileSync("trace", JSON.stringify(value) + "\n");
const emit = event => { log(event.type); console.log(JSON.stringify({ v: 1, ...event })); };
log(process.argv.slice(2));
readline.createInterface({ input: process.stdin }).on("line", line => {
  const command = JSON.parse(line);
  if (command.type === "shutdown") process.exit(0);
  if (command.type === "prompt.submit") {
    log(command.text);
    if (!restarted) process.exit(4);
  }
});
emit({ type: "hello", protocol: 1, pid: process.pid });
const ready = () => emit({ type: "session.state", workspace: process.cwd(), workspace_name: "w",
  model: "m", mode: "auto", git: null, busy: false });
if (!restarted) ready();
else {
  const timer = setInterval(() => {
    if (!fs.existsSync("ready")) return;
    clearInterval(timer);
    ready();
  }, 25);
  // On a failed launch test the TUI can disappear before readiness.
  // Let stdin EOF end this fixture even while the gate is closed.
  timer.unref();
}
`);
    const args = ["--live", "--sidecar", fixture, "--node", process.execPath];
    execFileSync(tui, [...args, "--check"], { cwd: home, env, timeout: 10_000 });
    assert.ok(!fs.existsSync(path.join(home, "trace")), "--check started a sidecar");

    execFileSync("python3", ["-B", "-c", String.raw`
import json, os, pathlib, signal, sys, time
from tui_diff_driver import DiffSession, has
tui, fixture, node = sys.argv[1:]
os.chdir(os.environ["HOME"])
runner = os.path.abspath("missing-node")
s = DiffSession([tui, "--live", "--sidecar", fixture, "--node", runner, "--", "--check"],
                dict(os.environ), 115, 35, [])
def screen(text):
    s.wait_screen(lambda rows: has(rows, text), 10, text)
def wait_record(record, count):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        s.pump(.05)
        lines = pathlib.Path("trace").read_text().splitlines()
        if lines.count(json.dumps(record)) == count:
            return
    raise AssertionError((record, lines, s.color.lines()))
try:
    screen("restart the agent")
    os.symlink(node, runner)
    s.send("r")
    screen("Enter send")
    s.send("x")
    s.send("\r")
    screen("restart the agent")
    s.send("r")
    wait_record("hello", 2)
    s.send("queued")
    s.send("\r")
    screen("your message is sent when it is ready")
    pathlib.Path("ready").touch()
    wait_record("queued", 1)
    s.send("\x03\x03")
    assert s.wait_exit(5) == 0
finally:
    if s.alive():
        os.kill(s.pid, signal.SIGKILL)
        os.waitpid(s.pid, 0)
`, tui, fixture, process.execPath], { cwd: path.join(here, "helpers"), env, timeout: 75_000 });
    const records = fs.readFileSync(path.join(home, "trace"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(records, [
      ["--check"], "hello", "session.state", "x",
      ["--check"], "hello", "session.state", "queued",
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
