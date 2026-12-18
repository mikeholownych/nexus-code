"""Check DR58 edit preflight and the resulting file bytes through RPC."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

valid = [
    "const a = /[)]/;",
    r"const a = /\)\/[\/\]]/gi;",
    "const a = /* ) */ /[/*)]/; // }",
    "const a = /[\x27\x22\x60}]/;",
    "function a() { return /[)]/.test(s); }",
    "const a = x => /[)]/.test(x);",
    "const a = x / (y + z) / 2;",
    "const a = x / /[)]/.test(s);",
    "const a = !!/[)]/.test(s);",
    "if (x && f(y)) /[)]/.test(s);",
]
invalid = [
    "const a = /[)]/; f(;",
    "const a = x / (y / 2;",
    "const a = obj.return / (y / 2;",
    "const a = x++ / (y / 2;",
    "const a = 'x' /* / */ / (y / 2;",
    "const a = f(x) / (y / 2;",
    "const a = /ok/ / (y / 2;",
]
cases = [(ext, code, ok) for ext in ("js", "ts", "jsx", "tsx")
         for ok, group in [(True, valid), (False, invalid)] for code in group]
for ext in ("tsx", "jsx"):
    cases.extend([(ext, "const a = <p>{/[)]/.test(s)}</p>;", True),
                  (ext, "const a = <><p></p>{f(}</>;", False)])
for ext in ("ts", "tsx"):
    cases.append((ext, "const a = x! / (y / 2;", False))

failed = 0
with tempfile.TemporaryDirectory() as root, subprocess.Popen(
        [sys.argv[1], "--workspace", root, "--files-only", "rpc"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as worker:
    for i, (ext, code, accept) in enumerate(cases):
        path = Path(root) / ("entry." + ext)
        before = (code + "\nlet b=1;\n").encode()
        path.write_bytes(before)
        params = dict(path=path.name, old_content="b=1", new_content="b=2",
                      expected_sha256=hashlib.sha256(before).hexdigest())
        print(json.dumps(dict(id=i, method="edit_file", params=params)),
              file=worker.stdin, flush=True)
        reply = json.loads(worker.stdout.readline())
        after = path.read_bytes()
        expected = before.replace(b"b=1", b"b=2") if accept else before
        ok = (reply["id"] == i and after == expected and
              (reply.get("result", {}).get("replacements") == 1 if accept else
               "Pre-flight syntax validation rejected" in str(reply.get("error"))))
        print(json.dumps([ext, code, accept, reply, after.hex(), ok]))
        failed += not ok
    worker.stdin.close()
    assert worker.wait(timeout=10) == 0
sys.exit(bool(failed))
