//! `server/routes/terminal-bridge-socket.ts`: the connection to the PTY bridge
//! daemon (Unix socket, named pipe on Windows), its spawn, and its watchdog.
//!
//! What lives in other files of the server comes through `BridgeHost`.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use md5::{Digest, Md5};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

use super::pty_bridge_platform::{join, pipe_leaf};
use super::terminal_bridge_send::BridgeWriter;
use crate::ports::{BridgeHost, WatchdogStep};

pub const STANDALONE_NO_PTY_CODE: &str = "pty-bridge-unavailable";
const BUFFER_DEADLINE: Duration = Duration::from_secs(1);

/// The socket of this data instance. `TOPICS_PTY_SOCKET` wins; otherwise a hash
/// of the working directory and, when set, the data directory.
pub fn socket_path(env: &dyn Fn(&str) -> Option<String>, cwd: &str, platform: &str) -> String {
    let set = |k: &str| env(k).filter(|v| !v.is_empty());
    if let Some(path) = set("TOPICS_PTY_SOCKET") {
        return path;
    }
    let basis = match set("DATA_DIR").or_else(|| set("TOPICS_DATA_DIR")) {
        Some(data) => format!("{cwd}\0{data}"),
        None => cwd.to_owned(),
    };
    let hash: String = Md5::digest(basis.as_bytes()).iter().take(4).map(|b| format!("{b:02x}")).collect();
    if platform == "win32" {
        format!("\\\\.\\pipe\\topics-pty-bridge-{hash}")
    } else {
        format!("/tmp/topics-pty-bridge-{hash}.sock")
    }
}

/// The bridge's stderr log: beside the socket, in TEMP on Windows.
pub fn bridge_log_path(socket: &str, platform: &str, tmp_dir: &str) -> String {
    if platform == "win32" {
        return join(tmp_dir, &format!("{}.log", pipe_leaf(socket)));
    }
    let path = std::path::Path::new(socket);
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let stem = name.strip_suffix(".sock").filter(|s| !s.is_empty()).unwrap_or(&name);
    let dir = path.parent().map(|p| p.to_string_lossy().into_owned()).filter(|p| !p.is_empty()).unwrap_or_else(|| ".".into());
    join(&dir, &format!("{stem}.log"))
}

pub fn bridge_pid_path(socket: &str, platform: &str, tmp_dir: &str) -> String {
    super::pty_bridge_platform::pid_path_for(socket, platform, tmp_dir)
}

pub fn last_log_line(log_path: &str) -> Option<String> {
    let bytes = std::fs::read(log_path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let last = super::js::trim(&text).split('\n').next_back()?;
    Some(super::js::trim(last).to_owned()).filter(|l| !l.is_empty())
}

/// Why the bridge did not answer. The text is what the person reads.
pub fn bridge_failure_detail(spawn_error: Option<&str>, log_line: Option<&str>, log_open_error: Option<&str>, log_path: &str) -> String {
    let set = |v: Option<&str>| v.filter(|s| !s.is_empty()).map(str::to_owned);
    if let Some(e) = set(spawn_error) {
        return format!(" Lo spawn e' fallito: {e}.");
    }
    if let Some(line) = set(log_line) {
        return format!(" Il ponte dice: {line}");
    }
    if let Some(e) = set(log_open_error) {
        return format!(
            " Il suo log non si e' potuto aprire ({log_path}): {e}. Lo stderr del ponte e' stato scartato, quindi questo messaggio non sa perche' sia morto."
        );
    }
    format!(" Nessun log in {log_path}: il ponte e' partito e non ha scritto niente prima di sparire.")
}

/// Standalone mode: no bridge is ever connected or spawned, unless one is bundled.
pub fn is_pty_bridge_disabled(env: &dyn Fn(&str) -> Option<String>) -> bool {
    if env("TOPICS_PTY_BRIDGE_BIN").is_some_and(|v| !v.is_empty()) {
        return false;
    }
    let on = |k: &str| env(k).as_deref() == Some("1");
    on("TOPICS_DISABLE_PTY_BRIDGE") || on("TOPICS_EMBEDDED")
}

/// Status, content type and body of the terminal endpoints in standalone mode.
pub fn pty_bridge_unavailable() -> (u16, &'static str, String) {
    let body = json!({ "error": "terminals not available in standalone mode", "code": STANDALONE_NO_PTY_CODE });
    (503, "application/json", body.to_string())
}

type Waiter = (u64, oneshot::Sender<Option<Vec<u8>>>);

/// Requests for a session's scrollback that wait for the bridge's answer.
#[derive(Default)]
pub struct PendingBuffers(Mutex<(u64, HashMap<String, Vec<Waiter>>)>);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl PendingBuffers {
    /// `None` when the bridge did not hand it over: the send failed or nothing
    /// came within a second. An empty answer is a different fact.
    pub async fn request(&self, id: &str, send: impl FnOnce() -> Result<(), String>) -> Option<Vec<u8>> {
        let (tx, rx) = oneshot::channel();
        let token = {
            let mut guard = lock(&self.0);
            guard.0 += 1;
            let token = guard.0;
            guard.1.entry(id.to_owned()).or_default().push((token, tx));
            token
        };
        if send().is_ok() {
            if let Ok(answer) = tokio::time::timeout(BUFFER_DEADLINE, rx).await {
                return answer.ok().flatten();
            }
        }
        let mut guard = lock(&self.0);
        if let Some(waiters) = guard.1.get_mut(id) {
            waiters.retain(|w| w.0 != token);
            if waiters.is_empty() {
                guard.1.remove(id);
            }
        }
        None
    }

    /// The bridge answered: every waiter of this id gets the same bytes.
    pub fn deliver(&self, id: &str, data: Option<Vec<u8>>) {
        let waiters = lock(&self.0).1.remove(id).unwrap_or_default();
        for (_, tx) in waiters {
            let _ = tx.send(data.clone());
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ActiveBridge {
    /// `rust`, `node` or `unknown`.
    pub implementation: String,
    pub reason: String,
    pub path: Option<String>,
    pub pid: Option<i64>,
    pub started_at: Option<String>,
}

impl ActiveBridge {
    fn unknown(reason: &str) -> ActiveBridge {
        ActiveBridge { implementation: "unknown".into(), reason: reason.into(), ..Default::default() }
    }
}

pub struct BridgeConfig {
    pub socket: String,
    pub platform: String,
    pub tmp_dir: String,
    /// The environment, read live.
    pub env: Box<dyn Fn(&str) -> Option<String> + Send + Sync>,
}

struct Link {
    writer: Option<mpsc::UnboundedSender<String>>,
    /// Aborting the reader and the writer closes the socket.
    tasks: Vec<tokio::task::AbortHandle>,
    generation: u64,
    ready: bool,
    active: ActiveBridge,
    last_pong: Instant,
    last_byte: Instant,
    armed: Option<Instant>,
}

/// How long a bridge that is still starting may take: its self-test alone can
/// use three seconds on a loaded machine.
const BRIDGE_START_DEADLINE: Duration = Duration::from_secs(15);

struct BridgeStart {
    spawn_error: Option<String>,
    log_error: Option<String>,
    exited: Arc<AtomicBool>,
}

pub struct BridgeClient {
    config: BridgeConfig,
    host: Arc<dyn BridgeHost>,
    link: Mutex<Link>,
    /// One connection attempt at a time.
    connecting: tokio::sync::Mutex<()>,
    /// Why the last attempt failed, for the callers that waited on it.
    start_failure: Mutex<Option<String>>,
    watchdog_started: AtomicBool,
    pub suppress_reconnect: AtomicBool,
    pub buffers: PendingBuffers,
}

#[cfg(unix)]
type Stream = tokio::net::UnixStream;
#[cfg(windows)]
type Stream = tokio::net::windows::named_pipe::NamedPipeClient;

#[cfg(unix)]
async fn open(path: &str) -> std::io::Result<Stream> {
    tokio::net::UnixStream::connect(path).await
}
#[cfg(windows)]
async fn open(path: &str) -> std::io::Result<Stream> {
    tokio::net::windows::named_pipe::ClientOptions::new().open(path)
}

impl BridgeClient {
    pub fn new(config: BridgeConfig, host: Arc<dyn BridgeHost>) -> Arc<BridgeClient> {
        host.register_fleet_socket("pty-bridge", &config.socket);
        let now = Instant::now();
        Arc::new(BridgeClient {
            config,
            host,
            link: Mutex::new(Link {
                writer: None,
                tasks: Vec::new(),
                generation: 0,
                ready: false,
                active: ActiveBridge::unknown("notConnected"),
                last_pong: now,
                last_byte: now,
                armed: None,
            }),
            connecting: tokio::sync::Mutex::new(()),
            start_failure: Mutex::new(None),
            watchdog_started: AtomicBool::new(false),
            suppress_reconnect: AtomicBool::new(false),
            buffers: PendingBuffers::default(),
        })
    }

    pub fn is_ready(&self) -> bool {
        lock(&self.link).ready
    }

    /// The JSON of `getPtyBridgeRuntimeStatus`.
    pub fn runtime_status(&self) -> Value {
        let link = lock(&self.link);
        let a = &link.active;
        let connected = link.ready && link.writer.is_some();
        json!({ "implementation": a.implementation, "reason": a.reason, "path": a.path, "pid": a.pid, "startedAt": a.started_at, "connected": connected })
    }

    pub fn set_implementation(&self, implementation: &str) {
        lock(&self.link).active.implementation = implementation.to_owned();
    }

    pub fn note_pong(&self) {
        lock(&self.link).last_pong = Instant::now();
    }

    pub fn disarm_recycle(&self) {
        lock(&self.link).armed = None;
    }

    /// Asks for a session's scrollback; see `PendingBuffers::request`.
    pub async fn request_buffer(&self, id: &str) -> Option<Vec<u8>> {
        if !self.is_ready() {
            return None;
        }
        let frame = json!({ "type": "buffer", "id": id });
        self.buffers.request(id, || self.write_line(format!("{frame}\n"))).await
    }

    /// Closes the connection without killing the bridge.
    pub fn disconnect(self: &Arc<Self>) {
        let had = self.close(None, "disconnected");
        if had {
            self.schedule_reconnect();
        }
    }

    /// Drops the socket if `generation` (or any, when `None`) is current.
    fn close(&self, generation: Option<u64>, reason: &str) -> bool {
        let mut link = lock(&self.link);
        if generation.is_some_and(|g| g != link.generation) || link.writer.is_none() {
            return false;
        }
        link.generation += 1;
        link.writer = None;
        link.ready = false;
        link.active = ActiveBridge::unknown(reason);
        link.tasks.drain(..).for_each(|t| t.abort());
        drop(link);
        let suffix = if self.suppress_reconnect.load(Ordering::SeqCst) { "" } else { ", will reconnect on next use" };
        eprintln!("[Terminal] Bridge socket closed{suffix}");
        true
    }

    /// A lost connection is retried and then reconciled: a bridge that died is
    /// respawned empty, and the sessions have to be brought back into it.
    fn schedule_reconnect(self: &Arc<Self>) {
        if self.suppress_reconnect.load(Ordering::SeqCst) {
            return;
        }
        let client = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            match client.clone().ensure_boxed().await {
                Ok(()) => {
                    client.host.reconcile().await;
                    client.host.broadcast_sessions();
                }
                Err(e) => eprintln!("[Terminal] reconnect after bridge close failed: {e}"),
            }
        });
    }

    fn ensure_boxed(self: Arc<Self>) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> {
        Box::pin(async move { self.ensure().await })
    }

    /// Connects to the running bridge, or spawns one and connects to it.
    pub async fn ensure(self: &Arc<Self>) -> Result<(), String> {
        if is_pty_bridge_disabled(&self.config.env) || self.is_ready() {
            return Ok(());
        }
        let waited = self.connecting.try_lock().is_err();
        let _guard = self.connecting.lock().await;
        if waited || self.is_ready() {
            // Whoever waited does not start its own attempt: it failed for them
            // too, and for the same reason.
            return match lock(&self.start_failure).clone() {
                Some(reason) if !self.is_ready() => Err(reason),
                _ => Ok(()),
            };
        }
        *lock(&self.start_failure) = None;
        if self.try_connect().await {
            lock(&self.link).active = ActiveBridge::unknown("reused");
            self.note_bridge_process();
            return Ok(());
        }
        if let Err(reason) = self.spawn_and_connect().await {
            *lock(&self.start_failure) = Some(reason.clone());
            return Err(reason);
        }
        self.note_bridge_process();
        Ok(())
    }

    fn spawn_bridge(&self, selection: &crate::ports::BridgeCommand, log_path: &str) -> BridgeStart {
        let socket = &self.config.socket;
        // Stderr goes to a file, never inherited: the bridge outlives us.
        let log = std::path::Path::new(log_path)
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::OpenOptions::new().create(true).append(true).open(log_path));
        let (stderr, log_error) = match log {
            Ok(file) => (Stdio::from(file), None),
            Err(e) => (Stdio::null(), Some(e.to_string())),
        };
        let mut command = Command::new(&selection.cmd);
        command
            .args(&selection.args)
            .args(["--socket", socket, "--parent-pid", &std::process::id().to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(stderr)
            // The host leaves the gateway token out and augments PATH.
            .env_clear()
            .envs(self.host.bridge_env());
        detach(&mut command);
        let exited = Arc::new(AtomicBool::new(false));
        let spawn_error = match command.spawn() {
            Ok(mut child) => {
                let gone = exited.clone();
                std::thread::spawn(move || {
                    let status = child.wait();
                    gone.store(true, Ordering::SeqCst);
                    status
                });
                None
            }
            Err(e) => Some(e.to_string()),
        };
        // The command holds the log file: it drops here, so only the child does.
        BridgeStart { spawn_error, log_error, exited }
    }

    async fn spawn_and_connect(self: &Arc<Self>) -> Result<(), String> {
        let config = &self.config;
        let socket = &config.socket;
        let bundled = (config.env)("TOPICS_PTY_BRIDGE_BIN").filter(|v| !v.is_empty());
        let selection = match bundled {
            Some(bin) => crate::ports::BridgeCommand { cmd: bin.clone(), args: vec![], reason: "override".into(), path: Some(bin) },
            None => self.host.resolve_bridge_command(),
        };
        {
            let mut link = lock(&self.link);
            link.active = ActiveBridge { path: selection.path.clone(), ..ActiveBridge::unknown(&selection.reason) };
        }
        let log_path = bridge_log_path(socket, &config.platform, &config.tmp_dir);
        let deadline = Instant::now() + BRIDGE_START_DEADLINE;
        let mut start = self.spawn_bridge(&selection, &log_path);
        let mut restarted = false;
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
            // A bridge that never started will not start during the remaining wait.
            if start.spawn_error.is_some() {
                break;
            }
            // Read before the connect: a bridge that exits because a healthy one
            // already owns the socket leaves a socket that answers.
            let exited = start.exited.load(Ordering::SeqCst);
            if self.try_connect().await {
                return Ok(());
            }
            if !exited {
                continue;
            }
            if restarted {
                break;
            }
            // A bridge whose self-test fails exits to be started again, once.
            restarted = true;
            start = self.spawn_bridge(&selection, &log_path);
        }
        let BridgeStart { spawn_error, log_error, .. } = start;
        let detail = bridge_failure_detail(spawn_error.as_deref(), last_log_line(&log_path).as_deref(), log_error.as_deref(), &log_path);
        Err(format!("Failed to connect to PTY bridge after spawning ({} --socket {socket}){detail}", selection.cmd))
    }

    fn note_bridge_process(self: &Arc<Self>) {
        let client = self.clone();
        let generation = lock(&self.link).generation;
        tokio::task::spawn_blocking(move || {
            let Some((pid, implementation, started_at)) = client.host.identify_bridge(&client.config.socket) else { return };
            let mut link = lock(&client.link);
            if link.generation == generation {
                link.active.pid = Some(pid);
                link.active.implementation = implementation;
                link.active.started_at = Some(started_at);
            }
        });
    }

    async fn try_connect(self: &Arc<Self>) -> bool {
        let Ok(Ok(stream)) = tokio::time::timeout(Duration::from_secs(1), open(&self.config.socket)).await else { return false };
        let (read, mut write) = tokio::io::split(stream);
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let mut link = lock(&self.link);
        link.generation += 1;
        let generation = link.generation;
        link.ready = true;
        link.last_pong = Instant::now();
        let _ = tx.send("{\"type\":\"ping\"}\n".into());
        link.writer = Some(tx);

        let client = self.clone();
        let writer = tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                if let Err(e) = write.write_all(line.as_bytes()).await {
                    eprintln!("[Terminal] Bridge socket error: {e}");
                    if client.close(Some(generation), "disconnected") {
                        client.schedule_reconnect();
                    }
                    return;
                }
            }
        });
        let client = self.clone();
        let reader = tokio::spawn(async move {
            let mut lines = BufReader::new(read);
            let mut line = Vec::new();
            loop {
                line.clear();
                match lines.read_until(b'\n', &mut line).await {
                    Ok(0) => break,
                    Ok(_) => {
                        // Any line is proof of life, even one that does not parse.
                        lock(&client.link).last_byte = Instant::now();
                        if let Ok(frame) = serde_json::from_slice::<Value>(&line) {
                            client.host.on_bridge_message(frame);
                        }
                    }
                    Err(e) => {
                        eprintln!("[Terminal] Bridge socket error: {e}");
                        break;
                    }
                }
            }
            if client.close(Some(generation), "disconnected") {
                client.schedule_reconnect();
            }
        });
        link.tasks = vec![writer.abort_handle(), reader.abort_handle()];
        drop(link);
        self.start_watchdog();
        eprintln!("[Terminal] Connected to PTY bridge daemon");
        true
    }

    /// Ping every 30 s. A late pong is not a dead bridge: recycling it kills
    /// every PTY, so first the socket is reset, then the daemon is stopped.
    fn start_watchdog(self: &Arc<Self>) {
        if self.watchdog_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let client = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let Some(client) = client.upgrade() else { return };
                if !client.is_ready() {
                    continue;
                }
                if client.write_line("{\"type\":\"ping\"}\n".into()).is_err() {
                    client.recycle("ping write failed");
                    continue;
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
                let step = {
                    let link = lock(&client.link);
                    client.host.watchdog_step(Instant::now(), link.last_pong, link.last_byte, link.armed)
                };
                match step {
                    WatchdogStep::Ok => {}
                    WatchdogStep::SoftReset => {
                        lock(&client.link).armed = Some(Instant::now());
                        eprintln!("[Terminal] Bridge mute for 60s (no pong, no bytes): resetting the socket, PTYs untouched");
                        client.disconnect();
                    }
                    WatchdogStep::Sigterm => {
                        lock(&client.link).armed = None;
                        client.recycle("still mute 30s after a socket reset");
                    }
                }
            }
        });
    }

    /// Drops the socket, stops whatever owns the pidfile and asks for a new one.
    pub fn recycle(self: &Arc<Self>, reason: &str) {
        eprintln!("[Terminal] Recycling bridge: {reason}");
        self.disconnect();
        let pid_path = bridge_pid_path(&self.config.socket, &self.config.platform, &self.config.tmp_dir);
        let pid = std::fs::read_to_string(pid_path).ok().and_then(|t| super::js::trim(&t).parse::<u32>().ok());
        if let Some(pid) = pid.filter(|&p| p != 0 && p != std::process::id()) {
            if terminate(pid) {
                self.host.log_bridge_recycle_kills(reason);
            }
        }
        let client = self.clone();
        tokio::spawn(async move {
            let _ = client.ensure_boxed().await;
        });
    }
}

impl BridgeWriter for BridgeClient {
    fn write_line(&self, line: String) -> Result<(), String> {
        let link = lock(&self.link);
        let writer = link.writer.as_ref().ok_or("Bridge not connected")?;
        writer.send(line).map_err(|_| "Bridge not connected".to_owned())
    }
}

#[cfg(unix)]
fn detach(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}
#[cfg(windows)]
fn detach(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    command.creation_flags(0x0000_0008 | 0x0000_0200);
}

#[cfg(unix)]
fn terminate(pid: u32) -> bool {
    // A pid that does not fit would become a negative number: a whole group.
    let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
    // SAFETY: `kill` takes two integers and touches no memory of ours.
    unsafe { libc::kill(pid, libc::SIGTERM) == 0 }
}
#[cfg(windows)]
fn terminate(pid: u32) -> bool {
    Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).output().is_ok_and(|o| o.status.success())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::BridgeCommand;

    #[test]
    fn paths_and_switches() {
        let env = |pairs: &'static [(&str, &str)]| move |k: &str| pairs.iter().find(|p| p.0 == k).map(|p| p.1.to_owned());
        let plain = socket_path(&env(&[]), "/w", "linux");
        assert!(plain.starts_with("/tmp/topics-pty-bridge-") && plain.ends_with(".sock") && plain.len() == 36);
        assert_ne!(plain, socket_path(&env(&[("DATA_DIR", "/d")]), "/w", "linux"));
        assert_eq!(socket_path(&env(&[("TOPICS_PTY_SOCKET", "/s")]), "/w", "linux"), "/s");
        #[cfg(unix)]
        assert_eq!(bridge_log_path("/tmp/a.sock", "linux", "/t"), "/tmp/a.log");
        assert!(is_pty_bridge_disabled(&env(&[("TOPICS_EMBEDDED", "1")])));
        assert!(!is_pty_bridge_disabled(&env(&[("TOPICS_EMBEDDED", "1"), ("TOPICS_PTY_BRIDGE_BIN", "/b")])));
        assert_eq!(pty_bridge_unavailable().2, r#"{"error":"terminals not available in standalone mode","code":"pty-bridge-unavailable"}"#);
    }

    #[test]
    fn failure_detail_prefers_the_earliest_cause() {
        assert!(bridge_failure_detail(Some("ENOENT"), Some("old"), None, "/l").contains("spawn"));
        assert_eq!(bridge_failure_detail(None, Some("boom"), Some("x"), "/l"), " Il ponte dice: boom");
        assert!(bridge_failure_detail(None, None, Some("EACCES"), "/l").contains("(/l): EACCES."));
        assert!(bridge_failure_detail(None, None, None, "/l").contains("Nessun log in /l"));
    }

    #[tokio::test(start_paused = true)]
    async fn buffer_requests_expire_each_on_its_own() {
        let buffers = Arc::new(PendingBuffers::default());
        assert_eq!(buffers.request("a", || Ok(())).await, None);
        assert_eq!(buffers.request("a", || Err("down".into())).await, None);
        let other = buffers.clone();
        let answered = buffers.request("a", move || {
            other.deliver("a", Some(b"x".to_vec()));
            Ok(())
        });
        assert_eq!(answered.await, Some(b"x".to_vec()));
        assert!(lock(&buffers.0).1.is_empty());
    }

    #[derive(Default)]
    struct Host {
        frames: Mutex<Vec<Value>>,
    }
    impl BridgeHost for Host {
        fn register_fleet_socket(&self, _: &str, _: &str) {}
        fn resolve_bridge_command(&self) -> BridgeCommand {
            BridgeCommand { cmd: "/no/such/bridge".into(), args: vec![], reason: "checkout".into(), path: None }
        }
        fn bridge_env(&self) -> Vec<(String, String)> {
            vec![]
        }
        fn identify_bridge(&self, _: &str) -> Option<(i64, String, String)> {
            None
        }
        fn on_bridge_message(&self, frame: Value) {
            self.frames.lock().unwrap().push(frame);
        }
        fn reconcile(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
            Box::pin(async {})
        }
        fn broadcast_sessions(&self) {}
        fn watchdog_step(&self, _: Instant, _: Instant, _: Instant, _: Option<Instant>) -> WatchdogStep {
            WatchdogStep::Ok
        }
        fn log_bridge_recycle_kills(&self, _: &str) {}
    }

    fn config(socket: String) -> BridgeConfig {
        BridgeConfig { socket, platform: "linux".into(), tmp_dir: "/tmp".into(), env: Box::new(|_| None) }
    }

    /// A bridge command that is a shell script; the appended flags are ignored.
    struct Scripted(String);
    impl BridgeHost for Scripted {
        fn register_fleet_socket(&self, _: &str, _: &str) {}
        fn resolve_bridge_command(&self) -> BridgeCommand {
            BridgeCommand { cmd: "/bin/sh".into(), args: vec!["-c".into(), self.0.clone()], reason: "checkout".into(), path: None }
        }
        fn bridge_env(&self) -> Vec<(String, String)> {
            vec![("PATH".into(), "/usr/bin:/bin".into())]
        }
        fn identify_bridge(&self, _: &str) -> Option<(i64, String, String)> {
            None
        }
        fn on_bridge_message(&self, _: Value) {}
        fn reconcile(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
            Box::pin(async {})
        }
        fn broadcast_sessions(&self) {}
        fn watchdog_step(&self, _: Instant, _: Instant, _: Instant, _: Option<Instant>) -> WatchdogStep {
            WatchdogStep::Ok
        }
        fn log_bridge_recycle_kills(&self, _: &str) {}
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("bridge-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_live_bridge_that_is_slow_to_listen_is_waited_for_and_spawned_once() {
        let dir = scratch("slow");
        let socket = dir.join("b.sock").to_string_lossy().into_owned();
        let spawns = dir.join("spawns");
        let client = BridgeClient::new(config(socket.clone()), Arc::new(Scripted(format!("echo x >> '{}'; sleep 6", spawns.display()))));
        client.suppress_reconnect.store(true, Ordering::SeqCst);
        let server = tokio::spawn(async move {
            // Past the three seconds the wait used to be.
            tokio::time::sleep(Duration::from_millis(4000)).await;
            let listener = tokio::net::UnixListener::bind(&socket).unwrap();
            listener.accept().await.unwrap()
        });
        client.ensure().await.unwrap();
        assert_eq!(std::fs::read_to_string(&spawns).unwrap(), "x\n");
        drop(server.await.unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_bridge_that_dies_is_restarted_once_and_a_waiter_hears_why() {
        let dir = scratch("dies");
        let socket = dir.join("b.sock").to_string_lossy().into_owned();
        let spawns = dir.join("spawns");
        let script = format!("echo x >> '{}'; sleep 0.3; echo self-test failed >&2; exit 1", spawns.display());
        let client = BridgeClient::new(config(socket), Arc::new(Scripted(script)));
        let started = Instant::now();
        let (first, second) = tokio::join!(client.ensure(), client.ensure());
        let error = first.unwrap_err();
        assert!(error.contains("self-test failed"), "{error}");
        assert_eq!(second, Err(error));
        assert_eq!(std::fs::read_to_string(&spawns).unwrap(), "x\nx\n");
        assert!(started.elapsed() < Duration::from_secs(10), "waited the whole deadline");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// @covers TERM-03
    #[cfg(unix)]
    #[tokio::test]
    async fn connects_reads_frames_writes_and_says_why_a_spawn_failed() {
        let dir = std::env::temp_dir().join(format!("bridge-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("b.sock").to_string_lossy().into_owned();

        let host = Arc::new(Host::default());
        let client = BridgeClient::new(config(socket.clone()), host.clone());
        let error = client.ensure().await.unwrap_err();
        assert!(error.starts_with("Failed to connect to PTY bridge after spawning (/no/such/bridge --socket "), "{error}");
        assert!(error.contains("Lo spawn e' fallito"), "{error}");
        assert_eq!(client.write_line("x".into()), Err("Bridge not connected".into()));

        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            assert_eq!(lines.next_line().await.unwrap().unwrap(), r#"{"type":"ping"}"#);
            write.write_all(b"garbage\n{\"type\":\"pong\"}\n").await.unwrap();
            lines.next_line().await.unwrap().unwrap()
        });
        client.suppress_reconnect.store(true, Ordering::SeqCst);
        client.ensure().await.unwrap();
        assert_eq!(client.runtime_status()["reason"], "reused");
        client.write_line("hello\n".into()).unwrap();
        assert_eq!(server.await.unwrap(), "hello");
        for _ in 0..100 {
            if !client.is_ready() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(*host.frames.lock().unwrap(), [json!({ "type": "pong" })]);
        assert_eq!(client.runtime_status()["reason"], "disconnected");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
