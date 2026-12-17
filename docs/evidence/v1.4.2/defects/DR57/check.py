"""Replay the edit contract against an isolated files-only worker."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

# A null expected count requires a refusal with byte-identical contents.
cases = [
    ("overlap", "ababa", "aba", "z", False, None, "ababa"),
    ("unicode", "雪雪雪", "雪雪", "z", False, None, "雪雪雪"),
    ("repeat", "aaaa", "aa", "x", True, 2, "xx"),
    ("overlap-all", "ababa", "aba", "z", True, 1, "zba"),
    ("unicode-all", "雪雪雪", "雪雪", "z", True, 1, "z雪"),
    ("delete", "aba", "b", "", False, 1, "aa"),
    ("leading", "a\r\nb\r\n", "\nb", "\nc", False, 1, "a\r\nc\r\n"),
    ("trailing", "a\r\nb\r\n", "a\n", "c\n", False, 1, "c\r\nb\r\n"),
    ("both", "a\r\nb\r\n", "\nb\n", "\nc\n", False, 1, "a\r\nc\r\n"),
    ("repeated", "a\r\nb\r\nb\r\n", "\nb", "\nc", True, 2, "a\r\nc\r\nc\r\n"),
    ("exact", "a\r\nb\r\n", "\r\nb", "\r\nc", False, 1, "a\r\nc\r\n"),
    ("half", "a\r\nb\r\n", "\r", "x", True, None, "a\r\nb\r\n"),
    ("mixed", "a\r\nb\nc", "\nb", "\nx", False, None, "a\r\nb\nc"),
    ("mixed-control", "a\r\nb\nc", "\nc", "\nx", False, 1, "a\r\nb\nx"),
    ("lf", "a\nb\n", "\nb", "\nc", False, 1, "a\nc\n"),
]
for text in ["", "abc", "雪"]:
    for all_matches in [False, True]:
        cases.append(("empty", text, "", "x", all_matches, None, text))

def digest(data):
    return hashlib.sha256(data).hexdigest()

failed = 0
with tempfile.TemporaryDirectory() as root, subprocess.Popen(
        [sys.argv[1], "--workspace", root, "--files-only", "rpc"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as worker:
    for i, (case, before, old, new, replace, count, expected) in enumerate(cases):
        target = Path(root) / "entry.txt"
        target.write_bytes(before.encode())
        params = dict(path=target.name, old_content=old, new_content=new,
                      replace_all=replace, expected_sha256=digest(before.encode()))
        print(json.dumps(dict(id=i, method="edit_file", params=params)), file=worker.stdin, flush=True)
        reply = json.loads(worker.stdout.readline())
        after = target.read_bytes()
        result = reply.get("result", {})
        ok = (after == expected.encode() and reply["id"] == i and
              ("error" in reply if count is None else
               result.get("replacements") == count and result.get("content_sha256") == digest(after)))
        print(json.dumps([case, params, before, reply, after.hex(), ok]))
        failed += not ok
    worker.stdin.close()
    assert worker.wait(timeout=10) == 0
sys.exit(bool(failed))
