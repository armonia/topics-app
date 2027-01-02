//! The engine of the preview photo: Playwright WebKit (KANBAN-119), driven by a
//! small script that Node, or Bun, runs next to the server. The rules of the
//! capture (one browser, idle close, one install) are `server-review`'s.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;
use topics_server_agents_around::machine::playwright_loader::{install_with_bun, PlaywrightLoader, PLAYWRIGHT_CORE_VERSION};
use topics_server_review::ports::preview as pv;
use topics_server_review::preview::api as preview_api;

const DRIVER: &str = include_str!("webkit_driver.js");
/// Past any deadline of the page itself: a driver that stopped answering.
const ANSWER: Duration = Duration::from_secs(60);

type Waiting = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// One running driver with its browser.
pub(crate) struct Driver {
    stdin: tokio::sync::Mutex<ChildStdin>,
    waiting: Waiting,
    alive: Arc<AtomicBool>,
    asked: AtomicU64,
    child: Mutex<Option<Child>>,
}

impl Driver {
    fn start(runtimes: &[String], package_dir: &std::path::Path) -> pv::HostResult<Self> {
        let mut child = runtimes
            .iter()
            .find_map(|runtime| {
                Command::new(runtime)
                    .args(["-e", DRIVER])
                    .env("TOPICS_PLAYWRIGHT_DIR", package_dir)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::inherit())
                    .kill_on_drop(true)
                    .spawn()
                    .ok()
            })
            .ok_or_else(|| pv::HostError(format!("no JavaScript runtime for the capture browser ({})", runtimes.join(", "))))?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            return Err(pv::HostError("the capture driver has no pipes".into()));
        };
        let (waiting, alive) = (Waiting::default(), Arc::new(AtomicBool::new(true)));
        let (answers, up) = (waiting.clone(), alive.clone());
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(mut answer) = serde_json::from_str::<Value>(&line) else { continue };
                if answer["gone"] == json!(true) {
                    up.store(false, Ordering::SeqCst);
                }
                let Some(asked) = answer["id"].as_u64().and_then(|id| lock(&answers).remove(&id)) else { continue };
                let said = match answer["error"].as_str() {
                    Some(error) => Err(error.to_string()),
                    None => Ok(answer["value"].take()),
                };
                let _ = asked.send(said);
            }
            up.store(false, Ordering::SeqCst);
            // Nobody will answer what is still waiting.
            lock(&answers).clear();
        });
        Ok(Self { stdin: tokio::sync::Mutex::new(stdin), waiting, alive, asked: AtomicU64::new(0), child: Mutex::new(Some(child)) })
    }

    async fn ask(&self, op: &str, args: Value) -> pv::HostResult<Value> {
        let id = self.asked.fetch_add(1, Ordering::SeqCst) + 1;
        let (tell, answer) = oneshot::channel();
        lock(&self.waiting).insert(id, tell);
        let line = format!("{}\n", json!({ "id": id, "op": op, "args": args }));
        let written = self.stdin.lock().await.write_all(line.as_bytes()).await;
        written.map_err(|e| pv::HostError(format!("the capture driver is gone: {e}")))?;
        match tokio::time::timeout(ANSWER, answer).await {
            Ok(Ok(said)) => said.map_err(pv::HostError),
            Ok(Err(_)) => Err(pv::HostError(format!("the capture driver ended during {op}"))),
            Err(_) => {
                lock(&self.waiting).remove(&id);
                Err(pv::HostError(format!("the capture driver did not answer {op}")))
            }
        }
    }
}

pub(crate) struct WebKit {
    /// The server's checkout, and where `playwright-core` is installed without one.
    root: PathBuf,
    deps: PathBuf,
    runtimes: Vec<String>,
    loader: Arc<PlaywrightLoader>,
    package_dir: Mutex<Option<PathBuf>>,
}

impl WebKit {
    pub(crate) fn new(root: PathBuf, app_data: PathBuf) -> Self {
        Self::with_runtimes(root, app_data, vec!["node".into(), "bun".into()])
    }

    fn with_runtimes(root: PathBuf, app_data: PathBuf, runtimes: Vec<String>) -> Self {
        Self { root, deps: app_data.join("browser-deps"), runtimes, loader: Arc::default(), package_dir: Mutex::default() }
    }
}

impl pv::CaptureEngine for WebKit {
    type Browser = Browser;

    async fn load(&self) -> pv::HostResult<()> {
        if self.root.join("node_modules/playwright-core/package.json").is_file() {
            *lock(&self.package_dir) = Some(self.root.clone());
            return Ok(());
        }
        let (loader, deps) = (self.loader.clone(), self.deps.clone());
        let installed = tokio::task::spawn_blocking(move || {
            loader.installed_or_install(&deps, &|dir| install_with_bun(std::path::Path::new("bun"), dir), &|line| eprintln!("[playwright-loader] {line}"))
        });
        installed.await.map_err(|e| pv::HostError(e.to_string()))?.map_err(pv::HostError)?;
        *lock(&self.package_dir) = Some(self.deps.clone());
        Ok(())
    }

    async fn launch(&self) -> pv::HostResult<Browser> {
        let dir = lock(&self.package_dir).clone().ok_or_else(|| pv::HostError("playwright-core was not loaded".into()))?;
        let driver = Driver::start(&self.runtimes, &dir)?;
        driver.ask("launch", json!({})).await?;
        Ok(Browser(Arc::new(driver)))
    }

    async fn install(&self) -> pv::HostResult<i32> {
        let npx: Vec<String> = ["npx", "-y", &format!("playwright@{PLAYWRIGHT_CORE_VERSION}")].map(String::from).to_vec();
        let log = |line: &str| eprintln!("{line}");
        preview_api::install_webkit(&npx, &preview_api::SystemRunner, preview_api::InstallDeadlines::default(), &log).await
    }
}

pub(crate) struct Browser(Arc<Driver>);

impl pv::CaptureBrowser for Browser {
    type Page = Page;

    fn is_connected(&self) -> bool {
        self.0.alive.load(Ordering::SeqCst)
    }

    async fn new_context(&self, width: u32, height: u32) -> pv::HostResult<Page> {
        let context = self.0.ask("newContext", json!({ "width": width, "height": height })).await?;
        Ok(Page { driver: self.0.clone(), context })
    }

    async fn close(&self) -> pv::HostResult<()> {
        self.0.alive.store(false, Ordering::SeqCst);
        let child = lock(&self.0.child).take();
        // Closing its input ends the driver, which closes the browser first.
        let _ = self.0.stdin.lock().await.shutdown().await;
        if let Some(mut child) = child {
            if tokio::time::timeout(Duration::from_secs(5), child.wait()).await.is_err() {
                let _ = child.start_kill();
            }
        }
        Ok(())
    }
}

pub(crate) struct Page {
    driver: Arc<Driver>,
    context: Value,
}

impl Page {
    async fn ask(&self, op: &str, mut args: Value) -> pv::HostResult<Value> {
        args["context"] = self.context.clone();
        self.driver.ask(op, args).await
    }
}

impl pv::CapturePage for Page {
    async fn open_page(&self) -> pv::HostResult<()> {
        self.ask("openPage", json!({})).await.map(drop)
    }
    async fn goto(&self, url: &str, timeout_ms: u64) -> pv::HostResult<()> {
        self.ask("goto", json!({ "url": url, "timeout": timeout_ms })).await.map(drop)
    }
    async fn screenshot(&self, path: &str, jpeg_quality: Option<u8>) -> pv::HostResult<()> {
        self.ask("screenshot", json!({ "path": path, "quality": jpeg_quality })).await.map(drop)
    }
    async fn inner_text(&self) -> pv::HostResult<String> {
        Ok(self.ask("innerText", json!({})).await?.as_str().unwrap_or_default().to_string())
    }
    async fn close(&self) -> pv::HostResult<()> {
        self.ask("closeContext", json!({})).await.map(drop)
    }
}

#[cfg(all(test, unix))]
#[path = "webkit_tests.rs"]
mod tests;
