"""Run from a clean, trusted integrated checkout after npm ci. Supply full HEAD."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import uuid

PEER = "peer log readers wait for complete newline-terminated records"
CRASH = "p10_process_crash_recovery.test.ts"
JSONL = "helpers/expected_errors.ts"
ROWS = [
    ("watchdog-commonjs", "../scripts/test_exit_guard.mjs", 'if (id === "node:test") registered = true;', "",
     "run_tests_timeout_diagnostics.test.ts", "the loader fallback detects truncated CommonJS tests",
     "asynchronous loader lost registration"),
    ("watchdog-drain", "../scripts/test_exit_guard.mjs", "process.exitCode = 86;", "",
     "run_tests_timeout_diagnostics.test.ts", "a root cleanup exit cannot discard a test failure",
     "root cleanup hid failure"),
    ("watchdog-loader", "../scripts/test_exit_guard.mjs", "Atomics.store(imported, 0, 1)", "Atomics.store(imported, 0, 0)",
     "run_tests_timeout_diagnostics.test.ts", "the asynchronous loader reports a truncated suite",
     "asynchronous loader lost registration"),
    ("watchdog-immediate", "../scripts/test_exit_guard.mjs", "process.exitCode = 86;", "",
     "run_tests_timeout_diagnostics.test.ts", "a zero exit during an immediate test cannot report success",
     "truncated test reported success"),
    ("watchdog-active", "../scripts/test_exit_guard.mjs", "process.exitCode = 86;", "",
     "run_tests_timeout_diagnostics.test.ts", "a zero exit during an active test cannot report success",
     "active exit retained successor deadline"),
    ("watchdog-bare", "../scripts/test_exit_guard.mjs", 'if (resolved.url === "node:test") {', 'if (true) {',
     "run_tests_timeout_diagnostics.test.ts", "a bare script can exit successfully without registering tests",
     "bare exit mistaken for truncated test"),
    ("watchdog-zero", "../scripts/run_tests_driver.mjs", "outstanding === 0", "outstanding < 0",
     "run_tests_timeout_diagnostics.test.ts", "a missing summary result cannot turn a partial run into success",
     "missing summary retained successor deadline"),
    ("watchdog-truncation", "../scripts/run_tests_driver.mjs", "error?.exitCode === 86", "false",
     "run_tests_timeout_diagnostics.test.ts", "an early zero exit cannot lend its deadline to a successor",
     "truncation diagnostic lost"),
    ("watchdog-crash", "../scripts/run_tests_driver.mjs", "summarized || crashed", "summarized",
     "run_tests_timeout_diagnostics.test.ts", "a registered file crash releases its watchdog slot",
     "dead file still owns watchdog"),
    ("watchdog-group", "../scripts/run_tests.mjs", 'process.kill(-child.pid, "SIGKILL")', 'child.kill("SIGKILL")',
     "run_tests_timeout_diagnostics.test.ts", "the watchdog retains a passing file through exit cleanup",
     "exit fixture survived watchdog"),
    ("watchdog-exit", "../scripts/run_tests_driver.mjs", "=== current) summarized = true;",
     "=== current) complete(e.file);", "run_tests_timeout_diagnostics.test.ts",
     "the watchdog retains a passing file through exit cleanup", "exit cleanup time charged to successor"),
    ("worktree-notification", "../src/agent.ts", "turnResult = error.result;", "",
     "turn_deadline_abort.test.ts", "notification failure discards a clean worktree at settlement",
     "published worktree was retained"),
    ("tdd-notification", "../src/agent.ts", "if (this.config.tdd) throw new Error(", "if (false) throw new Error(",
     "turn_deadline_abort.test.ts", "notification failure respects the tdd task boundary",
     "unfinished TDD phase promoted"),
    ("sidecar-notice", "../src/sidecar.ts", "notificationFailed = err instanceof TurnNotificationError;",
     "notificationFailed = false;", "turn_deadline_abort.test.ts",
     "sidecar reports a notification failure separately from the terminal result", "lost notification failure notice"),
    ("watchdog-relative", "../scripts/run_tests_driver.mjs", "files: requested, concurrency:", "files, concurrency:",
     "run_tests_timeout_diagnostics.test.ts", "the watchdog counts repeated files and relative bare scripts",
     "lost repeated or relative result"),
    ("watchdog-repeat", "../scripts/run_tests_driver.mjs", "const next = requested[++position];",
     "position = requested.indexOf(current) + 1; const next = requested[position];",
     "run_tests_timeout_diagnostics.test.ts", "the watchdog counts repeated files and relative bare scripts",
     "lost repeated or relative result"),
    ("watchdog-resume", "../scripts/run_tests.mjs", "const at = result.position;",
     "const at = remaining.findIndex(f => path.resolve(cli, f) === result.timedOut);",
     "run_tests_timeout_diagnostics.test.ts", "a repeated timeout resumes after its own occurrence",
     "replayed timed out occurrence"),
    ("turn-published", "../src/core/turn.ts", "if (err instanceof TurnNotificationError) return err.result;",
     "", "turn_deadline_abort.test.ts", "notification errors preserve the published task and session",
     "lost published task"),
    ("turn-settled", "../src/agent.ts", "if (error instanceof TurnNotificationError) result = error.result;",
     "", "turn_deadline_abort.test.ts", "notification errors preserve the published task and session",
     "lost published settlement"),
    ("promotion-notes", "../../docs/releases", None, None,
     "release_workflow_parity.test.ts", "release notes survive version-only promotion",
     "missing release notes for version-only promotion"),
    ("inventory-denied", "../../eval/isolate.mjs",
     'throw new Error("trusted compiler inventory could not complete");',
     'if (inventoryFailureReason === "find_stderr") return { paths: [], problem: null }; throw new Error("trusted compiler inventory could not complete");',
     "../../scripts/mutation/inventory.test.mjs", "an inaccessible compiler subtree refuses qualification",
     "incomplete compiler inventory accepted"),
    ("delegated-progress", CRASH, "      progressAt = clock.now();", "      void clock.now();", None,
     "delegated crash watchdog advances once on durable admission", "delegated end-journal probe timed out"),
    ("watchdog-aggregate", "../scripts/run_tests_driver.mjs", "let counts;", "let counts = { tests: 0, failed: 0, cancelled: 0 };",
     "run_tests_timeout_diagnostics.test.ts", "a missing aggregate result cannot turn a partial run into success",
     "fabricated aggregate completion"),
    ("suite-cleanup", "../scripts/run_tests_driver.mjs", " || Number(sawFailure);", ";",
     "run_tests_timeout_diagnostics.test.ts", "a suite cleanup failure cannot pass with zero failed test cases",
     "suite cleanup failure reported success"),
    ("watchdog-file", "../scripts/run_tests_driver.mjs", "!counts || position !== requested.length", "!counts",
     "run_tests_timeout_diagnostics.test.ts", "a missing file result cannot turn a partial run into success",
     "lost file result reported success"),
    ("watchdog-summary", "../scripts/run_tests_driver.mjs", 'lastLines(`ok ${e.name}`)', '(complete(e.file), lastLines(`ok ${e.name}`))',
     "run_tests_timeout_diagnostics.test.ts", "a missing summary result cannot turn a partial run into success",
     "lost summary result reported success"),
    ("watchdog-wrapper", "../scripts/run_tests_driver.mjs", "dequeues === 1 && ", "",
     "run_tests_timeout_diagnostics.test.ts", "a helper-defined timeout belongs to its requested file and the next file runs",
     "watchdog lost the requested file"),
    ("watchdog-first", "../scripts/run_tests_driver.mjs", "dequeues++;", "if (current !== requested[0]) dequeues++;",
     "run_tests_timeout_diagnostics.test.ts", "the first bare script and its successor both complete",
     "first bare file lost its wrapper"),
    ("watchdog-discovery", "../scripts/run_tests_driver.mjs", "  watch(file);",
     "  if (file !== requested[0]) watch(file);", "run_tests_timeout_diagnostics.test.ts",
     "the watchdog bounds a module before test registration", "discovery escaped the watchdog"),
    ("watchdog-output", "../scripts/run_tests_driver.mjs", "if (reason) process.stdout.write", "if (false) process.stdout.write",
     "run_tests_timeout_diagnostics.test.ts", "a helper-defined timeout belongs to its requested file and the next file runs",
     "lost failure before timeout"),
    ("turn-cancel-rpc", "../src/tools.ts", "        this.sendCancel(channel, id);\n        cancelTimer = setTimeout(",
     "        cancelTimer = setTimeout(", "turn_deadline_abort.test.ts",
     "operator cancellation reaches a ready shell and stays terminal",
     "shell produced a late effect after the cancellation request"),
    ("turn-terminal-cancel", "../src/agent.ts", "if (!turn || turn.cancelRequestedAt || turn.resultPublished) return false;",
     "if (!turn || turn.cancelRequestedAt) return false;", "turn_deadline_abort.test.ts",
     "terminal publication closes cancellation admission before notifying the UI", "terminal result admitted a new cancellation"),
    ("turn-monotonic", "../src/core/run_turn.ts", "    if (turn.resultPublished) throw err;",
     "    // Late errors are remapped.", "turn_deadline_abort.test.ts",
     "a failed terminal notification cannot replace a durable interruption", "notification failure republished the terminal result"),
    ("unterminated", JSONL, 'text.slice(0, text.lastIndexOf("\\n") + 1)',
     '(text.endsWith("}") ? text : text.slice(0, text.lastIndexOf("\\n") + 1))',
     "integrator_events.test.ts", PEER, "Peer log consumed a valid but unterminated record"),
    ("malformed", JSONL, ".filter(accept).map((line) => JSON.parse(line))",
     """.filter(accept).filter(line => { try { JSON.parse(line); return true; } catch (error) { if (error instanceof SyntaxError) return false; throw error; } }).map((line) => JSON.parse(line))""",
     "integrator_events.test.ts", PEER, 'Missing expected exception (SyntaxError).'),
    ("marker", "v132_02_acceptance_closure.test.ts", "write(temporary, chunk);", "write(file, chunk);",
     None, "V132-02: a partially written streaming marker is never visible",
     "observers must not see incomplete marker contents"),
    ("marker-cleanup", "v132_02_acceptance_closure.test.ts", "fs.rmSync(temporary, { force: true });",
     "void 0;", None, "V132-02: a partially written streaming marker is never visible",
     "Expected values to be strictly deep-equal:\n+ actual - expected\n\n  [\n    'partial.marker',\n+   'partial.marker.failed.tmp'\n  ]\n"),
    ("goal", "goal_durable.test.ts", "NEXUS_STATE_DIR: root,", "NEXUS_STATE_DIR: home,",
     None, "GOAL3 fixture isolates default task and session stores", "Goal task store escaped its fixture"),
    ("worker-group", "sandbox_git_settings.test.ts", 'return process.kill(-worker.pid, "SIGKILL");',
     'return process.kill(worker.pid, "SIGKILL");', None,
     "sandbox worker loss terminates the launcher and its child",
     "sandbox cleanup missed the owned process group"),
    ("worker-signal", "sandbox_git_settings.test.ts", 'return process.kill(-worker.pid, "SIGKILL");',
     'return process.kill(-worker.pid, "SIGTERM");', None,
     "sandbox worker loss terminates the launcher and its child",
     "Expected values to be strictly equal:\n+ actual - expected\n\n+ 'SIGTERM'\n- 'SIGKILL'\n      ^\n"),
    ("publication", CRASH, "write(pending, value);", "write(file, value);",
     None, "crash readers never see a partial PID or failed publication", "incomplete PID became visible"),
    ("pid-observation", CRASH, "  return { exited };",
     '  return { exited, terminate: () => signal(pid, "SIGKILL") };',
     None, "crash fixture PID observation never signals a recycled process", "numeric fixture PID was signalled"),
    ("retired", CRASH, "retired = true;", "retired = false;",
     None, "crash cleanup never signals a retired PID", "retired PID signalled again"),
]


def change(text, anchor, replacement):
    if not anchor or text.count(anchor) != 1 or anchor == replacement:
        raise ValueError("ambiguous or ineffective mutation")
    return text.replace(anchor, replacement)


def classify(before, mutant, restored, name, marker):
    healthy = (0, [dict(type="pass", name=name, skip=False)])
    if before != healthy:
        return "BLOCKED"
    if restored != healthy:
        return "ERROR"
    if mutant == healthy:
        return "SURVIVED"
    status, events = mutant
    if status != 1 or len(events) != 1:
        return "ERROR"
    failure = events[0]
    if (failure.get("name") == name and failure.get("type") == "fail"
            and failure.get("code") == "ERR_ASSERTION"
            and (failure.get("message", "") if "\n" in marker else failure.get("message", "").split("\n", 1)[0]) == marker):
        return "KILLED"
    return "ERROR"


def inventory(command, cwd, env, timeout=90):
    with subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True,
                          text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
        try:
            out, err = child.communicate(timeout=timeout)
        except BaseException:
            # The unreaped session leader reserves the group identity until wait.
            if child.returncode is None:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
            raise
        return subprocess.CompletedProcess(command, child.returncode, out, err)


# Use the release builder already cached for package rehearsal. Its real
# root-owned find survives UID translation, unlike a rootless user namespace.
IMAGE = "rust:1.95.0-bookworm@sha256:4c2fd73ef19c5ef9d54bee03b06b2839a392604fbfcd578ed948b71b37c1d7fb"


def run(root, file, name):
    node = shutil.which("node")
    if not node or not os.getuid():
        raise RuntimeError("non-root Node runtime required")
    command = ["node", "--import", "tsx", "--test", "--test-reporter=../scripts/mutation/reporter.mjs",
               "--test-name-pattern", "^" + re.escape(name) + "$", "test/" + file]
    with tempfile.TemporaryDirectory() as home:
        env = dict(PATH=os.environ["PATH"], HOME=home)
        if file == "../../scripts/mutation/inventory.test.mjs":
            # No daemon socket or host credentials in the container. Bound the
            # container independently of the client and reap it on timeout.
            label = "nexus.inventory=" + uuid.uuid4().hex
            args = ["docker", "create", "--label", label, "--pull=never", "--network=none", "--read-only", "--init",
                    "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user", f"{os.getuid()}:{os.getgid()}",
                    "--tmpfs", "/tmp:rw,nosuid,nodev", "--env", "HOME=/tmp", "--workdir", "/workspace/cli",
                    "--mount", f"type=bind,src={root},dst=/workspace,readonly",
                    "--mount", f"type=bind,src={node},dst=/runtime/node,readonly",
                    IMAGE, "timeout", "-k", "1", "85", "/runtime/node", *command[1:]]
            cid = ""
            try:
                created = subprocess.check_output(args, text=True, env=env, timeout=30).strip()
                if not re.fullmatch("[a-f0-9]{64}", created):
                    raise RuntimeError("invalid container identity")
                cid = created
                result = inventory(["docker", "start", "-a", cid], root, env)
            finally:
                # The daemon may have created a container before the client
                # timed out. Recover only our unique label and use full IDs.
                if not cid:
                    cid = subprocess.check_output(["docker", "ps", "-aq", "--no-trunc", "--filter",
                                                   "label=" + label], text=True, env=env, timeout=30).strip()
                if cid:
                    if not re.fullmatch("[a-f0-9]{64}", cid):
                        raise RuntimeError("ambiguous container cleanup")
                    subprocess.run(["docker", "rm", "-f", cid], check=True, env=env, capture_output=True, timeout=30)
        else:
            result = subprocess.run(["bwrap", "--unshare-all", "--die-with-parent", "--new-session",
                "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
                "--symlink", "usr/lib64", "/lib64", "--ro-bind", node, "/runtime/node",
                "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/tmp/home",
                "--ro-bind", str(root), "/workspace", "--chdir", "/workspace/cli",
                "--clearenv", "--setenv", "PATH", "/runtime:/usr/bin:/bin", "--setenv", "HOME", "/tmp/home",
                "--setenv", "XDG_CONFIG_HOME", "/tmp/home/config", "--setenv", "XDG_STATE_HOME", "/tmp/home/state",
                "--setenv", "XDG_CACHE_HOME", "/tmp/home/cache", "--setenv", "XDG_DATA_HOME", "/tmp/home/data",
                "--setenv", "NEXUS_STATE_DIR", "/tmp/home/nexus", "--", *command],
                env=env, text=True, capture_output=True, timeout=90)
        if result.stderr:
            raise RuntimeError("unexpected test stderr")
        return result.returncode, json.loads(result.stdout)["events"]


def exercise(root, row):
    key, target, anchor, replacement, suite, name, marker = row
    file = root / "cli/test" / target
    if key == "promotion-notes":
        version = json.loads((root / "package.json").read_text())["version"]
        if not re.fullmatch(r"[0-9]+[.][0-9]+[.][0-9]+(?:-rc[.][0-9]+)?", version):
            raise ValueError("invalid release version")
        file = file / ("v" + version.split("-")[0] + ".md")
    original = file.read_bytes()
    mutated = None if key == "promotion-notes" else change(original.decode(), anchor, replacement).encode()
    def check():
        return run(root, suite or target, name)
    baseline = check()
    if baseline != (0, [dict(type="pass", name=name, skip=False)]):
        return dict(id=key, classification="BLOCKED", baseline=baseline)
    try:
        if mutated is None:
            file.unlink()
        else:
            file.write_bytes(mutated)
        result = check()
        if (file.read_bytes() if file.exists() else None) != mutated:
            raise RuntimeError("mutation drift")
    finally:
        file.write_bytes(original)
    restored = check()
    if file.read_bytes() != original:
        raise RuntimeError("failed restoration")
    return dict(id=key, classification=classify(baseline, result, restored, name, marker),
                source=hashlib.sha256(original).hexdigest(), mutant="absent" if mutated is None else hashlib.sha256(mutated).hexdigest(),
                baseline=baseline, result=result, restored=restored)


def main(commit):
    def git(*args):
        return subprocess.check_output(["git", *args])
    if git("rev-parse", "HEAD").decode().strip() != commit or git("status", "--porcelain", "-uno"):
        raise ValueError("clean pinned checkout required")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        subprocess.run(["tar", "-xf", "-", "-C", tmp], check=True,
                       input=git("archive", commit, "cli", "docs/releases", "scripts/check_npm_publish_guard.mjs", "scripts/mutation/reporter.mjs", "package.json",
                                 "scripts/mutation/inventory.test.mjs", "eval/isolate.mjs",
                                 "eval/resources.mjs", "eval/toolchain-versions.json", "eval/scan-compiler-exposure.mjs"))
        shutil.copytree("cli/node_modules", root / "cli/node_modules", symlinks=True)
        worker = Path("core/target/release/harness-core")
        (root / worker).parent.mkdir(parents=True)
        shutil.copy2(worker, root / worker)
        identity = hashlib.sha256((root / worker).read_bytes()).hexdigest()
        results = [exercise(root, row) for row in ROWS]
    print(json.dumps(dict(commit=commit, worker=identity, registry=hashlib.sha256(json.dumps(ROWS).encode()).hexdigest(),
                          results=results), indent=2))
    return int(any(r["classification"] != "KILLED" for r in results))


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
