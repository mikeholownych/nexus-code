"""Compare patch_file bytes with native git_diff and git diff on disposable files."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

# Keep Git and libgit2 on the same disposable repository even if invoked
# from a Git hook or an integration build using an alternate index.
env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
failed = 0
with tempfile.TemporaryDirectory() as root:
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=root, env=env)

    git("init", "-q")
    git("config", "core.autocrlf", "false")
    target = Path(root) / "f.txt"
    other = Path(root) / "g.txt"
    other.write_bytes(b"other\n")
    git("add", "g.txt")
    worker = subprocess.Popen([sys.argv[1], "--workspace", root, "--files-only", "rpc"],
                              env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    def call(method, **params):
        print(json.dumps(dict(id=1, method=method, params=params)), file=worker.stdin, flush=True)
        return json.loads(worker.stdout.readline())

    def check(label, before, patch, expected):
        global failed
        target.write_bytes(before)
        untouched = other.read_bytes()
        reply = call("patch_file", path=target.name, patch=patch,
                     expected_sha256=hashlib.sha256(before).hexdigest())
        after = target.read_bytes()
        ok = (other.read_bytes() == untouched and
              (("error" in reply and before == after) if expected is None else
               (after == expected and reply.get("result", {}).get("content_sha256")
                == hashlib.sha256(after).hexdigest())))
        print(json.dumps([label, before.hex(), patch, reply, after.hex(), ok]))
        failed += not ok

    try:
        for i, before in enumerate([b"a\r\nb\nc\n", b"a\nb\r\nc\n", b"a\nb\nc",
                                    b"a\r\nb\r\nc\r\n", b"a\nb", b"a\nb\nc\n",
                                    b"a\nb\r\n" + b"d\n" * 12 + b"b\nc"]):
            expected = before.replace(b"b", b"B")
            target.write_bytes(before)
            git("add", target.name)
            target.write_bytes(expected)
            diff = git("diff", "--", target.name).decode()
            native = call("git_diff", path_filter=target.name)["result"]["diff"]
            check(f"git-{i}", before, diff, expected)
            check(f"worker-{i}", before, native, expected)
            body = "".join(diff.splitlines(keepends=True)[4:])
            check(f"hunks-{i}", before, body, expected)
        check("shift", b"a\nb\r\nc\nd\r\n", "@@ -1,4 +1,5 @@\n+x\n a\n-b\n+B\n c\n d\n",
              b"x\na\nB\r\nc\nd\r\n")
        check("multi", b"a\nb\n", "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n"
              "@@ -1 +1 @@\n-a\n+A\ndiff --git a/g.txt b/g.txt\n--- a/g.txt\n+++ b/g.txt\n"
              "@@ -2 +2 @@\n-b\n+B\n", None)
        check("binary", b"a\n", "GIT binary patch\nliteral 1\n", None)
        check("binary-header", b"a\n", "Binary files a/f.txt and b/f.txt differ\n", None)
        check("two-files", b"a\nb\n", "--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+A\n"
              "--- a/g.txt\n+++ b/g.txt\n@@ -2 +2 @@\n-b\n+B\n", None)
        check("body-prefix", b"-- a/foo\n", "@@ -1 +1 @@\n--- a/foo\n+++ b/bar\n", b"++ b/bar\n")
        check("crlf-eof", b"a\r\nb", "@@ -2 +2 @@\n-b\n\\ No newline at end of file\n+B\n", b"a\r\nB\r\n")
        check("delete-tail", b"a\r\nb", "@@ -1,2 +1 @@\n a\n-b\n", b"a\r\n")
        before = b"a\r\nb\nc\n"
        expected = b"a\r\nnew\r\nb\nc\n"
        target.write_bytes(before)
        git("add", target.name)
        target.write_bytes(expected)
        diff = git("diff", "--", target.name).decode()
        native = call("git_diff", path_filter=target.name)["result"]["diff"]
        check("insert-git", before, diff, expected)
        check("insert-worker", before, native, expected)
        check("wrong-target", before, diff.replace("f.txt", "g.txt"), None)
    finally:
        worker.stdin.close()
        assert worker.wait(timeout=10) == 0
sys.exit(bool(failed))
