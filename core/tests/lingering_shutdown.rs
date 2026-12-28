//! A turn can be cleaning up a descendant when the client goes away.
#![cfg(unix)]

use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::os::fd::AsRawFd;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn wait_for(mut condition: impl FnMut() -> bool) {
    let start = Instant::now();
    while !condition() {
        assert!(start.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn check_shutdown(signal: Option<i32>) {
    let dir = std::env::temp_dir().join(format!(
        "lingering-{}-{}",
        std::process::id(),
        signal.unwrap_or_default()
    ));
    fs::create_dir(&dir).unwrap();
    let mut worker = Command::new(env!("CARGO_BIN_EXE_harness-core"))
        .current_dir(&dir)
        .args(["--workspace", ".", "rpc"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    // Close the inherited pipes so the leader's result can return. The child
    // holds a lock until killed, with a finite lifetime even on a broken worker.
    let script = r#"
import fcntl, os, signal, time
held = open("held", "w")
fcntl.flock(held, fcntl.LOCK_EX)
if os.fork():
    os._exit(0)
for fd in range(3):
    os.close(fd)
terms = os.open("terms", os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o600)
signal.signal(signal.SIGTERM, lambda *_: os.write(terms, b"T"))
open("ready", "x").close()
time.sleep(15)
"#;
    let request = json!({"id": 1, "method": "run_command", "params": {
        "command": "python3", "argv": ["python3", "-I", "-c", script], "timeout_secs": 10
    }});
    writeln!(input, "{request}").unwrap();
    let mut output = BufReader::new(worker.stdout.take().unwrap());
    let mut line = String::new();
    output.read_line(&mut line).unwrap();
    let reply: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(reply["result"]["exit_code"], 0, "{reply}");
    wait_for(|| dir.join("ready").exists());
    let held = File::open(dir.join("held")).unwrap();
    let released = || unsafe { libc::flock(held.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) == 0 };
    assert!(!released());

    writeln!(
        input,
        r#"{{"id":2,"method":"end_background","params":{{}}}}"#
    )
    .unwrap();
    // Synchronize on delivery of the first signal, not a guessed grace interval.
    wait_for(|| fs::metadata(dir.join("terms")).is_ok_and(|meta| meta.len() > 0));
    if let Some(sig) = signal {
        assert_eq!(unsafe { libc::kill(worker.id() as libc::pid_t, sig) }, 0);
    } else {
        drop(input);
    }
    wait_for(|| worker.try_wait().unwrap().is_some());
    let expected = if signal.is_some() { 143 } else { 0 };
    assert_eq!(worker.wait().unwrap().code(), Some(expected));
    wait_for(released);
    assert_eq!(fs::read(dir.join("terms")).unwrap(), b"T");
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn eof_waits_for_the_sweep_that_already_owns_the_group() {
    check_shutdown(None);
}

#[test]
fn termination_waits_for_the_sweep_without_a_second_term() {
    check_shutdown(Some(libc::SIGTERM));
}
