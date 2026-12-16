//! GOAL1 checks need the raw per-pipe evidence across the worker boundary.
#![cfg(unix)]

use harness_core::file_ops::sha256_hex;
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

async fn run(command: &str) -> Value {
    let mut worker = tokio::process::Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .args(["--workspace", ".", "rpc"])
        .env("NEXUS_MAX_TOOL_TIMEOUT_SECS", "30")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    let mut output = BufReader::new(worker.stdout.take().unwrap()).lines();
    let request = json!({"id": 1, "method": "run_command",
        "params": {"command": command, "timeout_secs": 60}});
    input
        .write_all(format!("{request}\n").as_bytes())
        .await
        .unwrap();
    let line = output
        .next_line()
        .await
        .unwrap()
        .expect("missing worker response");
    drop(input);
    assert!(worker.wait().await.unwrap().success());
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(response["id"], 1);
    assert!(response["error"].is_null(), "{}", response["error"]);
    response["result"].clone()
}

#[tokio::test]
async fn rpc_streams_exclude_notices_and_preserve_binary_bytes() {
    let result = tokio::time::timeout(
        Duration::from_secs(45),
        run(r"printf '\377' >&2; printf done"),
    )
    .await
    .unwrap();
    assert_eq!(result["exit_code"], 0);
    assert!(
        result["stdout"]
            .as_str()
            .unwrap()
            .starts_with("[Notice: timeout_secs clamped")
    );
    assert_eq!(
        result["streams"]["stdout"],
        json!({
            "byte_count": 4, "sha256": sha256_hex(b"done"), "end": "eof",
            "capture_truncated": false, "decode_error": false
        })
    );
    assert_eq!(
        result["streams"]["stderr"],
        json!({
            "byte_count": 1, "sha256": sha256_hex(&[0xff]), "end": "eof",
            "capture_truncated": false, "decode_error": true
        })
    );
}

#[tokio::test]
async fn rpc_hashes_both_full_pipes_before_truncation_and_preserves_exit() {
    let result = tokio::time::timeout(
        Duration::from_secs(45),
        run("head -c 100000 /dev/zero & head -c 170000 /dev/zero >&2; wait; exit 7"),
    )
    .await
    .unwrap();
    assert_eq!(result["exit_code"], 7);
    for (name, size) in [("stdout", 100_000), ("stderr", 170_000)] {
        assert!(result[name].as_str().unwrap().contains("[TRUNCATED"));
        assert_eq!(
            result["streams"][name],
            json!({
                "byte_count": size, "sha256": sha256_hex(&vec![0; size]), "end": "eof",
                "capture_truncated": true, "decode_error": false
            })
        );
    }
}
