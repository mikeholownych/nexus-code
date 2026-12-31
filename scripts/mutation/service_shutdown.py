"""Offline duplicate-cancel control. Run from a trusted checkout with a full HEAD SHA."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

TEST = "repeated_cancel_waits_for_one_startup_escalation"
MARKER = "duplicate startup cancellation lost its acknowledgement"
ANCHOR = b"Some(run) => return run.cancelled.load(Ordering::SeqCst),"
DEFECT = b"Some(_) => return false,"


def git(*args):
    return subprocess.check_output(["git", *args])


def probe(root):
    with tempfile.TemporaryDirectory() as home:
        env = dict(PATH=os.environ["PATH"], HOME=home, XDG_CONFIG_HOME=home + "/config",
                   XDG_CACHE_HOME=home + "/cache", XDG_STATE_HOME=home + "/state",
                   NEXUS_STATE_DIR=home + "/state/nexus", TMPDIR=home, CARGO_TERM_COLOR="never",
                   CARGO_TARGET_DIR=str(root / "target"))
        for key in ("CARGO_HOME", "RUSTUP_HOME", "CARGO_BUILD_JOBS"):
            if key in os.environ:
                env[key] = os.environ[key]
        result = subprocess.run(["cargo", "test", "--offline", "--locked", "--manifest-path",
                                 "core/Cargo.toml", "--test", "service_shutdown", "--", "--exact", TEST],
                                cwd=root, env=env, capture_output=True, text=True, timeout=900)
        lines = result.stdout.splitlines()
        if (result.returncode == 0 and lines.count(f"test {TEST} ... ok") == 1
                and any(line.startswith("test result: ok. 1 passed; 0 failed; 0 ignored;") for line in lines)):
            return "PASS"
        if (result.returncode == 101 and lines.count(f"test {TEST} ... FAILED") == 1
                and lines.count("startup service reaped before reply checks") == 1
                and lines.count("assertion `left == right` failed: " + MARKER) == 1
                and lines.count("  left: Bool(false)") == 1 and lines.count(" right: true") == 1
                and sum("panicked at " in line for line in lines) == 1
                and any(line.startswith("test result: FAILED. 0 passed; 1 failed; 0 ignored;") for line in lines)):
            return MARKER
        raise RuntimeError((result.stdout + result.stderr)[-3000:])


def qualify(pin):
    script = Path(__file__).read_bytes()
    if (git("rev-parse", "HEAD").decode().strip() != pin
            or git("show", pin + ":scripts/mutation/service_shutdown.py") != script):
        raise ValueError("expected full HEAD and matching control")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        subprocess.run(["tar", "-xf", "-", "-C", tmp], input=git("archive", pin, "core"), check=True)
        source = root / "core/src/runner.rs"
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
