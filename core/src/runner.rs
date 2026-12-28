use serde::{Deserialize, Serialize};
use sha2::Digest;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Debug, Serialize, Deserialize)]
pub struct RunCommandArgs {
    pub command: String,
    pub cwd: Option<String>,
    #[serde(default = "default_timeout")]
    pub timeout_secs: u64,
    #[serde(default = "default_shell")]
    pub shell: String,
    #[serde(default)]
    pub pty: bool,
    /// Request raw stream metadata for a deterministic check. Ordinary tool
    /// output must stay stable for normalized repeat detection.
    #[serde(default)]
    pub capture_streams: bool,
    #[serde(default)]
    pub argv: Option<Vec<String>>,
    #[serde(default)]
    pub background: bool,
    #[serde(default)]
    pub service_name: Option<String>,
}

impl Default for RunCommandArgs {
    fn default() -> Self {
        Self {
            command: String::new(),
            cwd: None,
            timeout_secs: default_timeout(),
            shell: default_shell(),
            pty: false,
            capture_streams: false,
            argv: None,
            background: false,
            service_name: None,
        }
    }
}

pub fn max_tool_timeout_secs() -> u64 {
    std::env::var("NEXUS_MAX_TOOL_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(1800)
}

fn tool_timeout(requested: u64) -> (u64, Option<String>) {
    let limit = max_tool_timeout_secs();
    let notice = (requested > limit).then(|| format!(
        "[Notice: timeout_secs clamped from {requested} to {limit} (NEXUS_MAX_TOOL_TIMEOUT_SECS)]\n"
    ));
    (requested.min(limit), notice)
}

fn default_timeout() -> u64 {
    60
}

/// True when an environment variable name looks like a credential or points at one. This is the second layer behind
/// the TypeScript `buildCommandEnvironment` (cli/src/command_env.ts, `isCredentialName`), which already starts the
/// engine with a scrubbed environment: it keeps a command from seeing the operator's keys even when the engine is
/// started some other way (`cargo run`, the `call` subcommand, a future caller that forgets to scrub). Keep the two
/// rules in step.
fn is_credential_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    const EXACT: &[&str] = &[
        "GOOGLE_APPLICATION_CREDENTIALS",
        "KUBECONFIG",
        "NETRC",
        "SSH_AUTH_SOCK",
        "DOCKER_CONFIG",
        "NPM_CONFIG_USERCONFIG",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "NPM_TOKEN",
        "CARGO_REGISTRY_TOKEN",
        "PGPASSFILE",
        "PGPASSWORD",
    ];
    const PREFIXES: &[&str] = &["AWS_", "AZURE_", "NEXUS_GATEWAY_TOKEN"];
    const STEMS: &[&str] = &[
        "API_KEY",
        "APIKEY",
        "ACCESS_KEY",
        "SECRET_KEY",
        "PRIVATE_KEY",
        "TOKEN",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "CREDENTIAL",
        "CREDENTIALS",
    ];
    if EXACT.contains(&upper.as_str()) || PREFIXES.iter().any(|p| upper.starts_with(p)) {
        return true;
    }
    // `*_API_KEY`, `*_TOKEN`, ... optionally followed by `_FILE` / `_PATH` / `_ID` (a pointer to one).
    let base = ["_FILE", "_PATH", "_ID"]
        .iter()
        .find_map(|suffix| upper.strip_suffix(suffix))
        .unwrap_or(&upper);
    STEMS
        .iter()
        .any(|stem| base == *stem || base.ends_with(&format!("_{stem}")))
}

/// Names the operator opted in with `NEXUS_COMMAND_ENV_PASSTHROUGH` (comma-separated, trailing `*` for a prefix).
fn command_env_allowed(name: &str, optin: &[String]) -> bool {
    optin.iter().any(|p| match p.strip_suffix('*') {
        Some(prefix) => name.starts_with(prefix),
        None => name == p,
    })
}

/// Inherited variables a spawned command must not see: credential-looking names that the operator did not opt in.
fn credential_env_to_remove() -> Vec<std::ffi::OsString> {
    let optin: Vec<String> = std::env::var("NEXUS_COMMAND_ENV_PASSTHROUGH")
        .unwrap_or_default()
        .split(',')
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .collect();
    std::env::vars_os()
        .filter_map(|(name, _)| {
            // Classify on a lossy spelling so a non-UTF-8 credential-shaped name still matches,
            // but remove the real OsString so its value cannot leak to the child. `Command`
            // inherits the parent environment and only drops the names returned here.
            let lossy = name.to_string_lossy();
            (is_credential_name(&lossy) && !command_env_allowed(&lossy, &optin)).then_some(name)
        })
        .collect()
}

fn default_shell() -> String {
    #[cfg(windows)]
    return "powershell.exe".to_string();
    #[cfg(not(windows))]
    return "bash".to_string();
}

#[derive(Debug, Serialize, Deserialize)]
pub struct RunCommandResult {
    pub command: String,
    pub shell: String,
    pub exit_code: Option<i32>,
    /// Observed Unix termination signal for opt-in foreground pipe evidence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u128,
    pub timed_out: bool,
    /// The operator's cancel (or the engine's shutdown) ended the command.
    #[serde(default)]
    pub cancelled: bool,
    /// Only available on request for foreground commands with separate pipes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub streams: Option<CommandStreams>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CommandStreams {
    pub stdout: StreamCapture,
    pub stderr: StreamCapture,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clamp_notice: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StreamEnd {
    Eof,
    ReadError,
    DrainTimeout,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct StreamCapture {
    /// For non-EOF endings, these describe only the observed prefix.
    pub byte_count: u64,
    pub sha256: String,
    pub end: StreamEnd,
    pub capture_truncated: bool,
    /// Original bytes skipped for display, even when the digest is complete.
    pub omitted_bytes: u64,
    /// UTF-8 byte index of the synthetic separator in the rendered text.
    pub marker_offset: Option<usize>,
    pub decode_error: bool,
}

#[derive(Default)]
struct PipeDigest {
    hash: sha2::Sha256,
    pending: Vec<u8>,
    invalid: bool,
}

impl PipeDigest {
    fn update(&mut self, bytes: &[u8]) {
        self.hash.update(bytes);
        if self.invalid {
            return;
        }
        // Keep only the unfinished UTF-8 scalar between reads.
        let input = if self.pending.is_empty() {
            bytes
        } else {
            self.pending.extend_from_slice(bytes);
            &self.pending
        };
        let mut carry = 0;
        if let Err(e) = std::str::from_utf8(input) {
            self.invalid = e.error_len().is_some();
            if !self.invalid {
                carry = input.len() - e.valid_up_to();
            }
        }
        if self.pending.is_empty() {
            self.pending
                .extend_from_slice(&bytes[bytes.len() - carry..]);
        } else {
            self.pending.drain(..self.pending.len() - carry);
        }
    }
}

fn read_pipe(mut pipe: impl std::io::Read, sink: &std::sync::Mutex<BoundedCapture>) -> StreamEnd {
    let mut chunk = [0u8; 8192];
    loop {
        match pipe.read(&mut chunk) {
            Ok(0) => return StreamEnd::Eof,
            Ok(n) => sink.lock().unwrap().push(&chunk[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return StreamEnd::ReadError,
        }
    }
}

fn drain_end(done: std::sync::mpsc::Receiver<StreamEnd>, deadline: Instant) -> StreamEnd {
    use std::sync::mpsc::RecvTimeoutError;
    match done.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(end) => end,
        Err(RecvTimeoutError::Timeout) => StreamEnd::DrainTimeout,
        Err(RecvTimeoutError::Disconnected) => StreamEnd::ReadError,
    }
}

const MAX_OUTPUT_CHARS: usize = 32_000;

/// Output kept per stream: the first and last halves of MAX_OUTPUT_CHARS bytes plus a count of everything. Memory stays
/// bounded however much a command prints (400 MB of output used to be buffered whole before truncation).
struct BoundedCapture {
    head: Vec<u8>,
    tail: std::collections::VecDeque<u8>,
    total: u64,
    digest: Option<PipeDigest>,
}

impl BoundedCapture {
    const HALF: usize = MAX_OUTPUT_CHARS / 2;

    fn new() -> Self {
        Self {
            head: Vec::new(),
            tail: std::collections::VecDeque::new(),
            total: 0,
            digest: None,
        }
    }

    // Snapshot text and evidence under the same lock, even if a descendant
    // still owns the pipe. Stop hashing after the caller has returned.
    fn finish(&mut self, end: StreamEnd) -> Result<(String, StreamCapture), String> {
        let digest = self.digest.take().ok_or("foreground digest unavailable")?;
        let (text, omitted_bytes, marker_offset) = self.display_parts();
        let evidence = StreamCapture {
            byte_count: self.total,
            sha256: format!("{:x}", digest.hash.finalize()),
            capture_truncated: end != StreamEnd::Eof,
            omitted_bytes,
            marker_offset,
            decode_error: digest.invalid || (end == StreamEnd::Eof && !digest.pending.is_empty()),
            end,
        };
        Ok((text, evidence))
    }

    fn push(&mut self, bytes: &[u8]) {
        if let Some(digest) = self.digest.as_mut() {
            digest.update(bytes);
        }
        self.total += bytes.len() as u64;
        let mut rest = bytes;
        // A four-byte UTF-8 scalar may extend three bytes beyond either display cut.
        const RETAIN: usize = BoundedCapture::HALF + 3;
        if self.head.len() < RETAIN {
            let take = rest.len().min(RETAIN - self.head.len());
            self.head.extend_from_slice(&rest[..take]);
            rest = &rest[take..];
        }
        if rest.len() >= RETAIN {
            self.tail.clear();
            self.tail.extend(&rest[rest.len() - RETAIN..]);
        } else {
            let overflow = (self.tail.len() + rest.len()).saturating_sub(RETAIN);
            self.tail.drain(..overflow);
            self.tail.extend(rest);
        }
    }

    // Look only at the three bytes on each side. Never join bytes across the
    // discarded middle or hide malformed input elsewhere in the captured text.
    fn split_scalar(bytes: &[u8], cut: usize) -> std::ops::Range<usize> {
        for start in cut - 3..cut {
            let mut chunks = bytes[start..cut + 3].utf8_chunks();
            if let Some(ch) = chunks.next().and_then(|chunk| chunk.valid().chars().next()) {
                let end = start + ch.len_utf8();
                if end > cut {
                    return start..end;
                }
            }
        }
        cut..cut
    }

    /// The captured text: whole when it fit, otherwise head and tail around a count of the bytes left out.
    fn render(&self) -> String {
        self.display_parts().0
    }

    fn display_parts(&self) -> (String, u64, Option<usize>) {
        let mut bytes = Vec::with_capacity(self.head.len() + self.tail.len());
        bytes.extend_from_slice(&self.head);
        let (first, second) = self.tail.as_slices();
        bytes.extend_from_slice(first);
        bytes.extend_from_slice(second);
        if self.total <= MAX_OUTPUT_CHARS as u64 {
            return (String::from_utf8_lossy(&bytes).into_owned(), 0, None);
        }

        let head_end = Self::split_scalar(&bytes, Self::HALF).start;
        let tail_start = Self::split_scalar(&bytes, bytes.len() - Self::HALF).end;
        let omitted = self.total - (head_end + bytes.len() - tail_start) as u64;
        let head = String::from_utf8_lossy(&bytes[..head_end]);
        let tail = String::from_utf8_lossy(&bytes[tail_start..]);
        (
            format!("{head}\n\n... [TRUNCATED {omitted} BYTES] ...\n\n{tail}"),
            omitted,
            Some(head.len()),
        )
    }
}

#[derive(Default)]
struct Foreground {
    #[cfg(unix)]
    phase: std::sync::Mutex<registry::ForegroundState>,
    #[cfg(unix)]
    settled: std::sync::Condvar,
}

enum CommandPoll<T> {
    Running,
    Exited(T),
    Expired,
    #[cfg(unix)]
    Cancelled,
}

impl Foreground {
    #[cfg(unix)]
    fn complete(&self, state: registry::ForegroundState) {
        *self.phase.lock().unwrap() = state;
        self.settled.notify_all();
    }

    #[cfg(unix)]
    fn wait_for_cleanup(&self) {
        use registry::ForegroundState::{Cancelling, Expiring};
        let _phase = self
            .settled
            .wait_while(self.phase.lock().unwrap(), |state| {
                matches!(*state, Cancelling | Expiring)
            })
            .unwrap();
    }

    // try_wait can release the group ID. Serialize it with cancellation,
    // leaving readers active until the last signal has been sent.
    fn poll<T, E>(
        &self,
        start: Instant,
        timeout: Duration,
        _drain_after_exit: bool,
        try_wait: impl FnOnce() -> Result<Option<T>, E>,
    ) -> Result<CommandPoll<T>, E> {
        #[cfg(unix)]
        let mut phase = self.phase.lock().unwrap();
        #[cfg(unix)]
        match *phase {
            registry::ForegroundState::Cancelling => return Ok(CommandPoll::Running),
            registry::ForegroundState::Cancelled => return Ok(CommandPoll::Cancelled),
            registry::ForegroundState::Active => {}
            registry::ForegroundState::Draining
            | registry::ForegroundState::Expiring
            | registry::ForegroundState::Finished => {
                unreachable!()
            }
        }
        let result = match try_wait() {
            Ok(Some(status)) => Ok(CommandPoll::Exited(status)),
            Ok(None) if start.elapsed() > timeout => Ok(CommandPoll::Expired),
            Ok(None) => return Ok(CommandPoll::Running),
            Err(error) => Err(error),
        };
        #[cfg(unix)]
        {
            *phase = if matches!(result, Ok(CommandPoll::Expired)) {
                registry::ForegroundState::Expiring
            } else if _drain_after_exit && matches!(result, Ok(CommandPoll::Exited(_))) {
                registry::ForegroundState::Draining
            } else {
                registry::ForegroundState::Finished
            };
        }
        result
    }
}

/// Process groups of commands started over RPC, so a cancel request or the engine's shutdown can end them (and
/// everything they started) instead of leaving them running: REQ-AGT-109 / REQ-SEC-106.
#[cfg(unix)]
mod registry {
    use std::collections::{HashMap, HashSet};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::{Duration, Instant};

    #[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
    pub struct ServiceInfo {
        pub name: String,
        pub pgid: libc::pid_t,
        pub command: String,
    }

    // Only hold this lock during nonblocking polls and state transitions.
    // The thread signalling the group never sleeps under either lock.
    #[derive(Default)]
    pub(super) enum ForegroundState {
        #[default]
        Active,
        Cancelling,
        Expiring,
        Draining,
        Cancelled,
        Finished,
    }

    struct Running {
        foreground: Arc<super::Foreground>,
        pgid: libc::pid_t,
        cancelled: Arc<AtomicBool>,
    }

    impl Running {
        fn begin_cancel(&self, shutdown: bool, pending: &mut Vec<Arc<super::Foreground>>) -> bool {
            {
                let foreground = &self.foreground;
                let mut phase = foreground.phase.lock().unwrap();
                if !(matches!(*phase, ForegroundState::Active)
                    || shutdown && matches!(*phase, ForegroundState::Draining))
                {
                    return false;
                }
                *phase = ForegroundState::Cancelling;
                pending.push(Arc::clone(foreground));
            }
            self.cancelled.store(true, Ordering::SeqCst);
            true
        }
    }

    fn cancel_groups(pgids: &[libc::pid_t], grace: Duration, pending: Vec<Arc<super::Foreground>>) {
        end_groups(pgids, grace);
        for foreground in pending {
            foreground.complete(ForegroundState::Cancelled);
        }
    }

    #[derive(Default)]
    struct State {
        launching: HashSet<String>,
        starting_services: HashSet<String>,
        running: HashMap<String, Running>,
        /// Groups still alive after their command returned (a `server &` the command started).
        lingering: HashSet<libc::pid_t>,
        /// Registered long-lived background services that survive turn cancellation.
        services: HashMap<String, ServiceInfo>,
    }

    fn state() -> &'static Mutex<State> {
        static STATE: OnceLock<Mutex<State>> = OnceLock::new();
        STATE.get_or_init(|| Mutex::new(State::default()))
    }

    fn alive(pgid: libc::pid_t) -> bool {
        // This is a liveness probe for a numeric PGID, not an identity handle. If the original
        // group exited and the number was already reused, this reports the unrelated group alive;
        // reuse can also happen between this probe and a later killpg call.
        unsafe { libc::killpg(pgid, 0) == 0 }
    }

    /// Best-effort TERM, a grace period, then KILL for whatever is still in the numeric group.
    /// The liveness checks only omit a signal when the numeric ID is unoccupied at probe time.
    /// They cannot distinguish the original group from a reused PGID, whether reuse happened
    /// before the probe or between the probe and the signal.
    pub fn end_groups(pgids: &[libc::pid_t], grace: Duration) {
        for &pgid in pgids {
            unsafe { libc::killpg(pgid, libc::SIGTERM) };
        }
        let start = Instant::now();
        while start.elapsed() < grace && pgids.iter().any(|&p| alive(p)) {
            std::thread::sleep(Duration::from_millis(20));
        }
        for &pgid in pgids {
            if alive(pgid) {
                unsafe { libc::killpg(pgid, libc::SIGKILL) };
            }
        }
    }

    pub(super) fn start(
        key: &str,
        pgid: libc::pid_t,
        foreground: Arc<super::Foreground>,
    ) -> Arc<AtomicBool> {
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut st = state().lock().unwrap();
        st.lingering.retain(|&p| alive(p));
        st.running.insert(
            key.to_string(),
            Running {
                foreground,
                pgid,
                cancelled: Arc::clone(&cancelled),
            },
        );
        cancelled
    }

    // waitid observed an exited leader. Serialize its nonblocking reap and
    // transfer to lingering ownership with the shutdown snapshot. If shutdown
    // already owns the group, leave the leader waitable until its last signal.
    pub(super) fn reap_drained(
        key: &str,
        child: &mut std::process::Child,
        foreground: &super::Foreground,
    ) -> std::io::Result<std::process::ExitStatus> {
        let mut st = state().lock().unwrap();
        if st
            .running
            .get(key)
            .is_some_and(|run| run.cancelled.load(Ordering::SeqCst))
        {
            drop(st);
            foreground.wait_for_cleanup();
            let result = child.wait();
            finish(key);
            return result;
        }
        let result = child.wait();
        finish_locked(&mut st, key);
        result
    }

    // The last startup poll and service handoff must be indivisible with
    // respect to cancel and shutdown. Never reap during another caller's
    // grace period, even when the leader exited on the first TERM.
    pub(super) fn finish_startup(
        key: &str,
        child: &mut std::process::Child,
        observed: std::io::Result<()>,
    ) -> std::io::Result<Option<std::process::ExitStatus>> {
        let mut st = state().lock().unwrap();
        let run = &st.running[key];
        if run.cancelled.load(Ordering::SeqCst) {
            let owner = run.foreground.clone();
            drop(st);
            owner.wait_for_cleanup();
            let status = child.wait();
            finish(key);
            return observed.and(status.map(Some));
        }
        let result = observed.and_then(|()| child.try_wait());
        if result.is_err() {
            let owner = run.foreground.clone();
            owner.complete(ForegroundState::Expiring);
            drop(st);
            super::terminate_process_tree(child);
            owner.complete(ForegroundState::Finished);
            finish(key);
        } else {
            finish_locked(&mut st, key);
        }
        result
    }

    pub fn finish(key: &str) {
        finish_locked(&mut state().lock().unwrap(), key);
    }

    fn finish_locked(st: &mut State, key: &str) {
        if let Some(run) = st.running.remove(key)
            && alive(run.pgid)
            && !st.services.values().any(|s| s.pgid == run.pgid)
        {
            st.lingering.insert(run.pgid);
        }
    }

    // A reaped shell can still have live descendants. Never evict a replacement
    // service with the same name or discard a group that still needs cleanup.
    pub fn forget_exited_group(pgid: libc::pid_t) {
        let mut st = state().lock().unwrap();
        if !alive(pgid) {
            st.lingering.remove(&pgid);
            st.services.retain(|_, service| service.pgid != pgid);
        }
    }

    pub(super) struct ServiceReservation(String);
    impl Drop for ServiceReservation {
        fn drop(&mut self) {
            state().lock().unwrap().starting_services.remove(&self.0);
        }
    }

    pub(super) fn reserve_service(name: &str) -> Result<ServiceReservation, String> {
        let mut st = state().lock().unwrap();
        if st
            .services
            .get(name)
            .is_some_and(|service| alive(service.pgid))
            || !st.starting_services.insert(name.to_owned())
        {
            return Err(format!("Background service '{name}' already exists"));
        }
        st.services.remove(name);
        Ok(ServiceReservation(name.to_owned()))
    }

    pub fn register_service(name: &str, pgid: libc::pid_t, command: &str) {
        let mut st = state().lock().unwrap();
        if let Some(old) = st.services.remove(name)
            && alive(old.pgid)
            && old.pgid != pgid
        {
            // A replacement can arrive during startup cancellation. Share
            // its escalation owner just as shutdown does.
            let mut pending = Vec::new();
            if st
                .running
                .values()
                .find(|run| run.pgid == old.pgid)
                .is_none_or(|run| run.begin_cancel(false, &mut pending))
            {
                cancel_groups(&[old.pgid], Duration::from_millis(500), pending);
            }
        }
        st.services.insert(
            name.to_string(),
            ServiceInfo {
                name: name.to_string(),
                pgid,
                command: command.to_string(),
            },
        );
    }

    /// Forgets a service only when the recorded process group is still the one being removed.
    pub fn unregister_service(name: &str, pgid: libc::pid_t) {
        let mut st = state().lock().unwrap();
        if st.services.get(name).is_some_and(|s| s.pgid == pgid) {
            st.services.remove(name);
        }
    }

    /// Whether the service group still has a live process (the shell may exit while `cmd &` survives).
    pub fn pgid_alive(pgid: libc::pid_t) -> bool {
        alive(pgid)
    }

    /// Test-only view of the map, including entries whose process already exited.
    #[cfg(test)]
    pub fn service_count_including_dead() -> usize {
        state().lock().unwrap().services.len()
    }

    pub fn list_services() -> Vec<ServiceInfo> {
        let mut st = state().lock().unwrap();
        st.services.retain(|_, s| alive(s.pgid));
        let mut list: Vec<ServiceInfo> = st.services.values().cloned().collect();
        list.sort_by(|a, b| a.name.cmp(&b.name));
        list
    }

    /// Ends the command started by request `key`. Returns whether such a command was running.
    pub fn cancel(key: &str, grace: Duration) -> bool {
        let mut pending = Vec::new();
        let pgid = {
            let st = state().lock().unwrap();
            match st.running.get(key) {
                Some(run) if run.begin_cancel(false, &mut pending) => run.pgid,
                Some(run) => return run.cancelled.load(Ordering::SeqCst),
                None => return false,
            }
        };
        cancel_groups(&[pgid], grace, pending);
        true
    }

    // A sweep owns the groups it removes from the registry until its last signal.
    // Track that lifetime independently of launch admission and the registry mutex.
    static SWEEPS: std::sync::RwLock<()> = std::sync::RwLock::new(());

    /// Ends background processes that finished commands left running. Returns how many groups were ended.
    pub fn end_lingering(grace: Duration) -> usize {
        let _sweep = SWEEPS.read().unwrap();
        if *CLOSED.read().unwrap() {
            return 0;
        }
        let pgids: Vec<libc::pid_t> = {
            let mut st = state().lock().unwrap();
            st.lingering.retain(|&p| alive(p));
            st.lingering.drain().collect()
        };
        end_groups(&pgids, grace);
        pgids.len()
    }

    // Concurrent launches can share admission. Terminal shutdown waits for
    // each admitted spawn to register its group before taking the snapshot.
    // Never hold admission during the command lifetime or grace period.
    static CLOSED: std::sync::RwLock<bool> = std::sync::RwLock::new(false);

    pub(super) struct Admission<'a> {
        _guard: std::sync::RwLockReadGuard<'static, bool>,
        key: Option<&'a str>,
    }

    impl Drop for Admission<'_> {
        fn drop(&mut self) {
            if let Some(key) = self.key {
                state().lock().unwrap().launching.remove(key);
            }
        }
    }

    pub(super) fn admit_launch(key: Option<&str>) -> Result<Admission<'_>, String> {
        let guard = CLOSED.read().unwrap();
        if *guard {
            return Err("Cannot launch command: worker is shutting down".to_owned());
        }
        // Reserve before spawning. Registration takes over exclusion on
        // success, and dropping the guard releases failed launches too.
        if let Some(key) = key {
            let mut st = state().lock().unwrap();
            if st.running.contains_key(key) || !st.launching.insert(key.to_owned()) {
                return Err("Command request ID already active".to_owned());
            }
        }
        Ok(Admission { _guard: guard, key })
    }

    pub fn shutdown(grace: Duration) -> usize {
        // EOF and multiple termination signals can race. Only the first
        // caller sweeps, and the others must wait before process::exit.
        static DRAINED: OnceLock<usize> = OnceLock::new();
        *DRAINED.get_or_init(|| {
            *CLOSED.write().unwrap() = true;
            let ended = end_all(grace);
            // Signal the other groups first. Sweeps admitted before closure may
            // still be escalating groups absent from the shutdown snapshot.
            drop(SWEEPS.write().unwrap());
            ended
        })
    }

    /// Ends every running command, lingering background group, and registered service (engine shutdown).
    pub fn end_all(grace: Duration) -> usize {
        let mut settling = Vec::new();
        let mut pending = Vec::new();
        let pgids: Vec<libc::pid_t> = {
            let mut st = state().lock().unwrap();
            let mut all: Vec<libc::pid_t> = st
                .running
                .values()
                .filter(|run| {
                    if run.begin_cancel(true, &mut pending) {
                        return true;
                    }
                    settling.push((run.pgid, run.foreground.clone()));
                    false
                })
                .map(|run| run.pgid)
                .collect();
            all.extend(st.lingering.drain());
            for svc in st.services.drain().map(|(_, s)| s.pgid) {
                if !all.contains(&svc) && !settling.iter().any(|(pgid, _)| *pgid == svc) {
                    all.push(svc);
                }
            }
            // Drop numeric PGIDs that are unoccupied at this snapshot. If an ID has already been
            // reused, the probe sees the unrelated group as alive; reuse can also happen between
            // this check and the later killpg call. Numeric PGIDs do not preserve identity.
            all.retain(|&p| alive(p));
            all
        };
        cancel_groups(&pgids, grace, pending);
        // RPC shutdown exits the whole process immediately on return. Let an
        // existing timeout or cancel finish escalation without a second TERM.
        // Never wait under the registry lock or delay signalling other groups.
        for (_, foreground) in settling {
            foreground.wait_for_cleanup();
        }
        pgids.len()
    }
}

#[cfg(unix)]
#[allow(unused_imports)]
pub use registry::{
    ServiceInfo, cancel as cancel_command, end_lingering as end_background_commands, list_services,
    pgid_alive, register_service, shutdown as end_all_commands, unregister_service,
};

#[cfg(not(unix))]
#[allow(unused_imports)]
pub use registry_stub::{
    ServiceInfo, list_services, pgid_alive, register_service, unregister_service,
};

#[cfg(not(unix))]
mod registry_stub {
    use serde::{Deserialize, Serialize};

    #[derive(Clone, Debug, Serialize, Deserialize)]
    pub struct ServiceInfo {
        pub name: String,
        pub pgid: u32,
        pub command: String,
    }

    pub fn list_services() -> Vec<ServiceInfo> {
        Vec::new()
    }

    pub fn register_service(_name: &str, _pgid: u32, _command: &str) {}

    pub fn unregister_service(_name: &str, _pgid: u32) {}

    pub fn pgid_alive(_pgid: u32) -> bool {
        false
    }
}

fn tokenize_and_split_subcommands(cmd: &str) -> Vec<Vec<String>> {
    let tokens = match shell_words::split(cmd) {
        Ok(toks) => toks,
        Err(_) => cmd.split_whitespace().map(|s| s.to_string()).collect(),
    };

    let mut subcommands = Vec::new();
    let mut current = Vec::new();

    for token in tokens {
        if token == ";" || token == "&&" || token == "||" || token == "|" || token == "&" {
            if !current.is_empty() {
                subcommands.push(std::mem::take(&mut current));
            }
        } else if token.contains(';') || token.contains('&') || token.contains('|') {
            let mut buf = String::new();
            for ch in token.chars() {
                if ch == ';' || ch == '&' || ch == '|' {
                    if !buf.is_empty() {
                        current.push(std::mem::take(&mut buf));
                    }
                    if !current.is_empty() {
                        subcommands.push(std::mem::take(&mut current));
                    }
                } else {
                    buf.push(ch);
                }
            }
            if !buf.is_empty() {
                current.push(buf);
            }
        } else {
            current.push(token);
        }
    }
    if !current.is_empty() {
        subcommands.push(current);
    }
    subcommands
}

pub fn is_dangerous_command(cmd: &str) -> Option<&'static str> {
    let normalized = cmd.trim();

    // Fork bombs
    if normalized.contains(":(){ :|:& };:")
        || normalized.contains(":(){:|:&};:")
        || (normalized.contains(":(){") && normalized.contains(":|:"))
    {
        return Some("Fork bomb denial-of-service");
    }

    // Raw disk device redirection
    if normalized.contains("> /dev/sd")
        || normalized.contains(">/dev/sd")
        || normalized.contains("> /dev/nvme")
        || normalized.contains(">/dev/nvme")
        || normalized.contains("> /dev/vd")
        || normalized.contains(">/dev/vd")
    {
        return Some("Raw disk device redirection");
    }

    let subcommands = tokenize_and_split_subcommands(cmd);
    for sub in &subcommands {
        if sub.is_empty() {
            continue;
        }

        let mut idx = 0;
        while idx < sub.len() {
            let word = sub[idx].as_str();
            if word == "sudo" || word == "doas" || word == "nohup" {
                idx += 1;
                while idx < sub.len() && sub[idx].starts_with('-') {
                    if (sub[idx] == "-u" || sub[idx] == "-g") && idx + 1 < sub.len() {
                        idx += 2;
                    } else {
                        idx += 1;
                    }
                }
            } else if word == "env" {
                idx += 1;
                while idx < sub.len() && (sub[idx].starts_with('-') || sub[idx].contains('=')) {
                    idx += 1;
                }
            } else {
                break;
            }
        }
        if idx >= sub.len() {
            continue;
        }

        let exe_full = &sub[idx];
        let exe = exe_full.rsplit('/').next().unwrap_or(exe_full.as_str());
        let args = &sub[idx + 1..];

        // System shutdown or reboot commands
        if exe == "shutdown" || exe == "reboot" || exe == "poweroff" || exe == "halt" {
            return Some("System shutdown or reboot command");
        }
        if exe == "init" && args.iter().any(|a| a == "0" || a == "6") {
            return Some("System shutdown or reboot command (init 0/6)");
        }

        // Filesystem destruction command (mkfs)
        if exe == "mkfs" || exe.starts_with("mkfs.") {
            return Some("Filesystem destruction command (mkfs)");
        }

        // Raw disk block overwrite (dd of=/dev/...)
        if exe == "dd" {
            let has_dangerous_of = args.iter().any(|a| {
                if let Some(target) = a.strip_prefix("of=") {
                    let t = target.trim_matches('"').trim_matches('\'');
                    t.starts_with("/dev/sd")
                        || t.starts_with("/dev/nvme")
                        || t.starts_with("/dev/vd")
                        || (t.starts_with("/dev/")
                            && t != "/dev/null"
                            && t != "/dev/zero"
                            && t != "/dev/urandom"
                            && t != "/dev/random")
                } else {
                    false
                }
            });
            if has_dangerous_of {
                return Some("Raw disk block overwrite (dd of=/dev/...)");
            }
        }

        // Destructive root permissions or ownership
        if exe == "chmod" || exe == "chown" {
            let is_recursive = args.iter().any(|a| {
                if a.starts_with('-') && !a.starts_with("--") {
                    a.contains('R') || a.contains('r')
                } else {
                    a == "--recursive"
                }
            });
            if is_recursive {
                let targets_root = args.iter().any(|a| a == "/" || a == "/*");
                if targets_root {
                    if exe == "chmod" {
                        if args.iter().any(|a| a == "777" || a == "0777") {
                            return Some("Recursive root permission alteration");
                        }
                    } else {
                        return Some("Recursive root permission alteration");
                    }
                }
            }
        }

        // Destructive rm
        if exe_full == "rm" {
            let has_rf = args.iter().any(|a| a == "-rf" || a == "-fr");
            let has_dash_dash = args.iter().any(|a| a == "--");
            if has_rf && !has_dash_dash {
                for a in args {
                    if a.starts_with('-') {
                        continue;
                    }
                    let t = a.trim();
                    if t == "/"
                        || t == "/*"
                        || t == "."
                        || t == ".."
                        || t == "~"
                        || t.eq_ignore_ascii_case("$home")
                        || t.eq_ignore_ascii_case("${home}")
                    {
                        return Some(
                            "Destructive recursive deletion of root, home, or current directory (rm -rf)",
                        );
                    }
                }
            }
        }

        // Shell wrapper inspection: bash -c "..."
        if (exe == "bash" || exe == "sh" || exe == "zsh") && args.len() >= 2 {
            for (i, a) in args.iter().enumerate() {
                if a == "-c"
                    && i + 1 < args.len()
                    && let Some(r) = is_dangerous_command(&args[i + 1])
                {
                    return Some(r);
                }
            }
        }
    }

    None
}

/// Track every RPC command for shutdown, including requests without a
/// cancellable client ID. The one-shot CLI also calls this entry point but
/// does not perform an RPC shutdown sweep.
pub fn run_command_tracked(
    args: RunCommandArgs,
    base_dir: &Path,
    key: Option<&str>,
) -> Result<RunCommandResult, String> {
    #[cfg(unix)]
    if key.is_none() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        // main serializes client IDs (including cancellation targets) as
        // JSON. No serialized value starts with @, even a string ID.
        let private = format!("@anonymous:{}", NEXT.fetch_add(1, Ordering::Relaxed));
        return run_command_inner(args, base_dir, Some(&private));
    }
    run_command_inner(args, base_dir, key)
}

#[cfg(test)]
pub fn run_command(args: RunCommandArgs, base_dir: &Path) -> Result<RunCommandResult, String> {
    run_command_inner(args, base_dir, None)
}

fn run_command_inner(
    args: RunCommandArgs,
    base_dir: &Path,
    key: Option<&str>,
) -> Result<RunCommandResult, String> {
    run_with_startup_wait(args, base_dir, key, wait_for_background_exit)
}

fn run_with_startup_wait(
    mut args: RunCommandArgs,
    base_dir: &Path,
    key: Option<&str>,
    wait: impl FnOnce(&mut std::process::Child, Duration) -> std::io::Result<()>,
) -> Result<RunCommandResult, String> {
    if args.background {
        if args.pty {
            return Err("Background commands cannot use PTY".into());
        }
        if args
            .service_name
            .as_deref()
            .is_none_or(|name| name.trim().is_empty())
        {
            return Err("Background commands require a nonblank service_name".into());
        }
        args.service_name = args
            .service_name
            .as_deref()
            .map(|name| name.trim().to_owned());
        #[cfg(not(unix))]
        return Err("Background services are unsupported on this platform".into());
    }
    if let Some(reason) = is_dangerous_command(&args.command) {
        return Err(format!(
            "Destructive-command tripwire: Command blocked by safety guard ({reason}): '{}'",
            args.command
        ));
    }

    let base_canon = base_dir
        .canonicalize()
        .map_err(|e| format!("Invalid workspace directory: {e}"))?;

    let working_dir = match args.cwd {
        Some(ref d) => {
            let p = Path::new(d);
            let target_path = if p.is_absolute() {
                p.to_path_buf()
            } else {
                base_dir.join(p)
            };
            if !target_path.exists() {
                return Err(format!(
                    "Working directory does not exist: {}",
                    target_path.display()
                ));
            }
            let canon = target_path
                .canonicalize()
                .map_err(|e| format!("Invalid cwd: {e}"))?;
            if !canon.starts_with(&base_canon) {
                return Err(format!(
                    "Security Violation: cwd escapes workspace jail: {d}"
                ));
            }
            canon
        }
        None => base_canon.clone(),
    };

    let shell_name = if args.shell.trim().is_empty() {
        default_shell()
    } else {
        args.shell.trim().to_string()
    };

    if args.pty {
        return run_command_pty(
            &args.command,
            &working_dir,
            args.timeout_secs,
            &shell_name,
            args.argv.as_deref(),
            key,
        );
    }

    let (effective_timeout, clamp_notice) = tool_timeout(args.timeout_secs);
    let start = Instant::now();

    // Cross-platform process execution: direct argv if provided, else via shell (REQ-SEC-108)
    let mut cmd = if let Some(ref argv) = args.argv {
        if let Some((exe, rest)) = argv.split_first() {
            let mut c = Command::new(exe);
            c.args(rest);
            c
        } else {
            let mut c = Command::new(&shell_name);
            #[cfg(windows)]
            if shell_name.contains("powershell") {
                c.args(["-NoProfile", "-Command", &args.command]);
            } else {
                c.args(["/C", &args.command]);
            }
            #[cfg(not(windows))]
            c.args(["-c", &args.command]);
            c
        }
    } else {
        let mut c = Command::new(&shell_name);
        #[cfg(windows)]
        if shell_name.contains("powershell") {
            c.args(["-NoProfile", "-Command", &args.command]);
        } else {
            c.args(["/C", &args.command]);
        }
        #[cfg(not(windows))]
        c.args(["-c", &args.command]);
        c
    };

    for name in credential_env_to_remove() {
        cmd.env_remove(name);
    }
    cmd.current_dir(&working_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // Own process group, so a timeout can end the shell AND everything it started. Killing only the shell leaves
    // descendants alive holding the output pipes (the call then blocks until they exit, and they outlive it).
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);

    #[cfg(unix)]
    let admission = registry::admit_launch(key)?;
    #[cfg(unix)]
    let service_reservation = if args.background {
        Some(registry::reserve_service(
            args.service_name.as_deref().unwrap().trim(),
        )?)
    } else {
        None
    };
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to execute '{}' via {shell_name}: {e}", args.command))?;

    let stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;

    // Readers append to shared buffers, so output already read is kept even if a pipe stays open past the drain.
    let reader = |pipe: Box<dyn std::io::Read + Send>| {
        let mut buffer = BoundedCapture::new();
        buffer.digest = (args.capture_streams && !args.background).then(PipeDigest::default);
        let collected = std::sync::Arc::new(std::sync::Mutex::new(buffer));
        let sink = std::sync::Arc::clone(&collected);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = done_tx.send(read_pipe(pipe, &sink));
        });
        (collected, done_rx)
    };
    let (stdout_buf, stdout_done) = reader(Box::new(stdout));
    let (stderr_buf, stderr_done) = reader(Box::new(stderr));

    #[cfg(unix)]
    let pgid = child.id() as libc::pid_t;

    #[cfg(unix)]
    if args.background
        && let Some(ref sname) = args.service_name
    {
        registry::register_service(sname.trim(), pgid, &args.command);
    }
    #[cfg(unix)]
    drop(service_reservation);

    let foreground = std::sync::Arc::new(Foreground::default());
    #[cfg(unix)]
    let cancelled = key.map(|k| registry::start(k, pgid, foreground.clone()));

    #[cfg(unix)]
    drop(admission);

    if args.background {
        let startup = wait(&mut child, Duration::from_millis(150));

        #[cfg(unix)]
        let startup = match key {
            Some(k) => registry::finish_startup(k, &mut child, startup),
            None => finish_untracked_startup(&mut child, startup),
        };
        #[cfg(unix)]
        let was_cancelled =
            cancelled.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::SeqCst));
        #[cfg(not(unix))]
        let startup = finish_untracked_startup(&mut child, startup);
        #[cfg(not(unix))]
        let was_cancelled = false;
        let early_exit = startup.map_err(|e| {
            #[cfg(unix)]
            registry::forget_exited_group(pgid);
            format!("Error checking background process: {e}")
        })?;

        if let Some(status) = early_exit {
            let _ = stdout_done.recv_timeout(Duration::from_millis(100));
            let _ = stderr_done.recv_timeout(Duration::from_millis(100));
            let mut out = stdout_buf.lock().unwrap().render();
            let err = stderr_buf.lock().unwrap().render();
            if let Some(ref notice) = clamp_notice {
                out = format!("{notice}{out}");
            }
            let code = status.code().filter(|_| !was_cancelled);
            // The group was registered before the startup grace to cover shutdown during startup.
            // The shell can exit while `cmd &` keeps the group alive: keep that registration. If
            // the numeric PGID is unoccupied now, unregister it. If reuse happened before this
            // check, an unrelated group can appear alive; reuse after this check is also possible.
            // The numeric liveness check cannot verify that this is the original service group.
            #[cfg(unix)]
            if let Some(ref sname) = args.service_name {
                if was_cancelled {
                    registry::forget_exited_group(pgid);
                    out = format!("Background service '{sname}' cancelled during startup\n{out}");
                } else if registry::pgid_alive(pgid) {
                    out = format!("Background service '{sname}' started (pgid {pgid})\n{out}");
                } else {
                    registry::unregister_service(sname, pgid);
                    out = format!(
                        "Background service '{sname}' exited during startup (pgid {pgid})\n{out}"
                    );
                }
            }
            return Ok(RunCommandResult {
                signal: None,
                streams: None,
                command: args.command,
                shell: shell_name,
                exit_code: code,
                stdout: out,
                stderr: err,
                duration_ms: start.elapsed().as_millis(),
                timed_out: false,
                cancelled: was_cancelled,
            });
        }

        // Non-Unix platforms have a process ID but no Unix process group.
        #[cfg(not(unix))]
        let pid = child.id();
        // Dropping Child does not reap it. Wait independently of the pipe
        // readers because a service can close its streams long before it exits.
        std::thread::spawn(move || {
            let _ = child.wait();
            #[cfg(unix)]
            registry::forget_exited_group(pgid);
        });
        let sname = args.service_name.as_deref().unwrap_or("unnamed");
        let mut out = if was_cancelled {
            format!("Background service '{sname}' cancelled during startup\n")
        } else {
            #[cfg(unix)]
            {
                format!("Background service '{sname}' started (pgid {pgid})\n")
            }
            #[cfg(not(unix))]
            {
                format!("Background service '{sname}' started (pid {pid})\n")
            }
        };
        if let Some(ref notice) = clamp_notice {
            out = format!("{notice}{out}");
        }
        return Ok(RunCommandResult {
            signal: None,
            streams: None,
            command: args.command,
            shell: shell_name,
            exit_code: (!was_cancelled).then_some(0),
            stdout: out,
            stderr: String::new(),
            duration_ms: start.elapsed().as_millis(),
            timed_out: false,
            cancelled: was_cancelled,
        });
    }

    let timeout = Duration::from_secs(effective_timeout);
    let poll_interval = Duration::from_millis(50);
    let timed_out = loop {
        match foreground.poll(start, timeout, true, || pipe_exit(&mut child)) {
            Ok(CommandPoll::Exited(())) => break false,
            Ok(CommandPoll::Running) => std::thread::sleep(poll_interval),
            Ok(CommandPoll::Expired) => {
                terminate_process_tree(&mut child);
                #[cfg(unix)]
                foreground.complete(registry::ForegroundState::Finished);
                break true;
            }
            #[cfg(unix)]
            Ok(CommandPoll::Cancelled) => break false,
            Err(e) => {
                #[cfg(unix)]
                if let Some(k) = key {
                    registry::finish(k);
                }
                return Err(format!("Error waiting for process: {e}"));
            }
        }
    };

    // How long to wait for the pipes to close after the shell ended. A process the command left running in the
    // background (`server &`) can hold them open: what was read so far is returned and that process is left alone.
    let drain = if timed_out {
        Duration::from_millis(100)
    } else {
        Duration::from_millis(500)
    };
    let drain_deadline = Instant::now() + drain;
    let out_end = drain_end(stdout_done, drain_deadline);
    let err_end = drain_end(stderr_done, drain_deadline);
    let (mut stdout_text, stderr_text, streams) = if args.capture_streams {
        let (out, stdout) = stdout_buf.lock().unwrap().finish(out_end)?;
        let (err, stderr) = stderr_buf.lock().unwrap().finish(err_end)?;
        (
            out,
            err,
            Some(CommandStreams {
                stdout,
                stderr,
                clamp_notice: clamp_notice.clone(),
            }),
        )
    } else {
        (
            stdout_buf.lock().unwrap().render(),
            stderr_buf.lock().unwrap().render(),
            None,
        )
    };
    if let (None, Some(notice)) = (&streams, &clamp_notice) {
        stdout_text = format!("{notice}{stdout_text}");
    }
    let duration_ms = start.elapsed().as_millis();

    let exit_status = if timed_out {
        #[cfg(unix)]
        if let Some(k) = key {
            registry::finish(k);
        }
        None
    } else {
        #[cfg(unix)]
        let status = match key {
            Some(k) => registry::reap_drained(k, &mut child, &foreground),
            None => child.wait(),
        };
        #[cfg(not(unix))]
        let status = child.wait();
        Some(status.map_err(|e| format!("Error reaping command: {e}"))?)
    };
    #[cfg(unix)]
    let was_cancelled =
        cancelled.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::SeqCst));
    #[cfg(not(unix))]
    let was_cancelled = false;

    #[cfg(unix)]
    let signal = streams.as_ref().and_then(|_| {
        use std::os::unix::process::ExitStatusExt;
        exit_status.as_ref().and_then(ExitStatusExt::signal)
    });
    #[cfg(not(unix))]
    let signal = None;

    Ok(RunCommandResult {
        signal,
        streams,
        command: args.command,
        shell: shell_name,
        exit_code: exit_status.and_then(|s| s.code()),
        stdout: stdout_text,
        stderr: stderr_text,
        duration_ms,
        timed_out,
        cancelled: was_cancelled,
    })
}

// Observe exit without releasing a Unix group leader while its pipes
// drain. On other platforms Child::wait returns the cached status.
fn pipe_exit(child: &mut std::process::Child) -> std::io::Result<Option<()>> {
    #[cfg(unix)]
    {
        // SAFETY: the worker owns this child. As in the TUI sidecar, a
        // zeroed siginfo lets us distinguish no event from SIGCHLD.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::waitid(
                libc::P_PID,
                child.id(),
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if rc < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                return Ok(None);
            }
            return Err(error);
        }
        Ok((info.si_signo == libc::SIGCHLD).then_some(()))
    }
    #[cfg(not(unix))]
    child.try_wait().map(|status| status.map(drop))
}

fn wait_for_background_exit(
    child: &mut std::process::Child,
    startup_grace: Duration,
) -> std::io::Result<()> {
    let poll_step = Duration::from_millis(20);
    let start_wait = Instant::now();
    while start_wait.elapsed() < startup_grace {
        if pipe_exit(child)?.is_some() {
            break;
        }
        std::thread::sleep(poll_step);
    }
    // The final poll runs under the registry lock for tracked commands.
    Ok(())
}

fn finish_untracked_startup(
    child: &mut std::process::Child,
    observed: std::io::Result<()>,
) -> std::io::Result<Option<std::process::ExitStatus>> {
    observed
        .and_then(|()| child.try_wait())
        .inspect_err(|_| terminate_process_tree(child))
}

/// Called with an unreaped group leader. As in the TUI sidecar, keep the leader
/// waitable until the last group signal. Reaping it early can release the PGID
/// for reuse and cuts short the grace period of descendants still cleaning up.
/// A numeric PGID cannot establish identity after a group becomes empty. A
/// reused ID can refer to an unrelated group. Keep the unreaped leader here
/// until both signals are sent. Descendants that leave the group escape cleanup.
fn terminate_process_tree(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        let pgid = child.id() as libc::pid_t;
        unsafe { libc::killpg(pgid, libc::SIGTERM) };
        std::thread::sleep(Duration::from_millis(500));
        unsafe { libc::killpg(pgid, libc::SIGKILL) };
    }
    #[cfg(not(unix))]
    {
        let _ = child.kill();
    }
    let _ = child.wait();
}

/**
 * Execute command inside a Pseudo-Terminal (PTY) master/slave pair (Candidate #03)
 */
pub fn run_command_pty(
    command_str: &str,
    working_dir: &Path,
    timeout_secs: u64,
    shell_name: &str,
    argv: Option<&[String]>,
    key: Option<&str>,
) -> Result<RunCommandResult, String> {
    use portable_pty::{CommandBuilder, PtySize, native_pty_system};
    let start = Instant::now();

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Failed to allocate PTY: {e}"))?;

    let mut cmd = if let Some(argv) = argv {
        if let Some((exe, rest)) = argv.split_first() {
            let mut c = CommandBuilder::new(exe);
            c.args(rest);
            c
        } else {
            let mut c = CommandBuilder::new(shell_name);
            #[cfg(windows)]
            if shell_name.contains("powershell") {
                c.args(["-NoProfile", "-Command", command_str]);
            } else {
                c.args(["/C", command_str]);
            }
            #[cfg(not(windows))]
            c.args(["-c", command_str]);
            c
        }
    } else {
        let mut c = CommandBuilder::new(shell_name);
        #[cfg(windows)]
        if shell_name.contains("powershell") {
            c.args(["-NoProfile", "-Command", command_str]);
        } else {
            c.args(["/C", command_str]);
        }
        #[cfg(not(windows))]
        c.args(["-c", command_str]);
        c
    };

    for name in credential_env_to_remove() {
        cmd.env_remove(name);
    }
    cmd.cwd(working_dir);

    // On Unix the reader is a dup of the master. Make only that open
    // file description nonblocking before launch, so cleanup can stop a
    // read even if a process outside the group inherited the slave.
    #[cfg(unix)]
    let stop_reader = {
        let fd = pair
            .master
            .as_raw_fd()
            .ok_or("Missing PTY master descriptor")?;
        // SAFETY: pair.master owns fd throughout both fcntl calls. The
        // slave is a separate open file description and stays blocking.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err(format!(
                "Failed to configure PTY master: {}",
                std::io::Error::last_os_error()
            ));
        }
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false))
    };
    #[cfg(unix)]
    let stopped = stop_reader.clone();
    #[cfg(unix)]
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Failed to clone PTY master reader: {e}"))?;

    #[cfg(unix)]
    let admission = registry::admit_launch(key)?;
    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Failed to spawn PTY child: {e}"))?;
    drop(pair.slave); // Required to ensure EOF when command terminates

    #[cfg(not(unix))]
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Failed to clone PTY master reader: {e}"))?;

    let output_handle = std::thread::spawn(move || {
        let mut capture = BoundedCapture::new();
        let mut chunk = [0u8; 8192];
        loop {
            #[cfg(unix)]
            if stopped.load(std::sync::atomic::Ordering::Relaxed) {
                break;
            }
            match std::io::Read::read(&mut reader, &mut chunk) {
                #[cfg(unix)]
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Ok(0) | Err(_) => break,
                Ok(n) => capture.push(&chunk[..n]),
            }
        }
        capture
    });

    // The PTY child leads its own session, so its pid is its process group: a timeout or cancel ends the group.
    #[cfg(unix)]
    let pty_pgid = child.process_id().map(|p| p as libc::pid_t);
    let foreground = std::sync::Arc::new(Foreground::default());
    #[cfg(unix)]
    let cancelled = match (key, pty_pgid) {
        (Some(k), Some(pgid)) => Some(registry::start(k, pgid, foreground.clone())),
        _ => None,
    };
    #[cfg(unix)]
    drop(admission);

    let (effective_timeout, clamp_notice) = tool_timeout(timeout_secs);
    let timeout = Duration::from_secs(effective_timeout);
    let poll_interval = Duration::from_millis(50);
    let mut timed_out = false;

    let exit_status = loop {
        // try_wait reaps the leader. Keep its PID reserved until the
        // terminal drains, so an expired deadline still targets our group.
        match foreground.poll(start, timeout, false, || {
            if cfg!(unix) && !output_handle.is_finished() {
                Ok(None)
            } else {
                child.try_wait()
            }
        }) {
            Ok(CommandPoll::Exited(status)) => break Some(status),
            Ok(CommandPoll::Running) => std::thread::sleep(poll_interval),
            #[cfg(unix)]
            Ok(CommandPoll::Cancelled) => {
                stop_reader.store(true, std::sync::atomic::Ordering::Relaxed);
                break child.wait().ok();
            }
            Ok(CommandPoll::Expired) => {
                #[cfg(unix)]
                if let Some(pgid) = pty_pgid {
                    registry::end_groups(&[pgid], Duration::from_millis(500));
                }
                #[cfg(unix)]
                stop_reader.store(true, std::sync::atomic::Ordering::Relaxed);
                let _ = child.kill();
                #[cfg(unix)]
                foreground.complete(registry::ForegroundState::Finished);
                timed_out = true;
                let _ = child.wait();
                break None;
            }
            Err(_) => break None,
        }
    };

    drop(pair.master);
    let mut text = output_handle.join().map(|c| c.render()).unwrap_or_default();
    if let Some(notice) = clamp_notice {
        text.insert_str(0, &notice);
    }

    #[cfg(unix)]
    let was_cancelled = match (key, cancelled) {
        (Some(k), Some(flag)) => {
            registry::finish(k);
            flag.load(std::sync::atomic::Ordering::SeqCst)
        }
        _ => false,
    };
    #[cfg(not(unix))]
    let was_cancelled = false;

    Ok(RunCommandResult {
        signal: None,
        streams: None,
        command: command_str.to_string(),
        shell: shell_name.to_string(),
        exit_code: exit_status
            .filter(|s| s.signal().is_none())
            .map(|s| s.exit_code() as i32),
        stdout: text,
        stderr: String::new(),
        duration_ms: start.elapsed().as_millis(),
        timed_out,
        cancelled: was_cancelled,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    static TEST_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn foreground_capture() -> BoundedCapture {
        BoundedCapture {
            digest: Some(PipeDigest::default()),
            ..BoundedCapture::new()
        }
    }

    #[test]
    fn capture_boundaries_hash_the_original_bytes() {
        for len in [
            0,
            MAX_OUTPUT_CHARS - 1,
            MAX_OUTPUT_CHARS,
            MAX_OUTPUT_CHARS + 1,
        ] {
            let data = vec![b'x'; len];
            let mut cap = foreground_capture();
            for chunk in data.chunks(113) {
                cap.push(chunk);
            }
            let (text, meta) = cap.finish(StreamEnd::Eof).unwrap();
            assert_eq!(meta.byte_count, len as u64);
            assert_eq!(meta.sha256, crate::file_ops::sha256_hex(&data));
            assert!(!meta.capture_truncated);
            assert_eq!(
                meta.omitted_bytes,
                len.saturating_sub(MAX_OUTPUT_CHARS) as u64
            );
            assert_eq!(text.contains("TRUNCATED"), meta.marker_offset.is_some());
            assert!(!meta.decode_error);
        }
    }

    #[test]
    fn display_cuts_omit_whole_utf8_scalars_and_count_their_bytes() {
        for scalar in ["é", "雪", "🦀"] {
            for split in 1..scalar.len() {
                let left = "x".repeat(BoundedCapture::HALF - split);
                let right = "y".repeat(BoundedCapture::HALF - (scalar.len() - split));
                for gap in ["-", "a much longer discarded middle"] {
                    let data = format!("{left}{scalar}{gap}{scalar}{right}");
                    let mut cap = foreground_capture();
                    for chunk in data.as_bytes().chunks(113) {
                        cap.push(chunk);
                    }
                    let (text, meta) = cap.finish(StreamEnd::Eof).unwrap();
                    let omitted = gap.len() + 2 * scalar.len();
                    assert_eq!(
                        text,
                        format!("{left}\n\n... [TRUNCATED {omitted} BYTES] ...\n\n{right}")
                    );
                    assert_eq!(meta.sha256, crate::file_ops::sha256_hex(data.as_bytes()));
                    assert!(!meta.decode_error);
                    assert!(!meta.capture_truncated);
                    assert_eq!(meta.omitted_bytes, omitted as u64);
                    assert_eq!(meta.marker_offset, Some(left.len()));
                }
            }
        }
        // Both cuts can land inside the same scalar when just one byte exceeds the cap.
        let mut cap = BoundedCapture::new();
        let left = "x".repeat(BoundedCapture::HALF - 1);
        let right = "y".repeat(BoundedCapture::HALF - 2);
        cap.push(format!("{left}🦀{right}").as_bytes());
        assert_eq!(
            cap.render(),
            format!("{left}\n\n... [TRUNCATED 4 BYTES] ...\n\n{right}")
        );
    }

    #[test]
    fn malformed_boundary_bytes_are_not_silently_discarded() {
        let mut cap = foreground_capture();
        cap.push(&[b'x'; BoundedCapture::HALF - 1]);
        cap.push(&[0xf0, b'-', 0x80]);
        cap.push(&[b'y'; BoundedCapture::HALF - 1]);
        let (text, meta) = cap.finish(StreamEnd::Eof).unwrap();
        assert!(meta.decode_error);
        assert!(text.contains("�\n\n... [TRUNCATED 1 BYTES] ...\n\n�"));
    }

    #[test]
    fn interrupted_scalars_and_literal_markers_are_not_synthetic_errors() {
        for end in [StreamEnd::DrainTimeout, StreamEnd::ReadError] {
            let mut cap = foreground_capture();
            cap.push(b"[TRUNCATED 1 BYTES]\xf0\x9f");
            let (_, meta) = cap.finish(end).unwrap();
            assert!(meta.capture_truncated);
            assert!(!meta.decode_error);
            assert_eq!(meta.omitted_bytes, 0);
            assert_eq!(meta.marker_offset, None);
            assert!(cap.finish(StreamEnd::Eof).is_err());
        }
        assert!(BoundedCapture::new().finish(StreamEnd::Eof).is_err());
    }

    #[test]
    fn validate_utf8_across_reads_and_inside_discarded_output() {
        let mut cap = foreground_capture();
        let prefix = "x".repeat(BoundedCapture::HALF - 1);
        cap.push(prefix.as_bytes());
        for byte in "🦀".bytes() {
            cap.push(&[byte]);
        }
        let (text, meta) = cap.finish(StreamEnd::Eof).unwrap();
        assert_eq!(text, format!("{prefix}🦀"));
        assert!(!meta.decode_error);
        for suffix in [&[0xff][..], &[0xf0, 0x9f], &[0xc2, b'x']] {
            let mut cap = foreground_capture();
            cap.push(suffix);
            assert!(cap.finish(StreamEnd::Eof).unwrap().1.decode_error);
        }
        let mut cap = foreground_capture();
        cap.push(&[b'a'; MAX_OUTPUT_CHARS]);
        cap.push(&[0xff]);
        cap.push(&[b'b'; MAX_OUTPUT_CHARS]);
        let (text, meta) = cap.finish(StreamEnd::Eof).unwrap();
        assert!(meta.decode_error);
        assert!(!text.contains('�'));
    }

    #[test]
    fn interrupted_read_retries_but_permanent_error_preserves_only_partial_evidence() {
        struct Broken(u8);
        impl std::io::Read for Broken {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.0 += 1;
                match self.0 {
                    1 => Err(std::io::ErrorKind::Interrupted.into()),
                    2 => {
                        buf[0] = b'a';
                        Ok(1)
                    }
                    _ => Err(std::io::Error::other("broken")),
                }
            }
        }
        let sink = std::sync::Mutex::new(foreground_capture());
        let end = read_pipe(Broken(0), &sink);
        let (text, meta) = sink.into_inner().unwrap().finish(end).unwrap();
        assert_eq!(text, "a");
        assert_eq!(meta.sha256, crate::file_ops::sha256_hex(b"a"));
        assert_eq!(meta.end, StreamEnd::ReadError);
        assert!(meta.capture_truncated);
    }

    #[test]
    fn legacy_result_does_not_invent_streams() {
        let old = serde_json::json!({"command":"true","shell":"sh","exit_code":0,"stdout":"","stderr":"","duration_ms":1,"timed_out":false});
        let result: RunCommandResult = serde_json::from_value(old).unwrap();
        assert!(result.streams.is_none());
        assert!(result.signal.is_none());
        assert!(
            serde_json::to_value(result)
                .unwrap()
                .get("streams")
                .is_none()
        );
    }

    #[test]
    fn credential_names_match_the_typescript_rules() {
        for name in [
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "LOCAL_LLM_API_KEY",
            "NEXUS_GATEWAY_TOKEN",
            "NEXUS_GATEWAY_TOKEN_FILE",
            "GH_TOKEN",
            "GITHUB_TOKEN",
            "NPM_TOKEN",
            "CARGO_REGISTRY_TOKEN",
            "AWS_ACCESS_KEY_ID",
            "AWS_PROFILE",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "DB_PASSWORD",
            "client_secret",
            "SERVICE_TOKEN_FILE",
            "SSH_AUTH_SOCK",
        ] {
            assert!(
                is_credential_name(name),
                "{name} should be treated as a credential"
            );
        }
        for name in [
            "PATH",
            "HOME",
            "LANG",
            "LC_ALL",
            "TERM",
            "USER",
            "SHELL",
            "TMPDIR",
            "CARGO_HOME",
            "GOPATH",
            "NODE_OPTIONS",
            "NEXUS_MAX_TOOL_TIMEOUT_SECS",
            "MAX_TOKENS",
            "KEYBOARD",
            "COMMAND_ENV_ORDINARY",
        ] {
            assert!(!is_credential_name(name), "{name} should be kept");
        }
    }

    #[test]
    fn passthrough_matches_names_and_prefixes() {
        let optin = vec!["GH_TOKEN".to_string(), "MY_*".to_string()];
        assert!(command_env_allowed("GH_TOKEN", &optin));
        assert!(command_env_allowed("MY_API_KEY", &optin));
        assert!(!command_env_allowed("OPENAI_API_KEY", &optin));
    }

    #[cfg(unix)]
    #[test]
    fn credential_env_to_remove_includes_non_utf8_credential_names() {
        use std::os::unix::ffi::OsStringExt;
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        // A non-UTF-8 name must not panic (std::env::vars() panics on one) and must still be
        // classified as a credential and returned for removal as the real OsString.
        let non_utf8 = std::ffi::OsString::from_vec(b"NEXUS_GATEWAY_TOKEN\xff".to_vec());
        unsafe {
            std::env::set_var(&non_utf8, "sk-non-utf8");
        }
        let removed = credential_env_to_remove();
        unsafe {
            std::env::remove_var(&non_utf8);
        }
        assert!(
            removed.iter().any(|name| name == &non_utf8),
            "the non-UTF-8 credential name must be removed"
        );
    }

    #[cfg(unix)]
    #[test]
    fn run_command_does_not_inherit_credentials() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        unsafe {
            std::env::set_var("NEXUS_TEST_RUNNER_API_KEY", "sk-runner-sentinel");
            std::env::set_var("NEXUS_TEST_RUNNER_PLAIN", "plain-visible");
        }
        let cwd = std::env::current_dir().unwrap();
        let res = run_command(
            RunCommandArgs {
                command: "env".to_string(),
                ..Default::default()
            },
            &cwd,
        );
        unsafe {
            std::env::remove_var("NEXUS_TEST_RUNNER_API_KEY");
            std::env::remove_var("NEXUS_TEST_RUNNER_PLAIN");
        }
        let res = res.expect("env runs");
        assert!(
            !res.stdout.contains("sk-runner-sentinel"),
            "credential leaked: {}",
            res.stdout
        );
        assert!(res.stdout.contains("NEXUS_TEST_RUNNER_PLAIN=plain-visible"));
    }

    #[cfg(unix)]
    #[test]
    fn run_command_does_not_inherit_non_utf8_credentials() {
        use std::os::unix::ffi::OsStringExt;
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        // A credential-shaped name that is not valid UTF-8 must still be stripped from the
        // child environment, not just skipped when building the removal list.
        let name = std::ffi::OsString::from_vec(b"NEXUS_GATEWAY_TOKEN\xff".to_vec());
        unsafe {
            std::env::set_var(&name, "sk-non-utf8-sentinel");
        }
        let cwd = std::env::current_dir().unwrap();
        let res = run_command(
            RunCommandArgs {
                command: "env".to_string(),
                ..Default::default()
            },
            &cwd,
        );
        unsafe {
            std::env::remove_var(&name);
        }
        let res = res.expect("env runs");
        assert!(
            !res.stdout.contains("sk-non-utf8-sentinel"),
            "non-UTF-8 credential leaked: {}",
            res.stdout
        );
    }

    #[test]
    #[cfg(unix)]
    fn foreground_streams_are_independent_before_display_truncation() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let result = run_command(
            RunCommandArgs {
                capture_streams: true,
                command: r"head -c 100000 /dev/zero; printf abc >&2; exit 7".into(),
                ..Default::default()
            },
            &std::env::temp_dir(),
        )
        .unwrap();
        assert_eq!(result.exit_code, Some(7));
        let wire = serde_json::to_value(result).unwrap();
        let out = &wire["streams"]["stdout"];
        let err = &wire["streams"]["stderr"];
        assert_eq!(out["byte_count"], 100000);
        assert_eq!(out["sha256"], crate::file_ops::sha256_hex(&[0; 100000]));
        assert_eq!(out["end"], "eof");
        assert_eq!(out["capture_truncated"], false);
        assert_eq!(out["omitted_bytes"], 68000);
        assert_eq!(err["byte_count"], 3);
        assert_eq!(
            err["sha256"],
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(err["capture_truncated"], false);
    }

    #[test]
    #[cfg(unix)]
    fn output_is_kept_when_a_background_process_holds_the_pipe() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir();
        let started = Instant::now();
        let result = run_command(
            RunCommandArgs {
                capture_streams: true,
                command: "echo before; sleep 3 & echo after".into(),
                cwd: None,
                timeout_secs: 30,
                shell: default_shell(),
                pty: false,
                argv: None,
                ..Default::default()
            },
            &dir,
        )
        .unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "returned after the drain, not when the background job ended"
        );
        assert!(
            result.stdout.contains("before") && result.stdout.contains("after"),
            "{:?}",
            result.stdout
        );
        assert_eq!(result.exit_code, Some(0));
        let streams = result.streams.unwrap();
        assert_eq!(streams.stdout.end, StreamEnd::DrainTimeout);
        assert!(streams.stdout.capture_truncated);
        assert!(!result.timed_out);
    }

    #[test]
    fn test_dangerous_command_detection() {
        // Destructive commands that must trigger the tripwire
        assert!(is_dangerous_command("rm -rf /").is_some());
        assert!(is_dangerous_command("sudo rm -rf /*").is_some());
        assert!(is_dangerous_command("rm -rf ~").is_some());
        assert!(is_dangerous_command("rm -rf $HOME").is_some());
        assert!(is_dangerous_command("rm -rf .").is_some());
        assert!(is_dangerous_command("rm -rf ..").is_some());
        assert!(is_dangerous_command("mkfs.ext4 /dev/sda1").is_some());
        assert!(is_dangerous_command("dd if=/dev/zero of=/dev/sda bs=1M").is_some());
        assert!(is_dangerous_command(":(){ :|:& };:").is_some());
        assert!(is_dangerous_command("chmod -R 777 /").is_some());
        assert!(is_dangerous_command("shutdown -h now").is_some());
        assert!(is_dangerous_command("reboot").is_some());

        // Safe commands that must not be blocked
        assert!(is_dangerous_command("cargo test").is_none());
        assert!(is_dangerous_command("ls -la /").is_none());
        assert!(is_dangerous_command("git status").is_none());
        assert!(is_dangerous_command("cat /etc/hosts").is_none());
        assert!(is_dangerous_command("npm run build").is_none());

        // False positives that must pass (ACC-SAFE-07 / SEC-02)
        assert!(is_dangerous_command("rm -rf ./build").is_none());
        assert!(is_dangerous_command("rm -rf ./x").is_none());
        assert!(is_dangerous_command("rm -rf /tmp/x").is_none());
        assert!(is_dangerous_command("grep -rn reboot src").is_none());
        assert!(is_dangerous_command("grep reboot").is_none());
        assert!(is_dangerous_command("echo shutdown").is_none());
        assert!(is_dangerous_command("chown -R me /srv").is_none());

        // Documented non-goals (bypasses asserted as not blocked by design per SPEC-01 §5.5)
        assert!(is_dangerous_command("find / -delete").is_none());
        assert!(is_dangerous_command("/bin/rm -rf /").is_none());
        assert!(is_dangerous_command("python3 -c 'import shutil; shutil.rmtree(\"/\")'").is_none());
    }

    #[test]
    fn test_run_command_pty() {
        let cwd = std::env::current_dir().unwrap();
        let res = run_command(
            RunCommandArgs {
                capture_streams: true,
                command: "echo 'PTY terminal test'".to_string(),
                cwd: None,
                timeout_secs: 5,
                shell: default_shell(),
                pty: true,
                argv: None,
                ..Default::default()
            },
            &cwd,
        )
        .unwrap();
        assert!(res.streams.is_none());

        assert_eq!(res.exit_code, Some(0));
        assert!(res.stdout.contains("PTY terminal test"));
    }

    #[cfg(unix)]
    #[test]
    fn pty_preserves_exit_codes_and_distinguishes_signals() {
        let cwd = std::env::current_dir().unwrap();
        for pty in [false, true] {
            for expected in [Some(0), Some(1), Some(37), Some(127), None] {
                let command = expected
                    .map_or_else(|| "kill -TERM $$".to_owned(), |code| format!("exit {code}"));
                let result = run_command(
                    RunCommandArgs {
                        command,
                        shell: "sh".into(),
                        pty,
                        timeout_secs: 3,
                        ..Default::default()
                    },
                    &cwd,
                )
                .unwrap();
                assert_eq!(result.exit_code, expected, "pty={pty}");
                assert!(!result.timed_out && !result.cancelled);
            }
        }
    }

    #[test]
    fn test_run_command_direct_argv() {
        let cwd = std::env::current_dir().unwrap();
        let res = run_command(
            RunCommandArgs {
                command: "fallback command".into(),
                cwd: None,
                timeout_secs: 5,
                shell: default_shell(),
                pty: false,
                argv: Some(vec!["echo".into(), "direct argv output /tmp/a b/'q".into()]),
                ..Default::default()
            },
            &cwd,
        )
        .unwrap();

        assert_eq!(res.exit_code, Some(0));
        assert!(res.stdout.contains("direct argv output /tmp/a b/'q"));
    }

    #[test]
    fn test_cwd_workspace_confinement() {
        let temp_base = std::env::temp_dir().join(format!("nexus_test_cwd_{}", std::process::id()));
        let workspace = temp_base.join("workspace");
        let sub = workspace.join("subdir");
        let external = temp_base.join("external");

        let _ = std::fs::remove_dir_all(&temp_base);
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(&external).unwrap();

        // 1. None cwd defaults to base_dir
        let res_none = run_command(
            RunCommandArgs {
                command: "pwd".into(),
                cwd: None,
                timeout_secs: 5,
                shell: default_shell(),
                pty: false,
                argv: None,
                ..Default::default()
            },
            &workspace,
        );
        assert!(res_none.is_ok());

        // 2. In-workspace relative subdir cwd is permitted
        let res_sub = run_command(
            RunCommandArgs {
                command: "pwd".into(),
                cwd: Some("subdir".into()),
                timeout_secs: 5,
                shell: default_shell(),
                pty: false,
                argv: None,
                ..Default::default()
            },
            &workspace,
        );
        assert!(res_sub.is_ok());

        // 3. Absolute path outside workspace is rejected
        let res_ext = run_command(
            RunCommandArgs {
                command: "pwd".into(),
                cwd: Some(external.to_string_lossy().to_string()),
                timeout_secs: 5,
                shell: default_shell(),
                pty: false,
                argv: None,
                ..Default::default()
            },
            &workspace,
        );
        assert!(res_ext.is_err());
        assert!(res_ext.unwrap_err().contains("cwd escapes workspace jail"));

        // 4. Traversal ../../ outside workspace is rejected
        let res_traversal = run_command(
            RunCommandArgs {
                command: "pwd".into(),
                cwd: Some("../../".into()),
                timeout_secs: 5,
                shell: default_shell(),
                pty: false,
                argv: None,
                ..Default::default()
            },
            &workspace,
        );
        assert!(res_traversal.is_err());
        assert!(
            res_traversal
                .unwrap_err()
                .contains("cwd escapes workspace jail")
        );

        // 5. Escaping symlink cwd is rejected
        #[cfg(unix)]
        {
            let sym_cwd = workspace.join("sym_ext_cwd");
            let _ = std::os::unix::fs::symlink(&external, &sym_cwd);
            let res_sym = run_command(
                RunCommandArgs {
                    command: "pwd".into(),
                    cwd: Some("sym_ext_cwd".into()),
                    timeout_secs: 5,
                    shell: default_shell(),
                    pty: false,
                    argv: None,
                    ..Default::default()
                },
                &workspace,
            );
            assert!(res_sym.is_err());
            assert!(res_sym.unwrap_err().contains("cwd escapes workspace jail"));
        }

        let _ = std::fs::remove_dir_all(&temp_base);
    }

    #[test]
    fn bounded_capture_keeps_head_tail_and_an_exact_count() {
        let mut cap = BoundedCapture::new();
        let data: Vec<u8> = (0..100_000u32).map(|i| b'a' + (i % 26) as u8).collect();
        for chunk in data.chunks(777) {
            cap.push(chunk);
        }
        let half = MAX_OUTPUT_CHARS / 2;
        let out = cap.render();
        assert!(out.starts_with(std::str::from_utf8(&data[..half]).unwrap()));
        assert!(out.ends_with(std::str::from_utf8(&data[data.len() - half..]).unwrap()));
        assert!(
            out.contains(&format!("[TRUNCATED {} BYTES]", data.len() - 2 * half)),
            "{}",
            &out[half..half + 80]
        );

        let mut small = BoundedCapture::new();
        small.push(b"hello ");
        small.push(b"world");
        assert_eq!(small.render(), "hello world");
    }

    #[cfg(unix)]
    #[test]
    fn large_output_is_bounded_and_counted() {
        let cwd = std::env::current_dir().unwrap();
        let res = run_command(
            RunCommandArgs {
                command: "head -c 5000000 /dev/zero | tr '\\0' a".to_string(),
                cwd: None,
                timeout_secs: 30,
                shell: default_shell(),
                pty: false,
                argv: None,
                ..Default::default()
            },
            &cwd,
        )
        .unwrap();
        assert!(
            res.stdout.len() < MAX_OUTPUT_CHARS + 200,
            "{}",
            res.stdout.len()
        );
        assert!(res.stdout.contains(&format!(
            "[TRUNCATED {} BYTES]",
            5_000_000 - MAX_OUTPUT_CHARS
        )));
    }

    /// REQ-AGT-109: cancelling a request ends its whole process group (background children included), promptly.
    #[cfg(unix)]
    #[test]
    fn cancel_ends_the_command_group() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let cwd = std::env::current_dir().unwrap();
        let marker = "sleep 30.123";
        let handle = std::thread::spawn({
            let cwd = cwd.clone();
            move || {
                run_command_tracked(
                    RunCommandArgs {
                        command: format!("({marker} &); {marker}"),
                        cwd: None,
                        timeout_secs: 120,
                        shell: default_shell(),
                        pty: false,
                        argv: None,
                        ..Default::default()
                    },
                    &cwd,
                    Some("cancel-test"),
                )
            }
        });
        let started = Instant::now();
        while count_exact(marker) < 2 && started.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(cancel_command("cancel-test", Duration::from_secs(2)));
        let res = handle.join().unwrap().unwrap();
        assert!(res.cancelled, "the result says the command was cancelled");
        assert!(!res.timed_out);
        assert!(started.elapsed() < Duration::from_secs(8));
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(count_exact(marker), 0, "processes survived the cancel");
        assert!(
            !cancel_command("cancel-test", Duration::from_secs(1)),
            "nothing left to cancel"
        );
    }

    /// REQ-SEC-106: background processes a finished command left running are ended on request and at shutdown.
    #[cfg(unix)]
    #[test]
    fn background_processes_left_by_a_command_are_ended() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let cwd = std::env::current_dir().unwrap();
        let marker = "sleep 30.456";
        let res = run_command_tracked(
            RunCommandArgs {
                command: format!("{marker} & echo started"),
                cwd: None,
                timeout_secs: 30,
                shell: default_shell(),
                pty: false,
                argv: None,
                ..Default::default()
            },
            &cwd,
            Some("background-test"),
        )
        .unwrap();
        assert!(res.stdout.contains("started"));
        assert_eq!(
            count_exact(marker),
            1,
            "the background process outlives the call by design"
        );
        assert!(end_background_commands(Duration::from_secs(2)) >= 1);
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(count_exact(marker), 0, "background process survived");
    }

    /// Processes whose whole command line is exactly `command` (not the shells that started them).
    #[cfg(unix)]
    fn count_exact(command: &str) -> usize {
        let out = Command::new("pgrep")
            .args(["-x", "-f", &regex::escape(command)])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).lines().count()
    }

    #[cfg(unix)]
    fn count_processes(pattern: &str) -> usize {
        let out = Command::new("pgrep")
            .args(["-f", pattern])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).lines().count()
    }

    /// A shell can exit immediately on TERM while a descendant is still flushing state.
    #[cfg(unix)]
    #[test]
    fn timeout_allows_descendant_cleanup_after_shell_exit() {
        let result = run_command(
            RunCommandArgs {
                command: "echo before; (trap 'sleep 0.15; echo saved; exit 0' TERM; echo ready; while :; do sleep 10; done) & wait".into(),
                shell: "bash".into(),
                timeout_secs: 1,
                ..Default::default()
            },
            &std::env::current_dir().unwrap(),
        )
        .unwrap();
        assert!(result.timed_out);
        assert_eq!(result.exit_code, None);
        assert_eq!(
            result.stdout.lines().collect::<Vec<_>>(),
            ["before", "ready", "saved"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn escalation_reaps_the_leader_and_closes_a_term_resistant_descendants_pipe() {
        use std::io::{BufRead, BufReader};
        use std::os::unix::process::{CommandExt, ExitStatusExt};

        let mut child = Command::new("bash")
            .args(["-c", "trap '' TERM; (echo ready; exec sleep 10) & wait"])
            .process_group(0)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        let mut pipe = BufReader::new(child.stdout.take().unwrap());
        pipe.read_line(&mut line).unwrap();
        terminate_process_tree(&mut child);
        assert_eq!(line.trim(), "ready");
        // A leader-only KILL leaves the descendant holding stdout for ten seconds.
        let (send, recv) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(pipe.read_line(&mut String::new()));
        });
        assert_eq!(
            recv.recv_timeout(Duration::from_secs(3)).unwrap().unwrap(),
            0,
            "expected EOF after group escalation"
        );
        assert_eq!(
            child.try_wait().unwrap().unwrap().signal(),
            Some(libc::SIGKILL)
        );
    }

    /// D3: a timeout must end the whole process group, not only the shell; a descendant that inherited the
    /// output pipes must neither keep the call blocked nor survive it.
    #[cfg(unix)]
    #[test]
    fn test_timeout_terminates_descendants_and_returns_promptly() {
        let cwd = std::env::current_dir().unwrap();
        let marker = "sleep 31.417";
        let started = Instant::now();
        let res = run_command(
            RunCommandArgs {
                command: format!("echo before-timeout; (bash -c '{marker}' &) ; {marker}"),
                cwd: None,
                timeout_secs: 1,
                shell: default_shell(),
                pty: false,
                argv: None,
                ..Default::default()
            },
            &cwd,
        )
        .unwrap();
        let elapsed = started.elapsed();

        assert!(res.timed_out, "timeout must be reported as such");
        assert_eq!(res.exit_code, None);
        assert!(
            res.stdout.contains("before-timeout"),
            "partial output must survive: {:?}",
            res.stdout
        );
        assert!(
            elapsed < Duration::from_secs(6),
            "returned after {elapsed:?}: a descendant holding the pipe kept the call blocked"
        );
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(
            count_processes(marker),
            0,
            "descendants survived the timeout"
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_ordinary_failure_is_not_a_timeout() {
        let cwd = std::env::current_dir().unwrap();
        let res = run_command(
            RunCommandArgs {
                command: "echo failing; exit 3".to_string(),
                cwd: None,
                timeout_secs: 5,
                shell: default_shell(),
                pty: false,
                argv: None,
                ..Default::default()
            },
            &cwd,
        )
        .unwrap();
        assert!(!res.timed_out);
        assert_eq!(res.exit_code, Some(3));
        assert!(res.stdout.contains("failing"));
    }

    #[test]
    fn test_timeout_clamp_and_notice() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        unsafe { std::env::set_var("NEXUS_MAX_TOOL_TIMEOUT_SECS", "5") };
        let cwd = std::env::current_dir().unwrap();
        let results = [false, true].map(|pty| {
            run_command(
                RunCommandArgs {
                    command: "echo clamped test".to_string(),
                    timeout_secs: 3600,
                    pty,
                    ..Default::default()
                },
                &cwd,
            )
        });
        unsafe { std::env::remove_var("NEXUS_MAX_TOOL_TIMEOUT_SECS") };
        for result in results {
            let res = result.unwrap();
            let notice =
                "[Notice: timeout_secs clamped from 3600 to 5 (NEXUS_MAX_TOOL_TIMEOUT_SECS)]";
            assert_eq!(
                res.stdout.matches(notice).count(),
                1,
                "stdout was: {}",
                res.stdout
            );
            assert!(res.stdout.contains("clamped test"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn test_background_service_registration_and_lifecycle() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let cwd = std::env::current_dir().unwrap();
        let marker = "sleep 33.777";
        let res = run_command_tracked(
            RunCommandArgs {
                command: marker.to_string(),
                cwd: None,
                background: true,
                service_name: Some("my_service".into()),
                ..Default::default()
            },
            &cwd,
            Some("svc_req_1"),
        )
        .unwrap();

        assert!(
            res.stdout
                .contains("Background service 'my_service' started")
                || res
                    .stdout
                    .contains("Background service 'my_service' registered")
        );
        assert_eq!(count_exact(marker), 1, "service is running");

        // Service is listed in list_services()
        let services = list_services();
        assert!(
            services.iter().any(|s| s.name == "my_service"),
            "services: {:?}",
            services
        );

        // Turn cancellation (end_background_commands) does NOT kill registered services
        assert_eq!(end_background_commands(Duration::from_millis(500)), 0);
        assert_eq!(
            count_exact(marker),
            1,
            "registered service survived turn cancel"
        );

        // Exercise the group sweep without permanently closing the shared test process.
        assert!(registry::end_all(Duration::from_millis(500)) >= 1);
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(
            count_exact(marker),
            0,
            "registered service was killed on shutdown"
        );
        assert_eq!(list_services().len(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn startup_wait_error_reaps_the_child_and_forgets_the_service() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let key = "failed-service";
        let mut pid = None;
        let failure = run_with_startup_wait(
            RunCommandArgs {
                command: "exec sleep 5".into(),
                background: true,
                service_name: Some(key.into()),
                ..Default::default()
            },
            &std::env::current_dir().unwrap(),
            Some(key),
            |child, _| {
                pid = Some(child.id() as libc::pid_t);
                Err(std::io::Error::other("simulated wait failure"))
            },
        )
        .unwrap_err();
        assert!(failure.contains("simulated wait failure"));
        assert_eq!(unsafe { libc::kill(pid.unwrap(), 0) }, -1);
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH)
        );
        assert!(!cancel_command(key, Duration::ZERO));
        assert!(list_services().iter().all(|service| service.name != key));
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_during_service_startup_cannot_report_success() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let key = "starting-service";
        let result = run_with_startup_wait(
            RunCommandArgs {
                command: "exec sleep 5".into(),
                background: true,
                service_name: Some("stopping".into()),
                ..Default::default()
            },
            &std::env::current_dir().unwrap(),
            Some(key),
            |child, grace| {
                // The group is registered and finish cannot run until this callback returns.
                assert!(cancel_command(key, Duration::ZERO));
                wait_for_background_exit(child, grace)
            },
        )
        .unwrap();
        assert!(result.cancelled);
        assert_eq!(result.exit_code, None);
        assert!(!result.stdout.contains(" started "));
        assert!(!cancel_command(key, Duration::ZERO));
    }

    #[cfg(unix)]
    #[test]
    fn startup_observation_preserves_the_exited_leader_until_handoff() {
        let mut child = Command::new("sh").args(["-c", "exit 7"]).spawn().unwrap();
        wait_for_background_exit(&mut child, Duration::from_secs(5)).unwrap();
        // Another waitid must still see the leader. A premature try_wait
        // would have released its numeric process group before cancellation.
        assert_eq!(pipe_exit(&mut child).unwrap(), Some(()));
        assert_eq!(child.wait().unwrap().code(), Some(7));
    }

    #[cfg(unix)]
    #[test]
    fn service_requests_validate_and_preserve_live_owner() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let dir =
            std::env::temp_dir().join(format!("nexus-service-validation-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let marker = dir.join("started");
        let command = format!("touch '{}'", marker.display());
        for (name, pty) in [
            (None, false),
            (Some(" ".into()), false),
            (Some("svc".into()), true),
        ] {
            let result = run_command(
                RunCommandArgs {
                    command: command.clone(),
                    background: true,
                    service_name: name,
                    pty,
                    ..Default::default()
                },
                &dir,
            );
            assert!(result.is_err());
            assert!(!marker.exists());
        }
        let start = || {
            run_command(
                RunCommandArgs {
                    command: "exec sleep 5".into(),
                    background: true,
                    service_name: Some("exclusive-svc".into()),
                    ..Default::default()
                },
                &dir,
            )
        };
        let first = start().unwrap();
        assert_eq!(first.exit_code, Some(0));
        assert!(start().is_err());
        assert!(
            list_services()
                .iter()
                .any(|service| service.name == "exclusive-svc")
        );
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let barrier = barrier.clone();
                let dir = dir.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    run_command(
                        RunCommandArgs {
                            command: "exec sleep 5".into(),
                            background: true,
                            service_name: Some("concurrent-svc".into()),
                            ..Default::default()
                        },
                        &dir,
                    )
                    .is_ok()
                })
            })
            .collect();
        assert_eq!(
            workers
                .into_iter()
                .map(|worker| worker.join().unwrap())
                .filter(|ok| *ok)
                .count(),
            1
        );
        assert!(
            list_services()
                .iter()
                .any(|service| service.name == "concurrent-svc")
        );
        registry::end_all(Duration::from_millis(500));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn background_startup_preserves_exit_and_signal_status() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        for (command, expected) in [
            ("exit 0", Some(0)),
            ("exit 37", Some(37)),
            ("kill -TERM $$", None),
        ] {
            let result = run_command_tracked(
                RunCommandArgs {
                    command: command.into(),
                    background: true,
                    service_name: Some("early-status-service".into()),
                    ..Default::default()
                },
                &std::env::current_dir().unwrap(),
                Some("early-status"),
            )
            .unwrap();
            assert_eq!(result.exit_code, expected, "{command}");
            assert!(!result.cancelled);
            assert!(!cancel_command("early-status", Duration::ZERO));
        }
    }

    #[cfg(unix)]
    #[test]
    fn closed_pipes_do_not_prevent_background_reaping() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let result = run_command_tracked(
            RunCommandArgs {
                command: "exec sleep 0.6 >/dev/null 2>&1".into(),
                background: true,
                service_name: Some("finite".into()),
                ..Default::default()
            },
            &std::env::current_dir().unwrap(),
            Some("finite-start"),
        )
        .unwrap();
        assert_eq!(result.exit_code, Some(0));
        assert!(!cancel_command("finite-start", Duration::ZERO));
        let pgid = list_services()
            .into_iter()
            .find(|s| s.name == "finite")
            .unwrap()
            .pgid;
        assert_eq!(end_background_commands(Duration::ZERO), 0);
        let start = Instant::now();
        while registry::service_count_including_dead() != 0
            && start.elapsed() < Duration::from_secs(5)
        {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(registry::service_count_including_dead(), 0);
        assert!(!pgid_alive(pgid));
    }

    #[cfg(unix)]
    #[test]
    fn test_background_startup_checks_child_when_grace_has_elapsed() {
        let mut child = Command::new("sh").args(["-c", "exit 7"]).spawn().unwrap();
        let status = child.wait().unwrap();
        assert_eq!(status.code(), Some(7));

        let observed = wait_for_background_exit(&mut child, Duration::ZERO);
        assert_eq!(
            finish_untracked_startup(&mut child, observed).unwrap(),
            Some(status),
            "the final poll must observe a child that exited before startup completes"
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_background_service_that_exits_during_startup_is_not_registered() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let cwd = std::env::current_dir().unwrap();
        let res = run_command_tracked(
            RunCommandArgs {
                capture_streams: true,
                command: "true".into(),
                cwd: None,
                background: true,
                service_name: Some("gone_service".into()),
                ..Default::default()
            },
            &cwd,
            Some("svc_req_gone"),
        )
        .unwrap();
        assert!(res.streams.is_none());

        assert!(
            res.stdout.contains("exited during startup"),
            "stdout: {}",
            res.stdout
        );
        assert!(
            !res.stdout.contains("registered"),
            "a service that already exited must not be reported registered: {}",
            res.stdout
        );
        // Run the sweep before list_services(): list_services prunes dead entries itself.
        assert_eq!(
            registry::service_count_including_dead(),
            0,
            "dead service must not remain registered"
        );
        assert_eq!(
            registry::end_all(Duration::from_millis(500)),
            0,
            "no stale service group remains"
        );
        assert!(!list_services().iter().any(|s| s.name == "gone_service"));
    }

    #[cfg(unix)]
    #[test]
    fn test_background_service_with_live_descendant_stays_registered() {
        let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let cwd = std::env::current_dir().unwrap();
        let marker = "sleep 34.123";
        // The shell exits during the grace while the backgrounded child keeps the group alive.
        let res = run_command_tracked(
            RunCommandArgs {
                command: format!("{marker} &"),
                cwd: None,
                background: true,
                service_name: Some("desc_service".into()),
                ..Default::default()
            },
            &cwd,
            Some("svc_req_desc"),
        )
        .unwrap();

        assert!(
            res.stdout.contains("started") || res.stdout.contains("registered"),
            "a live descendant keeps the service: {}",
            res.stdout
        );
        assert!(list_services().iter().any(|s| s.name == "desc_service"));
        assert_eq!(count_exact(marker), 1, "descendant is running");
        assert!(registry::end_all(Duration::from_millis(500)) >= 1);
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(
            count_exact(marker),
            0,
            "shutdown sweep kills the registered group"
        );
        assert_eq!(list_services().len(), 0);
    }
}
