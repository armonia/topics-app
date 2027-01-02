//! `scripts/lib/state/daemon-state.ts`: the lock and the state file of a running
//! server, under the Topics home, and the bind of its port.
//!
//! `home` below is always the Topics home ([`topics_home`]). The token in the
//! state file is the only secret and lives only there (mode 0600).

use std::fmt;
use std::io::{self, Write};
use std::path::Path;

use serde_json::{json, Number, Value};
use topics_server_core::js;

pub use crate::server::data_dir::topics_home;
use crate::api::{env_value, Env};
use crate::ports::{PortProbe, PortVerdict};
use crate::server::atomic_write::{atomic_temp_path, write_file_atomic};
use crate::server::data_dir::node_join;

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonState {
    pub pid: Number,
    pub port: Number,
    /// 32 random bytes, hex-encoded: the bearer token of `/__daemon/*`.
    pub token: String,
    pub started_at: String,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockFile {
    pub pid: Number,
    pub acquired_at: String,
}

#[derive(Debug)]
pub enum LockError {
    /// Another live server holds the lock; `None` when the lock kept changing
    /// hands while it was judged.
    Live(Option<f64>),
    Io(io::Error),
}

impl fmt::Display for LockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            LockError::Live(None) => f.write_str("Another Topics server is taking the lock at this same moment."),
            LockError::Live(Some(pid)) => write!(f, "Another Topics server is already running (pid {}).", js::number(*pid)),
            LockError::Io(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for LockError {}

impl From<io::Error> for LockError {
    fn from(error: io::Error) -> Self {
        LockError::Io(error)
    }
}

/// The isolated home of a server started from a dispatch worktree, `None` when
/// `base_dir` is a normal checkout.
pub fn worktree_isolation_home(base_dir: &str, home: &str, owned_by_topics: bool) -> Option<String> {
    let isolated = || node_join(&[base_dir, ".topics-daemon"]);
    if owned_by_topics {
        return Some(isolated());
    }
    let sep = std::path::MAIN_SEPARATOR;
    let worktrees_root = format!("{}{sep}", node_join(&[home, ".topics", "worktrees"]));
    let norm = if base_dir.ends_with(sep) { base_dir.to_string() } else { format!("{base_dir}{sep}") };
    norm.starts_with(&worktrees_root).then(isolated)
}

/// What a server started from a worktree changes in its environment; `None`
/// removes the variable.
pub fn worktree_isolation_env(env: &Env, iso_home: &str) -> Vec<(&'static str, Option<String>)> {
    let mut patch = Vec::new();
    if env_value(env, "TOPICS_HOME").is_none() {
        patch.push(("TOPICS_HOME", Some(iso_home.to_string())));
    }
    if env_value(env, "PORT").is_none() && env_value(env, "BUN_PORT").is_none() {
        patch.push(("PORT", Some("0".to_string())));
    }
    if env_value(env, "TOPICS_TUNNEL_PORT").is_some() {
        patch.push(("TOPICS_TUNNEL_PORT", None));
    }
    patch
}

/// Where the daemon token is read from.
pub fn daemon_state_file(home: &str) -> String {
    node_join(&[home, "daemon-state.json"])
}

fn lock_path(home: &str) -> String {
    node_join(&[home, "daemon-process.lock"])
}

fn ensure_home_dir(home: &str) -> io::Result<()> {
    std::fs::create_dir_all(home)?;
    std::fs::create_dir_all(node_join(&[home, "logs"]))
}

fn parse_lock(raw: &str) -> Option<LockFile> {
    let found: Value = serde_json::from_str(raw).ok()?;
    let pid = match found.get("pid")? {
        Value::Number(n) => n.clone(),
        _ => return None,
    };
    Some(LockFile { pid, acquired_at: found.get("acquiredAt")?.as_str()?.to_string() })
}

/// Test seams of the lock.
pub struct LockSeams<'a> {
    /// `link(2)`, or a stand-in for a filesystem without hard links.
    pub link: &'a dyn Fn(&str, &str) -> io::Result<()>,
    /// Runs between judging a lock stale and removing it.
    pub before_stale_removal: Option<&'a dyn Fn()>,
    pub pid_alive: &'a dyn Fn(f64) -> bool,
}

fn hard_link(from: &str, to: &str) -> io::Result<()> {
    std::fs::hard_link(from, to)
}

impl Default for LockSeams<'static> {
    fn default() -> Self {
        LockSeams { link: &hard_link, before_stale_removal: None, pid_alive: &pid_alive }
    }
}

/// `process.kill(pid, 0)`: alive, or alive but not ours. A pid of 0 or below
/// names a process group and answers alive, as in Bun.
#[cfg(unix)]
pub fn pid_alive(pid: f64) -> bool {
    if pid.fract() != 0.0 || pid < f64::from(i32::MIN) || pid > f64::from(i32::MAX) {
        return false;
    }
    // SAFETY: signal 0 only asks whether the process exists.
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    rc == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(windows)]
pub fn pid_alive(pid: f64) -> bool {
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
        fn GetExitCodeProcess(process: isize, code: *mut u32) -> i32;
        fn CloseHandle(handle: isize) -> i32;
        fn GetLastError() -> u32;
    }
    if pid.fract() != 0.0 || pid < 0.0 || pid > f64::from(u32::MAX) {
        return false;
    }
    // SAFETY: the handle is closed here; `code` outlives the call.
    unsafe {
        let process = OpenProcess(0x1000, 0, pid as u32);
        if process == 0 {
            return GetLastError() == 5;
        }
        let mut code = 0;
        let ok = GetExitCodeProcess(process, &mut code) != 0;
        CloseHandle(process);
        ok && code == 259
    }
}

/// `os.uptime()` in milliseconds.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn uptime_ms() -> Option<f64> {
    let mut at = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: `at` is a plain struct that outlives the call.
    let rc = unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut at) };
    (rc == 0).then(|| at.tv_sec as f64 * 1000.0 + at.tv_nsec as f64 / 1e6)
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
fn uptime_ms() -> Option<f64> {
    let mut boot = libc::timeval { tv_sec: 0, tv_usec: 0 };
    let mut size = std::mem::size_of::<libc::timeval>();
    let mut name = [libc::CTL_KERN, libc::KERN_BOOTTIME];
    // SAFETY: `boot` and `size` describe the same buffer and outlive the call.
    let rc = unsafe { libc::sysctl(name.as_mut_ptr(), 2, std::ptr::from_mut(&mut boot).cast(), &mut size, std::ptr::null_mut(), 0) };
    (rc == 0).then(|| js::now_ms() as f64 - (boot.tv_sec as f64 * 1000.0 + boot.tv_usec as f64 / 1000.0))
}

#[cfg(windows)]
fn uptime_ms() -> Option<f64> {
    extern "system" {
        fn GetTickCount64() -> u64;
    }
    // SAFETY: takes nothing and only reads a counter.
    Some(unsafe { GetTickCount64() } as f64)
}

/// `Date.parse` for the ISO forms: a date alone is UTC, a time without a zone
/// is local. Anything else is NaN.
pub fn date_parse(text: &str) -> f64 {
    if let Ok(at) = text.parse::<jiff::Timestamp>() {
        return at.as_millisecond() as f64;
    }
    let zone = if text.len() == 10 { jiff::tz::TimeZone::UTC } else { jiff::tz::TimeZone::system() };
    text.parse::<jiff::civil::DateTime>()
        .ok()
        .and_then(|civil| civil.to_zoned(zone).ok())
        .map_or(f64::NAN, |z| z.timestamp().as_millisecond() as f64)
}

/// Allowance for clock skew around the boot instant.
const BOOT_SKEW_MS: f64 = 2_000.0;

/// A lock from before the last boot cannot belong to a live process.
fn lock_predates_boot(acquired_at: &str) -> bool {
    let acquired = date_parse(acquired_at);
    let Some(uptime) = uptime_ms() else { return false };
    !acquired.is_nan() && acquired < js::now_ms() as f64 - uptime - BOOT_SKEW_MS
}

/// Create `path` holding `body` for its owner alone; `false` when it exists.
fn create_new(path: &str, body: &str) -> io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(body.as_bytes())
}

/// The codes a filesystem without hard links answers `link` with.
fn no_hard_links(error: &io::Error) -> bool {
    #[cfg(unix)]
    {
        let codes = [libc::EPERM, libc::ENOTSUP, libc::EOPNOTSUPP, libc::ENOSYS, libc::EXDEV, libc::EMLINK];
        error.raw_os_error().is_some_and(|c| codes.contains(&c))
    }
    #[cfg(not(unix))]
    {
        error.kind() == io::ErrorKind::Unsupported
    }
}

/// Create `path` with `body` only if there is none: written whole to a temp and
/// linked, or an exclusive create where there are no hard links.
fn create_exclusive(path: &str, body: &str, seams: &LockSeams<'_>) -> io::Result<bool> {
    let tmp = atomic_temp_path(Path::new(path)).to_string_lossy().into_owned();
    let linked = create_new(&tmp, body).and_then(|()| (seams.link)(&tmp, path));
    let _ = std::fs::remove_file(&tmp);
    let taken = |e: &io::Error| e.kind() == io::ErrorKind::AlreadyExists;
    match linked {
        Ok(()) => return Ok(true),
        Err(e) if taken(&e) => return Ok(false),
        Err(e) if !no_hard_links(&e) => return Err(e),
        Err(_) => {}
    }
    match create_new(path, body) {
        Ok(()) => Ok(true),
        Err(e) if taken(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Remove the lock judged stale, and only that one: move it away, and put it
/// back if what moved is not what was judged.
fn take_over_stale_lock(path: &str, judged: &str, seams: &LockSeams<'_>) -> io::Result<()> {
    let mut random = [0u8; 4];
    getrandom::getrandom(&mut random).map_err(|e| io::Error::other(e.to_string()))?;
    let tomb = format!("{path}.stale.{}.{}", std::process::id(), hex(&random));
    if let Some(before) = seams.before_stale_removal {
        before();
    }
    if std::fs::rename(path, &tomb).is_err() {
        return Ok(()); // somebody else moved it: the next create decides
    }
    let moved = std::fs::read(&tomb).ok().map(|b| String::from_utf8_lossy(&b).into_owned());
    if moved.as_deref() != Some(judged) {
        create_exclusive(path, moved.as_deref().unwrap_or(""), seams)?;
    }
    let _ = std::fs::remove_file(&tomb);
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Acquire the singleton lock of `home`.
pub fn acquire_lock(home: &str) -> Result<LockFile, LockError> {
    acquire_lock_with(home, &LockSeams::default())
}

pub fn acquire_lock_with(home: &str, seams: &LockSeams<'_>) -> Result<LockFile, LockError> {
    ensure_home_dir(home)?;
    let path = lock_path(home);
    let own = std::process::id();
    let lock = LockFile { pid: own.into(), acquired_at: js::iso_time(js::now_ms()) };
    let body = js::stringify(&json!({ "pid": own, "acquiredAt": lock.acquired_at }));
    let read = || std::fs::read(&path).ok().map(|b| String::from_utf8_lossy(&b).into_owned());
    let mut attempt = 0;
    loop {
        if create_exclusive(&path, &body, seams)? {
            return Ok(lock);
        }
        let mut raw = read();
        // Empty: a competitor without hard links is between create and write.
        if raw.as_deref() == Some("") {
            std::thread::sleep(std::time::Duration::from_millis(50));
            raw = read();
        }
        let existing = raw.as_deref().and_then(parse_lock);
        let holder = existing.as_ref().and_then(|e| e.pid.as_f64());
        if let (Some(existing), Some(pid)) = (&existing, holder) {
            if pid == f64::from(own) {
                write_file_atomic(Path::new(&path), body.as_bytes(), Some(0o600))?;
                return Ok(lock);
            }
            // Below 1 a pid names a process group, which `kill(pid, 0)` answers as
            // alive: no server ever wrote one, so such a lock is stale. (Bun keeps
            // it and never starts again.)
            let alive = pid >= 1.0 && (seams.pid_alive)(pid);
            if alive && !lock_predates_boot(&existing.acquired_at) {
                return Err(LockError::Live(Some(pid)));
            }
            if attempt == 0 {
                let pid = js::number(pid);
                let reason = if alive { format!("pid {pid} reused across reboot") } else { format!("dead pid {pid}") };
                eprintln!("[Daemon] stale lock recovered ({reason}, acquiredAt {})", existing.acquired_at);
            }
        }
        // The lock changed hands twice: another server is booting right now.
        if attempt >= 1 {
            return Err(LockError::Live(holder));
        }
        if let Some(raw) = raw {
            take_over_stale_lock(&path, &raw, seams)?;
        }
        attempt += 1;
    }
}

/// Write the state file with a new token.
pub fn write_state(home: &str, port: u16) -> io::Result<DaemonState> {
    ensure_home_dir(home)?;
    let mut random = [0u8; 32];
    getrandom::getrandom(&mut random).map_err(|e| io::Error::other(e.to_string()))?;
    let state = DaemonState { pid: std::process::id().into(), port: port.into(), token: hex(&random), started_at: js::iso_time(js::now_ms()) };
    let body = js::stringify(&json!({ "pid": state.pid, "port": state.port, "token": state.token, "startedAt": state.started_at }));
    write_file_atomic(Path::new(&daemon_state_file(home)), body.as_bytes(), Some(0o600))?;
    Ok(state)
}

/// `None` when the state file is missing or not a state.
pub fn read_state(home: &str) -> Option<DaemonState> {
    let found: Value = serde_json::from_slice(&std::fs::read(daemon_state_file(home)).ok()?).ok()?;
    let number = |key: &str| match found.get(key)? {
        Value::Number(n) => Some(n.clone()),
        _ => None,
    };
    let token = found.get("token")?.as_str().filter(|t| t.encode_utf16().count() == 64)?;
    Some(DaemonState {
        pid: number("pid")?,
        port: number("port")?,
        token: token.to_string(),
        started_at: found.get("startedAt")?.as_str()?.to_string(),
    })
}

/// Best-effort cleanup on shutdown.
pub fn release_lock(home: &str) {
    let _ = std::fs::remove_file(lock_path(home));
    let _ = std::fs::remove_file(daemon_state_file(home));
}

/// NaN for a time that does not parse.
pub fn uptime_ms_since(started_at: &str) -> f64 {
    let since = js::now_ms() as f64 - date_parse(started_at);
    if since.is_nan() {
        since
    } else {
        since.max(0.0)
    }
}

/// The port is contested and no stranger holds it.
#[derive(Debug)]
pub struct PortTakenError {
    pub port: u16,
    pub outcome: PortVerdict,
    pub message: String,
}

#[derive(Debug)]
pub enum ListenError<E> {
    Bind(E),
    Taken(PortTakenError),
}

/// "Somebody already holds the port", by code or by message.
pub fn is_address_in_use(code: Option<&str>, message: &str) -> bool {
    if code == Some("EADDRINUSE") {
        return true;
    }
    let said = message.to_ascii_lowercase();
    if said.contains("eaddrinuse") || said.contains("address already in use") {
        return true;
    }
    // `is port\s+\d+\s+in use`.
    said.match_indices("is port").any(|(at, m)| {
        let rest = &said[at + m.len()..];
        let number = rest.trim_start();
        let tail = number.trim_start_matches(|c: char| c.is_ascii_digit());
        number.len() < rest.len() && tail.len() < number.len() && tail.trim_start().len() < tail.len() && tail.trim_start().starts_with("in use")
    })
}

#[derive(Debug)]
pub struct ListenOutcome<T> {
    pub listener: T,
    /// The configured port was a stranger's and the server moved.
    pub moved_to_ephemeral: bool,
    pub probed: Option<PortVerdict>,
}

/// Bind `configured`, and only when it is taken ask who is there: a confirmed
/// stranger earns an ephemeral port, anything else is an error.
pub fn listen_with_squatter_fallback<T, E>(
    configured: u16,
    mut bind: impl FnMut(u16) -> Result<T, E>,
    in_use: impl Fn(&E) -> bool,
    probe: &dyn PortProbe,
) -> Result<ListenOutcome<T>, ListenError<E>> {
    let plain = |listener| ListenOutcome { listener, moved_to_ephemeral: false, probed: None };
    if configured == 0 {
        return bind(0).map(plain).map_err(ListenError::Bind);
    }
    let error = match bind(configured) {
        Ok(listener) => return Ok(plain(listener)),
        Err(error) => error,
    };
    if !in_use(&error) {
        return Err(ListenError::Bind(error));
    }
    let outcome = probe.probe_port(configured);
    if matches!(outcome, PortVerdict::Estraneo { .. }) {
        let listener = bind(0).map_err(ListenError::Bind)?;
        return Ok(ListenOutcome { listener, moved_to_ephemeral: true, probed: Some(outcome) });
    }
    let message = port_taken_message(configured, &outcome);
    Err(ListenError::Taken(PortTakenError { port: configured, outcome, message }))
}

/// The line a person reads when the daemon refuses to start.
pub fn port_taken_message(port: u16, outcome: &PortVerdict) -> String {
    match outcome {
        PortVerdict::Nostro => format!(
            "port {port} is already served by another Topics daemon. Two servers on the same data directory corrupt each other: stop that one first."
        ),
        PortVerdict::Silenzio => format!(
            "port {port} is taken but nobody answers on it. Refusing to start elsewhere: the machine would end up with two Topics universes."
        ),
        PortVerdict::Ignoto { perche } => format!("port {port} is taken and I could not tell who holds it ({perche}). Refusing to guess."),
        PortVerdict::Estraneo { .. } => format!("port {port} is held by a foreign process."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lock_naming_a_process_group_is_stale() {
        let home = std::env::temp_dir().join(format!("daemon-lock-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        let home = home.to_string_lossy().into_owned();
        for pid in ["0", "-1"] {
            std::fs::write(lock_path(&home), format!(r#"{{"pid":{pid},"acquiredAt":"{}"}}"#, js::iso_time(js::now_ms()))).unwrap();
            let lock = acquire_lock(&home).unwrap_or_else(|error| panic!("pid {pid}: {error}"));
            assert_eq!(lock.pid, Number::from(std::process::id()));
        }
        std::fs::remove_dir_all(home).unwrap();
    }
}
