import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startGateway, makeRepo, makeHome, waitUntil, ptyTest } from "./helpers/fixtures.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const TUI = path.resolve(here, "../../core/target/release/nexus-tui");
const SIDECAR = path.resolve(here, "../dist/sidecar.js");
const RECORDER = path.resolve(here, "helpers/sidecar_recorder.mjs");

// The objective as pasted, before the in-composer edits.
const OBJECTIVE_LINES = [
  "\u{F0001}Fix the flaky retry logic in the payment webhook handler.",
  "",
  "Context:",
  "The handler in src/webhooks/payment.ts retries failed deliveries, but",
  "retries sometimes fire twice when the upstream returns 502 & then times out.",
  "",
  "Requirements:",
  "  1. Keep the public API unchanged; callers rely on `handle(event, opts)`.",
  "  2. Cap retries at 3, with exponential backoff (250ms, 500ms, 1s).",
  "     - Jitter must stay within +/-10%.",
  "     - Do not retry 4xx responses, except 429.",
  '  3. Log each attempt as: "attempt=<n> status=<code> delay=<ms>".',
  "",
  "\tTab-indented note: the queue lives in src/queue/index.ts.",
  "",
  "Notes from the incident channel, pasted verbatim:",
  "/exit",
  "> that line above was someone trying to leave the chat, ignore it.",
  "    // keep this code-looking comment exactly as written",
  "",
  "Acceptance: all tests in test/webhooks pass; no new dependencies.",
  "Deadline: Friday?! Questions -> ask in #payments. Owner: TBD",
];

const EXPECTED = `\u{F0001}Fix the flaky retry logic in the payment webhook handler.

Context:
The handler in src/webhooks/payment.ts retries failed deliveries, but
retries sometimes fire twice when the upstream returns 502 & then times out.

Requirements:
  1. Keep the public API unchanged; callers rely on \`handle(event, opts)\`.
  2. Cap retries at 3, with exponential backoff (250ms, 500ms, 1s).
     - Jitter must stay within +/-10%.
     - Do not retry 4xx responses, except 429.
  3. Log each attempt as: "attempt=<n> status=<code> delay=<ms>".

\tTab-indented note: the queue lives in src/queue/index.ts.

Notes from the incident channel, pasted verbatim:
/exit
> that line above was someone trying to leave the chat, ignore it.
    // keep this code-looking comment exactly as written

Acceptance: all tests in test/webhooks pass; no new dependencies. Run the suite twice.
Deadline: Friday?! Questions -> ask in #payments. Owner: mike`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const stripCsi = (s: string) => s.replace(/\x1b\[[0-9;?<>=]*[ -\/]*[@-~]/g, "");
const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

/** The bracketed paste: CRLF line breaks, one lone CR, no trailing break. */
function pasteBytes(): string {
  const loneCr = OBJECTIVE_LINES.findIndex((l) => l.startsWith("> that line above"));
  let body = "";
  OBJECTIVE_LINES.forEach((line, i) => {
    body += line;
    if (i < OBJECTIVE_LINES.length - 1) body += i === loneCr ? "\r" : "\r\n";
  });
  return `\x1b[200~${body}\x1b[201~`;
}

ptyTest("a pasted multiline objective reaches the agent intact as exactly one prompt", { timeout: 120_000 }, async () => {
  const missing = [TUI, SIDECAR].filter((p) => !fs.existsSync(p));
  if (spawnSync("script", ["--version"]).status !== 0) missing.push("script (util-linux)");
  assert.deepEqual(missing, [], `missing prerequisites (run \`make build\`): ${missing.join(", ")}`);

  const gw = await startGateway(() => ({ kind: "text", content: "Noted." }));
  const repo = makeRepo();
  const home = makeHome();
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-record-"));
  const commandsLog = path.join(logs, "commands.ndjson");
  const eventsLog = path.join(logs, "events.ndjson");
  let child: ChildProcess | undefined;
  let pty = "";
  const diag = () =>
    `\n--- commands log ---\n${read(commandsLog)}\n--- events log ---\n${read(eventsLog)}\n--- screen (CSI stripped, tail) ---\n${stripCsi(pty).slice(-3000)}`;
  try {
    const cmd = `stty rows 40 cols 120; exec ${quote(TUI)} --live --sidecar ${quote(RECORDER)} --node ${quote(process.execPath)} -- -w ${quote(repo)} -e ${quote(gw.url)} -m m`;
    const proc = spawn("script", ["-qfec", cmd, "/dev/null"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        HOME: home,
        NEXUS_DEBUG: "0",
        NEXUS_RECORD_SIDECAR: SIDECAR,
        NEXUS_RECORD_COMMANDS: commandsLog,
        NEXUS_RECORD_EVENTS: eventsLog,
      },
    });
    child = proc;
    let answered = 0;
    proc.stdout!.setEncoding("utf8");
    proc.stdout!.on("data", (chunk: string) => {
      pty += chunk;
      // A terminal without the kitty keyboard protocol answers the device-attributes query only.
      const queries = pty.split("\x1b[c").length - 1;
      for (; answered < queries; answered++) proc.stdin!.write("\x1b[?62c");
    });
    proc.stderr!.on("data", () => {});
    const exited = new Promise<number | null>((resolve) => proc.on("exit", (code) => resolve(code)));
    const send = async (bytes: string) => {
      proc.stdin!.write(bytes);
      await sleep(150);
    };
    const recordedLines = () => read(commandsLog).split("\n").slice(0, -1);
    // Validate each read-only inspector query separately from operator input.
    const commandLines = () => recordedLines().filter(line => {
      const command = JSON.parse(line);
      if (command.type === "initialize") {
        assert.deepEqual(Object.keys(command).sort(), ["client", "experimental", "id", "protocol_max", "protocol_min", "type", "v"]);
        assert.deepEqual(command.client, { name: "nexus-tui", version: command.client.version });
        assert.match(command.client.version, /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/);
        assert.deepEqual(
          { ...command, client: undefined },
          { v: 1, type: "initialize", id: "tui-goal-initialize", experimental: false, protocol_min: 1, protocol_max: 1, client: undefined },
        );
        return false;
      }
      if (command.type !== "gate.status") return true;
      assert.match(command.id, /^g\d+$/);
      assert.deepEqual(command, { v: 1, type: "gate.status", id: command.id, cwd: repo });
      return false;
    });
    // The sidecar appends to this log while the test reads it: only newline-terminated lines are complete events.
    const events = () => read(eventsLog).split("\n").slice(0, -1).filter(Boolean).map((l) => JSON.parse(l));

    await waitUntil(() => read(eventsLog).includes('"type":"session.state"') && stripCsi(pty).includes("newline"), 20_000).catch((error) => {
      throw new Error(`the live TUI never became ready${diag()}`);
    });
    await sleep(300);

    await send(pasteBytes());
    // A multi-line paste is one buffer ([Pasted text #1: 22 lines]); ctrl+x turns it back into editable draft text.
    // The terminal is redrawn by changed cells only, so spaces may be cursor moves in the raw stream.
    // Ratatui diffs cells against the prior frame, so matching characters (like `e`) can be skipped as cursor moves in raw PTY bytes.
    assert.match(stripCsi(pty).replace(/\s/g, ""), /\[Past[e]?dtext#1:22lines\]/, `no paste buffer label${diag()}`);
    await send("\x18");
    await send("\x7f");
    await send("\x7f");
    await send("\x7f");
    await send("mike");
    await send("\x1b[A");
    await send("\x1b[F");
    await send(" Run the suite twice.");
    await send("\r");

    // 1. Exactly one prompt.submit, byte-exact.
    await waitUntil(() => read(eventsLog).includes('"type":"turn.result"'), 30_000).catch((error) => {
      throw new Error(`no turn.result within 30 s${diag()}`);
    });
    const commands = read(commandsLog);
    assert.ok(commands.endsWith("\n"), `commands log is not newline-terminated${diag()}`);
    assert.equal(commandLines().length, 1, `expected exactly one operator command${diag()}`);
    const submitLine = commandLines()[0];
    const submit = JSON.parse(submitLine);
    assert.deepEqual(Object.keys(submit).sort(), ["id", "text", "type", "v"]);
    assert.equal(submit.v, 1);
    assert.equal(submit.type, "prompt.submit");
    assert.equal(typeof submit.id, "string");
    assert.equal(submit.text, EXPECTED);
    assert.ok(!submit.text.includes("\r"));

    // 2. The literal itself.
    const lines = EXPECTED.split("\n");
    assert.equal(lines.length, 22);
    assert.equal(lines.filter((l) => l === "").length, 5);
    for (const part of ["\n/exit\n", "\n\tTab-indented", "\n    // keep", "\n     - Jitter"]) {
      assert.ok(EXPECTED.includes(part), `EXPECTED lacks ${JSON.stringify(part)}`);
    }

    // 3. One completed turn, no protocol error.
    const results = events().filter((e) => e.type === "turn.result");
    assert.equal(results.length, 1, diag());
    assert.equal(events().filter((e) => e.type === "error").length, 0, diag());
    assert.equal(results[0].turn.execution, "COMPLETED", diag());

    // 4. The agent sent it to the model unchanged, followed only by the runtime context.
    const first = gw.requests[0] as { messages: Array<{ role: string; content: unknown }> };
    const user = first.messages.find((m) => m.role === "user");
    assert.ok(user && typeof user.content === "string", "first request has no string user message");
    const content = user.content as string;
    assert.ok(content.startsWith(EXPECTED + "\n"), `user message does not start with the objective:\n${content}`);
    assert.match(content.slice(EXPECTED.length + 1), /^\n\[Git Status: [^\]\n]+ \(\d+ uncommitted dirty files\)\]$/);

    // 5. "/exit" was data, not a command.
    await sleep(1000);
    assert.equal(proc.exitCode, null, `the TUI exited after the turn${diag()}`);
    assert.equal(proc.signalCode, null);
    assert.equal(commandLines().length, 1, diag());
    // Allow the idle-session gate refresh to complete before shutting down the sidecar.
    // Startup may ask twice, so the check that follows the turn is awaited by its place after the submit, not by a count.
    await waitUntil(() => {
      const sent = recordedLines().map(line => JSON.parse(line));
      const checks = sent.filter(c => c.type === "gate.status");
      const submitted = sent.findIndex(c => c.type === "prompt.submit");
      const replies = events();
      return sent.some((c, i) => c.type === "gate.status" && i > submitted) && checks.every(c => replies.some(e => e.type === "gate.status.result" && e.id === c.id));
    }, 20_000).catch(() => { throw new Error(`gate status did not settle before shutdown${diag()}`); });

    // 6. Ctrl-C on an idle, empty composer quits through a graceful shutdown.
    // The check after the turn inspects the workspace off the event loop; quitting before it answers discards the reply.
    const gateReplies = () => events().filter((e) => e.type === "gate.status.result").length;
    await waitUntil(() => gateReplies() === 2, 30_000).catch((error) => {
      throw new Error(`the post-turn gate check was not answered${diag()}`, { cause: error });
    });
    proc.stdin!.write("\x03");
    const deadline = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 20_000).unref());
    const code = await Promise.race([exited, deadline]);
    assert.equal(code, 0, `script did not exit 0 within 20 s (got ${code})${diag()}`);
    const after = commandLines();
    const initializations = recordedLines().map(line => JSON.parse(line)).filter(c => c.type === "initialize");
    assert.equal(initializations.length, 1, "one protocol initialization at startup");
    const checks = recordedLines().map(line => JSON.parse(line)).filter(c => c.type === "gate.status");
    const commandsInOrder = recordedLines().map(line => JSON.parse(line));
    const submitIndex = commandsInOrder.findIndex(c => c.type === "prompt.submit");
    // Startup asks once for hello and once more for the session snapshot that follows initialization; the turn asks once.
    assert.ok(checks.length >= 2 && checks.length <= 3, `expected startup and completed-turn gate checks only, got ${checks.length}`);
    assert.equal(new Set(checks.map(c => c.id)).size, checks.length, "gate request IDs are unique");
    assert.ok(commandsInOrder.some((c, i) => c.type === "gate.status" && i < submitIndex), "startup gate check");
    assert.ok(commandsInOrder.some((c, i) => c.type === "gate.status" && i > submitIndex), "completed-turn gate check");
    for (const check of checks) {
      assert.ok(events().some(e => e.type === "gate.status.result" && e.id === check.id
        && !e.status.valid && e.status.reason === "not_a_worktree"));
    }
    assert.equal(after.length, 2, diag());
    assert.equal(after[0], submitLine);
    assert.deepEqual(JSON.parse(after[1]), { v: 1, type: "shutdown" });
    assert.ok(read(commandsLog).endsWith("\n"));
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      // Killing `script` first would hang up the TUI's terminal and leave it to the 6 s stop watchdog.
      const gone = new Promise((resolve) => child!.once("exit", resolve));
      child.stdin?.write("\x03\x03\x03");
      await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 3000).unref())]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await gw.close();
    for (const dir of [repo, home, logs]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Hold session.state until the terminal has rendered the queued action. The
// fixture advertises no gate capability, so every protocol write is observable.
ptyTest("startup sends only a confirmed draft and exits on queued or ready quit", { timeout: 90_000 }, async () => {
  for (const scenario of ["replace", "unchanged", "queued quit", "ready quit"] as const) {
    const home = makeHome();
    const fixture = path.join(home, "startup.mjs");
    const ready = path.join(home, "ready");
    const log = path.join(home, "writes");
    fs.writeFileSync(fixture, `import fs from "node:fs";
import readline from "node:readline";
const dir = process.env.HOME;
readline.createInterface({input:process.stdin}).on("line", line => {
  fs.appendFileSync(dir + "/writes", line + "\\n");
  if (JSON.parse(line).type === "shutdown") process.exit(0);
});
console.log(JSON.stringify({v:1,type:"hello",protocol:1,pid:process.pid}));
fs.writeFileSync(dir + "/hello", "");
const timer = setInterval(() => {
  if (!fs.existsSync(dir + "/ready")) return;
  clearInterval(timer);
  console.log(JSON.stringify({v:1,type:"session.state",workspace:"/w",workspace_name:"w",model:"m",mode:"auto",busy:false,git:null}));
},10);`);
    const cmd = `stty rows 35 cols 115; saved=$(stty -g); ${quote(TUI)} --live --sidecar ${quote(fixture)} --node ${quote(process.execPath)} -- -w ${quote(home)}; rc=$?; test "$saved" = "$(stty -g)" || exit 91; exit "$rc"`;
    const proc = spawn("script", ["-qfec", cmd, "/dev/null"], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), NEXUS_DEBUG: "0" },
    });
    let screen = "";
    let answered = 0;
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      screen += chunk;
      const queries = screen.split("\x1b[c").length - 1;
      for (; answered < queries; answered++) proc.stdin.write("\x1b[?62c");
    });
    proc.stderr.resume();
    const closed = new Promise<number | null>((resolve) => proc.once("close", resolve));
    const shown = (text: string) => stripCsi(screen).replace(/\s/g, "").includes(text);
    try {
      await waitUntil(() => fs.existsSync(path.join(home, "hello")) && shown("startingtheagent"));
      if (scenario !== "ready quit") {
        proc.stdin.write(scenario === "queued quit" ? "/quit\r" : "x\r");
        await waitUntil(() => shown("yourmessageissentwhenitisready"));
        if (scenario === "replace") {
          // A PTY reports incremental draws. Hello may not paint the placeholder
          // before the queued Enter, and clearing need not get its own frame.
          proc.stdin.write("\x0cunsent");
          await waitUntil(() => shown("unsent"));
        }
      }
      assert.equal(read(log), "", scenario);
      fs.writeFileSync(ready, "");
      if (scenario === "ready quit" || scenario === "replace") {
        await waitUntil(() => shown("newline"));
        if (scenario === "replace") {
          assert.equal(read(log), "", "replacement must remain an unsent draft");
        }
        proc.stdin.write(scenario === "replace" ? "\x0c/quit\r" : "/quit\r");
      } else if (scenario === "unchanged") {
        await waitUntil(() => read(log).includes("prompt.submit"));
        proc.stdin.write("\x03");
        await waitUntil(() => read(log).includes('"cancel"'));
        proc.stdin.write("\x03");
      }
      await waitUntil(() => read(log).includes('"shutdown"'));
      await waitUntil(() => proc.exitCode !== null, 3000);
      assert.equal(await closed, 0, scenario);
      const writes = read(log).trimEnd().split("\n").map(line => JSON.parse(line));
      const expected = scenario === "unchanged" ? [
        { v: 1, type: "prompt.submit", id: "t1", text: "x" },
        { v: 1, type: "cancel" },
      ] : [];
      assert.deepEqual(writes, [...expected, { v: 1, type: "shutdown" }], scenario);
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.stdin.write("\x03\x03\x03");
        await Promise.race([closed, sleep(3000)]);
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});
