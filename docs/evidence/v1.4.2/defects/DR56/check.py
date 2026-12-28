import json, os, subprocess, sys, tempfile
from pathlib import Path

def snapshot(root):
    return {str(p.relative_to(root)): "->" + os.readlink(p) if p.is_symlink() else
            "dir" if p.is_dir() else p.read_bytes().hex() for p in sorted(root.rglob("*"))}

def check(worker, name, absolute, op):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        ws = root / "ws"
        ws.mkdir()
        (ws / "dir").mkdir()
        for path in ["name", "dir/name"]:
            (ws / path).write_bytes(b"old neighbor\n")
        (root / "outside").write_bytes(b"old outside\n")
        links = {"link": "name", "folder": "dir", "escape": "../outside", "broken": "missing"}
        if name in links:
            (ws / name).symlink_to(links[name])
        else:
            (ws / name).write_bytes(b"old selected\n")
        before = snapshot(root)
        params = {"path": str(ws / name) if absolute else name}
        if op == "write_file":
            params.update(content="new\n", overwrite=True)
        if op == "edit_file":
            params.update(old_content="old", new_content="new")
        if op == "delete_file":
            params.update(recursive=True)
        with subprocess.Popen([worker, "--workspace", str(ws), "--files-only", "rpc"],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as r:
            print(json.dumps(dict(id=1, method=op, params=params)), file=r.stdin, flush=True)
            reply = json.loads(r.stdout.readline())
            r.stdin.close()
            assert r.wait(timeout=10) == 0
        after = snapshot(root)
        expected = before.copy()
        key = "ws/" + name
        ok = True
        if name in ("escape", "broken") or name != name.strip() or "\\" in name:
            ok = "error" in reply
        elif op == "file_info":
            ok = reply.get("result", {}).get("is_symlink") == (name in links)
        elif op == "read_file":
            ok = "old selected" in reply.get("result", {}).get("content", "")
        else:
            ok = "result" in reply
            if op == "delete_file":
                del expected[key]
            else:
                expected[key] = (b"new\n" if op == "write_file" else b"new selected\n").hex()
        ok = ok and after == expected
        print(json.dumps([name, absolute, op, before, reply, after, ok], ensure_ascii=False))
        return ok

failed = 0
for name in ["leaf", "link", "folder", " name", "name ", "dir\\name", "雪", "escape", "broken"]:
    for absolute in (False, True):
        for op in (["file_info", "delete_file"] if name in ("link", "folder") else
                   ["file_info", "read_file", "write_file", "edit_file", "delete_file"]):
            failed += not check(sys.argv[1], name, absolute, op)
sys.exit(bool(failed))
