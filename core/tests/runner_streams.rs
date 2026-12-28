//! GOAL1 checks need the raw per-pipe evidence across the worker boundary.
#![cfg(unix)]

use harness_core::file_ops::sha256_hex;
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

async fn run(command: &str, capture: bool) -> Value {
    run_with_pty(command, capture, false).await
}

async fn run_with_pty(command: &str, capture: bool, pty: bool) -> Value {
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
    let mut request = json!({"id": 1, "method": "run_command",
        "params": {"command": command, "timeout_secs": 60}});
    if pty {
        request["params"]["pty"] = json!(true);
    }
    if capture {
        request["params"]["capture_streams"] = json!(true);
    }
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
        run(r"printf '\377' >&2; printf done", true),
    )
    .await
    .unwrap();
    assert_eq!(result["exit_code"], 0);
    assert_eq!(result["stdout"], "done");
    assert!(
        result["streams"]["clamp_notice"]
            .as_str()
            .unwrap()
            .starts_with("[Notice: timeout_secs clamped")
    );
    assert_eq!(
        result["streams"]["stdout"],
        json!({
            "byte_count": 4, "sha256": sha256_hex(b"done"), "end": "eof",
            "capture_truncated": false, "omitted_bytes": 0, "marker_offset": null, "decode_error": false
        })
    );
    assert_eq!(
        result["streams"]["stderr"],
        json!({
            "byte_count": 1, "sha256": sha256_hex(&[0xff]), "end": "eof",
            "capture_truncated": false, "omitted_bytes": 0, "marker_offset": null, "decode_error": true
        })
    );
}

#[tokio::test]
async fn rpc_hashes_both_full_pipes_before_truncation_and_preserves_exit() {
    let result = tokio::time::timeout(
        Duration::from_secs(45),
        run(
            "head -c 100000 /dev/zero & head -c 170000 /dev/zero >&2; wait; exit 7",
            true,
        ),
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
                "capture_truncated": false, "omitted_bytes": size - 32000,
                "marker_offset": 16000, "decode_error": false
            })
        );
    }
}

#[tokio::test]
async fn ordinary_commands_keep_raw_digests_out_of_stall_comparisons() {
    let result = tokio::time::timeout(
        Duration::from_secs(45),
        run("printf 'broken attempt 1' >&2; exit 1", false),
    )
    .await
    .unwrap();
    assert_eq!(result["exit_code"], 1);
    assert_eq!(result["stderr"], "broken attempt 1");
    assert!(result.get("streams").is_none());
}

#[tokio::test]
async fn rpc_reports_observed_signals_only_for_verification() {
    for (command, capture, code, signal) in [
        ("kill -TERM $$", true, None, Some(libc::SIGTERM)),
        ("exit 143", true, Some(143), None),
        ("kill -TERM $$", false, None, None),
    ] {
        let result = tokio::time::timeout(Duration::from_secs(45), run(command, capture))
            .await
            .unwrap();
        assert_eq!(result.get("exit_code"), Some(&json!(code)));
        assert_eq!(result.get("signal").cloned(), signal.map(|s| json!(s)));
        assert_eq!(result.get("streams").is_some(), capture);
        assert_eq!(result["cancelled"], false);
        assert_eq!(result["timed_out"], false);
    }
}

#[tokio::test]
async fn rpc_pipe_and_pty_omit_a_scalar_spanning_both_display_cuts() {
    // Both 16,000-byte windows intersect the same four-byte scalar.
    let padding = " ".repeat(15_999);
    let display = format!("{padding}\n\n... [TRUNCATED 4 BYTES] ...\n\n{padding}");
    for pty in [false, true] {
        let result = tokio::time::timeout(
            Duration::from_secs(45),
            run_with_pty("printf '%15999s🦀%15999s' '' ''", false, pty),
        )
        .await
        .unwrap();
        assert_eq!(result["exit_code"], 0);
        let stdout = result["stdout"].as_str().unwrap();
        let output = if stdout.starts_with("[Notice: timeout_secs clamped") {
            stdout.split_once('\n').unwrap().1
        } else {
            stdout
        };
        assert_eq!(output, display, "pty={pty}");
        assert!(result.get("streams").is_none());
    }
}
