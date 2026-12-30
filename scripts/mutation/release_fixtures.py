"""Run from a clean, trusted integrated checkout after npm ci. Supply full HEAD."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

PEER = "peer log readers wait for complete newline-terminated records"
CRASH = "p10_process_crash_recovery.test.ts"
JSONL = "helpers/expected_errors.ts"
ROWS = [
    ("unterminated", JSONL, 'text.slice(0, text.lastIndexOf("\\n") + 1)',
     '(text.endsWith("}") ? text : text.slice(0, text.lastIndexOf("\\n") + 1))',
     "integrator_events.test.ts", PEER, "Peer log consumed a valid but unterminated record"),
    ("malformed", JSONL, ".filter(accept).map((line) => JSON.parse(line))",
     """.filter(accept).filter(line => { try { JSON.parse(line); return true; } catch (error) { if (error instanceof SyntaxError) return false; throw error; } }).map((line) => JSON.parse(line))""",
     "integrator_events.test.ts", PEER, 'Missing expected exception (SyntaxError).'),
    ("marker", "v132_02_acceptance_closure.test.ts", "write(temporary, chunk);", "write(file, chunk);",
     None, "V132-02: a partially written streaming marker is never visible",
     "observers must not see incomplete marker contents"),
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


def run(root, file, name):
    with tempfile.TemporaryDirectory() as home:
        env = dict(PATH=os.environ["PATH"], HOME=home, XDG_CONFIG_HOME=home + "/config",
                   XDG_STATE_HOME=home + "/state", XDG_CACHE_HOME=home + "/cache",
                   XDG_DATA_HOME=home + "/data", NEXUS_STATE_DIR=home + "/nexus")
        result = subprocess.run(["node", "--import", "tsx", "--test",
            "--test-reporter=../scripts/mutation/reporter.mjs", "--test-name-pattern",
            "^" + re.escape(name) + "$", "test/" + file], cwd=root / "cli", env=env,
            text=True, capture_output=True, timeout=90)
        if result.stderr:
            raise RuntimeError("unexpected test stderr")
        return result.returncode, json.loads(result.stdout)["events"]


def exercise(root, row):
    key, target, anchor, replacement, suite, name, marker = row
    file = root / "cli/test" / target
    original = file.read_bytes()
    mutated = change(original.decode(), anchor, replacement).encode()
    def check():
        return run(root, suite or target, name)
    baseline = check()
    if baseline != (0, [dict(type="pass", name=name, skip=False)]):
        return dict(id=key, classification="BLOCKED", baseline=baseline)
    try:
        file.write_bytes(mutated)
        result = check()
        if file.read_bytes() != mutated:
            raise RuntimeError("mutation drift")
    finally:
        file.write_bytes(original)
    restored = check()
    if file.read_bytes() != original:
        raise RuntimeError("failed restoration")
    return dict(id=key, classification=classify(baseline, result, restored, name, marker),
                source=hashlib.sha256(original).hexdigest(), mutant=hashlib.sha256(mutated).hexdigest(),
                baseline=baseline, result=result, restored=restored)


def main(commit):
    def git(*args):
        return subprocess.check_output(["git", *args])
    if git("rev-parse", "HEAD").decode().strip() != commit or git("status", "--porcelain", "-uno"):
        raise ValueError("clean pinned checkout required")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        subprocess.run(["tar", "-xf", "-", "-C", tmp], check=True,
                       input=git("archive", commit, "cli", "scripts/mutation/reporter.mjs", "package.json"))
        shutil.copytree("cli/node_modules", root / "cli/node_modules", symlinks=True)
        results = [exercise(root, row) for row in ROWS]
    print(json.dumps(dict(commit=commit, registry=hashlib.sha256(json.dumps(ROWS).encode()).hexdigest(),
                          results=results), indent=2))
    return int(any(r["classification"] != "KILLED" for r in results))


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
