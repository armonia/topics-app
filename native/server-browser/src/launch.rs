//! Finding and starting the browser we own, and taking it down.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use tokio::process::{Child, Command};
use topics_server_shared::server::low_priority;

use crate::cdp::{err, Connection};
use crate::engine::EngineResult;
use crate::remote_pc::Holder;
use crate::sidecar;

const DISABLED_FEATURES: &str = "AvoidUnnecessaryBeforeUnloadCheckSync,BoundaryEventDispatchTracksNodeRemoval,DestroyProfileOnBrowserClose,DialMediaRouteProvider,GlobalMediaControls,HttpsUpgrades,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,Translate,AutoDeElevate,RenderDocument,OptimizationHints,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion";

/// Playwright's own headless switches: rendering, timers and layout must match
/// what the pane got from `chromium.launch()`.
const PLAYWRIGHT_SWITCHES: &[&str] = &[
    "--disable-field-trial-config",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-back-forward-cache",
    "--disable-breakpad",
    "--disable-client-side-phishing-detection",
    "--disable-component-extensions-with-background-pages",
    "--disable-component-update",
    "--no-default-browser-check",
    "--disable-default-apps",
    "--disable-dev-shm-usage",
    "--disable-edgeupdater",
    "--disable-extensions",
    "--enable-features=CDPScreenshotNewSurface",
    "--allow-pre-commit-input",
    "--disable-hang-monitor",
    "--disable-ipc-flooding-protection",
    "--disable-popup-blocking",
    "--disable-prompt-on-repost",
    "--disable-renderer-backgrounding",
    "--force-color-profile=srgb",
    "--metrics-recording-only",
    "--no-first-run",
    "--password-store=basic",
    "--use-mock-keychain",
    "--no-service-autorun",
    "--export-tagged-pdf",
    "--disable-search-engine-choice-screen",
    "--unsafely-disable-devtools-self-xss-warnings",
    "--edge-skip-compat-layer-relaunch",
    "--disable-infobars",
    "--disable-sync",
    "--enable-unsafe-swiftshader",
    "--headless",
    "--hide-scrollbars",
    "--mute-audio",
    "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
    "--no-sandbox",
];

/// Where Playwright keeps the browsers it downloaded.
fn playwright_cache() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(p) = std::env::var_os("PLAYWRIGHT_BROWSERS_PATH") {
        roots.push(PathBuf::from(p));
    }
    let home = sidecar::home_dir();
    if cfg!(target_os = "macos") {
        roots.push(home.join("Library/Caches/ms-playwright"));
    } else if cfg!(windows) {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData/Local"));
        roots.push(local.join("ms-playwright"));
    } else {
        roots.push(home.join(".cache/ms-playwright"));
    }
    roots
}

/// How long a browser with nothing on it stays up before it is closed. On macOS
/// every start of a full Chrome costs WindowServer Mach ports it gives back only
/// at logout, so the process is reused for longer (BROWSER-REAP-02).
pub(crate) fn idle_browser_grace(macos: bool) -> Duration {
    Duration::from_secs(if macos { 60 * 60 } else { 5 * 60 })
}

#[cfg(test)]
mod idle_grace_tests {
    /// @covers BROWSER-REAP-02
    #[test]
    fn a_mac_keeps_the_idle_browser_for_an_hour() {
        assert_eq!(super::idle_browser_grace(true).as_secs(), 3600);
        assert_eq!(super::idle_browser_grace(false).as_secs(), 300);
    }
}

/// Newest `chromium-<rev>` build on disk.
fn cached_chromium() -> Option<PathBuf> {
    const TAILS: &[&str] = &[
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-linux64/chrome",
        "chrome-linux/chrome",
        "chrome-win64/chrome.exe",
        "chrome-win/chrome.exe",
    ];
    let mut builds: Vec<(u32, PathBuf)> = playwright_cache()
        .iter()
        .filter_map(|root| std::fs::read_dir(root).ok())
        .flat_map(|entries| entries.flatten())
        .filter_map(|e| {
            let rev = e.file_name().to_str()?.strip_prefix("chromium-")?.parse().ok()?;
            Some((rev, e.path()))
        })
        .collect();
    builds.sort_by_key(|b| std::cmp::Reverse(b.0));
    builds.iter().find_map(|(_, dir)| TAILS.iter().map(|t| dir.join(t)).find(|p| p.exists()))
}

/// Explicit path, `CHROMIUM_PATH`, Playwright's download, an installed browser.
pub fn chromium_path(explicit: Option<&Path>) -> EngineResult<PathBuf> {
    if let Some(p) = explicit {
        return Ok(p.to_path_buf());
    }
    if let Some(p) = std::env::var_os("CHROMIUM_PATH").filter(|p| !p.is_empty()) {
        return Ok(PathBuf::from(p));
    }
    if let Some(p) = cached_chromium() {
        return Ok(p);
    }
    sidecar::discover_engines()
        .first()
        .map(|e| e.executable_path.clone())
        .ok_or_else(|| err("Chromium executable not found. Tried:\n  env CHROMIUM_PATH\n  playwright cache\n  installed browsers"))
}

/// A browser process of ours and the connection to it.
pub struct Launched {
    pub connection: Arc<Connection>,
    child: tokio::sync::Mutex<Option<Child>>,
    pid: Option<u32>,
    /// Whether its processes are in the background band now.
    pub background: AtomicBool,
    profile: PathBuf,
    /// Set for a browser on the PC (`remote_pc.rs`): no process of it is here.
    holder: tokio::sync::Mutex<Option<Holder>>,
}

fn fresh_profile_dir() -> EngineResult<PathBuf> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("topics-chromium-{}-{nanos}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| err(format!("cannot create the browser profile: {e}")))?;
    Ok(dir)
}

impl Launched {
    /// `extra` carries the CDP port and the owner mark.
    pub async fn start(executable: &Path, extra: &[String]) -> EngineResult<Arc<Self>> {
        let profile = fresh_profile_dir()?;
        let mut cmd = Command::new(executable);
        cmd.args(PLAYWRIGHT_SWITCHES)
            .arg(format!("--disable-features={DISABLED_FEATURES}"))
            .arg(format!("--user-data-dir={}", profile.display()))
            .args(extra)
            .arg("--no-startup-window")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .kill_on_drop(true);
        let started = start_with_transport(cmd).await;
        let (child, connection) = match started {
            Ok(v) => v,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&profile);
                return Err(e);
            }
        };
        let launched = Arc::new(Self { pid: child.id(), background: Default::default(), connection, child: tokio::sync::Mutex::new(Some(child)), profile, holder: Default::default() });
        // On a node only agents drive it, and it must stay below the service that answers the origin.
        if std::env::var("TOPICS_NODE_SERVICE").as_deref() == Ok("1") {
            if let Some(pid) = launched.pid {
                low_priority::lower_priority(pid.into(), low_priority::platform(), low_priority::knobs());
            }
        }
        // The first answer proves the browser is up.
        match tokio::time::timeout(Duration::from_secs(30), launched.connection.call(None, "Browser.getVersion", serde_json::json!({}))).await {
            Ok(Ok(_)) => Ok(launched),
            _ => {
                launched.close().await;
                Err(err(format!("launch: {} did not answer on its DevTools channel", executable.display())))
            }
        }
    }

    pub fn remote(connection: Arc<Connection>, holder: Holder) -> Arc<Self> {
        Arc::new(Self { connection, child: Default::default(), pid: None, background: Default::default(), profile: PathBuf::new(), holder: tokio::sync::Mutex::new(Some(holder)) })
    }

    pub fn is_on_pc(&self) -> bool {
        self.profile.as_os_str().is_empty()
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn is_connected(&self) -> bool {
        !self.connection.is_closed()
    }

    /// Ask it to quit, then make sure the whole process group is gone.
    pub async fn close(&self) {
        if let Some(holder) = self.holder.lock().await.take() {
            // The bridge closes the browser and ends when its only caller hangs up.
            self.connection.close();
            holder.stop(Duration::from_secs(10)).await;
            return;
        }
        let Some(mut child) = self.child.lock().await.take() else { return };
        let _ = tokio::time::timeout(Duration::from_secs(5), self.connection.call(None, "Browser.close", serde_json::json!({}))).await;
        self.connection.close();
        if tokio::time::timeout(Duration::from_secs(5), child.wait()).await.is_err() {
            let _ = child.start_kill();
        }
        kill_tree(self.pid);
        let _ = child.wait().await;
        // Helpers release the profile a moment after the parent exits.
        for _ in 0..50 {
            if std::fs::remove_dir_all(&self.profile).is_ok() || !self.profile.exists() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

#[cfg(unix)]
fn kill_tree(pid: Option<u32>) {
    if let Some(pid) = pid.and_then(|p| i32::try_from(p).ok()).filter(|p| *p > 1) {
        // SAFETY: signals the process group we created for our own child.
        unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
}

#[cfg(not(unix))]
fn kill_tree(pid: Option<u32>) {
    if let Some(pid) = pid {
        let _ = std::process::Command::new("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
}

/// `--remote-debugging-pipe`: the browser reads commands on fd 3 and writes on fd 4.
#[cfg(unix)]
async fn start_with_transport(mut cmd: Command) -> EngineResult<(Child, Arc<Connection>)> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    fn pipe() -> EngineResult<(OwnedFd, OwnedFd)> {
        let mut fds = [0i32; 2];
        // SAFETY: `fds` has room for the two descriptors; each is owned once below.
        unsafe {
            if libc::pipe(fds.as_mut_ptr()) != 0 {
                return Err(err("cannot create the debugging pipe"));
            }
            for fd in fds {
                libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
            }
            Ok((OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])))
        }
    }

    let (their_read, our_write) = pipe()?;
    let (our_read, their_write) = pipe()?;
    let (r, w) = (their_read.as_raw_fd(), their_write.as_raw_fd());
    cmd.arg("--remote-debugging-pipe").stderr(Stdio::null()).process_group(0);
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        cmd.pre_exec(move || {
            // Move both above the target range first, so neither dup2 clobbers the other.
            let r = libc::fcntl(r, libc::F_DUPFD_CLOEXEC, 10);
            let w = libc::fcntl(w, libc::F_DUPFD_CLOEXEC, 10);
            if r < 0 || w < 0 || libc::dup2(r, 3) < 0 || libc::dup2(w, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = cmd.spawn().map_err(|e| err(format!("launch: {e}")))?;
    drop((their_read, their_write));
    Ok((child, Connection::pipe(our_write.into(), our_read.into())))
}

/// Without a pipe the browser prints its WebSocket endpoint on stderr.
#[cfg(not(unix))]
async fn start_with_transport(mut cmd: Command) -> EngineResult<(Child, Arc<Connection>)> {
    use tokio::io::{AsyncBufReadExt, BufReader};

    if !cmd.as_std().get_args().any(|a| a.to_string_lossy().starts_with("--remote-debugging-port=")) {
        cmd.arg("--remote-debugging-port=0");
    }
    cmd.stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| err(format!("launch: {e}")))?;
    let stderr = child.stderr.take().ok_or_else(|| err("launch: no stderr"))?;
    let mut lines = BufReader::new(stderr).lines();
    let endpoint = tokio::time::timeout(Duration::from_secs(30), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some((_, url)) = line.split_once("DevTools listening on ") {
                return Some(url.trim().to_owned());
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| err("launch: no DevTools endpoint"))?;
    // Keep draining so the browser never blocks on a full pipe.
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    let connection = Connection::websocket(&endpoint).await?;
    Ok((child, connection))
}
