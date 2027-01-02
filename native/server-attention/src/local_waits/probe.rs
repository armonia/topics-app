//! `server/local-waits/probe.ts`: one look at a file, a process or a launchd job.
//! A look that could not be taken is never "happened": the wait goes on.

use topics_server_core::github_token::{self, Auth};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::ports::BoxFuture;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalKind {
    File,
    Pid,
    Launchd,
}

impl LocalKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Pid => "pid",
            Self::Launchd => "launchd",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        [Self::File, Self::Pid, Self::Launchd].into_iter().find(|k| k.as_str() == text)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct LocalSubject {
    pub kind: LocalKind,
    /// Absolute path, pid in digits, or launchd label.
    pub target: String,
    pub contains: Option<String>,
    pub on_change: bool,
    /// `on_change`: the file's signature; pid: which process it was ([`process_mark`]);
    /// launchd: the pid running. Kept on the row: a wait outlives a change of server.
    pub baseline: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Look {
    pub happened: Option<String>,
    pub seen: String,
}

impl Look {
    fn yet(seen: impl Into<String>) -> Self {
        Self { happened: None, seen: seen.into() }
    }

    fn now(happened: impl Into<String>, seen: impl Into<String>) -> Self {
        Self { happened: Some(happened.into()), seen: seen.into() }
    }
}

pub struct Ran {
    pub code: i32,
    pub out: String,
    pub err: String,
}

pub trait LocalProbes: Send + Sync {
    fn has_launchd(&self) -> bool;
    fn run<'a>(&'a self, argv: &'a [&'a str]) -> BoxFuture<'a, Ran>;
    /// Where Linux shows its processes; `None` where only `ps` tells them.
    fn proc_root(&self) -> Option<PathBuf> {
        None
    }
}

/// `CI_CALL_TIMEOUT_MS`, the ceiling of `spawnCapped`.
const RUN_CEILING: Duration = Duration::from_secs(60);

pub struct SystemProbes;

impl LocalProbes for SystemProbes {
    fn has_launchd(&self) -> bool {
        cfg!(target_os = "macos")
    }

    fn proc_root(&self) -> Option<PathBuf> {
        cfg!(target_os = "linux").then(|| PathBuf::from("/proc"))
    }

    fn run<'a>(&'a self, argv: &'a [&'a str]) -> BoxFuture<'a, Ran> {
        Box::pin(async move {
            let auth = github_token::auth_for_async(argv).await;
            if matches!(auth, Auth::Locked) {
                return Ran { code: github_token::LOCKED_CODE as i32, out: String::new(), err: github_token::LOCKED_WHY.into() };
            }
            let done = run_with(argv, &auth).await;
            match github_token::retry_async(argv, &auth, i64::from(done.code), &done.err).await {
                Some(next) => run_with(argv, &next).await,
                None => done,
            }
        })
    }
}

async fn run_with(argv: &[&str], auth: &Auth) -> Ran {
    let mut command = tokio::process::Command::new(argv[0]);
    command.args(&argv[1..]).current_dir("/").stdin(std::process::Stdio::null()).kill_on_drop(true).envs(auth.env());
    match tokio::time::timeout(RUN_CEILING, command.output()).await {
        Ok(Ok(done)) => Ran {
            code: done.status.code().unwrap_or(137),
            out: String::from_utf8_lossy(&done.stdout).into_owned(),
            err: String::from_utf8_lossy(&done.stderr).into_owned(),
        },
        Ok(Err(error)) => Ran { code: 127, out: String::new(), err: error.to_string() },
        Err(_) => Ran { code: 137, out: String::new(), err: format!("killed after {} s", RUN_CEILING.as_secs()) },
    }
}

/// How much of a file `contains` reads: the end of it, where a log or a result grows.
pub const SCAN_MAX_BYTES: u64 = 64 * 1024 * 1024;
const CHUNK: usize = 1024 * 1024;

/// An error as Node words it, where the usual ones differ from the system's text.
fn worded(error: &std::io::Error, call: &str, path: &str) -> String {
    #[cfg(unix)]
    let known = match error.raw_os_error() {
        Some(libc::EACCES) => Some("EACCES: permission denied"),
        Some(libc::EPERM) => Some("EPERM: operation not permitted"),
        Some(libc::ENAMETOOLONG) => Some("ENAMETOOLONG: name too long"),
        Some(libc::ELOOP) => Some("ELOOP: too many symbolic links encountered"),
        _ => None,
    };
    #[cfg(not(unix))]
    let known: Option<&str> = None;
    known.map_or_else(|| error.to_string(), |words| format!("{words}, {call} '{path}'"))
}

/// `absent`, or what changes when the file is written, replaced or truncated.
pub fn file_signature(path: &str) -> Result<String, String> {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    match std::fs::metadata(path) {
        Ok(found) => Ok(signature_of(&found)),
        Err(error) if matches!(error.kind(), NotFound | NotADirectory) => Ok("absent".into()),
        Err(error) => Err(worded(&error, "stat", path)),
    }
}

#[cfg(unix)]
fn signature_of(found: &std::fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    let nanos = i128::from(found.mtime()) * 1_000_000_000 + i128::from(found.mtime_nsec());
    format!("{nanos}:{}:{}", found.size(), found.ino())
}

/// No file number without an unstable call: zero, and [`same_signature`] leaves it out.
#[cfg(not(unix))]
fn signature_of(found: &std::fs::Metadata) -> String {
    let nanos = found.modified().ok().and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |at| at.as_nanos());
    format!("{nanos}:{}:0", found.len())
}

fn same_signature(now: &str, baseline: Option<&str>) -> bool {
    let Some(before) = baseline else { return false };
    // Bun wrote the file number too, which is not read on Windows.
    let comparable = |s: &'_ str| if cfg!(unix) { s.to_string() } else { s.rsplit_once(':').map_or(s, |(head, _)| head).to_string() };
    comparable(now) == comparable(before)
}

fn file_contains(path: &str, text: &str) -> Result<bool, String> {
    // Checked before the open: opening a FIFO nobody writes to never returns.
    let info = std::fs::metadata(path).map_err(|e| worded(&e, "stat", path))?;
    if !info.is_file() {
        return Err("not a regular file, its text cannot be read".into());
    }
    // An escaped literal: the search is a substring one.
    let needle = regex::bytes::Regex::new(&regex::escape(text)).map_err(|e| e.to_string())?;
    let mut file = std::fs::File::open(Path::new(path)).map_err(|e| worded(&e, "open", path))?;
    file.seek(SeekFrom::Start(info.len().saturating_sub(SCAN_MAX_BYTES))).map_err(|e| e.to_string())?;
    let mut buffer = vec![0; CHUNK + text.len()];
    let mut kept = 0;
    loop {
        let read = file.read(&mut buffer[kept..kept + CHUNK]).map_err(|e| worded(&e, "read", path))?;
        if read == 0 {
            return Ok(false);
        }
        let filled = kept + read;
        if needle.is_match(&buffer[..filled]) {
            return Ok(true);
        }
        // The tail stays: the text may straddle two reads.
        kept = filled.min(text.len().saturating_sub(1));
        buffer.copy_within(filled - kept..filled, 0);
    }
}

fn look_at_file(s: &LocalSubject) -> Result<Look, String> {
    let signature = file_signature(&s.target)?;
    let absent = signature == "absent";
    if s.on_change {
        if same_signature(&signature, s.baseline.as_deref()) {
            return Ok(Look::yet(if absent { "still absent" } else { "unchanged" }));
        }
        let what = match (absent, s.baseline.as_deref()) {
            (true, _) => "removed",
            (false, Some("absent")) => "created",
            _ => "changed",
        };
        return Ok(Look::now(format!("the file was {what}"), what));
    }
    if absent {
        return Ok(Look::yet("the file does not exist"));
    }
    let Some(text) = &s.contains else { return Ok(Look::now("the file exists", "exists")) };
    Ok(if file_contains(&s.target, text)? { Look::now("the file contains the text", "contains the text") } else { Look::yet("exists, without the text") })
}

fn head(text: &str) -> String {
    text.trim().chars().take(200).collect()
}

/// What a mark read from the kernel starts with; an `lstart` starts with a week day.
const KERNEL_MARK: &str = "boot ";

/// A live process as Linux numbers it: the boot and the tick it started at. `ps` there
/// works `lstart` out from the boot time, which moves with every correction of the clock:
/// under WSL by seconds in a minute, and a process still running looked like another one.
fn kernel_mark(proc_root: &Path, pid: &str) -> Result<Option<String>, String> {
    let stat = match std::fs::read(proc_root.join(pid).join("stat")) {
        Ok(stat) => String::from_utf8_lossy(&stat).into_owned(),
        // ESRCH: it ended between the opening and the reading.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound || error.raw_os_error() == Some(3) => return Ok(None),
        Err(error) => return Err(format!("/proc/{pid}/stat: {error}")),
    };
    // The name is in brackets and may hold spaces and brackets of its own.
    let fields: Vec<&str> = stat.rsplit_once(')').map_or_else(Vec::new, |(_, rest)| rest.split_whitespace().collect());
    let (Some(state), Some(tick)) = (fields.first(), fields.get(19)) else { return Err(format!("/proc/{pid}/stat is not readable: {}", head(&stat))) };
    if matches!(*state, "Z" | "X") {
        return Ok(None);
    }
    let boot = std::fs::read_to_string(proc_root.join("sys/kernel/random/boot_id")).map_err(|e| format!("boot_id: {e}"))?;
    Ok(Some(format!("{KERNEL_MARK}{} tick {tick}", boot.trim())))
}

/// Which process a live pid is, `None` when there is none (a zombie has finished).
async fn process_mark(pid: &str, probes: &dyn LocalProbes) -> Result<Option<String>, String> {
    if let Some(proc_root) = probes.proc_root() {
        return kernel_mark(&proc_root, pid);
    }
    // Fixed locale and zone: `lstart` is compared with what an earlier server process read.
    let r = probes.run(&["env", "LC_ALL=C", "TZ=UTC", "ps", "-o", "stat=", "-o", "lstart=", "-p", pid]).await;
    let line = r.out.trim();
    if r.code == 1 && line.is_empty() && r.err.trim().is_empty() {
        return Ok(None);
    }
    if r.code != 0 || line.is_empty() {
        return Err(format!("ps exited {}: {}", r.code, head(&r.err)));
    }
    let mut words = line.split_whitespace();
    let state = words.next().unwrap_or_default();
    Ok((!state.starts_with('Z')).then(|| words.collect::<Vec<_>>().join(" ")))
}

struct LaunchdJob {
    pid: Option<String>,
    last_exit: Option<String>,
}

/// `"<key>" = <digits>;` in what `launchctl list <label>` prints.
fn figure(text: &str, key: &str) -> Option<String> {
    let found = regex::Regex::new(&format!(r#""{key}"\s*=\s*(-?[0-9]+);"#)).ok()?;
    found.captures(text).map(|c| c[1].to_string())
}

/// The job as `launchctl list <label>` says it, `None` when no job has that label.
async fn launchd_job(label: &str, probes: &dyn LocalProbes) -> Result<Option<LaunchdJob>, String> {
    let r = probes.run(&["launchctl", "list", label]).await;
    if r.code == 113 || r.err.to_lowercase().contains("could not find service") {
        return Ok(None);
    }
    if r.code != 0 {
        return Err(format!("launchctl exited {}: {}", r.code, head(&r.err)));
    }
    Ok(Some(LaunchdJob { pid: figure(&r.out, "PID"), last_exit: figure(&r.out, "LastExitStatus") }))
}

async fn look_at_pid(s: &LocalSubject, probes: &dyn LocalProbes) -> Result<Look, String> {
    let Some(mark) = process_mark(&s.target, probes).await? else {
        return Ok(Look::now("the process has finished (its exit code is not readable from outside)", "finished"));
    };
    // A mark an earlier server wrote as `lstart` cannot be compared with the kernel's: it is taken as the same process.
    let comparable = |before: &String| before.starts_with(KERNEL_MARK) == mark.starts_with(KERNEL_MARK);
    if s.baseline.as_ref().is_some_and(|before| comparable(before) && *before != mark) {
        return Ok(Look::now("the process has finished (the pid now belongs to another one)", "finished"));
    }
    Ok(Look::yet("still running"))
}

async fn look_at_launchd(s: &LocalSubject, probes: &dyn LocalProbes) -> Result<Look, String> {
    let Some(job) = launchd_job(&s.target, probes).await? else {
        return Ok(Look::now("the job is no longer loaded in launchd", "not loaded"));
    };
    let exit = job.last_exit.map_or_else(String::new, |status| format!(" (last exit status {status})"));
    let Some(pid) = job.pid else { return Ok(Look::now(format!("the job is not running{exit}"), "not running")) };
    if s.baseline.as_ref().is_some_and(|before| *before != pid) {
        return Ok(Look::now(format!("the run being waited for ended and another one is running, pid {pid}{exit}"), "restarted"));
    }
    Ok(Look::yet(format!("running, pid {pid}")))
}

/// A file is read off the runtime's workers: 64 MB, or a disk that does not answer.
async fn off_loop<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|e| Err(e.to_string()))
}

pub async fn look(s: &LocalSubject, probes: &dyn LocalProbes) -> Look {
    let seen = match s.kind {
        LocalKind::File => {
            let s = s.clone();
            off_loop(move || look_at_file(&s)).await
        }
        LocalKind::Pid => look_at_pid(s, probes).await,
        LocalKind::Launchd => look_at_launchd(s, probes).await,
    };
    seen.unwrap_or_else(|why| Look::yet(format!("unreadable: {}", why.chars().take(200).collect::<String>())))
}

/// What has to be remembered at declaration time. An error makes the wait impossible to hold.
pub async fn baseline_of(s: &LocalSubject, probes: &dyn LocalProbes) -> Result<Option<String>, String> {
    match s.kind {
        LocalKind::File if s.on_change => {
            let path = s.target.clone();
            off_loop(move || file_signature(&path)).await.map(Some)
        }
        LocalKind::File => Ok(None),
        LocalKind::Pid => process_mark(&s.target, probes).await,
        LocalKind::Launchd => {
            if !probes.has_launchd() {
                return Err("launchd jobs can only be waited for on macOS".into());
            }
            let job = launchd_job(&s.target, probes).await?;
            job.map(|j| j.pid).ok_or_else(|| format!("launchd has no job labelled '{}' for this user", s.target))
        }
    }
}
