//! Cancellation during startup owns escalation even if the RPC client disconnects.
#![cfg(unix)]

use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Upper bound for one wait. It only has to be longer than a loaded host needs to start a worker and shell; the
/// assertions below, not this bound, are what check the escalation.
const WAIT: Duration = Duration::from_secs(30);

fn wait_for(what: &str, mut ready: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(start.elapsed() < WAIT, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Stops the worker and removes the scratch directory even when an assertion fails, so a failing run leaves nothing behind.
struct Cleanup {
    worker: Child,
    dir: PathBuf,
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = self.worker.kill();
        let _ = self.worker.wait();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn await_reap(limit: Duration, mut gone: impl FnMut() -> bool) -> bool {
    let start = Instant::now();
    while !gone() {
        if start.elapsed() >= limit {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    true
}

fn first_term(
    input: &mut impl Write,
    cancel: &Value,
    replies: &std::sync::mpsc::Receiver<std::io::Result<String>>,
    mut observed: impl FnMut() -> bool,
) -> Vec<std::io::Result<String>> {
    let mut pending = Vec::new();
    writeln!(input, "{cancel}").unwrap();
    // The shell can publish ready between spawn and registry::start. Only
    // resend after an explicit refusal, never on silence or after completion.
    wait_for("the first TERM", || {
        if observed() {
            return true;
        }
        if pending.is_empty() {
            match replies.try_recv() {
                Ok(line) => {
                    let reply: Value = serde_json::from_str(line.as_ref().unwrap()).unwrap();
                    if reply == json!({"id":2,"result":{"cancelled":false}}) {
                        eprintln!("startup cancellation rejected before TERM, resending");
                        writeln!(input, "{cancel}").unwrap();
                    } else {
                        pending.push(line);
                    }
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => (),
                Err(err) => panic!("worker disconnected before TERM: {err}"),
            }
        }
        false
    });
    pending
}

#[test]
fn startup_retries_only_rejected_cancel() {
    let cancel = json!({"id":2,"method":"cancel","params":{"request_id":1}});
    let (tx, rx) = std::sync::mpsc::channel();
    let rejected = json!({"id":2,"result":{"cancelled":false}});
    let completed = json!({"id":1,"result":{"cancelled":true}});
    tx.send(Ok(rejected.to_string())).unwrap();
    tx.send(Ok(completed.to_string())).unwrap();
    let mut input = Vec::new();
    let mut polls = 0;
    let pending = first_term(&mut input, &cancel, &rx, || {
        polls += 1;
        polls == 3
    });
    assert!(
        input == format!("{cancel}\n{cancel}\n").as_bytes(),
        "startup cancellation was not retried exactly once"
    );
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].as_ref().unwrap(), &completed.to_string());
}

fn cancel_starting_service(disconnect: bool) {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "startup-{}-{unique}-{disconnect}",
        std::process::id()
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
    let output = BufReader::new(worker.stdout.take().unwrap());
    let mut cleanup = Cleanup {
        worker,
        dir: dir.clone(),
    };
    // Cancellation must land before the worker hands the service off after
    // 150 ms. A cold interpreter could publish readiness after that handoff.
    // Install the trap and publish readiness using only shell builtins. TERM
    // can end a sleep, so keep the leader alive through the escalation grace.
    let script = r#"
trap 'printf T >>terms; sleep 4' TERM
printf '%s' "$$" >ready
for second in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 1; done
"#;
    let request = json!({"id": 1, "method": "run_command", "params": {
        "command": "/bin/sh", "argv": ["/bin/sh", "-c", script],
        "background": true, "service_name": "starting"
    }});
    writeln!(input, "{request}").unwrap();
    wait_for("the service to start", || {
        fs::metadata(dir.join("ready")).is_ok_and(|m| m.len() > 0)
    });
    let cancel = |id| json!({"id":id,"method":"cancel","params":{"request_id":1}});
    let (tx, rx) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        for line in output.lines() {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let mut lines = first_term(&mut input, &cancel(2), &rx, || {
        fs::metadata(dir.join("terms")).is_ok_and(|m| m.len() > 0)
    });
    // Let the worker finish escalation and reap the service before any reply
    // assertion can unwind the fixture and kill the worker.
    if !disconnect {
        writeln!(input, "{}", cancel(3)).unwrap();
        let start = Instant::now();
        while lines.len() < 3 {
            lines.push(
                rx.recv_timeout(WAIT.saturating_sub(start.elapsed()))
                    .unwrap(),
            );
        }
    }
    let pid: libc::pid_t = fs::read_to_string(dir.join("ready"))
        .unwrap()
        .parse()
        .unwrap();
    assert!(pid > 1);
    // The TERM handler leaves a child running longer than this deadline.
    // Killing only its shell would otherwise satisfy the PID assertion.
    let group_gone = || {
        await_reap(Duration::from_secs(1), || {
            if unsafe { libc::killpg(pid, 0) } == 0 {
                return false;
            }
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ESRCH)
            );
            true
        })
    };
    // EOF also sweeps registered services. Observe cancellation before that
    // second cleanup path can hide a surviving descendant, but assert after
    // worker shutdown so a failing test still releases its service.
    let gone_before_eof = (!disconnect).then(group_gone);
    drop(input);
    wait_for("the worker to exit", || {
        cleanup.worker.try_wait().unwrap().is_some()
    });
    assert!(cleanup.worker.wait().unwrap().success());
    reader.join().unwrap();
    // Signal zero only checks existence. Never signal a PID read from disk.
    // On EOF the worker can exit after SIGKILL but before the kernel's
    // reaper collects the dead shell. A live fixture runs for twelve seconds.
    let limit = if disconnect {
        Duration::from_secs(1)
    } else {
        Duration::ZERO
    };
    let reaped = await_reap(limit, || {
        if unsafe { libc::kill(pid, 0) } == 0 {
            return false;
        }
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH)
        );
        true
    });
    assert!(reaped, "startup service PID still present after shutdown");
    let group_gone = gone_before_eof.unwrap_or_else(group_gone);
    assert!(
        group_gone,
        "startup service group still present after shutdown"
    );
    println!("startup service reaped before reply checks");
    if !disconnect {
        let mut replies = Vec::new();
        for line in lines {
            let reply: Value = serde_json::from_str(&line.unwrap()).unwrap();
            if reply["id"] == 3 {
                assert_eq!(
                    reply["result"]["cancelled"], true,
                    "duplicate startup cancellation lost its acknowledgement"
                );
            } else {
                assert_eq!(reply["result"]["cancelled"], true, "{reply}");
            }
            if reply["id"] == 1 {
                assert!(reply["result"]["exit_code"].is_null());
                assert!(reply["result"]["duration_ms"].as_u64().unwrap() >= 2000);
            }
            replies.push(reply["id"].as_u64().unwrap());
        }
        replies.sort_unstable();
        assert_eq!(replies, [1, 2, 3]);
    }
    assert_eq!(fs::read(dir.join("terms")).unwrap(), b"T");
}

#[test]
fn repeated_cancel_waits_for_one_startup_escalation() {
    cancel_starting_service(false);
}

#[test]
fn eof_does_not_resignal_a_cancelling_service() {
    cancel_starting_service(true);
}

#[test]
fn startup_reap_requires_pid_disappearance() {
    let mut probes = 0;
    let reaped = await_reap(Duration::from_secs(1), || {
        probes += 1;
        probes == 2
    });
    assert!(reaped, "still-visible service was sampled only once");
    assert_eq!(probes, 2);
    assert!(
        !await_reap(Duration::ZERO, || false),
        "live service accepted as reaped"
    );
}
