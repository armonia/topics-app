//! Taking the socket (one daemon per socket, never evicting a live one), then
//! the loop, the orphan monitor and the idle exit.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use topics_server_core::js;

use super::{Config, Core, Event};
use crate::bridge::platform::{self, pid_alive, SIGKILL, SIGTERM};
use crate::bridge::wire;

/// Retired after this long with no client and no session.
const IDLE_EXIT: Duration = Duration::from_secs(30 * 60);
const SWEEP_EVERY: Duration = Duration::from_secs(10 * 60);

fn arg_of(args: &[String], flag: &str) -> Option<String> {
    let at = args.iter().position(|a| a == flag)?;
    args.get(at + 1).cloned().filter(|s| !s.is_empty())
}

/// `Number(process.env[name]) || fallback`.
fn env_ms(name: &str, fallback: u64) -> u64 {
    let n = std::env::var(name).ok().and_then(|v| v.trim().parse::<f64>().ok()).unwrap_or(0.0);
    if n > 0.0 {
        n as u64
    } else {
        fallback
    }
}

/// Runs the daemon until it decides to exit; the result is the exit code.
/// `args` is the command line after the program: `--socket`, `--store-dir`,
/// `--parent-pid`.
pub fn run(args: Vec<String>) -> i32 {
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[AI Bridge] Server error: {e}");
            return 1;
        }
    };
    runtime.block_on(daemon(args))
}

fn lock_path(socket_path: &str, pid_path: &Path) -> PathBuf {
    let base = if platform::SOCKET_IS_FILE { socket_path.to_owned() } else { pid_path.to_string_lossy().into_owned() };
    PathBuf::from(format!("{base}.lock"))
}

fn read_pid(path: &Path) -> Option<i64> {
    std::fs::read_to_string(path).ok()?.trim().parse().ok()
}

/// The exclusive lock on taking over the socket: listening on a just-unlinked
/// path succeeds, so without it N racing daemons all end up unreachable.
fn acquire_takeover_lock(lock: &Path) -> bool {
    let me = i64::from(std::process::id());
    for _ in 0..2 {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(lock) {
            Ok(mut file) => {
                let _ = write!(file, "{me}");
                return true;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if read_pid(lock).is_some_and(|holder| holder != 0 && holder != me && pid_alive(holder)) {
                    return false;
                }
                if std::fs::remove_file(lock).is_err() {
                    return false;
                }
            }
            Err(_) => return false,
        }
    }
    false
}

fn release_takeover_lock(lock: &Path) {
    if read_pid(lock) == Some(i64::from(std::process::id())) {
        let _ = std::fs::remove_file(lock);
    }
}

#[derive(PartialEq)]
enum Probe {
    Healthy,
    Timeout,
    Dead(&'static str),
}

async fn probe(socket_path: &str) -> Probe {
    if platform::SOCKET_IS_FILE && !Path::new(socket_path).exists() {
        return Probe::Dead("no-socket");
    }
    let asked = async {
        let mut conn = connect(socket_path).await.ok()?;
        conn.write_all(b"{\"type\":\"ping\"}\n").await.ok()?;
        let mut buffer = Vec::new();
        loop {
            while let Some(nl) = buffer.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = buffer.drain(..=nl).collect();
                if wire::parse(&String::from_utf8_lossy(&line)).is_ok_and(|m| m["type"] == "pong") {
                    return Some(());
                }
            }
            if conn.read_buf(&mut buffer).await.ok()? == 0 {
                // Hung up without a pong: what is left is the deadline.
                std::future::pending::<()>().await;
            }
        }
    };
    match tokio::time::timeout(Duration::from_millis(1500), asked).await {
        Ok(Some(())) => Probe::Healthy,
        Ok(None) => Probe::Dead("connect-error"),
        Err(_) => Probe::Timeout,
    }
}

enum Verdict {
    Healthy,
    Busy,
    Free,
}

/// A silent owner that accepted the connection is slow, not dead: evicting it
/// is what once left 1612 daemons on one socket.
async fn check_existing(socket_path: &str, pid_path: &Path) -> Verdict {
    let recorded = read_pid(pid_path);
    let probed = probe(socket_path).await;
    let reason = match probed {
        Probe::Healthy => return Verdict::Healthy,
        Probe::Timeout => return Verdict::Busy,
        Probe::Dead(reason) => reason,
    };
    let owner = recorded.filter(|&p| p != 0 && p != i64::from(std::process::id()) && pid_alive(p));
    if let Some(owner) = owner.filter(|_| platform::SOCKET_IS_FILE) {
        eprintln!("[AI Bridge] Recorded owner {owner} unreachable ({reason}). SIGTERM.");
        if let Ok(pid) = u32::try_from(owner) {
            platform::signal_pid(pid, SIGTERM);
            tokio::time::sleep(Duration::from_secs(1)).await;
            if pid_alive(owner) {
                platform::signal_pid(pid, SIGKILL);
            }
        }
    }
    let _ = std::fs::remove_file(socket_path);
    let _ = std::fs::remove_file(pid_path);
    Verdict::Free
}

#[cfg(unix)]
async fn connect(socket_path: &str) -> std::io::Result<tokio::net::UnixStream> {
    tokio::net::UnixStream::connect(socket_path).await
}

#[cfg(windows)]
async fn connect(socket_path: &str) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    tokio::net::windows::named_pipe::ClientOptions::new().open(socket_path)
}

fn serve_connection<S>(stream: S, id: u64, events: UnboundedSender<Event>)
where
    S: AsyncRead + AsyncWrite + Send + 'static,
{
    let (mut read, mut write) = tokio::io::split(stream);
    let (tx, mut rx) = unbounded_channel::<Vec<u8>>();
    let _ = events.send(Event::Connected(id, tx));
    let writer = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if write.write_all(&frame).await.is_err() {
                break;
            }
        }
    });
    tokio::spawn(async move {
        let mut buffer = Vec::new();
        let mut scanned = 0;
        loop {
            buffer.reserve(64 * 1024);
            if !matches!(read.read_buf(&mut buffer).await, Ok(n) if n > 0) {
                break;
            }
            while let Some(at) = buffer.get(scanned..).and_then(|b| b.iter().position(|&b| b == b'\n')) {
                let mut line: Vec<u8> = buffer.drain(..=scanned + at).collect();
                line.pop();
                scanned = 0;
                let _ = events.send(Event::Line(id, line));
            }
            scanned = buffer.len();
        }
        // Hanging up is leaving: the protocol has no use for a half-open client.
        writer.abort();
        let _ = events.send(Event::Disconnected(id));
    });
}

#[cfg(unix)]
fn listen(socket_path: &str, events: UnboundedSender<Event>) -> std::io::Result<()> {
    let listener = tokio::net::UnixListener::bind(socket_path)?;
    tokio::spawn(async move {
        let mut id = 0;
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    id += 1;
                    serve_connection(stream, id, events.clone());
                }
                Err(e) => {
                    eprintln!("[AI Bridge] Server error: {e}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    });
    Ok(())
}

#[cfg(windows)]
fn listen(socket_path: &str, events: UnboundedSender<Event>) -> std::io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let mut server = ServerOptions::new().first_pipe_instance(true).create(socket_path)?;
    let path = socket_path.to_owned();
    tokio::spawn(async move {
        let mut id = 0;
        loop {
            if server.connect().await.is_err() {
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
            let next = match ServerOptions::new().create(&path) {
                Ok(next) => next,
                Err(e) => {
                    eprintln!("[AI Bridge] Server error: {e}");
                    break;
                }
            };
            id += 1;
            serve_connection(std::mem::replace(&mut server, next), id, events.clone());
        }
    });
    Ok(())
}

fn every(period: Duration, events: UnboundedSender<Event>, event: fn() -> Event) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(period).await;
            if events.send(event()).is_err() {
                break;
            }
        }
    });
}

fn on_signals(events: UnboundedSender<Event>) {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        for (kind, name) in [(SignalKind::terminate(), "SIGTERM"), (SignalKind::interrupt(), "SIGINT")] {
            if let Ok(mut stream) = signal(kind) {
                let events = events.clone();
                tokio::spawn(async move {
                    stream.recv().await;
                    let _ = events.send(Event::Shutdown(name));
                });
            }
        }
    }
    #[cfg(not(unix))]
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            let _ = events.send(Event::Shutdown("SIGINT"));
        }
    });
}

/// The server this daemon outlives: the one that spawned it, then the one that
/// came back. Only a client attached for a while is a server, not a probe.
pub(super) struct Orphan {
    pub(super) guardian: Option<i64>,
    pub(super) deadline: Option<i64>,
    pub(super) extended: bool,
    pub(super) grace: i64,
    pub(super) real_client: i64,
}

impl Orphan {
    /// One tick; true when the daemon must shut down.
    pub(super) fn tick(&mut self, core: &Core) -> bool {
        let Some(guardian) = self.guardian.filter(|&g| !pid_alive(g)) else {
            self.deadline = None;
            self.extended = false;
            return false;
        };
        let now = js::now_ms();
        let settled: Vec<_> = core.clients.values().filter(|c| now - c.connected_at >= self.real_client).collect();
        if let Some(heir) = settled.iter().filter_map(|c| c.server_pid).find(|&p| pid_alive(p)) {
            eprintln!("[AI Bridge] Server {guardian} is gone, {heir} came back: adopting it, sessions preserved.");
            self.guardian = Some(heir);
            self.deadline = None;
            self.extended = false;
            return false;
        }
        if !settled.is_empty() {
            if self.deadline.is_some() {
                eprintln!("[AI Bridge] Server reconnected after parent death — staying alive, sessions preserved.");
                self.deadline = None;
                self.extended = false;
            }
            return false;
        }
        let Some(deadline) = self.deadline else {
            self.deadline = Some(now.saturating_add(self.grace));
            eprintln!(
                "[AI Bridge] Parent died (was {guardian}), no server connected — exit in {}s unless one reconnects.",
                js::number(self.grace as f64 / 1000.0)
            );
            return false;
        };
        if now < deadline {
            return false;
        }
        // Someone attached just now gets one extension to prove it is a server.
        if !core.clients.is_empty() && !self.extended {
            self.extended = true;
            self.deadline = Some(now.saturating_add(self.real_client.saturating_mul(2)));
            return false;
        }
        eprintln!("[AI Bridge] No server reconnected within grace — shutting down.");
        true
    }
}

async fn daemon(args: Vec<String>) -> i32 {
    let hash = || platform::hash8(std::env::current_dir().unwrap_or_default().to_string_lossy().as_bytes());
    let socket_path = arg_of(&args, "--socket").unwrap_or_else(|| platform::ai_bridge_socket_path(&hash()));
    let pid_path = platform::pid_path_for(&socket_path);
    let store_dir = arg_of(&args, "--store-dir").map(PathBuf::from).unwrap_or_else(|| {
        let base = if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") };
        base.join(format!("topics-ai-bridge-store-{}", hash()))
    });
    let parent = arg_of(&args, "--parent-pid").and_then(|p| p.parse::<i64>().ok()).filter(|&p| p != 0);
    let _ = std::fs::create_dir_all(&store_dir);

    let lock = lock_path(&socket_path, &pid_path);
    if !acquire_takeover_lock(&lock) {
        eprintln!("[AI Bridge] Another daemon is already taking over {socket_path} — exiting.");
        return 1;
    }
    let refusal = match check_existing(&socket_path, &pid_path).await {
        Verdict::Healthy => Some(format!("Another healthy bridge already on {socket_path}")),
        Verdict::Busy => Some(format!(
            "Owner of {socket_path} is alive but slow to answer. NOT evicting it — exiting so callers reconnect to it."
        )),
        Verdict::Free => None,
    };
    if let Some(why) = refusal {
        release_takeover_lock(&lock);
        eprintln!("[AI Bridge] {why}");
        return 1;
    }

    let (events, mut inbox) = unbounded_channel();
    // The pid before listening: a socket that accepts with no recorded owner
    // once looked abandoned.
    if let Err(e) = std::fs::write(&pid_path, std::process::id().to_string()) {
        eprintln!("[AI Bridge] Server error: {e}");
        release_takeover_lock(&lock);
        return 1;
    }
    // Before listening, so a SIGTERM never finds the default action.
    on_signals(events.clone());
    if let Err(e) = listen(&socket_path, events.clone()) {
        eprintln!("[AI Bridge] Server error: {e}");
        let _ = std::fs::remove_file(&pid_path);
        release_takeover_lock(&lock);
        return 1;
    }
    release_takeover_lock(&lock);
    eprintln!("[AI Bridge] Listening on {socket_path} (PID {}), store {}", std::process::id(), store_dir.display());

    every(SWEEP_EVERY, events.clone(), || Event::Sweep);
    every(
        Duration::from_millis(env_ms("TOPICS_AI_BRIDGE_MONITOR_TICK_MS", 5_000)),
        events.clone(),
        || Event::Monitor,
    );
    every(Duration::from_secs(60), events.clone(), || Event::IdleCheck);

    let mut orphan = Orphan {
        guardian: parent,
        deadline: None,
        extended: false,
        grace: env_ms("TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS", 90_000).min(i64::MAX as u64) as i64,
        real_client: env_ms("TOPICS_AI_BRIDGE_REAL_CLIENT_MS", 5_000).min(i64::MAX as u64) as i64,
    };
    let mut core = Core {
        config: Config {
            store_dir,
            replay_slice: env_ms("TOPICS_AI_BRIDGE_REPLAY_SLICE", 1024 * 1024),
            pool_idle: Duration::from_millis(env_ms("TOPICS_AI_BRIDGE_POOL_IDLE_MS", 60_000)),
        },
        events,
        sessions: HashMap::new(),
        by_id: Vec::new(),
        clients: HashMap::new(),
        hosts: Vec::new(),
        tag_seq: 0,
        seq: 0,
    };
    let mut idle_since = js::now_ms();
    let reason = loop {
        let Some(event) = inbox.recv().await else { break "IDLE" };
        match event {
            Event::Shutdown(name) => break name,
            Event::Monitor => {
                if orphan.tick(&core) {
                    break "ORPHAN_ABANDONED";
                }
            }
            Event::IdleCheck => {
                if !core.clients.is_empty() || !core.by_id.is_empty() {
                    idle_since = js::now_ms();
                } else if js::now_ms() - idle_since >= IDLE_EXIT.as_millis() as i64 {
                    eprintln!(
                        "[AI Bridge] Idle {}min with no clients and no sessions — shutting down.",
                        IDLE_EXIT.as_secs() / 60
                    );
                    break "IDLE";
                }
            }
            other => core.apply(other),
        }
    };
    core.shutdown_children(reason);
    let _ = std::fs::remove_file(&socket_path);
    let _ = std::fs::remove_file(&pid_path);
    release_takeover_lock(&lock);
    0
}
