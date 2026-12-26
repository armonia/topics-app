//! Installs the WebKit of the previews without ever hanging. The stock installer
//! was seen to download the zip and then wait forever on its own lock, so it gets
//! a short deadline, and the zip is then unpacked with the tools of the system.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use tokio::io::AsyncReadExt;

use super::text::js_trim;
use crate::ports::preview::{HostError, HostResult};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunResult {
    pub code: i32,
    pub out: String,
    pub timed_out: bool,
}

pub trait CommandRunner: Sync {
    /// Never fails: a tool that is not there answers 127, the deadline 124.
    fn run(&self, argv: &[String], timeout: Duration) -> impl Future<Output = RunResult> + Send;
}

#[derive(Debug, Clone, Copy)]
pub struct InstallDeadlines {
    pub stock: Duration,
    /// Of each manual step (dry run, download, unpack).
    pub step: Duration,
}

impl Default for InstallDeadlines {
    /// Under 5 minutes in all.
    fn default() -> Self {
        Self { stock: Duration::from_secs(150), step: Duration::from_secs(60) }
    }
}

/// Real processes.
pub struct SystemRunner;

impl CommandRunner for SystemRunner {
    async fn run(&self, argv: &[String], timeout: Duration) -> RunResult {
        run_bounded(argv, timeout).await
    }
}

/// Runs `argv` in a process group of its own and kills the group at the deadline.
pub async fn run_bounded(argv: &[String], timeout: Duration) -> RunResult {
    let missing = RunResult { code: 127, out: String::new(), timed_out: false };
    let Some((program, args)) = argv.split_first() else { return missing };
    let mut command = tokio::process::Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let Ok(mut child) = command.spawn() else { return missing };
    let pid = child.id();
    let mut stdout = child.stdout.take();
    let reading = tokio::spawn(async move {
        let mut all = Vec::new();
        if let Some(pipe) = &mut stdout {
            // What was read before an error is dropped, as in Bun.
            if pipe.read_to_end(&mut all).await.is_err() {
                all.clear();
            }
        }
        String::from_utf8_lossy(&all).into_owned()
    });
    let (code, timed_out) = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(status) => (status.map_or(127, exit_code), false),
        Err(_) => {
            #[cfg(unix)]
            if let Some(pid) = pid {
                // SAFETY: a signal to the group this child leads; it is not reaped yet.
                unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
            }
            #[cfg(not(unix))]
            let _ = pid;
            let _ = child.kill().await;
            (124, true)
        }
    };
    // A process left behind can hold the pipe: its output is then given up, not waited for.
    let out = tokio::time::timeout(Duration::from_millis(250), reading).await.ok().and_then(Result::ok).unwrap_or_default();
    RunResult { code, out, timed_out }
}

fn exit_code(status: std::process::ExitStatus) -> i32 {
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return 128 + signal;
    }
    status.code().unwrap_or(1)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DryRun {
    pub dir: String,
    pub urls: Vec<String>,
}

static BLANK_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n\s*\n").expect("a literal"));
static WEBKIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^WebKit(?-u:\b)").expect("a literal"));
static LOCATION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"Install location:\s*(\S[^\n\r\u{2028}\u{2029}]*)").expect("a literal"));
static DOWNLOAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"Download (?:url|fallback [0-9]+):\s*(\S+)").expect("a literal"));

/// The folder and the addresses in `playwright install --dry-run`.
pub fn parse_dry_run(out: &str) -> Option<DryRun> {
    let block = BLANK_LINE.split(out).find(|block| WEBKIT.is_match(js_trim(block)))?;
    let dir = js_trim(LOCATION.captures(block)?.get(1)?.as_str()).to_owned();
    let urls: Vec<String> = DOWNLOAD.captures_iter(block).map(|found| found[1].to_owned()).collect();
    (!dir.is_empty() && !urls.is_empty()).then_some(DryRun { dir, urls })
}

fn argv(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|part| (*part).to_owned()).collect()
}

fn failed(doing: &str, path: &Path) -> impl Fn(std::io::Error) -> HostError {
    let shown = format!("{doing} '{}'", path.display());
    move |error| HostError(format!("{error}, {shown}"))
}

/// `rm(path, { recursive: true, force: true })`.
async fn remove(path: &Path) -> HostResult<()> {
    let target = path.to_owned();
    // A whole browser: too many files for the thread of the requests.
    let removed = tokio::task::spawn_blocking(move || match std::fs::symlink_metadata(&target) {
        Ok(found) if found.is_dir() => std::fs::remove_dir_all(&target),
        Ok(_) => std::fs::remove_file(&target),
        Err(error) => Err(error),
    });
    match removed.await.unwrap_or_else(|stopped| Err(std::io::Error::other(stopped))) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(failed("rm", path)(error)),
        _ => Ok(()),
    }
}

/// A new folder of its own under the temporary one.
fn scratch_dir() -> HostResult<PathBuf> {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let base = std::env::temp_dir();
    loop {
        let number = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_nanos());
        let dir = base.join(format!("pw-webkit-{:x}-{number:x}{nanos:x}", std::process::id()));
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(failed("mkdtemp", &dir)(error)),
        }
    }
}

async fn unpack(plan: &DryRun, scratch: &Path, run: &impl CommandRunner, step: Duration) -> HostResult<i32> {
    let zip = scratch.join("webkit.zip").to_string_lossy().into_owned();
    let mut downloaded = false;
    for url in &plan.urls {
        if run.run(&argv(&["curl", "-fsSL", "--retry", "2", "-o", &zip, url]), step).await.code == 0 {
            downloaded = true;
            break;
        }
    }
    if !downloaded {
        return Ok(1);
    }
    let dir = Path::new(&plan.dir);
    remove(dir).await?;
    std::fs::create_dir_all(dir).map_err(failed("mkdir", dir))?;
    let tool = if cfg!(target_os = "macos") {
        argv(&["ditto", "-x", "-k", &zip, &plan.dir])
    } else {
        argv(&["unzip", "-q", "-o", &zip, "-d", &plan.dir])
    };
    let unpacked = run.run(&tool, step).await;
    if unpacked.code != 0 {
        return Ok(unpacked.code);
    }
    let marker = dir.join("INSTALLATION_COMPLETE");
    std::fs::write(&marker, "").map_err(failed("open", &marker))?;
    remove(&dir.join("__dirlock")).await?;
    Ok(0)
}

async fn manual_install(playwright: &[String], run: &impl CommandRunner, step: Duration) -> HostResult<i32> {
    let dry = run.run(&[playwright, &argv(&["install", "--dry-run", "webkit"])].concat(), step).await;
    let Some(plan) = parse_dry_run(&dry.out) else { return Ok(1) };
    let scratch = scratch_dir()?;
    let unpacked = unpack(&plan, &scratch, run, step).await;
    remove(&scratch).await?;
    unpacked
}

/// `playwright`: how the CLI is started, e.g. `npx -y playwright@<version>`.
/// Answers an exit code; an error is a folder that cannot be written.
pub async fn install_webkit(playwright: &[String], run: &impl CommandRunner, deadlines: InstallDeadlines, log: &(dyn Fn(&str) + Sync)) -> HostResult<i32> {
    let stock = run.run(&[playwright, &argv(&["install", "webkit"])].concat(), deadlines.stock).await;
    if stock.code == 0 {
        return Ok(0);
    }
    let how = if stock.timed_out { "hung and was killed".to_owned() } else { format!("failed (exit {})", stock.code) };
    log(&format!("[preview] stock WebKit installer {how}: unpacking the zip with system tools"));
    let code = manual_install(playwright, run, deadlines.step).await?;
    if code == 0 {
        log("[preview] WebKit installed with the system extractor");
    }
    Ok(code)
}
