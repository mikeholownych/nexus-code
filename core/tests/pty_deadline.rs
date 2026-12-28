//! The command deadline covers terminal output held by a descendant.
#![cfg(unix)]

use serde_json::{Value, json};
use std::process::Command;

fn run(script: &str, timeout: u64) -> Value {
    let params = json!({
        "command": "python3",
        "argv": ["python3", "-I", "-c", script],
        "pty": true,
        "timeout_secs": timeout,
    });
    let output = Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .args([
            "--workspace",
            ".",
            "call",
            "-t",
            "run_command",
            "-a",
            &params.to_string(),
        ])
        .env("NEXUS_MAX_TOOL_TIMEOUT_SECS", "30")
        .output()
        .unwrap();
    assert!(output.status.success(), "{:?}", output.stderr);
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn leader_exit_with_an_inherited_terminal() {
    inherited_terminal(false);
}

#[test]
fn descendant_holds_terminal_after_leader_closes_its_descriptors() {
    inherited_terminal(true);
}

fn inherited_terminal(keep_session: bool) {
    // Keep the leader until the child has installed both dispositions.
    // A finite sleep also bounds the fixture on the unfixed worker.
    let script = r#"
import os, signal, time
r, w = os.pipe()
if os.fork() == 0:
    os.close(r)
    # On Darwin let the kernel end this child when the tty is revoked.
    if keep_session or os.uname().sysname != "Darwin":
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
    signal.signal(signal.SIGTERM, lambda *_: os.write(1, b"term-seen\n"))
    os.write(1, b"child-ready\n")
    os.write(w, b"1")
    time.sleep(7)
    os.write(1, b"natural-exit\n")
    os._exit(0)
os.close(w)
assert os.read(r, 1) == b"1"
if keep_session:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    os.closerange(0, 3)
    os.wait()
os._exit(0)
"#;
    let keep = if keep_session { "True" } else { "False" };
    let result = run(&format!("keep_session = {keep}\n{script}"), 2);
    let out = result["stdout"].as_str().unwrap();
    assert!(out.contains("child-ready"), "{result}");
    // Darwin revokes the controlling tty on session leader exit (XNU
    // kern_exit.c, VNOP_REVOKE). There is then no terminal left to drain.
    // The companion case keeps the session alive with only the child
    // holding the slave and requires TERM and timeout on every platform.
    if cfg!(target_os = "macos") && !keep_session {
        assert_eq!(result["exit_code"], 0, "{result}");
        assert_eq!(result["timed_out"], false, "{result}");
        assert_eq!(result["cancelled"], false, "{result}");
        assert!(!out.contains("natural-exit"), "{result}");
        return;
    }
    assert!(out.contains("term-seen"), "{result}");
    assert!(!out.contains("natural-exit"), "{result}");
    assert_eq!(result["timed_out"], true);
    assert_eq!(result["exit_code"], Value::Null);
    assert_eq!(result["cancelled"], false);
}

#[test]
fn terminal_eof_does_not_release_a_running_leader() {
    let result = run(
        "import os,time\nfor fd in (0,1,2): os.close(fd)\ntime.sleep(5)",
        2,
    );
    assert_eq!(result["timed_out"], true);
    assert_eq!(result["exit_code"], Value::Null);
}

#[test]
fn complete_output_survives_normal_exit() {
    let result = run("print('🦀' * 3000, end='')", 10);
    assert_eq!(result["exit_code"], 0);
    assert_eq!(result["timed_out"], false);
    assert_eq!(result["stdout"], "🦀".repeat(3000));
}

#[test]
fn cancellation_owns_escalation_and_keeps_cleanup_output() {
    for pty in [true, false] {
        check_cancellation(pty);
    }
}

fn check_cancellation(pty: bool) {
    use std::io::{BufRead, BufReader, Write};
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let dir = std::env::temp_dir().join(format!("pty-cancel-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let mut worker = Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .current_dir(&dir)
        .args(["--workspace", ".", "rpc"])
        .env("NEXUS_MAX_TOOL_TIMEOUT_SECS", "30")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    let script = r#"
import os, signal, time
def cleanup(*_):
    time.sleep(.2)
    os.write(1, b"cleanup complete\n")
signal.signal(signal.SIGTERM, cleanup)
open("ready", "x").close()
time.sleep(7)
"#;
    // The two-second cancel grace crosses the command deadline.
    let request = json!({"id":7,"method":"run_command","params":{
        "command":"python3","argv":["python3","-I","-c",script],"pty":pty,"timeout_secs":2
    }});
    writeln!(input, "{request}").unwrap();
    let start = Instant::now();
    while !dir.join("ready").exists() && start.elapsed() < Duration::from_secs(4) {
        std::thread::sleep(Duration::from_millis(10));
    }
    writeln!(
        input,
        r#"{{"id":8,"method":"cancel","params":{{"request_id":7}}}}"#
    )
    .unwrap();
    let mut replies: Vec<Value> = BufReader::new(worker.stdout.take().unwrap())
        .lines()
        .take(2)
        .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
        .collect();
    drop(input);
    assert!(worker.wait().unwrap().success());
    std::fs::remove_file(dir.join("ready")).unwrap();
    std::fs::remove_dir(dir).unwrap();
    replies.sort_by_key(|r| r["id"].as_u64());
    assert_eq!(replies[1]["result"]["cancelled"], true);
    let result = &replies[0]["result"];
    assert_eq!(result["cancelled"], true);
    assert_eq!(result["timed_out"], false);
    assert_eq!(
        result["stdout"].as_str().unwrap().trim(),
        "cleanup complete"
    );
}

#[test]
fn disconnect_waits_for_foreground_escalation() {
    for pty in [true, false] {
        for cancel in [true, false] {
            check_disconnect(pty, cancel);
        }
    }
}

fn check_disconnect(pty: bool, cancel: bool) {
    use std::io::Write;
    use std::os::fd::AsRawFd;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let dir =
        std::env::temp_dir().join(format!("disconnect-{}-{pty}-{cancel}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let mut worker = Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .current_dir(&dir)
        .args(["--workspace", ".", "rpc"])
        .env("NEXUS_MAX_TOOL_TIMEOUT_SECS", "30")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    // Observe actual process lifetime without signalling or polling a reusable PID.
    let script = r#"
import fcntl, os, signal, time
held = open("held", "w")
fcntl.flock(held, fcntl.LOCK_EX)
mark = os.open("term", os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600)
signal.signal(signal.SIGHUP, signal.SIG_IGN)
signal.signal(signal.SIGTERM, lambda *_: os.write(mark, b"T"))
open("ready", "x").close()
time.sleep(12)
"#;
    let timeout = if cancel { 30 } else { 2 };
    let request = json!({"id":1,"method":"run_command","params":{
        "command":"python3","argv":["python3","-I","-c",script],"pty":pty,"timeout_secs":timeout
    }});
    writeln!(input, "{request}").unwrap();
    let wait = |condition: &dyn Fn() -> bool, limit: Duration| {
        let start = Instant::now();
        while !condition() {
            assert!(start.elapsed() < limit, "pty={pty} cancel={cancel}");
            std::thread::sleep(Duration::from_millis(5));
        }
    };
    wait(&|| dir.join("ready").exists(), Duration::from_secs(5));
    if cancel {
        writeln!(
            input,
            r#"{{"id":2,"method":"cancel","params":{{"request_id":1}}}}"#
        )
        .unwrap();
    }
    wait(
        &|| std::fs::metadata(dir.join("term")).is_ok_and(|m| m.len() > 0),
        Duration::from_secs(5),
    );
    let held = std::fs::File::open(dir.join("held")).unwrap();
    let released = || unsafe { libc::flock(held.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) == 0 };
    assert!(!released());
    let start = Instant::now();
    drop(input);
    assert!(worker.wait().unwrap().success());
    assert!(start.elapsed() < Duration::from_secs(6));
    wait(&released, Duration::from_secs(1));
    assert_eq!(std::fs::read(dir.join("term")).unwrap(), b"T");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn terminal_shutdown_refuses_late_pipe_and_pty_launches() {
    use std::io::Write;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let dir = std::env::temp_dir().join(format!("closing-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let mut worker = Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .current_dir(&dir)
        .args(["--workspace", ".", "rpc"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    let anchor = r#"
import os, signal, time
mark = os.open("closing", os.O_CREAT | os.O_WRONLY, 0o600)
signal.signal(signal.SIGTERM, lambda *_: os.write(mark, b"T"))
open("ready", "x").close()
time.sleep(10)
"#;
    let request = |id, script: &str, pty| {
        json!({
            "id": id, "method": "run_command", "params": {
                "command": "python3", "argv": ["python3", "-I", "-c", script],
                "pty": pty, "timeout_secs": 30
            }
        })
    };
    let wait = |file, size| {
        let start = Instant::now();
        while !std::fs::metadata(dir.join(file)).is_ok_and(|m| m.len() == size) {
            assert!(start.elapsed() < Duration::from_secs(5));
            std::thread::sleep(Duration::from_millis(5));
        }
    };
    writeln!(input, "{}", request(1, anchor, false)).unwrap();
    wait("ready", 0);
    // Only this test's live, unreaped worker receives SIGTERM.
    assert_eq!(
        unsafe { libc::kill(worker.id() as libc::pid_t, libc::SIGTERM) },
        0
    );
    wait("closing", 1);
    for (id, pty) in [(2, false), (3, true)] {
        let late = "open('unexpected', 'a').close()";
        writeln!(input, "{}", request(id, late, pty)).unwrap();
    }
    // Keep input open so the signal path owns shutdown.
    let output = worker.wait_with_output().unwrap();
    drop(input);
    assert_eq!(output.status.code(), Some(143));
    assert!(!dir.join("unexpected").exists());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(
        stdout.matches("worker is shutting down").count(),
        2,
        "{stdout}"
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn duplicate_live_request_cannot_replace_the_original_group() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let dir = std::env::temp_dir().join(format!("duplicate-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let mut worker = Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .current_dir(&dir)
        .args(["--workspace", ".", "rpc"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    let mut output = BufReader::new(worker.stdout.take().unwrap()).lines();
    let mut reply = || serde_json::from_str::<Value>(&output.next().unwrap().unwrap()).unwrap();
    let request = |script: &str, pty| {
        json!({
            "id": "same", "method": "run_command", "params": {
                "command": "python3", "argv": ["python3", "-I", "-c", script],
                "pty": pty, "timeout_secs": 30
            }
        })
    };
    let first = "import time; open('ready', 'x').close(); time.sleep(8)";
    writeln!(input, "{}", request(first, false)).unwrap();
    let start = Instant::now();
    while !dir.join("ready").exists() {
        assert!(start.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(5));
    }
    for pty in [false, true] {
        writeln!(input, "{}", request("open('unexpected', 'a').close()", pty)).unwrap();
        let error = reply();
        assert_eq!(error["error"], "Command request ID already active");
        assert!(!dir.join("unexpected").exists());
    }
    writeln!(
        input,
        r#"{{"id":2,"method":"cancel","params":{{"request_id":"same"}}}}"#
    )
    .unwrap();
    for _ in 0..2 {
        assert_eq!(reply()["result"]["cancelled"], true);
    }
    writeln!(input, "{}", request("print('reused')", true)).unwrap();
    assert_eq!(reply()["result"]["exit_code"], 0);
    drop(input);
    assert!(worker.wait().unwrap().success());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn anonymous_requests_are_distinct_and_owned_until_shutdown() {
    use std::io::{BufRead, BufReader, Write};
    use std::os::fd::AsRawFd;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let dir = std::env::temp_dir().join(format!("anonymous-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let mut worker = Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .current_dir(&dir)
        .args(["--workspace", ".", "rpc"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    let mut output = BufReader::new(worker.stdout.take().unwrap()).lines();
    let script = r#"
import fcntl, signal, sys, time
signal.signal(signal.SIGHUP, signal.SIG_IGN)
held = open(sys.argv[1], "x")
fcntl.flock(held, fcntl.LOCK_EX)
open(sys.argv[1] + ".ready", "x").close()
time.sleep(12)
"#;
    for (name, pty) in [("pipe", false), ("terminal", true)] {
        let mut request = json!({"method": "run_command", "params": {
            "command": "python3", "argv": ["python3", "-I", "-c", script, name],
            "pty": pty, "timeout_secs": 30
        }});
        if pty {
            request["id"] = Value::Null;
        }
        writeln!(input, "{request}").unwrap();
    }
    let start = Instant::now();
    while !dir.join("pipe.ready").exists() || !dir.join("terminal.ready").exists() {
        assert!(start.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(5));
    }
    // Neither null nor a string spelling the internal key can address a private group.
    for target in [Value::Null, json!("@anonymous:0"), json!("@anonymous:1")] {
        let cancel = json!({"id": 3, "method": "cancel", "params": {"request_id": target}});
        writeln!(input, "{cancel}").unwrap();
        let reply: Value = serde_json::from_str(&output.next().unwrap().unwrap()).unwrap();
        assert_eq!(reply["result"]["cancelled"], false);
    }
    drop(input);
    assert!(worker.wait().unwrap().success());
    assert!(start.elapsed() < Duration::from_secs(9));
    let exited = Instant::now();
    for name in ["pipe", "terminal"] {
        let file = std::fs::File::open(dir.join(name)).unwrap();
        // Both commands were killed before the worker exited, but the kernel can still be closing a killed process's
        // files. One that was not killed holds its lock until 12 s after the start, far longer than this allows.
        while unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            assert!(exited.elapsed() < Duration::from_secs(1), "{name}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn disconnect_during_pipe_drain_ends_the_remaining_group() {
    use std::io::Write;
    use std::os::fd::AsRawFd;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let dir = std::env::temp_dir().join(format!("draining-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let mut worker = Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .current_dir(&dir)
        .args(["--workspace", ".", "rpc"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    let script = r#"
import fcntl, os, time
parent = os.getpid()
if os.fork():
    os._exit(23)
held = open("held", "w")
fcntl.flock(held, fcntl.LOCK_EX)
while os.getppid() == parent:
    time.sleep(.005)
open("gone", "x").close()
time.sleep(9)
"#;
    let request = json!({"id": 1, "method": "run_command", "params": {
        "command": "python3", "argv": ["python3", "-I", "-c", script], "timeout_secs": 20
    }});
    writeln!(input, "{request}").unwrap();
    let start = Instant::now();
    while !dir.join("gone").exists() {
        assert!(start.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(5));
    }
    // Allow the worker to observe leader exit but stay inside its 500 ms drain.
    std::thread::sleep(Duration::from_millis(180));
    drop(input);
    assert!(worker.wait().unwrap().success());
    let file = std::fs::File::open(dir.join("held")).unwrap();
    while unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        assert!(start.elapsed() < Duration::from_secs(6));
        std::thread::sleep(Duration::from_millis(5));
    }
    std::fs::remove_dir_all(dir).unwrap();
}
