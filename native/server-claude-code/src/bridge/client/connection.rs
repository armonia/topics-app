//! The one socket: connect, spawn the daemon if absent, reconnect, watch it.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio::sync::oneshot;

use super::{lock, AiBridgeClient, BridgeError, State};
use crate::bridge::{errors, platform, wire};

/// At most this many daemons per socket per window, or a failing connect is a
/// fork bomb.
const SPAWN_WINDOW: Duration = Duration::from_secs(60);
const SPAWN_MAX: usize = 3;
static RECENT_SPAWNS: LazyLock<Mutex<HashMap<String, Vec<Instant>>>> = LazyLock::new(Default::default);

pub(super) struct Conn {
    /// Tells a late event of an old socket from the current one.
    pub(super) generation: u64,
    tx: UnboundedSender<Vec<u8>>,
    reader: tokio::task::AbortHandle,
    writer: tokio::task::AbortHandle,
}

impl Conn {
    pub(super) fn destroy(&self) {
        self.reader.abort();
        self.writer.abort();
    }
}

#[cfg(unix)]
async fn open(path: &str) -> std::io::Result<tokio::net::UnixStream> {
    tokio::net::UnixStream::connect(path).await
}

#[cfg(windows)]
async fn open(path: &str) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    tokio::net::windows::named_pipe::ClientOptions::new().open(path)
}

impl AiBridgeClient {
    /// `ensureConnected`.
    pub async fn ensure_connected(&self) -> Result<(), BridgeError> {
        let wait = {
            let mut state = self.state();
            if state.disposed {
                return Err(BridgeError::Other("ai-bridge: client chiuso".into()));
            }
            if std::env::var("TOPICS_AI_BRIDGE").is_ok_and(|v| v == "0") {
                return Err(BridgeError::Other("ai-bridge: turned off by TOPICS_AI_BRIDGE=0".into()));
            }
            if state.conn.is_some() {
                return Ok(());
            }
            if state.connecting {
                let (tx, rx) = oneshot::channel();
                state.ready_waiters.push(tx);
                Some(rx)
            } else {
                state.connecting = true;
                None
            }
        };
        if let Some(wait) = wait {
            let _ = wait.await;
            return Ok(());
        }
        // A task of its own: a caller that goes away must not leave
        // `connecting` set for ever.
        let client = self.clone();
        let connecting = tokio::spawn(async move {
            let result = client.connect_or_spawn().await;
            client.connected();
            result
        });
        connecting.await.unwrap_or_else(|e| Err(BridgeError::Other(format!("ai-bridge: {e}"))))
    }

    /// The attempt is over, however it went: whoever waited on it goes on.
    pub(super) fn connected(&self) {
        let waiters = {
            let mut state = self.state();
            state.connecting = false;
            std::mem::take(&mut state.ready_waiters)
        };
        for w in waiters {
            let _ = w.send(());
        }
    }

    pub(super) async fn connect_or_spawn(&self) -> Result<(), BridgeError> {
        if self.try_connect().await {
            return Ok(());
        }
        let socket = self.inner.config.socket_path.clone();
        {
            let mut spawns = lock(&RECENT_SPAWNS);
            let recent = spawns.entry(socket.clone()).or_default();
            recent.retain(|t| t.elapsed() < SPAWN_WINDOW);
            if recent.len() >= SPAWN_MAX {
                return Err(BridgeError::Other(format!(
                    "ai-bridge: already spawned {} daemons on {socket} in the last {}s without connecting. Refusing to spawn more.",
                    recent.len(),
                    SPAWN_WINDOW.as_secs()
                )));
            }
            recent.push(Instant::now());
        }
        self.spawn_daemon()?;
        // A loaded machine takes well over 3 s to bring Node up; the loop
        // leaves as soon as it connects.
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if self.try_connect().await {
                break;
            }
        }
        if self.state().conn.is_none() {
            // What the daemon wrote last is the only trace of why it never listened.
            let log = std::fs::read_to_string(self.inner.config.store_dir.join("daemon.log")).unwrap_or_default();
            let mut last: Vec<&str> = log.lines().rev().take(3).collect();
            last.reverse();
            return Err(BridgeError::Other(format!("ai-bridge: failed to connect after spawning daemon [{}]", last.join(" | "))));
        }
        Ok(())
    }

    /// Detached, in its own session, so it survives our restart.
    fn spawn_daemon(&self) -> Result<(), BridgeError> {
        let config = &self.inner.config;
        let _ = std::fs::create_dir_all(&config.store_dir);
        // Its stderr to a file, never inherited: that would hold ours open.
        let log = std::fs::OpenOptions::new().create(true).append(true).open(config.store_dir.join("daemon.log"));
        let mut command = std::process::Command::new(&config.launch.cmd);
        command
            .args(&config.launch.args)
            .args(["--socket", &config.socket_path, "--store-dir"])
            .arg(&config.store_dir)
            .args(["--parent-pid", &std::process::id().to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log.map_or_else(|_| Stdio::null(), Stdio::from))
            // No secret of ours: the daemon hands its environment to every CLI.
            .env_remove("GATEWAY_TOKEN")
            .env_remove("TOPICS_SECRET_AGE_IDENTITY")
            .env("PATH", &config.daemon_path);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // SAFETY: setsid is async-signal-safe and touches nothing of ours.
            unsafe {
                command.pre_exec(|| {
                    libc::setsid();
                    Ok(())
                });
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
            command.creation_flags(0x0000_0008 | 0x0000_0200 | 0x0800_0000);
        }
        let mut child = command.spawn().map_err(|e| BridgeError::Other(e.to_string()))?;
        // Reaped so a daemon that exits leaves no zombie behind.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }

    pub(super) async fn try_connect(&self) -> bool {
        let path = self.inner.config.socket_path.clone();
        if platform::SOCKET_IS_FILE && !Path::new(&path).exists() {
            return false;
        }
        let Ok(Ok(stream)) = tokio::time::timeout(Duration::from_millis(1000), open(&path)).await else { return false };
        self.adopt(stream)
    }

    /// Takes a connected stream as the socket.
    fn adopt<S: AsyncRead + AsyncWrite + Send + 'static>(&self, stream: S) -> bool {
        let (read, mut write) = tokio::io::split(stream);
        let (tx, mut rx) = unbounded_channel::<Vec<u8>>();
        let mut state = self.state();
        if state.disposed {
            return false;
        }
        state.generation += 1;
        let generation = state.generation;
        let client = self.clone();
        let writer = tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if write.write_all(&frame).await.is_err() {
                    client.socket_closed(generation);
                    break;
                }
            }
        });
        let client = self.clone();
        let reader = tokio::spawn(async move { client.read_frames(read, generation).await });
        state.conn = Some(Conn { generation, tx, reader: reader.abort_handle(), writer: writer.abort_handle() });
        state.last_pong_at = self.now();
        state.daemon_pid = None;
        state.inherited = None;
        state.empty_since = None;
        // Right away: the pid lets an orphaned daemon adopt this server.
        state.rid_seq += 1;
        let ping = json!({ "type": "ping", "pid": std::process::id(), "rid": state.rid_seq });
        send_locked(&state, &ping);
        eprintln!("[AI Bridge] Connected to daemon");
        // The re-attach callbacks belong to the connection, whoever opens it.
        if std::mem::take(&mut state.reconnect_owed) {
            let callbacks: Vec<_> = state.reconnect_callbacks.iter().map(|(_, cb)| cb.clone()).collect();
            tokio::spawn(async move {
                for cb in callbacks {
                    cb();
                }
            });
        }
        drop(state);
        self.start_watchdog(generation);
        true
    }

    async fn read_frames<R: AsyncRead + Unpin>(&self, mut read: R, generation: u64) {
        let mut buffer = Vec::new();
        let mut scanned = 0;
        loop {
            buffer.reserve(64 * 1024);
            if !matches!(read.read_buf(&mut buffer).await, Ok(n) if n > 0) {
                break;
            }
            // Raw bytes count: the ack we wait for may be behind megabytes.
            self.state().last_byte_at = self.now();
            while let Some(at) = buffer.get(scanned..).and_then(|b| b.iter().position(|&b| b == b'\n')) {
                let line: Vec<u8> = buffer.drain(..=scanned + at).collect();
                scanned = 0;
                if let Ok(msg) = wire::parse(&String::from_utf8_lossy(&line)) {
                    self.handle_frame(&msg);
                }
            }
            scanned = buffer.len();
        }
        self.socket_closed(generation);
    }

    /// The `close` of a socket: whoever waited on it never hears, and a
    /// reconnect is due.
    pub(super) fn socket_closed(&self, generation: u64) {
        let mut state = self.state();
        if state.conn.as_ref().is_none_or(|c| c.generation != generation) {
            return;
        }
        if let Some(conn) = state.conn.take() {
            conn.destroy();
        }
        self.lost(state);
    }

    /// `dropSocket`: forget the socket so the next request opens a new one.
    pub(super) fn drop_socket(&self) {
        let generation = self.state().conn.as_ref().map(|c| c.generation);
        if let Some(generation) = generation {
            self.socket_closed(generation);
        }
    }

    fn lost(&self, mut state: std::sync::MutexGuard<'_, State>) {
        state.fail_waiters(|| BridgeError::ConnectionLost("ai-bridge: connessione al daemon caduta".into()));
        if state.disposed {
            return;
        }
        eprintln!("[AI Bridge] socket closed — reconnecting");
        state.reconnect_owed = true;
        drop(state);
        let client = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            // The next call retries; the callbacks wait for it.
            let _ = client.ensure_connected().await;
        });
    }

    /// Tears the connection down without the reconnect that would respawn the daemon.
    pub fn dispose(&self) {
        let mut state = self.state();
        state.disposed = true;
        if let Some(conn) = state.conn.take() {
            conn.destroy();
        }
        state.fail_waiters(|| BridgeError::ConnectionLost("ai-bridge: client chiuso".into()));
    }

    fn start_watchdog(&self, generation: u64) {
        let client = self.clone();
        let every = self.inner.config.watchdog_every;
        tokio::spawn(async move {
            let mut beat = Watchdog::new(client.now(), &client.inner.config);
            loop {
                tokio::time::sleep(every).await;
                let recycle = {
                    let mut state = client.state();
                    if state.conn.as_ref().is_none_or(|c| c.generation != generation) {
                        return;
                    }
                    let recycle = beat.recycle(client.now(), state.last_pong_at, state.last_byte_at);
                    if !recycle {
                        state.rid_seq += 1;
                        let ping = json!({ "type": "ping", "pid": std::process::id(), "rid": state.rid_seq });
                        send_locked(&state, &ping);
                    }
                    recycle
                };
                if recycle {
                    eprintln!("[AI Bridge] watchdog: né pong né byte — riciclo il socket");
                    client.socket_closed(generation);
                    return;
                }
            }
        });
    }

    /// A daemon that survived the graphical session starts CLIs that are not
    /// logged in: recycled, only when it has no turn to cut.
    pub(super) fn recycle_outside_gui(&self, pong: &Value) {
        let Some(pid) = pong.get("pid").and_then(Value::as_u64).and_then(|p| u32::try_from(p).ok()) else { return };
        if pong.get("live").and_then(Value::as_f64) != Some(0.0) {
            return;
        }
        let session = pong.get("session").and_then(Value::as_str);
        if platform::bridge_outside_gui_session(session, platform::gui_session_name) {
            eprintln!(
                "[AI Bridge] daemon {pid} outside the GUI session ({}): recycling it",
                pong.get("session").cloned().unwrap_or_default()
            );
            platform::signal_pid(pid, platform::SIGTERM);
        }
    }
}

/// `send` with the lock held: `false` when there is no socket.
pub(super) fn send_locked(state: &State, frame: &Value) -> bool {
    state.conn.as_ref().is_some_and(|c| c.tx.send(wire::line(frame)).is_ok())
}

/// The watchdog's memory between beats. A beat far later than its period
/// measures our own stall, which is taken off the bridge's silence.
pub struct Watchdog {
    every: i64,
    forgiveness: i64,
    pong_timeout: i64,
    due_at: i64,
    excused: i64,
    heard_at: i64,
}

impl Watchdog {
    pub fn new(now: i64, config: &super::ClientConfig) -> Self {
        let ms = |d: Duration| i64::try_from(d.as_millis()).unwrap_or(i64::MAX);
        Self {
            every: ms(config.watchdog_every),
            forgiveness: ms(config.stall_forgiveness),
            pong_timeout: ms(config.pong_timeout),
            due_at: now.saturating_add(ms(config.watchdog_every)),
            excused: 0,
            heard_at: 0,
        }
    }

    /// One beat: whether the socket is to be recycled.
    pub fn recycle(&mut self, now: i64, last_pong_at: i64, last_byte_at: i64) -> bool {
        let heard = last_pong_at.max(last_byte_at);
        if heard != self.heard_at {
            self.heard_at = heard;
            self.excused = 0;
        }
        let late = now.saturating_sub(self.due_at);
        if late > self.forgiveness {
            self.excused = self.excused.saturating_add(late);
        }
        self.due_at = now.saturating_add(self.every);
        errors::should_recycle_socket(now.saturating_sub(self.excused), last_pong_at, last_byte_at, self.pong_timeout)
    }
}
