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
