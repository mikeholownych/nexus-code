//! Exercise the real worker without changing the test process's timeout environment.
#![cfg(unix)]

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

#[test]
fn pty_enforces_the_clamp_and_reports_only_actual_reductions() {
    let mut worker = Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .args(["--workspace", ".", "rpc"])
        .env("NEXUS_MAX_TOOL_TIMEOUT_SECS", "3")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    let mut output = BufReader::new(worker.stdout.take().unwrap()).lines();
    for (id, command, seconds, timed_out) in
        [(1, "printf equal", 3, false), (2, "exec sleep 6", 5, true)]
    {
        let request = json!({"id": id, "method": "run_command",
            "params": {"command": command, "pty": true, "timeout_secs": seconds}});
        writeln!(input, "{request}").unwrap();
        let reply: Value = serde_json::from_str(&output.next().unwrap().unwrap()).unwrap();
        assert_eq!(reply["id"], id);
        assert!(reply["error"].is_null(), "{reply}");
        let result = &reply["result"];
        assert_eq!(result["timed_out"], timed_out);
        let text = result["stdout"].as_str().unwrap();
        assert_eq!(
            text.matches("timeout_secs clamped").count(),
            usize::from(timed_out)
        );
        if timed_out {
            assert!(text.contains("clamped from 5 to 3"));
            assert_eq!(result.get("exit_code"), Some(&Value::Null));
        } else {
            assert_eq!(result["exit_code"], 0);
            assert!(text.contains("equal"));
        }
    }
    drop(input);
    assert!(worker.wait().unwrap().success());
}
