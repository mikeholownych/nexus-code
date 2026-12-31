"""Offline Linux rehearsal on a trusted local archive from a clean pinned checkout.

Run after npm ci and packaging. Never use an untrusted installer or archive.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import tarfile

from release_fixtures import change


def sha(data):
    return hashlib.sha256(data).hexdigest()


def execute(command, **kwargs):
    return subprocess.run(command, capture_output=True, text=True, timeout=120, **kwargs)


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def install(source, archive, version, digest, expected):
    with tempfile.TemporaryDirectory() as td:
        home = Path(td)
        prefix = home / "prefix"
        env = dict(HOME=td, PATH=os.environ["PATH"], NEXUS_PREFIX=str(prefix),
                   XDG_CONFIG_HOME=td + "/config", XDG_STATE_HOME=td + "/state",
                   XDG_DATA_HOME=td + "/data", XDG_CACHE_HOME=td + "/cache", TMPDIR=td)
        script = home / "install.sh"
        script.write_bytes(source)
        shutil.copyfile(archive, home / archive.name)
        (home / "SHA256SUMS").write_text(f"{digest}  {archive.name}\n")
        result = execute(["sh", str(script), "--binary", str(home / archive.name)], cwd=td, env=env)
        require(script.read_bytes() == source, "installer drift")
        link = prefix / "bin/nexus"
        if expected:
            require(result.returncode == 1 and expected in result.stderr and not os.path.lexists(link),
                    f"expected rejection {expected}, got {result.returncode}: {result.stderr[-500:]}")
        else:
            require(result.returncode == 0 and link.resolve(strict=True).is_relative_to(prefix),
                    f"invalid install: {result.stderr[-500:]}")
            probe = execute([str(link), "--version"], cwd=td, env=env)
            require(probe.returncode == 0 and probe.stdout.split()[0] == version, "installed version mismatch")
        return dict(status=result.returncode, rejection=expected, script=sha(source))


def main(pin, filename):
    git = lambda *args: subprocess.check_output(["git", *args])
    require(git("rev-parse", "HEAD").decode().strip() == pin and not git("status", "--porcelain", "-uno"),
            "clean pinned source required")
    require(Path(__file__).read_bytes() == git("show", pin + ":scripts/mutation/release_install.py"),
            "registry does not match revision")
    archive = Path(filename).resolve(strict=True)
    digest = sha(archive.read_bytes())
    version = json.loads(git("show", pin + ":cli/package.json"))["version"]
    require(archive.name == f"nexus-linux-x86_64-v{version}.tar.gz", "archive name mismatch")
    sums = archive.with_name("SHA256SUMS").read_text().splitlines()
    require([s.split()[0] for s in sums if s.split()[-1] == archive.name] == [digest], "archive digest mismatch")
    with tarfile.open(archive) as bundle:
        def read(name):
            path = "nexus/" + name
            entries = [entry for entry in bundle if entry.name == path]
            require(len(entries) == 1 and entries[0].isfile(), "ambiguous archive member")
            return bundle.extractfile(entries[0]).read()
        metadata = json.loads(read("compatibility.json"))
        build = json.loads(read("lib/cli/dist/build-info.json"))
        require(metadata["revision"] == pin and metadata["version"] == version
                and build["commit"] == pin[:12] and build["dirty"] is False, "archive source mismatch")
        require(read("THIRD_PARTY_NOTICES.txt") == archive.with_name("THIRD_PARTY_NOTICES.txt").read_bytes(),
                "detached notice mismatch")
    source = git("show", pin + ":install.sh")
    text = source.decode()
    # Inject a wrong installed result after a real launcher invocation. Keep the
    # staged package probe intact so only the final installed check can reject it.
    anchor = 'VERSION_OUTPUT=$("$LINK" --version) || fail "installed launcher failed its version check."'
    wrong = change(text, anchor, anchor + '\nVERSION_OUTPUT=0.0.0')
    rows = [
        ("archive-checksum", text, "0" * 64, '  [ "$ACTUAL_SHA" = "$EXPECTED_SHA" ]',
         "SHA-256 verification failed; no installation was changed."),
        ("installed-version", wrong, digest, next(line.split(" || fail")[0] for line in text.splitlines()
         if 'fail "installed launcher reported a different version."' in line),
         "installed launcher reported a different version."),
    ]
    results = []
    for key, case, checksum, condition, rejection in rows:
        modified = change(case, condition, ":").encode()
        def check():
            return [install(source, archive, version, digest, None),
                    install(case.encode(), archive, version, checksum, rejection)]
        before = check()
        outcome = install(modified, archive, version, checksum, None)
        require(Path("install.sh").read_bytes() == source and sha(archive.read_bytes()) == digest, "source drift")
        restored = check()
        require(before == restored, "inconsistent restoration")
        results.append(dict(id=key, baseline=before, mutant=outcome, restored=restored, classification="KILLED"))
    notices = archive.with_name("THIRD_PARTY_NOTICES.txt")
    original = notices.read_bytes()
    marker = b"Section 2: Node.js / npm Components (CLI Runtime)"
    require(original.count(marker) == 1, "ambiguous npm notice boundary")
    with tempfile.TemporaryDirectory() as td:
        path = Path(td) / notices.name
        root = Path(td)
        for directory in ("core", "cli"):
            (root / directory).symlink_to(Path(directory).resolve(), target_is_directory=True)
        checker = root / "scripts/check_notices.mjs"
        checker.parent.mkdir()
        good = git("show", pin + ":scripts/check_notices.mjs")
        changed = change(good.decode(), "if (missingNpm.length > 0)", "if (false)").encode()
        def probe(data):
            path.write_bytes(data)
            with tempfile.TemporaryDirectory() as home:
                env = dict(PATH=os.environ["PATH"], HOME=home, TMPDIR=home, XDG_CONFIG_HOME=home + "/config",
                           XDG_CACHE_HOME=home + "/cache", XDG_DATA_HOME=home + "/data", XDG_STATE_HOME=home + "/state",
                           CARGO_NET_OFFLINE="true", npm_config_offline="true")
                for key in ("CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"):
                    if key in os.environ:
                        env[key] = os.environ[key]
                result = execute(["node", str(checker), str(path)], cwd=root, env=env)
            require(path.read_bytes() == data, "notice drift")
            return result
        def validate():
            require(checker.read_bytes() == good, "checker drift")
            positive = probe(original)
            require(positive.returncode == 0 and "NOTICES_CHECK_PASS" in positive.stdout, "invalid notices baseline")
            negative = probe(original.split(marker)[0])
            require(negative.returncode == 1 and re.search(r"Missing [1-9][0-9]* npm production package", negative.stderr)
                    and "Rust crate(s)" not in negative.stderr, "missing npm closure not isolated")
            return dict(positive=positive.returncode, negative=negative.returncode, reason=negative.stderr, source=sha(good))
        checker.write_bytes(good)
        before = validate()
        try:
            checker.write_bytes(changed)
            outcome = probe(original.split(marker)[0])
            require(checker.read_bytes() == changed and outcome.returncode == 0 and not outcome.stderr
                    and re.search(r"NOTICES_CHECK_PASS: Verified [1-9][0-9]* Rust crate.* and [1-9][0-9]* npm", outcome.stdout),
                    "checker did not accept incomplete notices")
        finally:
            checker.write_bytes(good)
        restored = validate()
        require(restored == before and notices.read_bytes() == original, "notice restoration failed")
        results.append(dict(id="missing-checker-output", baseline=before, mutant=sha(changed),
                            status=outcome.returncode, witness=outcome.stdout, restored=restored, classification="KILLED"))
    print(json.dumps(dict(commit=pin, registry=sha(Path(__file__).read_bytes()), archive=digest, results=results)))


if __name__ == "__main__":
    main(*sys.argv[1:])
