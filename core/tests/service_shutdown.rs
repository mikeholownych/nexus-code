//! Cancellation during startup owns escalation even if the RPC client disconnects.
#![cfg(unix)]

use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn wait_for(mut ready: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(start.elapsed() < Duration::from_secs(8));
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn cancel_starting_service(disconnect: bool) {
    let dir = std::env::temp_dir().join(format!("startup-{}-{disconnect}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let mut worker = Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .current_dir(&dir)
        .args(["--workspace", ".", "rpc"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    let output = BufReader::new(worker.stdout.take().unwrap());
    let script = r#"
import os, signal, time
fd = os.open("terms", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
signal.signal(signal.SIGTERM, lambda *_: os.write(fd, b"T"))
open("ready", "x").close()
time.sleep(12)
"#;
    let request = json!({"id": 1, "method": "run_command", "params": {
        "command": "python3", "argv": ["python3", "-I", "-c", script],
        "background": true, "service_name": "starting"
    }});
    writeln!(input, "{request}").unwrap();
    wait_for(|| dir.join("ready").exists());
    let cancel = |id| json!({"id":id,"method":"cancel","params":{"request_id":1}});
    writeln!(input, "{}", cancel(2)).unwrap();
    wait_for(|| fs::metadata(dir.join("terms")).is_ok_and(|m| m.len() > 0));
    if !disconnect {
        writeln!(input, "{}", cancel(3)).unwrap();
        let mut replies = Vec::new();
        for line in output.lines().take(3) {
            let reply: Value = serde_json::from_str(&line.unwrap()).unwrap();
            assert_eq!(reply["result"]["cancelled"], true, "{reply}");
            if reply["id"] == 1 {
                assert!(reply["result"]["exit_code"].is_null());
                assert!(reply["result"]["duration_ms"].as_u64().unwrap() >= 2000);
            }
            replies.push(reply["id"].as_u64().unwrap());
        }
        replies.sort_unstable();
        assert_eq!(replies, [1, 2, 3]);
    }
    drop(input);
    wait_for(|| worker.try_wait().unwrap().is_some());
    assert!(worker.wait().unwrap().success());
    assert_eq!(fs::read(dir.join("terms")).unwrap(), b"T");
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn repeated_cancel_waits_for_one_startup_escalation() {
    cancel_starting_service(false);
}

#[test]
fn eof_does_not_resignal_a_cancelling_service() {
    cancel_starting_service(true);
}
