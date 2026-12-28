//! Owns the sidecar child process. Stdout lines arrive as `SidecarMsg`s on a channel. Stderr is always drained
//! (a full pipe would block the child) into a bounded tail that is redacted on capture.
use std::collections::VecDeque;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::{Child, Command as Process, ExitStatus, Stdio};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::thread;
use std::time::{Duration, Instant};

use crate::protocol::{Command, Event, encode_command, parse_event};
use crate::redact::StderrRedactor;

pub const STDERR_TAIL_LINES: usize = 40;
/// Bound queued protocol events; the reader waits for capacity without blocking the UI.
pub const EVENT_QUEUE_CAPACITY: usize = 128;
const COMMAND_QUEUE_CAPACITY: usize = 32;
/// A longer stdout line is not a protocol event.
const STDOUT_LINE_CAP: usize = 1 << 20;
/// Longer stderr lines are cut to this many bytes.
const STDERR_LINE_CAP: usize = 8 << 10;
/// Time the process group gets between SIGTERM and SIGKILL.
const GROUP_GRACE: Duration = Duration::from_millis(300);

#[derive(Debug)]
pub enum SidecarMsg {
    /// Boxed: events are large and the other messages carry nothing.
    Event(Box<Event>),
    /// A stdout line that is not a protocol event. Its text is dropped: it bypassed the sidecar's redaction.
    Malformed,
    /// Stdout reached end of file; the child is exiting or has exited.
    Closed,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SidecarSpec {
    pub program: String,
    pub args: Vec<String>,
}

pub struct Sidecar {
    child: Child,
    reaped: bool,
    status: Option<ExitStatus>,
    commands: Option<mpsc::SyncSender<String>>,
    io_failed: Arc<AtomicBool>,
    reader_stop: Arc<AtomicBool>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    stderr_done: mpsc::Receiver<()>,
}

// A blocking send could strand the reader after shutdown while the UI retains
// its receiver. Retry with a stop flag so the child can always be reaped.
fn send_event(
    events: &mpsc::SyncSender<SidecarMsg>,
    mut message: SidecarMsg,
    stop: &AtomicBool,
) -> bool {
    loop {
        if stop.load(Ordering::Acquire) {
            return false;
        }
        match events.try_send(message) {
            Ok(()) => return true,
            Err(mpsc::TrySendError::Full(returned)) => {
                message = returned;
                thread::sleep(Duration::from_millis(2));
            }
            Err(mpsc::TrySendError::Disconnected(_)) => return false,
        }
    }
}

impl Sidecar {
    pub fn spawn(spec: &SidecarSpec, events: mpsc::SyncSender<SidecarMsg>) -> io::Result<Sidecar> {
        let mut process = Process::new(&spec.program);
        process
            .args(&spec.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Its own process group, so a kill also reaches the tools and shells it started.
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut process, 0);
        let mut child = process.spawn()?;
        let mut stdin = child.stdin.take().expect("stdin is piped");
        let io_failed = Arc::new(AtomicBool::new(false));
        let (commands, command_rx) = mpsc::sync_channel::<String>(COMMAND_QUEUE_CAPACITY);
        let writer_failed = Arc::clone(&io_failed);
        thread::spawn(move || {
            while let Ok(command) = command_rx.recv() {
                if stdin
                    .write_all(command.as_bytes())
                    .and_then(|()| stdin.flush())
                    .is_err()
                {
                    writer_failed.store(true, Ordering::Release);
                    break;
                }
            }
        });
        let stdout = child.stdout.take().expect("stdout is piped");
        let stderr = child.stderr.take().expect("stderr is piped");

        let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_LINES)));
        let tail = Arc::clone(&stderr_tail);
        let (done, stderr_done) = mpsc::channel();
        thread::spawn(move || {
            let mut redactor = StderrRedactor::default();
            for_each_line(stderr, STDERR_LINE_CAP, |mut line, cut| {
                if cut {
                    line.push('…');
                }
                if let Some(clean) = redactor.line(&line) {
                    let mut tail = tail.lock().unwrap();
                    if tail.len() == STDERR_TAIL_LINES {
                        tail.pop_front();
                    }
                    tail.push_back(clean);
                }
                true
            });
            let _ = done.send(());
        });

        let reader_stop = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&reader_stop);
        thread::spawn(move || {
            let open = for_each_line(stdout, STDOUT_LINE_CAP, |line, cut| {
                if line.trim().is_empty() {
                    return true;
                }
                let message = if cut {
                    SidecarMsg::Malformed
                } else {
                    parse_event(&line).map_or(SidecarMsg::Malformed, |event| {
                        SidecarMsg::Event(Box::new(event))
                    })
                };
                send_event(&events, message, &stop)
            });
            if open {
                let _ = send_event(&events, SidecarMsg::Closed, &stop);
            }
        });

        Ok(Sidecar {
            child,
            reaped: false,
            status: None,
            commands: Some(commands),
            io_failed,
            reader_stop,
            stderr_tail,
            stderr_done,
        })
    }

    /// Sending never blocks the terminal event loop on a full child pipe.
    pub fn send(&mut self, command: &Command) -> io::Result<()> {
        let commands = self
            .commands
            .as_ref()
            .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "sidecar stdin is closed"))?;
        commands
            .try_send(encode_command(command))
            .map_err(|err| match err {
                mpsc::TrySendError::Full(_) => {
                    io::Error::new(io::ErrorKind::WouldBlock, "sidecar command queue is full")
                }
                mpsc::TrySendError::Disconnected(_) => {
                    io::Error::new(io::ErrorKind::BrokenPipe, "sidecar writer stopped")
                }
            })
    }

    pub fn io_failed(&self) -> bool {
        self.io_failed.load(Ordering::Acquire)
    }

    pub fn stop_reading(&self) {
        self.reader_stop.store(true, Ordering::Release);
    }

    /// Waits up to `grace` for the child to exit, then ends its process group and reaps it. Returns the exit
    /// code, or `None` when it was ended by a signal.
    pub fn reap(&mut self, grace: Duration) -> Option<i32> {
        self.reader_stop.store(true, Ordering::Release);
        if !self.reaped {
            let deadline = Instant::now() + grace;
            while !self.exited() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            self.status = self.end_group();
            self.reaped = true;
        }
        let _ = self.stderr_done.recv_timeout(Duration::from_millis(500));
        self.status.and_then(|status| status.code())
    }

    /// Asks the sidecar to shut down, closes its stdin, and reaps it.
    pub fn shutdown(mut self, grace: Duration) -> Option<i32> {
        let _ = self.send(&Command::Shutdown);
        self.commands = None;
        self.reap(grace)
    }

    /// The signal that ended the child, once reaped (unix).
    pub fn signal(&self) -> Option<i32> {
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            self.status.and_then(|status| status.signal())
        }
        #[cfg(not(unix))]
        {
            None
        }
    }

    pub fn stderr_tail(&self) -> Vec<String> {
        self.stderr_tail.lock().unwrap().iter().cloned().collect()
    }

    /// Drops the diagnostics kept so far: what a finished turn logged does not explain a later stop.
    pub fn forget_stderr(&self) {
        self.stderr_tail.lock().unwrap().clear();
    }

    /// True once the child has exited. Does not reap it, so its pid, which is also its group id, stays reserved.
    #[cfg(unix)]
    fn exited(&self) -> bool {
        // SAFETY: waitid writes only into `info`; WNOWAIT leaves the child waitable. A zeroed `info` keeps
        // `si_signo` at 0 when no child has exited yet.
        unsafe {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            let found = libc::waitid(
                libc::P_PID,
                self.child.id(),
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            );
            found != 0 || info.si_signo == libc::SIGCHLD
        }
    }

    #[cfg(not(unix))]
    fn exited(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(Some(_)))
    }

    /// Ends the child's process group, SIGTERM first so tools can release locks, then SIGKILL, and reaps the
    /// child. Only call this before the child has been reaped: until then the group id cannot be reused, even
    /// after the child has exited.
    fn end_group(&mut self) -> Option<ExitStatus> {
        #[cfg(unix)]
        {
            self.signal_group(libc::SIGTERM);
            thread::sleep(GROUP_GRACE);
            self.signal_group(libc::SIGKILL);
        }
        let _ = self.child.kill();
        self.child.wait().ok()
    }

    #[cfg(unix)]
    fn signal_group(&self, signal: libc::c_int) {
        if let Ok(group) = libc::pid_t::try_from(self.child.id()) {
            // SAFETY: killpg only sends a signal; `group` is the group created for this child at spawn. ESRCH,
            // when nothing is left in it, is harmless.
            unsafe {
                libc::killpg(group, signal);
            }
        }
    }
}

/// Calls `each` with every line of `stream`, decoded lossily and without its line ending, until the stream ends
/// (returns true) or `each` returns false (returns false). A line longer than `cap` bytes is cut to `cap` and
/// flagged; the rest of it is skipped.
fn for_each_line(
    stream: impl Read,
    cap: usize,
    mut each: impl FnMut(String, bool) -> bool,
) -> bool {
    let mut reader = BufReader::new(stream);
    let mut line = Vec::new();
    loop {
        line.clear();
        match (&mut reader)
            .take(cap as u64 + 1)
            .read_until(b'\n', &mut line)
        {
            Ok(0) | Err(_) => return true,
            Ok(_) => {}
        }
        let cut = line.len() > cap && line.last() != Some(&b'\n');
        if cut {
            line.truncate(cap);
            if skip_line(&mut reader).is_err() {
                return true;
            }
        } else if line.ends_with(b"\n") {
            line.pop();
            if line.ends_with(b"\r") {
                line.pop();
            }
        }
        if !each(String::from_utf8_lossy(&line).into_owned(), cut) {
            return false;
        }
    }
}

/// Discards input up to and including the next newline.
fn skip_line(reader: &mut impl BufRead) -> io::Result<()> {
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(());
        }
        match chunk.iter().position(|&byte| byte == b'\n') {
            Some(at) => {
                reader.consume(at + 1);
                return Ok(());
            }
            None => {
                let len = chunk.len();
                reader.consume(len);
            }
        }
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        if !self.reaped {
            self.end_group();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const WAIT: Duration = Duration::from_secs(5);

    fn sh(script: &str) -> SidecarSpec {
        SidecarSpec {
            program: "sh".into(),
            args: vec!["-c".into(), script.into()],
        }
    }

    #[test]
    fn slow_consumer_preserves_burst_and_shutdown_remains_responsive() {
        let (tx, rx) = mpsc::sync_channel(2);
        let mut sidecar = Sidecar::spawn(
            &sh("i=0; while [ $i -lt 150 ]; do echo malformed; i=$((i+1)); done"),
            tx,
        )
        .unwrap();
        for _ in 0..150 {
            assert!(matches!(
                rx.recv_timeout(WAIT).unwrap(),
                SidecarMsg::Malformed
            ));
        }
        assert!(matches!(rx.recv_timeout(WAIT).unwrap(), SidecarMsg::Closed));
        assert!(!sidecar.io_failed());
        assert_eq!(sidecar.reap(WAIT), Some(0));

        let (tx, _rx) = mpsc::sync_channel(2);
        let sidecar = Sidecar::spawn(&sh("while :; do echo malformed; done"), tx).unwrap();
        let start = Instant::now();
        sidecar.shutdown(Duration::ZERO);
        assert!(start.elapsed() < WAIT);
    }

    #[test]
    fn forwards_events_flags_malformed_lines_and_reports_the_exit_code() {
        let (tx, rx) = mpsc::sync_channel(EVENT_QUEUE_CAPACITY);
        let mut sidecar = Sidecar::spawn(
            &sh(r#"echo '{"v":1,"type":"hello","protocol":1,"pid":7}'; echo 'Compiling...'; read line; echo "got $line" >&2; exit 3"#),
            tx,
        )
        .unwrap();
        assert!(matches!(
            rx.recv_timeout(WAIT).unwrap(),
            SidecarMsg::Event(event) if matches!(*event, Event::Hello { protocol: 1, .. })
        ));
        assert!(matches!(
            rx.recv_timeout(WAIT).unwrap(),
            SidecarMsg::Malformed
        ));
        sidecar.send(&Command::Cancel).unwrap();
        assert!(matches!(rx.recv_timeout(WAIT).unwrap(), SidecarMsg::Closed));
        assert_eq!(sidecar.reap(WAIT), Some(3));
        let tail = sidecar.stderr_tail();
        assert_eq!(tail.len(), 1, "{tail:?}");
        assert!(tail[0].starts_with("got {"), "{tail:?}");
        assert!(
            tail[0].contains(r#""type":"cancel""#) && tail[0].contains(r#""v":1"#),
            "{tail:?}"
        );
    }

    #[test]
    fn a_stderr_flood_cannot_block_the_child_and_the_tail_stays_bounded_and_redacted() {
        let (tx, rx) = mpsc::sync_channel(EVENT_QUEUE_CAPACITY);
        let mut sidecar = Sidecar::spawn(
            &sh(r#"i=0; while [ $i -lt 20000 ]; do echo "noise line $i Bearer abcdefghijklmnopqrstuvwxyz"; i=$((i+1)); done >&2; echo '{"v":1,"type":"hello","protocol":1,"pid":7}'"#),
            tx,
        )
        .unwrap();
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(30)).unwrap(),
            SidecarMsg::Event(event) if matches!(*event, Event::Hello { .. })
        ));
        assert!(matches!(rx.recv_timeout(WAIT).unwrap(), SidecarMsg::Closed));
        assert_eq!(sidecar.reap(WAIT), Some(0));
        let tail = sidecar.stderr_tail();
        assert_eq!(tail.len(), STDERR_TAIL_LINES);
        assert!(
            tail.last().unwrap().starts_with("noise line 19999"),
            "{tail:?}"
        );
        assert!(tail.iter().all(|line| line.contains("[REDACTED_TOKEN]") && !line.contains("abcdefghijklmnop")));
    }

    #[test]
    fn invalid_utf8_and_oversized_lines_do_not_stop_the_readers() {
        let (tx, rx) = mpsc::sync_channel(EVENT_QUEUE_CAPACITY);
        let mut sidecar = Sidecar::spawn(
            &sh(r#"printf 'bad \377\376 bytes\r\nafter\n' >&2
head -c 9000 /dev/zero | tr '\0' x >&2; printf '\nlast\n' >&2
printf '\377\n'; head -c 1048577 /dev/zero | tr '\0' x; echo
echo '{"v":1,"type":"hello","protocol":1,"pid":7}'"#),
            tx,
        )
        .unwrap();
        for _ in 0..2 {
            assert!(matches!(
                rx.recv_timeout(WAIT).unwrap(),
                SidecarMsg::Malformed
            ));
        }
        assert!(matches!(
            rx.recv_timeout(WAIT).unwrap(),
            SidecarMsg::Event(event) if matches!(*event, Event::Hello { .. })
        ));
        assert!(matches!(rx.recv_timeout(WAIT).unwrap(), SidecarMsg::Closed));
        assert_eq!(sidecar.reap(WAIT), Some(0));
        assert_eq!(
            sidecar.stderr_tail(),
            vec![
                "bad \u{fffd}\u{fffd} bytes".to_string(),
                "after".to_string(),
                format!("{}…", "x".repeat(STDERR_LINE_CAP)),
                "last".to_string(),
            ]
        );
    }

    #[test]
    fn shutdown_kills_a_child_that_ignores_it() {
        let (tx, _rx) = mpsc::sync_channel(EVENT_QUEUE_CAPACITY);
        let sidecar = Sidecar::spawn(&sh("exec sleep 30"), tx).unwrap();
        let started = Instant::now();
        assert_eq!(sidecar.shutdown(Duration::from_millis(200)), None);
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn a_forced_stop_lets_the_group_clean_up_before_killing_it() {
        let (tx, rx) = mpsc::sync_channel(EVENT_QUEUE_CAPACITY);
        let mut sidecar = Sidecar::spawn(
            &sh(r#"trap 'echo cleaned up >&2; exit 7' TERM; echo '{"v":1,"type":"hello","protocol":1,"pid":7}'; while :; do :; done"#),
            tx,
        )
        .unwrap();
        assert!(rx.recv_timeout(WAIT).is_ok());
        let started = Instant::now();
        assert_eq!(sidecar.reap(Duration::ZERO), Some(7));
        assert!(started.elapsed() < Duration::from_secs(2));
        let tail = sidecar.stderr_tail();
        assert_eq!(
            tail.last().map(String::as_str),
            Some("cleaned up"),
            "{tail:?}"
        );
    }

    /// True once `pid` has exited (a zombie awaiting its new parent counts as exited).
    #[cfg(target_os = "linux")]
    fn exited_within(pid: &str, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        loop {
            match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
                Err(_) => return true,
                Ok(stat)
                    if stat
                        .rsplit(')')
                        .next()
                        .is_some_and(|rest| rest.trim_start().starts_with('Z')) =>
                {
                    return true;
                }
                Ok(_) if Instant::now() >= deadline => return false,
                Ok(_) => thread::sleep(Duration::from_millis(20)),
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn killing_the_sidecar_also_kills_its_children() {
        for (case, junk) in [("reap", true), ("drop", false)] {
            let pidfile = std::env::temp_dir().join(format!(
                "nexus-sidecar-grandchild-{}-{case}",
                std::process::id()
            ));
            let _ = std::fs::remove_file(&pidfile);
            let script = format!(
                "sleep 30 & echo $! > '{}'; echo {}; exec sleep 30",
                pidfile.display(),
                if junk {
                    "not-protocol"
                } else {
                    r#"'{"v":1,"type":"hello","protocol":1,"pid":7}'"#
                }
            );
            let (tx, rx) = mpsc::sync_channel(EVENT_QUEUE_CAPACITY);
            let mut sidecar = Sidecar::spawn(&sh(&script), tx).unwrap();
            assert!(
                rx.recv_timeout(WAIT).is_ok(),
                "{case}: the fake never wrote its line"
            );
            let grandchild = std::fs::read_to_string(&pidfile)
                .unwrap()
                .trim()
                .to_string();
            if junk {
                assert_eq!(sidecar.reap(Duration::ZERO), None, "{case}");
            } else {
                drop(sidecar);
            }
            let gone = exited_within(&grandchild, WAIT);
            if !gone {
                let _ = Process::new("kill").args(["-KILL", &grandchild]).status();
            }
            let _ = std::fs::remove_file(&pidfile);
            assert!(gone, "{case}: grandchild {grandchild} survived the sidecar");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_sidecar_that_exits_on_its_own_takes_its_children_with_it() {
        for case in ["reap", "shutdown", "drop"] {
            let pidfile = std::env::temp_dir().join(format!(
                "nexus-sidecar-orphan-{}-{case}",
                std::process::id()
            ));
            let _ = std::fs::remove_file(&pidfile);
            let script = format!(
                "sleep 30 & echo $! > '{}.tmp'; mv '{0}.tmp' '{0}'; exit 1",
                pidfile.display()
            );
            let (tx, _rx) = mpsc::sync_channel(EVENT_QUEUE_CAPACITY);
            let mut sidecar = Sidecar::spawn(&sh(&script), tx).unwrap();
            let shell = sidecar.child.id().to_string();
            assert!(
                exited_within(&shell, WAIT),
                "{case}: the fake shell never exited"
            );
            let grandchild = std::fs::read_to_string(&pidfile)
                .unwrap()
                .trim()
                .to_string();
            match case {
                "reap" => assert_eq!(sidecar.reap(WAIT), Some(1), "{case}"),
                "shutdown" => assert_eq!(sidecar.shutdown(WAIT), Some(1), "{case}"),
                _ => drop(sidecar),
            }
            let gone = exited_within(&grandchild, WAIT);
            if !gone {
                let _ = Process::new("kill").args(["-KILL", &grandchild]).status();
            }
            let _ = std::fs::remove_file(&pidfile);
            assert!(gone, "{case}: grandchild {grandchild} outlived the sidecar");
        }
    }

    #[test]
    fn speaks_to_the_real_node_sidecar() {
        let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .to_path_buf();
        let script = repo.join("cli/dist/sidecar.js");
        if !script.is_file() || Process::new("node").arg("--version").output().is_err() {
            eprintln!("skipping: node or cli/dist/sidecar.js unavailable (run make build)");
            return;
        }
        // A throwaway HOME: the sidecar creates task state under ~/.nexus, which must never be the operator's.
        let home = std::env::temp_dir().join(format!("nexus-sidecar-test-{}", std::process::id()));
        let redirected_state = home.join("unexpected-state");
        std::fs::create_dir_all(&home).unwrap();
        let spec = SidecarSpec {
            program: "env".into(),
            args: vec![
                format!("HOME={}", home.display()),
                format!("XDG_CONFIG_HOME={}", home.join(".config").display()),
                // Simulate an inherited runner override, then pin state to this test's HOME.
                format!("NEXUS_STATE_DIR={}", redirected_state.display()),
                // The test runner may set this for its own isolation. Pin it to this test's HOME so
                // ambient state-directory configuration cannot redirect the real sidecar elsewhere.
                format!("NEXUS_STATE_DIR={}", home.join(".nexus").display()),
                "node".into(),
                script.display().to_string(),
                "-w".into(),
                repo.display().to_string(),
                "-m".into(),
                "m".into(),
                "-e".into(),
                "http://127.0.0.1:9/v1".into(),
            ],
        };
        let (tx, rx) = mpsc::sync_channel(EVENT_QUEUE_CAPACITY);
        let sidecar = Sidecar::spawn(&spec, tx).unwrap();
        let hello = rx.recv_timeout(Duration::from_secs(20)).unwrap();
        assert!(
            matches!(
                &hello,
                SidecarMsg::Event(event) if matches!(event.as_ref(), Event::Hello { protocol: 1, .. })
            ),
            "expected protocol hello, got {hello:?}; sidecar stderr: {:?}",
            sidecar.stderr_tail()
        );
        match rx.recv_timeout(Duration::from_secs(20)).unwrap() {
            SidecarMsg::Event(event) if matches!(*event, Event::SessionState { .. }) => {
                let Event::SessionState { model, busy, .. } = *event else {
                    unreachable!()
                };
                assert_eq!(model, "m");
                assert!(!busy);
            }
            other => panic!("expected session.state, got {other:?}"),
        }
        assert_eq!(sidecar.shutdown(Duration::from_secs(10)), Some(0));
        assert!(
            home.join(".nexus").exists(),
            "the sidecar's state went to the throwaway HOME"
        );
        assert!(
            !redirected_state.exists(),
            "the sidecar used the inherited state-directory override"
        );
        let _ = std::fs::remove_dir_all(&home);
    }
}
