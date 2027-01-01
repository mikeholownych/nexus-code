"""Offline duplicate-cancel control. Use --admission for startup refusal, --reap for EOF visibility or --group for descendant cleanup. Run from a trusted checkout with a full HEAD SHA."""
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


REAP_TEST = "startup_reap_requires_pid_disappearance"
REAP_MARKER = "still-visible service was sampled only once"


ADMISSION_TEST = "startup_retries_only_rejected_cancel"
ADMISSION_MARKER = "startup cancellation was not retried exactly once"
GROUP_MARKER = "startup service group still present after shutdown"


def probe(root, reap=False, group=False, admission=False):
    test = ADMISSION_TEST if admission else REAP_TEST if reap else TEST
    with tempfile.TemporaryDirectory() as home:
        # Select the installed toolchain before changing HOME. Expose only
        # the compiler, offline registry and private target to the test.
        cargo = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")).resolve()
        rust = Path(subprocess.check_output(["rustup", "which", "cargo"], text=True).strip()).parent.parent
        env = dict(PATH="/rust/bin:/usr/bin:/bin", HOME="/tmp/home", CARGO_HOME="/tmp/cargo",
                   CARGO_TARGET_DIR="/target", CARGO_TERM_COLOR="never", TMPDIR="/tmp",
                   XDG_CONFIG_HOME="/tmp/home/config", XDG_CACHE_HOME="/tmp/home/cache",
                   XDG_STATE_HOME="/tmp/home/state", NEXUS_STATE_DIR="/tmp/home/state/nexus")
        if "CARGO_BUILD_JOBS" in os.environ:
            env["CARGO_BUILD_JOBS"] = os.environ["CARGO_BUILD_JOBS"]
        target = root / "target"
        target.mkdir(exist_ok=True)
        result = subprocess.run(["/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session",
            "--ro-bind", "/etc/alternatives", "/etc/alternatives",
            "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
            "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
            "--dir", "/tmp/home", "--dir", "/tmp/cargo", "--ro-bind", str(cargo / "registry"), "/tmp/cargo/registry",
            "--ro-bind", str(rust), "/rust", "--ro-bind", str(root / "core"), "/workspace/core",
            "--bind", str(target), "/target", "--chdir", "/workspace/core", "--",
            "cargo", "test", "--offline", "--locked", "--manifest-path", "Cargo.toml",
            "--test", "service_shutdown", "--", "--exact", test],
            cwd=home, env=env, capture_output=True, text=True, timeout=900)
        lines = result.stdout.splitlines()
        if (result.returncode == 0 and lines.count(f"test {test} ... ok") == 1
                and any(line.startswith("test result: ok. 1 passed; 0 failed; 0 ignored;") for line in lines)):
            return "PASS"
        failure = ADMISSION_MARKER if admission else GROUP_MARKER if group else REAP_MARKER
        if (reap or group or admission) and (result.returncode == 101 and lines.count(f"test {test} ... FAILED") == 1
                and lines.count(failure) == 1
                and sum("panicked at " in line for line in lines) == 1
                and any(line.startswith("test result: FAILED. 0 passed; 1 failed; 0 ignored;") for line in lines)):
            return failure
        if not (group or reap or admission) and (result.returncode == 101 and lines.count(f"test {test} ... FAILED") == 1
                and lines.count("startup service reaped before reply checks") == 1
                and lines.count("assertion `left == right` failed: " + MARKER) == 1
                and lines.count("  left: Bool(false)") == 1 and lines.count(" right: true") == 1
                and sum("panicked at " in line for line in lines) == 1
                and any(line.startswith("test result: FAILED. 0 passed; 1 failed; 0 ignored;") for line in lines)):
            return MARKER
        raise RuntimeError((result.stdout + result.stderr)[-3000:])


def qualify(pin, mode=None):
    if mode not in (None, "--reap", "--group", "--admission"):
        raise ValueError("unknown control")
    reap = mode == "--reap"
    anchor = b"if start.elapsed() >= limit {" if reap else ANCHOR
    defect = b"if start.elapsed() >= limit || true {" if reap else DEFECT
    marker = REAP_MARKER if reap else MARKER
    group = mode == "--group"
    if group:
        anchor = b"if alive(pgid) {\n                unsafe { libc::killpg(pgid, libc::SIGKILL) };"
        defect = anchor.replace(b"killpg(", b"kill(")
        marker = GROUP_MARKER
    admission = mode == "--admission"
    if admission:
        anchor = b'                        writeln!(input, "{cancel}").unwrap();'
        defect = b'                        // Lost the refused cancellation.'
        marker = ADMISSION_MARKER
    script = Path(__file__).read_bytes()
    if (git("rev-parse", "HEAD").decode().strip() != pin
            or git("show", pin + ":scripts/mutation/service_shutdown.py") != script):
        raise ValueError("expected full HEAD and matching control")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        subprocess.run(["tar", "-xf", "-", "-C", tmp], input=git("archive", pin, "core"), check=True)
        source = root / ("core/tests/service_shutdown.rs" if reap or admission else "core/src/runner.rs")
        original = source.read_bytes()
        if original.count(anchor) != 1:
            raise ValueError("ambiguous mutation")
        mutant = original.replace(anchor, defect)
        baseline = probe(root, reap, group, admission)
        if baseline != "PASS":
            raise RuntimeError("unhealthy baseline")
        try:
            source.write_bytes(mutant)
            result = probe(root, reap, group, admission)
            if source.read_bytes() != mutant:
                raise RuntimeError("mutation drift")
        finally:
            source.write_bytes(original)
            restored = probe(root, reap, group, admission)
            if restored != baseline or source.read_bytes() != original:
                raise RuntimeError("restoration failed")
        def digest(data):
            return hashlib.sha256(data).hexdigest()
        return dict(commit=pin, test=ADMISSION_TEST if admission else REAP_TEST if reap else TEST, registry=digest(script), source=digest(original),
                    mutant=digest(mutant), baseline=baseline, result=result, restored=restored,
                    classification="KILLED" if result == marker else "SURVIVED")


if __name__ == "__main__":
    try:
        report = qualify(*sys.argv[1:])
    except Exception:
        print(json.dumps(dict(classification="ERROR", test=ADMISSION_TEST if "--admission" in sys.argv else REAP_TEST if "--reap" in sys.argv else TEST)))
        raise
    print(json.dumps(report))
    sys.exit(report["classification"] != "KILLED")
