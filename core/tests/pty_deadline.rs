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
fn leader_exit_does_not_disable_timeout_for_an_inherited_terminal() {
    // Keep the leader until the child has installed both dispositions.
    // A finite sleep also bounds the fixture on the unfixed worker.
    let result = run(
        r#"
import os, signal, time
r, w = os.pipe()
if os.fork() == 0:
    os.close(r)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    signal.signal(signal.SIGTERM, lambda *_: os.write(1, b"term-seen\n"))
    os.write(1, b"child-ready\n")
    os.write(w, b"1")
    time.sleep(7)
    os.write(1, b"natural-exit\n")
    os._exit(0)
os.close(w)
assert os.read(r, 1) == b"1"
os._exit(0)
"#,
        2,
    );
    let out = result["stdout"].as_str().unwrap();
    assert!(out.contains("child-ready"), "{result}");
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
