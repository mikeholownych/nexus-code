"""Run from the repo root with the full HEAD SHA after npm ci in cli."""
import hashlib
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile

TEST = "recovery probes and scripted failures retire their sockets before replay"
MARKER = "scripted recovery left a reusable socket"
ANCHOR = b'    res.setHeader("connection", "close");\n'
DEFECT = b""


def git(*args):
    return subprocess.check_output(["git", *args])


def probe(root):
    with tempfile.TemporaryDirectory() as home:
        env = dict(PATH=os.environ["PATH"], HOME=home, XDG_CONFIG_HOME=home + "/config",
                   XDG_CACHE_HOME=home + "/cache", XDG_STATE_HOME=home + "/state",
                   NEXUS_STATE_DIR=home + "/state/nexus", TMPDIR=home)
        node = shutil.which("node")
        if not node:
            raise RuntimeError("missing Node runtime")
        result = subprocess.run(["bwrap", "--unshare-all", "--die-with-parent", "--new-session",
            "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
            "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64", "--symlink", "usr/bin", "/bin",
            "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/tmp/home",
            "--ro-bind", node, "/runtime/node", "--ro-bind", str(root), "/workspace",
            "--ro-bind", str(Path("cli/node_modules").resolve()), "/workspace/cli/node_modules",
            "--clearenv", "--setenv", "HOME", "/tmp/home", "--setenv", "PATH", "/runtime:/usr/bin:/bin",
            "--setenv", "XDG_CONFIG_HOME", "/tmp/home/config", "--setenv", "XDG_CACHE_HOME", "/tmp/home/cache",
            "--setenv", "XDG_STATE_HOME", "/tmp/home/state", "--chdir", "/workspace/cli",
            "/runtime/node", "--import", "tsx", "--test", "--test-reporter=tap",
                                 "--test-name-pattern=^" + TEST + "$", "test/gateway_fixture.test.ts"],
                                cwd=root / "cli", env=env, capture_output=True, text=True, timeout=90)
        lines = result.stdout.splitlines()
        complete = not result.stderr and all(lines.count(line) == 1 for line in (
            "1..1", "# tests 1", "# cancelled 0", "# skipped 0", "# todo 0"))
        if complete and result.returncode == 0 and "ok 1 - " + TEST in lines and "# pass 1" in lines:
            return "PASS"
        if (complete and result.returncode == 1 and "not ok 1 - " + TEST in lines
                and "# fail 1" in lines and "  code: 'ERR_ASSERTION'" in lines
                and "  operator: 'deepStrictEqual'" in lines and "    " + MARKER in lines
                and all(f"    {i}: 'keep-alive'" in lines and f"    {i}: 'close'" in lines
                        for i in range(6))):
            return MARKER
        raise RuntimeError((result.stdout + result.stderr)[-3000:])


def qualify(pin):
    script = Path(__file__).read_bytes()
    if (git("rev-parse", "HEAD").decode().strip() != pin
            or git("show", pin + ":scripts/mutation/provider_replay.py") != script):
        raise ValueError("expected full HEAD and matching control")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        subprocess.run(["tar", "-xf", "-", "-C", tmp], input=git("archive", pin, "cli"), check=True)
        source = root / "cli/test/helpers/provider_fixture.ts"
        (root / "cli/node_modules").mkdir()
        original = source.read_bytes()
        if original.count(ANCHOR) != 1:
            raise ValueError("ambiguous mutation")
        mutant = original.replace(ANCHOR, DEFECT)
        baseline = probe(root)
        if baseline != "PASS":
            raise RuntimeError("unhealthy baseline")
        try:
            source.write_bytes(mutant)
            result = probe(root)
            if source.read_bytes() != mutant:
                raise RuntimeError("mutation drift")
        finally:
            source.write_bytes(original)
            restored = probe(root)
            if restored != baseline or source.read_bytes() != original:
                raise RuntimeError("restoration failed")
        def digest(data):
            return hashlib.sha256(data).hexdigest()
        return dict(commit=pin, test=TEST, registry=digest(script), source=digest(original),
                    mutant=digest(mutant), baseline=baseline, result=result, restored=restored,
                    classification="KILLED" if result == MARKER else "SURVIVED")


if __name__ == "__main__":
    try:
        report = qualify(*sys.argv[1:])
    except Exception:
        print(json.dumps(dict(classification="ERROR", test=TEST)))
        raise
    print(json.dumps(report))
    sys.exit(report["classification"] != "KILLED")
