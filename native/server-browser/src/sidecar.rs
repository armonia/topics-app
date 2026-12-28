//! The `chromium` engine: a user-installed Chromium with its own profile and
//! extensions, shared by the panes that switch to it and driven over CDP.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::process::{Child, Command};

use crate::cdp::{err, lock};
use crate::engine::EngineResult;
use crate::sweep;

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq)]
pub struct InstalledEngine {
    pub id: &'static str,
    pub name: &'static str,
    pub executable_path: PathBuf,
}

fn candidates() -> Vec<(&'static str, &'static str, Vec<PathBuf>)> {
    let home = home_dir();
    if cfg!(target_os = "macos") {
        [
            ("helium", "Helium", "Helium", "Helium"),
            ("chrome", "Google Chrome", "Google Chrome", "Google Chrome"),
            ("edge", "Microsoft Edge", "Microsoft Edge", "Microsoft Edge"),
            ("brave", "Brave", "Brave Browser", "Brave Browser"),
            ("dia", "Dia", "Dia", "Dia"),
            ("arc", "Arc", "Arc", "Arc"),
            ("vivaldi", "Vivaldi", "Vivaldi", "Vivaldi"),
            ("chromium", "Chromium", "Chromium", "Chromium"),
        ]
        .into_iter()
        .map(|(id, name, app, bin)| {
            let rel = format!("{app}.app/Contents/MacOS/{bin}");
            (id, name, vec![Path::new("/Applications").join(&rel), home.join("Applications").join(&rel)])
        })
        .collect()
    } else if cfg!(windows) {
        let roots = windows_roots(&home);
        [
            ("helium", "Helium", "Helium/Application/helium.exe"),
            ("chrome", "Google Chrome", "Google/Chrome/Application/chrome.exe"),
            ("edge", "Microsoft Edge", "Microsoft/Edge/Application/msedge.exe"),
            ("brave", "Brave", "BraveSoftware/Brave-Browser/Application/brave.exe"),
            ("vivaldi", "Vivaldi", "Vivaldi/Application/vivaldi.exe"),
            ("chromium", "Chromium", "Chromium/Application/chrome.exe"),
        ]
        .into_iter()
        .map(|(id, name, rel)| (id, name, roots.iter().map(|r| r.join(rel)).collect()))
        .collect()
    } else {
        let bins: [(&str, &str, &[&str]); 6] = [
            ("chrome", "Google Chrome", &["google-chrome", "google-chrome-stable"]),
            ("helium", "Helium", &["helium", "helium-browser"]),
            ("edge", "Microsoft Edge", &["microsoft-edge", "microsoft-edge-stable"]),
            ("brave", "Brave", &["brave-browser", "brave"]),
            ("vivaldi", "Vivaldi", &["vivaldi", "vivaldi-stable"]),
            ("chromium", "Chromium", &["chromium", "chromium-browser"]),
        ];
        bins.into_iter()
            .map(|(id, name, names)| {
                let paths = names.iter().flat_map(|n| ["/usr/bin", "/usr/local/bin", "/snap/bin"].into_iter().map(move |d| Path::new(d).join(n))).collect();
                (id, name, paths)
            })
            .collect()
    }
}

/// Where Windows installs a browser, for everybody or for one person.
fn windows_roots(home: &Path) -> [PathBuf; 3] {
    let var = |k: &str, fallback: PathBuf| std::env::var_os(k).map(PathBuf::from).unwrap_or(fallback);
    [
        var("PROGRAMFILES", PathBuf::from("C:\\Program Files")),
        var("PROGRAMFILES(X86)", PathBuf::from("C:\\Program Files (x86)")),
        var("LOCALAPPDATA", home.join("AppData").join("Local")),
    ]
}

pub fn discover_engines() -> Vec<InstalledEngine> {
    let mut seen = HashSet::new();
    candidates()
        .into_iter()
        .filter_map(|(id, name, paths)| {
            let hit = paths.into_iter().find(|p| p.exists())?;
            seen.insert(hit.clone()).then_some(InstalledEngine { id, name, executable_path: hit })
        })
        .collect()
}

// ── Extensions loaded into the sidecar ──────────────────────────────────────

pub const MAX_SIDECAR_EXTENSIONS: usize = 2;
/// Measured to make startup miss the CDP deadline on its own.
const SLOW_EXTENSIONS: &[&str] = &["cfhdojbkjhnklbpkdaibdccddilifddb"];

#[derive(Debug, Clone, PartialEq)]
pub struct Extension {
    pub id: String,
    pub version: String,
    pub path: PathBuf,
}

fn version_parts(v: &str) -> Vec<u64> {
    v.split('.').map(|n| n.chars().take_while(char::is_ascii_digit).collect::<String>().parse().unwrap_or(0)).collect()
}

fn version_gte(a: &str, b: &str) -> bool {
    let (mut a, mut b) = (version_parts(a), version_parts(b));
    let len = a.len().max(b.len());
    a.resize(len, 0);
    b.resize(len, 0);
    a >= b
}

fn unpacked_extensions(dir: &Path) -> Vec<Extension> {
    let names = |d: &Path| -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(d).into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
        v.sort();
        v
    };
    names(dir)
        .into_iter()
        .filter(|id| id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b)))
        .filter_map(|id| {
            let id_dir = dir.join(&id);
            let mut best: Option<(String, PathBuf)> = None;
            for v in names(&id_dir) {
                let path = id_dir.join(&v);
                if !path.join("manifest.json").is_file() {
                    continue;
                }
                if best.as_ref().is_none_or(|b| version_gte(&v, &b.0)) {
                    best = Some((v, path));
                }
            }
            best.map(|(version, path)| Extension { id, version, path })
        })
        .collect()
}

pub fn extension_dirs(home: &Path) -> Vec<PathBuf> {
    let rels: &[&str] = if cfg!(target_os = "macos") {
        &[
            "Library/Application Support/Google/Chrome/Default/Extensions",
            "Library/Application Support/Microsoft Edge/Default/Extensions",
            "Library/Application Support/BraveSoftware/Brave-Browser/Default/Extensions",
            "Library/Application Support/Dia/Default/Extensions",
            "Library/Application Support/Dia/User Data/Default/Extensions",
        ]
    } else if cfg!(windows) {
        &[
            "AppData/Local/Google/Chrome/User Data/Default/Extensions",
            "AppData/Local/Microsoft/Edge/User Data/Default/Extensions",
            "AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions",
        ]
    } else {
        &[".config/google-chrome/Default/Extensions", ".config/microsoft-edge/Default/Extensions", ".config/BraveSoftware/Brave-Browser/Default/Extensions"]
    };
    rels.iter().map(|r| home.join(r)).collect()
}

/// First profile wins on an id clash; at most two, slow ones left out.
pub fn pick_extensions(dirs: &[PathBuf]) -> Vec<Extension> {
    let mut seen = HashSet::new();
    dirs.iter()
        .flat_map(|d| unpacked_extensions(d))
        .filter(|e| seen.insert(e.id.clone()))
        .filter(|e| !SLOW_EXTENSIONS.contains(&e.id.as_str()))
        .take(MAX_SIDECAR_EXTENSIONS)
        .collect()
}

// ── The shared process, reference counted ───────────────────────────────────

struct Running {
    endpoint: String,
    child: Child,
}

#[derive(Default)]
struct Count {
    refs: u32,
    /// Bumped by every acquire, so a pending idle reap knows it was overtaken.
    epoch: u64,
}

pub struct Sidecar {
    user_data_dir: PathBuf,
    port: u16,
    idle_grace: Duration,
    count: Mutex<Count>,
    running: tokio::sync::Mutex<Option<Running>>,
    /// Why the last launch failed, and when; cleared by one that works.
    last_failure: Mutex<Option<(String, String)>>,
}

impl Sidecar {
    pub fn new(user_data_dir: PathBuf) -> Arc<Self> {
        Arc::new(Self { user_data_dir, port: 19333, idle_grace: Duration::from_secs(8), count: Mutex::default(), running: Default::default(), last_failure: Mutex::default() })
    }

    pub async fn acquire(self: &Arc<Self>) -> EngineResult<String> {
        {
            let mut c = lock(&self.count);
            c.refs += 1;
            c.epoch += 1;
        }
        let mut running = self.running.lock().await;
        if let Some(r) = running.as_ref() {
            return Ok(r.endpoint.clone());
        }
        let launched = self.launch().await;
        *lock(&self.last_failure) = launched.as_ref().err().map(|e| (e.to_string(), topics_server_core::js::iso_time(topics_server_core::js::now_ms())));
        match launched {
            Ok(r) => {
                let endpoint = r.endpoint.clone();
                *running = Some(r);
                Ok(endpoint)
            }
            Err(e) => {
                let mut c = lock(&self.count);
                c.refs = c.refs.saturating_sub(1);
                Err(e)
            }
        }
    }

    /// Whether the engine is up, and the failure of the last launch.
    pub fn status(&self) -> (bool, Option<(String, String)>) {
        let running = self.running.try_lock().is_ok_and(|running| running.is_some());
        (running, lock(&self.last_failure).clone())
    }

    pub fn release(self: &Arc<Self>) {
        let epoch = {
            let mut c = lock(&self.count);
            c.refs = c.refs.saturating_sub(1);
            if c.refs > 0 {
                return;
            }
            c.epoch
        };
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(me.idle_grace).await;
            let mut running = me.running.lock().await;
            let still_idle = {
                let c = lock(&me.count);
                c.refs == 0 && c.epoch == epoch
            };
            if still_idle {
                stop(running.take()).await;
            }
        });
    }

    pub async fn dispose(&self) {
        lock(&self.count).refs = 0;
        stop(self.running.lock().await.take()).await;
    }

    async fn launch(&self) -> EngineResult<Running> {
        let engine = discover_engines()
            .into_iter()
            .next()
            .ok_or_else(|| err("No Chromium-family browser found. Install Chrome, Edge, Brave, or Chromium to use the Chromium engine."))?;
        let mut cmd = Command::new(&engine.executable_path);
        cmd.arg(format!("--remote-debugging-port={}", self.port))
            .arg(format!("--user-data-dir={}", self.user_data_dir.display()))
            .args(["--no-first-run", "--no-default-browser-check", "--use-mock-keychain"])
            .arg(sweep::mark_arg(sweep::Role::Sidecar, std::process::id()));
        let extensions = pick_extensions(&extension_dirs(&home_dir()));
        if !extensions.is_empty() {
            let list: Vec<String> = extensions.iter().map(|e| e.path.display().to_string()).collect();
            cmd.arg(format!("--load-extension={}", list.join(",")));
        }
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
        let mut child = cmd.spawn().map_err(|e| err(format!("cannot start {} ({}): {e}", engine.name, engine.executable_path.display())))?;
        match wait_for_endpoint(self.port, &mut child, engine.name).await {
            Ok(endpoint) => Ok(Running { endpoint, child }),
            Err(e) => {
                kill_by_profile(&self.user_data_dir, child.id());
                stop(Some(Running { endpoint: String::new(), child })).await;
                Err(e)
            }
        }
    }
}

async fn stop(running: Option<Running>) {
    if let Some(mut r) = running {
        let _ = r.child.start_kill();
        let _ = r.child.wait().await;
    }
}

/// Helpers that share the sidecar's profile and descend from the process we
/// spawned: a failed start must not leave them behind.
fn kill_by_profile(dir: &Path, own_pid: Option<u32>) {
    let (Some(own), Some(ps)) = (own_pid, sweep::ps_snapshot()) else { return };
    let rows = sweep::parse_snapshot(&ps);
    let parent: HashMap<u32, u32> = rows.iter().map(|r| (r.pid, r.ppid)).collect();
    let dir = dir.display().to_string();
    for row in &rows {
        if row.pid == std::process::id() || sweep::user_data_dir_of(&row.command).as_deref() != Some(dir.as_str()) {
            continue;
        }
        let mut cur = Some(row.pid);
        for _ in 0..12 {
            match cur {
                Some(p) if p == own => {
                    sweep::kill_pid(row.pid);
                    break;
                }
                Some(p) if p > 1 => cur = parent.get(&p).copied(),
                _ => break,
            }
        }
    }
}

/// Does the process listening on `port` belong to `pid`? `None` when unknown.
fn port_owned_by(port: u16, pid: u32) -> Option<bool> {
    if cfg!(windows) {
        return None;
    }
    let out = std::process::Command::new("lsof").args(["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-t"]).stderr(Stdio::null()).output().ok()?;
    let holders: Vec<u32> = String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.trim().parse().ok()).filter(|p| *p > 0).collect();
    if !out.status.success() || holders.is_empty() {
        return None;
    }
    if holders.len() > 1 {
        return Some(false);
    }
    if holders[0] == pid {
        return Some(true);
    }
    let parent: HashMap<u32, u32> = sweep::parse_snapshot(&sweep::ps_snapshot()?).into_iter().map(|r| (r.pid, r.ppid)).collect();
    let mut cur = holders[0];
    for _ in 0..12 {
        if cur == pid {
            return Some(true);
        }
        match parent.get(&cur) {
            Some(&p) if p > 1 => cur = p,
            _ => break,
        }
    }
    Some(false)
}

/// A loaded machine gets up to twice the base wait.
fn cdp_wait() -> Duration {
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
    let load = std::fs::read_to_string("/proc/loadavg").ok().and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok()).unwrap_or(0.0);
    let per_core = load / cores.max(1.0);
    let factor = if per_core <= 0.5 { 1.0 } else { (1.0 + per_core).min(2.0) };
    Duration::from_secs_f64(30.0 * factor)
}

/// `GET /json/version` on loopback, without an HTTP client dependency.
async fn debugger_url(port: u16) -> Option<String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let exchange = async {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.ok()?;
        s.write_all(format!("GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").as_bytes()).await.ok()?;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = s.read(&mut chunk).await.ok()?;
            buf.extend_from_slice(&chunk[..n]);
            let text = String::from_utf8_lossy(&buf);
            if let Some((head, body)) = text.split_once("\r\n\r\n") {
                if !head.starts_with("HTTP/1.1 200") {
                    return None;
                }
                if let Ok(v) = serde_json::from_str::<Value>(body) {
                    return v.get("webSocketDebuggerUrl")?.as_str().map(str::to_owned);
                }
            }
            if n == 0 || buf.len() > 64 * 1024 {
                return None;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(3), exchange).await.ok().flatten()
}

async fn wait_for_endpoint(port: u16, child: &mut Child, name: &str) -> EngineResult<String> {
    let pid = child.id().unwrap_or(0);
    let wait = cdp_wait();
    let deadline = Instant::now() + wait;
    let mut foreign = false;
    while Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(err(format!("{name} exited before exposing CDP (code {}, signal -)", status.code().map_or("-".into(), |c| c.to_string()))));
        }
        if let Some(url) = debugger_url(port).await {
            if port_owned_by(port, pid) != Some(false) {
                return Ok(url);
            }
            foreign = true;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    Err(err(if foreign {
        format!("Port {port} is answering DevTools, but the process holding it is not the browser this sidecar spawned (pid {pid}). Refusing to drive a browser that belongs to somebody else: close whatever is using that port, or pass a different one.")
    } else {
        format!("Chromium sidecar did not expose a CDP endpoint on port {port} within {}ms", wait.as_millis())
    }))
}

// ── Which engine each pane is on ────────────────────────────────────────────

/// The registry of `browser-engine-registry.ts`: a context is `native` unless
/// switched, and every `chromium` context holds one reference on the sidecar.
pub struct EngineRegistry {
    pub sidecar: Arc<Sidecar>,
    entries: Mutex<HashMap<String, String>>,
}

impl EngineRegistry {
    pub fn new(sidecar: Arc<Sidecar>) -> Self {
        Self { sidecar, entries: Mutex::default() }
    }

    /// `(engine, cdp endpoint)`.
    pub fn state(&self, context_id: &str) -> (&'static str, Option<String>) {
        match lock(&self.entries).get(context_id) {
            Some(endpoint) => ("chromium", Some(endpoint.clone())),
            None => ("native", None),
        }
    }

    pub async fn switch_to_chromium(&self, context_id: &str) -> EngineResult<String> {
        if let Some(endpoint) = self.state(context_id).1 {
            return Ok(endpoint);
        }
        let endpoint = self.sidecar.acquire().await?;
        lock(&self.entries).insert(context_id.to_owned(), endpoint.clone());
        Ok(endpoint)
    }

    /// Back to `native`, or the context is gone.
    pub fn release(&self, context_id: &str) {
        if lock(&self.entries).remove(context_id).is_some() {
            self.sidecar.release();
        }
    }

    pub fn list_chromium(&self) -> Vec<String> {
        lock(&self.entries).keys().cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extensions_newest_version_capped_and_slow_left_out() {
        let dir = std::env::temp_dir().join(format!("topics-ext-{}", std::process::id()));
        for (id, v) in [("a", "1.9"), ("a", "1.10"), ("b", "1"), ("c", "1")] {
            let p = dir.join(id.repeat(32)).join(v);
            std::fs::create_dir_all(&p).unwrap();
            std::fs::write(p.join("manifest.json"), "{}").unwrap();
        }
        let got = pick_extensions(std::slice::from_ref(&dir));
        assert_eq!(got.iter().map(|e| e.version.as_str()).collect::<Vec<_>>(), ["1.10", "1"]);
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn windows_browsers_are_looked_for_where_the_system_says() {
        std::env::set_var("PROGRAMFILES", "/moved/programs");
        assert_eq!(windows_roots(Path::new("/h"))[0], PathBuf::from("/moved/programs"));
        std::env::remove_var("PROGRAMFILES");
        assert_eq!(windows_roots(Path::new("/h"))[0], PathBuf::from("C:\\Program Files"));
    }
}
