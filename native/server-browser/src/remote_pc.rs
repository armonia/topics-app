//! The agents' headless Chromium runs on the PC, not on the Mac
//! (`server/lib/browser-remote-pc.ts`, BROWSER-ON-PC-01).
//!
//! `pw-remote` opens a Playwright run-server on the PC behind an ssh tunnel and
//! runs our bridge (`bridge/pc-bridge.js`), which turns that into the DevTools
//! channel the engine speaks. The Mac is the fallback only when the PC cannot be
//! reached, and every such fallback is a line in the offload log.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::process::{Child, Command};

use crate::cdp::Connection;

const BRIDGE: &str = include_str!("../bridge/pc-bridge.js");

/// Common dev-server ports an agent opens on localhost. Not the Topics server
/// itself (3333: its API would become reachable from the PC).
const DEFAULT_EXPOSE: &str = "3000,3001,3002,3003,3004,3005,4173,4200,4321,5000,5173,5174,5175,6006,8000,8080,8787,8888";

/// `platform` is `std::env::consts::OS`.
pub fn enabled(env: &dyn Fn(&str) -> Option<String>, platform: &str) -> bool {
    platform == "macos" && env("TOPICS_BROWSER_ON_PC").as_deref() != Some("off") && env("NODE_ENV").as_deref() != Some("test")
}

pub fn exposed_ports(env: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    env("TOPICS_BROWSER_EXPOSE_PORTS")
        .unwrap_or_else(|| DEFAULT_EXPOSE.into())
        .split(',')
        .map(str::trim)
        .filter(|p| (2..=5).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()) && *p != "3333")
        .map(str::to_owned)
        .collect()
}

/// A loopback address the PC browser cannot reach: there `127.0.0.1` is the PC
/// itself and only the exposed ports are tunnelled back.
pub fn needs_local_engine(raw: &str, exposed: &[String]) -> bool {
    let Ok(url) = url::Url::parse(raw) else { return false };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let host = url.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    let loopback = host == "localhost" || host == "::1" || host.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| ip.octets()[0] == 127);
    loopback && url.port_or_known_default().is_some_and(|port| !exposed.contains(&port.to_string()))
}

/// How to reach the PC. `None` in [`crate::EngineConfig`] means every browser is here.
#[derive(Clone, Debug)]
pub struct RemotePc {
    pub pw_remote: PathBuf,
    /// The runtime of the bridge.
    pub bun: PathBuf,
    /// The `playwright-core` folder: its version is the one the PC serves.
    pub playwright: PathBuf,
    pub exposed: Vec<String>,
    pub log: PathBuf,
    /// How long `pw-remote` may take to hand the bridge a server.
    pub wait: Duration,
}

fn find_bun(env: &dyn Fn(&str) -> Option<String>, home: &Path) -> PathBuf {
    env("PATH")
        .into_iter()
        .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
        .chain([home.join(".bun/bin"), PathBuf::from("/opt/homebrew/bin")])
        .map(|dir| dir.join("bun"))
        .find(|bun| bun.is_file())
        .unwrap_or_else(|| PathBuf::from("bun"))
}

impl RemotePc {
    /// `root` is the checkout or release folder the server runs from.
    pub fn from_env(root: &Path) -> Option<Self> {
        let env = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
        if !enabled(&env, std::env::consts::OS) {
            return None;
        }
        Some(Self::read(&env, root))
    }

    fn read(env: &dyn Fn(&str) -> Option<String>, root: &Path) -> Self {
        let home = crate::sidecar::home_dir();
        Self {
            pw_remote: env("PW_OFFLOAD_PW_REMOTE").map(PathBuf::from).unwrap_or_else(|| home.join("bin/pw-remote")),
            bun: find_bun(env, &home),
            playwright: root.join("node_modules/playwright-core"),
            exposed: exposed_ports(env),
            log: env("PW_OFFLOAD_LOG").map(PathBuf::from).unwrap_or_else(|| home.join(".cache/offload/pw-offload.log")),
            wait: Duration::from_secs(env("TOPICS_BROWSER_PC_WAIT_S").and_then(|s| s.parse().ok()).unwrap_or(200)),
        }
    }

    fn log_file(&self) -> Option<std::fs::File> {
        std::fs::create_dir_all(self.log.parent()?).ok()?;
        std::fs::OpenOptions::new().create(true).append(true).open(&self.log).ok()
    }

    /// The log must never break a launch.
    pub fn write_log(&self, what: &str) {
        use std::io::Write;
        if let Some(mut file) = self.log_file() {
            let _ = writeln!(file, "{} topics-server {} {what}", crate::state::iso_now(), std::process::id());
        }
    }

    fn local(&self, why: &str) {
        self.write_log(&format!("LOCALE(browser agenti: {why})"));
        eprintln!("[browser] PC unreachable, launching Chromium on this machine: {why}");
    }

    /// The DevTools channel of a fresh browser on the PC, or `None` (logged) when
    /// the caller has to launch here. `args` are the browser's switches.
    #[cfg(unix)]
    pub async fn connect(&self, args: &[&str]) -> Option<(Arc<Connection>, Holder)> {
        if !self.pw_remote.exists() {
            self.local(&format!("{} assente", self.pw_remote.display()));
            return None;
        }
        if !self.playwright.join("package.json").exists() {
            self.local("playwright-core non trovato");
            return None;
        }
        let (dir, mut child) = match self.start(args) {
            Ok(started) => started,
            Err(error) => {
                self.local(&format!("pw-remote non avviato: {error}"));
                return None;
            }
        };
        let out = dir.join("endpoint.json");
        let deadline = tokio::time::Instant::now() + self.wait;
        let mut exited = None;
        let mut endpoint = None;
        while endpoint.is_none() && exited.is_none() && tokio::time::Instant::now() < deadline {
            endpoint = std::fs::read(&out).ok().and_then(|raw| serde_json::from_slice::<Value>(&raw).ok()).and_then(|v| v["ws"].as_str().map(str::to_owned));
            if endpoint.is_none() {
                exited = child.try_wait().ok().flatten().map(|status| status.code().unwrap_or(-1));
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
        let holder = Holder { child, dir };
        let Some(endpoint) = endpoint else {
            holder.stop(Duration::ZERO).await;
            let why = exited.map_or_else(|| "non pronto in tempo".into(), |code| format!("uscito {code}"));
            self.local(&format!("PC irraggiungibile, pw-remote {why}"));
            return None;
        };
        match Connection::websocket(&endpoint).await {
            Ok(connection) => {
                self.write_log("PC(browser agenti)");
                Some((connection, holder))
            }
            Err(error) => {
                holder.stop(Duration::ZERO).await;
                self.local(&format!("connect al PC fallito: {}", error.0.lines().next().unwrap_or("")));
                None
            }
        }
    }

    /// `pw-remote` exists on the Mac only.
    #[cfg(not(unix))]
    pub async fn connect(&self, _args: &[&str]) -> Option<(Arc<Connection>, Holder)> {
        None
    }

    /// `pw-remote` reads the Playwright version from `./node_modules`: an empty
    /// folder with `playwright` pointing at our copy pins the exact one.
    #[cfg(unix)]
    fn start(&self, args: &[&str]) -> std::io::Result<(PathBuf, Child)> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("topics-browser-pc-{}-{n}-{}", std::process::id(), crate::state::iso_now().replace(':', "-")));
        std::fs::create_dir_all(dir.join("node_modules"))?;
        std::os::unix::fs::symlink(&self.playwright, dir.join("node_modules/playwright"))?;
        let bridge = dir.join("bridge.js");
        std::fs::write(&bridge, BRIDGE)?;
        let stdio = || self.log_file().map_or_else(Stdio::null, Stdio::from);
        let ports = serde_json::to_string(&self.exposed)?;
        let child = Command::new(&self.pw_remote)
            .arg("--")
            .arg(&self.bun)
            .arg(&bridge)
            .arg(dir.join("endpoint.json"))
            .arg(std::process::id().to_string())
            .current_dir(&dir)
            .env("PW_EXPOSE_PORTS", if self.exposed.is_empty() { "9".to_owned() } else { self.exposed.join(",") })
            // The panel lives for hours: it must not hold the lock speed measurements wait on.
            .env("PW_REMOTE_NO_RUNLOCK", "1")
            .env("TOPICS_PC_PLAYWRIGHT", &self.playwright)
            .env("TOPICS_PC_PORTS", ports)
            .env("TOPICS_PC_ARGS", serde_json::to_string(args)?)
            .env_remove("NODE_OPTIONS")
            .stdin(Stdio::null())
            .stdout(stdio())
            .stderr(stdio())
            .process_group(0)
            .spawn()?;
        Ok((dir, child))
    }
}

/// The `pw-remote` behind one browser on the PC.
pub struct Holder {
    child: Child,
    dir: PathBuf,
}

impl Holder {
    /// Once the bridge has ended `pw-remote` ends by itself and its `EXIT` trap
    /// stops the run-server on the PC: it gets `grace` to, then a SIGTERM (never
    /// a SIGKILL, which would skip the trap).
    pub async fn stop(mut self, grace: Duration) {
        if tokio::time::timeout(grace, self.child.wait()).await.is_err() {
            #[cfg(unix)]
            if let Some(pid) = self.child.id().and_then(|p| i32::try_from(p).ok()).filter(|p| *p > 1) {
                // SAFETY: signals the process group we created for our own child.
                unsafe { libc::kill(-pid, libc::SIGTERM) };
            }
            let _ = tokio::time::timeout(Duration::from_secs(10), self.child.wait()).await;
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| pairs.iter().find(|(k, _)| *k == name).map(|(_, v)| (*v).to_owned())
    }

    #[test]
    fn only_on_the_mac_never_in_tests_off_by_env() {
        assert!(enabled(&env(&[]), "macos"));
        assert!(!enabled(&env(&[]), "linux"));
        assert!(!enabled(&env(&[("NODE_ENV", "test")]), "macos"));
        assert!(!enabled(&env(&[("TOPICS_BROWSER_ON_PC", "off")]), "macos"));
    }

    #[test]
    fn never_exposes_the_server_port_or_junk() {
        assert_eq!(exposed_ports(&env(&[("TOPICS_BROWSER_EXPOSE_PORTS", "5173, 3333,abc,8080")])), ["5173", "8080"]);
        assert!(!exposed_ports(&env(&[])).contains(&"3333".to_owned()));
    }

    #[test]
    fn a_loopback_port_the_pc_cannot_reach_needs_this_machine() {
        let exposed = exposed_ports(&env(&[]));
        for url in ["http://127.0.0.1:3535/p", "https://127.0.0.1:3333/api/media?path=a", "http://localhost/", "http://[::1]:9999/"] {
            assert!(needs_local_engine(url, &exposed), "{url}");
        }
        for url in ["http://127.0.0.1:5173/", "https://example.com:3535/", "about:blank", "not a url"] {
            assert!(!needs_local_engine(url, &exposed), "{url}");
        }
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    /// On a child process: `from_env` answers on a Mac, and reads the process
    /// environment the other tests share.
    #[test]
    fn the_offload_variables_are_read_on_a_mac() {
        if !cfg!(target_os = "macos") {
            // Elsewhere there is no PC to hand the browser to: the names are
            // checked through the same reader.
            let read = |name: &str| match name {
                "PW_OFFLOAD_PW_REMOTE" => Some("/x/pw-remote".to_string()),
                "PW_OFFLOAD_LOG" => Some("/x/offload.log".to_string()),
                "TOPICS_BROWSER_PC_WAIT_S" => Some("7".to_string()),
                _ => None,
            };
            let pc = RemotePc::read(&read, Path::new("/root"));
            assert_eq!(pc.pw_remote, PathBuf::from("/x/pw-remote"));
            assert_eq!(pc.log, PathBuf::from("/x/offload.log"));
            assert_eq!(pc.wait, Duration::from_secs(7));
            let plain = RemotePc::read(&|_| None, Path::new("/root"));
            assert!(plain.pw_remote.ends_with("bin/pw-remote") && plain.log.ends_with(".cache/offload/pw-offload.log"));
            assert_eq!(plain.wait, Duration::from_secs(200));
        }
    }
}
