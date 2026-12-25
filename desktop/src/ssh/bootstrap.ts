// Executed by the remote system Python. No workspace data is included in the command.
export const BOOTSTRAP = String.raw`
import os, sys, json, hashlib, base64, subprocess, tempfile, tarfile, shutil, fcntl, re, uuid, glob
mode, expected, key64 = sys.argv[1:4]
def fail(reason):
    print(json.dumps({"ok":False,"reason":reason}), flush=True)
    sys.exit(1)
if mode not in ("check","install","activate","previous") or not re.fullmatch("[a-f0-9]{64}(-[a-f0-9]{32})?", expected): fail("invalid")
digest = expected[:64]
base = os.path.expanduser("~/.nexus/desktop-runtime")
try:
    os.makedirs(base, mode=0o700, exist_ok=True)
    if os.path.realpath(base) != base: fail("invalid")
    lock = open(os.path.join(base, ".install-lock"), "a")
    fcntl.flock(lock, fcntl.LOCK_EX)
    def verify(directory, check_modes=True):
        mp = os.path.join(directory, "manifest.json")
        sp = os.path.join(directory, "manifest.sig")
        for p in (directory, mp, sp):
            if os.path.islink(p): raise ValueError("link")
        raw = open(mp, "rb").read(16*1024*1024)
        if hashlib.sha256(raw).hexdigest() != digest: raise ValueError("digest")
        with tempfile.TemporaryDirectory() as t:
            kp = os.path.join(t,"key")
            open(kp,"wb").write(base64.b64decode(key64, validate=True))
            subprocess.run(["openssl","pkeyutl","-verify","-pubin","-inkey",kp,"-rawin","-in",mp,"-sigfile",sp], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        m = json.loads(raw)
        import platform
        arch = {"x86_64":"x64","aarch64":"arm64","arm64":"arm64"}.get(platform.machine())
        if m["version"] != 1 or m["protocol"] != 1 or m["platform"] != "linux" or m["arch"] != arch or sys.platform != "linux": raise ValueError("target")
        seen = set()
        for f in m["files"]:
            name = f["path"]
            if not re.fullmatch("[a-zA-Z0-9_@./-]+", name) or any(x in ("",".","..") for x in name.split("/")) or name in seen: raise ValueError("path")
            seen.add(name)
            p = os.path.join(directory, name)
            if os.path.realpath(p) != p or not os.path.isfile(p) or os.path.getsize(p) != f["size"] or (check_modes and bool(os.stat(p).st_mode & 0o111) != bool(f.get("executable"))): raise ValueError("file")
            h = hashlib.sha256()
            with open(p,"rb") as src:
                for b in iter(lambda:src.read(1024*1024), b""): h.update(b)
            if h.hexdigest() != f["sha256"]: raise ValueError("hash")
        if not {"node","host.cjs","sidecar.js","harness-core"}.issubset(seen): raise ValueError("inventory")
        actual = set()
        for root, dirs, names in os.walk(directory, followlinks=False):
            if any(os.path.islink(os.path.join(root,n)) for n in dirs + names): raise ValueError("link")
            for n in names: actual.add(os.path.relpath(os.path.join(root,n), directory))
        if actual != seen | {"manifest.json","manifest.sig"}: raise ValueError("inventory")
        return m
    candidates = [os.path.join(base, expected)] if len(expected) > 64 else sorted(glob.glob(os.path.join(base, digest + "-*")))
    dest = None
    for candidate in candidates:
        if not re.fullmatch("[a-f0-9]{64}-[a-f0-9]{32}", os.path.basename(candidate)): continue
        try: verify(candidate); dest = candidate; break
        except Exception: pass
    valid = dest is not None
    if mode == "check":
        print(json.dumps({"ok":True,"state":"match" if valid else "missing-or-damaged","generation":os.path.basename(dest) if valid else None}), flush=True)
    elif mode == "previous":
        if os.readlink(os.path.join(base, "active")) != expected: fail("conflict")
        previous = os.readlink(os.path.join(base, "previous"))
        if not re.fullmatch("[a-f0-9]{64}-[a-f0-9]{32}", previous): fail("invalid")
        digest = previous[:64]
        verify(os.path.join(base, previous))
        print(json.dumps({"ok":True,"state":"previous","generation":previous}), flush=True)
    elif mode == "activate":
        if not valid: fail("invalid")
        active = os.path.join(base, "active")
        if os.path.islink(active):
            prior = os.readlink(active)
            if prior != expected and re.fullmatch("[a-f0-9]{64}-[a-f0-9]{32}", prior):
                tmp_previous = os.path.join(base, ".previous-" + str(os.getpid()))
                os.symlink(prior, tmp_previous)
                os.replace(tmp_previous, os.path.join(base, "previous"))
        tmp = os.path.join(base, ".active-" + str(os.getpid()))
        os.symlink(os.path.basename(dest), tmp)
        os.replace(tmp, os.path.join(base,"active"))
        print(json.dumps({"ok":True,"state":"active"}), flush=True)
    elif valid:
        print(json.dumps({"ok":True,"state":"match","generation":os.path.basename(dest)}), flush=True)
    else:
        stage = tempfile.mkdtemp(prefix=".stage-", dir=base)
        try:
            total = 0
            with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
                seen = set()
                for member in archive:
                    n = member.name
                    if not member.isfile() or not re.fullmatch("[a-zA-Z0-9_@./-]+",n) or any(x in ("",".","..") for x in n.split("/")) or n in seen: raise ValueError("archive")
                    seen.add(n); total += member.size
                    if total > 2*1024**3 or len(seen) > 100002: raise ValueError("size")
                    p = os.path.join(stage,n)
                    os.makedirs(os.path.dirname(p), mode=0o700, exist_ok=True)
                    with open(p,"xb") as out: shutil.copyfileobj(archive.extractfile(member),out)
            m = verify(stage, False)
            allowed = {"manifest.json","manifest.sig"} | {f["path"] for f in m["files"]}
            if seen != allowed: raise ValueError("inventory")
            for f in m["files"]: os.chmod(os.path.join(stage,f["path"]), 0o700 if f["executable"] else 0o600)
            # Never replace a possibly running generation. Damaged content is retained.
            generation = digest + "-" + uuid.uuid4().hex
            dest = os.path.join(base, generation)
            os.rename(stage,dest); stage = None
            print(json.dumps({"ok":True,"state":"installed","generation":generation}), flush=True)
        finally:
            if stage: shutil.rmtree(stage, ignore_errors=True)
except OSError as e:
    fail("space" if e.errno == 28 else "unavailable")
except Exception:
    fail("invalid")
`;
