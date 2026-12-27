//! `turn-host-binary.ts`: where the turn host is, and the check at boot that it
//! is there and runs.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::watch;
use topics_server_core::js;

use crate::api::AbortSignal;

const INSTALL_HINT: &str = "install Topics again: this file is part of the app";
const BUILD_HINT: &str = "build it with `bash scripts/ensure-turn-host.sh` in the Topics checkout (it needs Rust, https://rustup.rs), or point TOPICS_TURN_HOST_BIN at one";

pub const BROKER_OFF_MESSAGE: &str = "The turn could not start: this server runs with TOPICS_AI_BRIDGE=0, which turns off the process that hosts the turns. Remove it and restart the server.";

/// A first build on a loaded machine takes minutes; past this the turns waiting fail.
const BUILD_DEADLINE: Duration = Duration::from_secs(20 * 60);

/// What the lookup reads from the machine.
#[derive(Debug, Clone)]
pub struct Lookup {
    /// The source tree: the checkout or release the server runs from.
    pub tree: PathBuf,
    /// The running executable.
    pub exec_path: PathBuf,
    pub windows: bool,
}

impl Lookup {
    pub fn here(tree: PathBuf) -> Self {
        Self { tree, exec_path: std::env::current_exe().unwrap_or_default(), windows: cfg!(windows) }
    }
}

fn ensure_script(tree: &Path) -> PathBuf {
    tree.join("scripts/ensure-turn-host.sh")
}

/// In a checkout the sources are there to build from; an installed app has none.
fn how_to_fix(tree: &Path) -> &'static str {
    if ensure_script(tree).exists() {
        BUILD_HINT
    } else {
        INSTALL_HINT
    }
}

/// `TOPICS_TURN_HOST_BIN`; `turn-host` beside the running executable; the
/// release build next to the sources.
pub fn turn_host_binary(env: &BTreeMap<String, String>, lookup: &Lookup) -> String {
    if let Some(bin) = env.get("TOPICS_TURN_HOST_BIN").filter(|b| !b.is_empty()) {
        return bin.clone();
    }
    let name = if lookup.windows { "turn-host.exe" } else { "turn-host" };
    let beside = lookup.exec_path.parent().unwrap_or(Path::new(".")).join(name);
    let path = if beside.exists() || !ensure_script(&lookup.tree).exists() {
        beside
    } else {
        lookup.tree.join("native/turn-host/target/release").join(name)
    };
    path.to_string_lossy().into_owned()
}

pub fn missing_host_message(bin: &str, tree: &Path) -> String {
    format!("The turn could not start: the turn host binary is missing at {bin}. To fix it, {}.", how_to_fix(tree))
}

pub fn host_spawn_failed_message(bin: &str, detail: &str, tree: &Path) -> String {
    format!("The turn could not start: the turn host at {bin} did not run ({detail}). To fix it, {}.", how_to_fix(tree))
}

/// The binary of one server: the lookup and the build `boot` may be running.
pub struct TurnHost {
    pub lookup: Lookup,
    /// Flips to `true` when the build in course ends.
    building: Mutex<Option<watch::Receiver<bool>>>,
}

impl TurnHost {
    pub fn new(lookup: Lookup) -> Self {
        Self { lookup, building: Mutex::new(None) }
    }

    fn build_in_course(&self) -> Option<watch::Receiver<bool>> {
        self.building.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// `requireTurnHost`: the binary to start a turn with, or why there is none.
    pub async fn require(&self, env: &BTreeMap<String, String>, signal: Option<&AbortSignal>) -> Result<String, String> {
        let bin = turn_host_binary(env, &self.lookup);
        if !Path::new(&bin).exists() {
            if let Some(mut building) = self.build_in_course() {
                let stopped = async {
                    match signal {
                        Some(signal) => signal.cancelled().await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    _ = building.wait_for(|done| *done) => {}
                    () = stopped => {}
                }
            }
        }
        if !Path::new(&bin).exists() {
            return Err(missing_host_message(&bin, &self.lookup.tree));
        }
        Ok(bin)
    }

    /// `bootTurnHost`: builds the binary when this tree's is missing or older
    /// than its sources, then checks that it runs. `own_tree` is a tree named
    /// by the caller, whose build wins over the lookup.
    pub async fn boot(&self, env: &BTreeMap<String, String>, own_tree: bool) -> bool {
        let tree = &self.lookup.tree;
        let own = tree.join("native/turn-host/target/release/turn-host").to_string_lossy().into_owned();
        let named = env.get("TOPICS_TURN_HOST_BIN").is_some_and(|b| !b.is_empty());
        let bin = if own_tree && !named { own.clone() } else { turn_host_binary(env, &self.lookup) };
        let script = ensure_script(tree);
        if bin == own && !self.lookup.windows && script.exists() {
            if !Path::new(&bin).exists() {
                eprintln!("[turn-host] the binary is missing at {bin}: building it now, native turns wait for it");
            }
            let (done, waiting) = watch::channel(false);
            *self.building.lock().unwrap_or_else(PoisonError::into_inner) = Some(waiting);
            run_ensure_script(&script, tree).await;
            let _ = done.send(true);
            *self.building.lock().unwrap_or_else(PoisonError::into_inner) = None;
        }
        let exists = Path::new(&bin).exists();
        let why = if exists { probe_turn_host(&bin, Duration::from_secs(15)).await } else { None };
        if !exists || why.is_some() {
            let reason = match why {
                Some(why) => host_spawn_failed_message(&bin, &why, &self.lookup.tree),
                None => missing_host_message(&bin, &self.lookup.tree),
            };
            eprintln!("[turn-host] NATIVE TURNS CANNOT START, every one will fail in its chat. {reason}");
            return false;
        }
        println!("[turn-host] ready: {bin}");
        true
    }
}

/// The message of Bun's spawn error.
fn spawn_error(bin: &str, error: &std::io::Error) -> String {
    #[cfg(unix)]
    {
        let known = match error.raw_os_error() {
            Some(libc::ENOENT) => Some(("ENOENT", "no such file or directory")),
            Some(libc::EACCES) => Some(("EACCES", "permission denied")),
            Some(libc::ENOEXEC) => Some(("ENOEXEC", "exec format error")),
            Some(libc::EPERM) => Some(("EPERM", "operation not permitted")),
            _ => None,
        };
        if let Some((code, what)) = known {
            return format!("{code}: {what}, posix_spawn '{bin}'");
        }
    }
    error.to_string()
}

fn exit_name(status: std::process::ExitStatus) -> String {
    if let Some(code) = status.code() {
        return code.to_string();
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        match status.signal() {
            Some(libc::SIGKILL) => return "SIGKILL".into(),
            Some(libc::SIGTERM) => return "SIGTERM".into(),
            Some(libc::SIGSEGV) => return "SIGSEGV".into(),
            Some(libc::SIGABRT) => return "SIGABRT".into(),
            Some(signal) => return signal.to_string(),
            None => {}
        }
    }
    "null".into()
}

/// The reason `bin` does not work, or `None`: started as the broker starts it,
/// with its stdin closed at once, a working host exits 0.
pub async fn probe_turn_host(bin: &str, timeout: Duration) -> Option<String> {
    let child = Command::new(bin).arg("--pool").stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true).spawn();
    let mut child = match child {
        Ok(child) => child,
        Err(error) => return Some(spawn_error(bin, &error)),
    };
    drop(child.stdin.take());
    let mut said = Vec::new();
    let run = async {
        if let Some(mut stderr) = child.stderr.take() {
            let mut chunk = [0u8; 4096];
            while let Ok(n) = stderr.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                said.extend_from_slice(chunk.get(..n).unwrap_or_default());
                let extra = said.len().saturating_sub(4096);
                said.drain(..extra);
            }
        }
        child.wait().await
    };
    let status = match tokio::time::timeout(timeout, run).await {
        Err(_) => return Some(format!("it did not exit within {} s", js::number(timeout.as_millis() as f64 / 1000.0))),
        Ok(Err(error)) => return Some(error.to_string()),
        Ok(Ok(status)) => status,
    };
    if status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&said).into_owned();
    let tail = crate::engine::text::tail_units(&text, 300).trim();
    let said = if tail.is_empty() { String::new() } else { format!(": {tail}") };
    Some(format!("it exited {}{said}", exit_name(status)))
}

async fn run_ensure_script(script: &Path, tree: &Path) {
    // The script's stdout goes to the server's own.
    let child = Command::new("/bin/bash").arg(script).arg(tree).stdin(Stdio::null()).kill_on_drop(true).spawn();
    match child {
        Ok(mut child) => {
            let _ = tokio::time::timeout(BUILD_DEADLINE, child.wait()).await;
        }
        Err(error) => eprintln!("[turn-host] {} did not run: {error}", script.display()),
    }
}
