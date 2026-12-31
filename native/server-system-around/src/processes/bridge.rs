//! The terminal bridge's bookkeeping: `lib/bridge-create-ack.ts`,
//! `bridge-watchdog.ts`, `pty-bridge-selection.ts` and `beat.ts`.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use tokio::sync::oneshot;
use topics_server_core::rusqlite::Connection;

pub const DEFAULT_CREATE_ACK_TIMEOUT_MS: u64 = 5000;

type Ack = Result<i64, String>;

#[derive(Default)]
struct Register {
    pending: HashMap<String, (u64, oneshot::Sender<Ack>)>,
    next: u64,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The creates waiting for the bridge to acknowledge them.
#[derive(Default, Clone)]
pub struct BridgeCreateAcks {
    inner: Arc<Mutex<Register>>,
}

impl BridgeCreateAcks {
    /// Parks until the bridge acks `id` or the timeout passes. The wait is
    /// registered here, before the future is first polled: the caller writes to
    /// the bridge after this returns. A second wait for the same id fails the first.
    pub fn wait(&self, id: &str, timeout_ms: u64) -> impl Future<Output = Ack> + Send + 'static {
        let (tx, rx) = oneshot::channel();
        let ticket = {
            let mut register = lock(&self.inner);
            register.next += 1;
            let ticket = register.next;
            if let Some((_, previous)) = register.pending.insert(id.to_string(), (ticket, tx)) {
                let _ = previous.send(Err(format!("Superseded by a newer create for session {id}")));
            }
            ticket
        };
        let inner = self.inner.clone();
        let id = id.to_string();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
        async move {
            match tokio::time::timeout_at(deadline, rx).await {
                Ok(Ok(ack)) => ack,
                // Cancelled: the caller gave up, nobody is told anything.
                Ok(Err(_)) => std::future::pending().await,
                Err(_) => {
                    let mut register = lock(&inner);
                    if register.pending.get(&id).is_some_and(|(t, _)| *t == ticket) {
                        register.pending.remove(&id);
                    }
                    Err(format!("Bridge did not ack create within {timeout_ms}ms"))
                }
            }
        }
    }

    pub fn settle(&self, id: &str, pid: i64) {
        if let Some((_, tx)) = lock(&self.inner).pending.remove(id) {
            let _ = tx.send(Ok(pid));
        }
    }

    pub fn fail(&self, id: &str, error: &str) {
        if let Some((_, tx)) = lock(&self.inner).pending.remove(id) {
            let _ = tx.send(Err(error.to_string()));
        }
    }

    /// An error the bridge did not attribute: every waiter is told.
    pub fn fail_all(&self, error: &str) {
        for (_, (_, tx)) in lock(&self.inner).pending.drain() {
            let _ = tx.send(Err(error.to_string()));
        }
    }

    pub fn cancel(&self, id: &str) {
        lock(&self.inner).pending.remove(id);
    }

    pub fn has(&self, id: &str) -> bool {
        lock(&self.inner).pending.contains_key(id)
    }

    pub fn size(&self) -> usize {
        lock(&self.inner).pending.len()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum WatchdogAction {
    Ok,
    SoftReset,
    Sigterm,
}

pub const BRIDGE_MUTE_MS: i64 = 60_000;
pub const BRIDGE_ESCALATE_MS: i64 = 30_000;

/// The verdict of one watchdog tick. `shouldRecycleSocket` (of
/// `ai-bridge-client.ts`): quiet on both clocks for longer than `mute_ms`.
pub fn bridge_watchdog_step(now: i64, last_pong_at: i64, last_byte_at: i64, armed_at: i64, mute_ms: i64, escalate_ms: i64) -> WatchdogAction {
    if !(now - last_pong_at > mute_ms && now - last_byte_at > mute_ms) {
        return WatchdogAction::Ok;
    }
    if armed_at == 0 {
        return WatchdogAction::SoftReset;
    }
    if now - armed_at >= escalate_ms {
        WatchdogAction::Sigterm
    } else {
        WatchdogAction::Ok
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PtyBridgeSelection {
    pub cmd: String,
    pub args: Vec<String>,
    pub implementation: &'static str,
    pub reason: &'static str,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct PtyBridgeInput<'a> {
    pub enabled: bool,
    pub override_path: Option<&'a str>,
    pub checkout_binary: Option<&'a str>,
    pub binary_mtime_ms: Option<f64>,
    pub newest_source_mtime_ms: Option<f64>,
    pub node_path: &'a str,
}

pub fn choose_pty_bridge_command(input: &PtyBridgeInput) -> PtyBridgeSelection {
    let rust = |path: &str, reason| PtyBridgeSelection { cmd: path.into(), args: vec![], implementation: "rust", reason, path: Some(path.into()) };
    let node = |reason| PtyBridgeSelection {
        cmd: "node".into(),
        args: vec![input.node_path.into()],
        implementation: "node",
        reason,
        path: Some(input.node_path.into()),
    };
    if let Some(path) = input.override_path.filter(|p| !p.is_empty()) {
        return rust(path, "override");
    }
    if !input.enabled {
        return node("disabled");
    }
    let (Some(binary), Some(built)) = (input.checkout_binary.filter(|b| !b.is_empty()), input.binary_mtime_ms) else { return node("notBuilt") };
    if input.newest_source_mtime_ms.is_some_and(|newest| built < newest) {
        return node("stale");
    }
    rust(binary, "checkout")
}

pub fn pty_bridge_override() -> Option<String> {
    std::env::var("TOPICS_PTY_BRIDGE_BIN").ok().filter(|v| !v.is_empty())
}

/// `statSync(path).mtimeMs`.
fn mtime_ms(path: &Path) -> Option<f64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos() as f64 / 1e6)
}

pub fn newest_file_mtime(paths: &[PathBuf]) -> Option<f64> {
    paths.iter().filter_map(|p| mtime_ms(p)).fold(None, |newest, m| Some(newest.unwrap_or(0.0).max(m)))
}

fn newest_pty_bridge_source_mtime(root: &Path) -> Option<f64> {
    let crate_dir = root.join("desktop-tauri/pty-bridge");
    let mut paths = vec![crate_dir.join("Cargo.toml"), crate_dir.join("Cargo.lock")];
    let mut dirs = vec![crate_dir.join("src")];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => dirs.push(entry.path()),
                Ok(kind) if kind.is_file() => paths.push(entry.path()),
                _ => {}
            }
        }
    }
    newest_file_mtime(&paths)
}

fn rust_pty_bridge_enabled(db: &Connection) -> bool {
    db.query_row("SELECT value FROM ui_state WHERE key = ?1", ["settings"], |r| r.get::<_, Option<String>>(0))
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .is_some_and(|s| s.get("rustPtyBridgeEnabled") == Some(&serde_json::Value::Bool(true)))
}

/// The bridge binary a checkout builds for this platform.
pub fn checkout_rust_bridge_path(root: &Path) -> Option<PathBuf> {
    let name = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", _) => "pty-bridge-universal-apple-darwin",
        ("linux", "x86_64") => "pty-bridge-x86_64-unknown-linux-gnu",
        ("windows", "x86_64") => "pty-bridge-x86_64-pc-windows-msvc.exe",
        _ => return None,
    };
    Some(root.join("desktop-tauri/src-tauri/binaries").join(name))
}

fn is_built(path: &Path) -> bool {
    let Ok(info) = std::fs::metadata(path) else { return false };
    if !info.is_file() || info.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if info.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

/// The explicit override wins; otherwise Rust requires the toggle and a fresh
/// binary. `root` is the checkout, where Bun used the folder of its own source.
pub fn resolve_pty_bridge_command(root: &Path, db: &Connection, override_path: Option<&str>) -> PtyBridgeSelection {
    let built = checkout_rust_bridge_path(root).filter(|p| is_built(p));
    let node = root.join("runtime/bridges/pty-bridge.mjs").to_string_lossy().into_owned();
    let binary = built.as_ref().map(|p| p.to_string_lossy().into_owned());
    choose_pty_bridge_command(&PtyBridgeInput {
        enabled: rust_pty_bridge_enabled(db),
        override_path,
        checkout_binary: binary.as_deref(),
        binary_mtime_ms: built.as_deref().and_then(mtime_ms),
        newest_source_mtime_ms: built.as_ref().and_then(|_| newest_pty_bridge_source_mtime(root)),
        node_path: &node,
    })
}

/// A repeating round that never overlaps itself; a failed round is logged and
/// the beat goes on. Stops when the returned handle is dropped.
pub struct Beat {
    task: tokio::task::JoinHandle<()>,
}

impl Beat {
    pub fn start<F, Fut>(label: &str, every: Duration, mut round: F) -> Beat
    where
        F: FnMut() -> Fut + Send + 'static,
        Fut: Future<Output = Result<(), String>> + Send + 'static,
    {
        let label = label.to_string();
        let task = tokio::spawn(async move {
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
            // A tick that finds the previous round still running is skipped.
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticks.tick().await;
                if let Err(error) = round().await {
                    eprintln!("[{label}] round failed: {error}");
                }
            }
        });
        Beat { task }
    }
}

impl Drop for Beat {
    fn drop(&mut self) {
        self.task.abort();
    }
}
