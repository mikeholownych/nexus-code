"""Run with the full commit ID from a trusted checkout on Linux."""
import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile

DRIVER = "scripts/tui_installed_matrix.py"
TEST = "scripts/mutation/tui_shutdown_test.py"
ROWS = [
    ("early-eof", "if remaining <= 0:\n                    return",
     "if closed:\n                    return", "False is not true : PTY closure cut short the exit deadline"),
    ("abnormal", '"exited":code == 0', '"exited":code is not None',
     "True is not false : abnormal termination accepted"),
    ("aggregate", 'not case["exited"]', 'False', "0 != 1 : failed matrix returned success"),
]


def git(*args):
    return subprocess.check_output(["git", *args])


def check(why, condition):
    if not condition:
        raise RuntimeError(why)


def host_identity():
    """The network namespace and /home the isolated test must not share."""
    home = os.stat("/home")
    return json.dumps([os.readlink("/proc/self/ns/net"), [home.st_dev, home.st_ino]])


def exercise(root, expected=None):
    # No host home, network, environment or writable code. --dev gives the test its own terminals.
    args = ["/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session",
            "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/home",
            "--dir", "/home/test", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
            "--setenv", "HOME", "/home/test", "--setenv", "NEXUS_SHUTDOWN_MUTATION", "1",
            "--setenv", "NEXUS_SHUTDOWN_HOST", host_identity()]
    for item in ("/usr/bin", "/usr/lib", "/usr/share", "/lib64", "/etc/alternatives", "/etc/ld.so.cache", "/etc/passwd",
                 "/etc/group"):
        if Path(item).exists():
            args.extend(["--ro-bind", item, item])
    args.extend(["--symlink", "usr/lib", "/lib", "--symlink", "usr/bin", "/bin",
                 "--ro-bind", str(root), "/src", "--remount-ro", "/", "--chdir", "/src",
                 "--", "/usr/bin/python3", "-I", TEST])
    result = subprocess.run(args, env={"MUTATION_PARENT_SENTINEL": "test"}, cwd="/", capture_output=True, timeout=70, text=True)
    log = result.stderr
    check("invalid run: " + log, not result.stdout and log.count("Ran 1 test in ") == 1)
    if expected is None:
        check("unhealthy baseline: " + log, result.returncode == 0 and log.endswith("\nOK\n"))
    else:
        check("unexpected outcome: " + log,
              result.returncode == 1 and log.count("Traceback") == 1
              # Python before 3.11 leaves the method out of the parentheses.
              and len(re.findall(r"^FAIL: test_shutdown \(__main__\.Shutdown(?:\.test_shutdown)?\)$", log, re.M)) == 1
              and log.count("\nAssertionError: " + expected + "\n") == 1
              and log.endswith("\nFAILED (failures=1)\n"))


def main(commit):
    check("expected exact HEAD", git("rev-parse", "HEAD").decode().strip() == commit)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for name in [DRIVER, TEST, "cli/test/helpers/tui_pty_driver.py", "scripts/mutation/tui_shutdown.py"]:
            content = git("show", commit + ":" + name)
            check("uncommitted input " + name, content == Path(name).read_bytes())
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_bytes(content)
        script = root / DRIVER
        original = script.read_bytes()
        exercise(root)
        for name, before, after, expected in ROWS:
            check("ambiguous mutation", original.count(before.encode()) == 1)
            mutant = original.replace(before.encode(), after.encode())
            try:
                script.write_bytes(mutant)
                exercise(root, expected)
            finally:
                script.write_bytes(original)
                check("restore failed", script.read_bytes() == original)
                exercise(root)
            print(json.dumps(dict(source=commit, name=name, test="Shutdown.test_shutdown",
                                  mutant=hashlib.sha256(mutant).hexdigest(), assertion=expected,
                                  restored=True, result="KILLED")))


if __name__ == "__main__":
    main(*sys.argv[1:])
