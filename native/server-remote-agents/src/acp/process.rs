//! The agent's process: finding it, starting it, reading it, stopping it.

use std::collections::BTreeMap;
use std::path::Path;
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStderr, ChildStdout, Command};
use tokio::sync::{mpsc, Notify};
use tokio::time::Instant;

use super::js;

/// The environment of the server, handed over instead of read. On Windows the
/// names have no case.
#[derive(Clone, Debug, Default)]
pub struct Env(BTreeMap<String, String>);

impl Env {
    pub fn new(vars: impl IntoIterator<Item = (String, String)>) -> Self {
        Env(vars.into_iter().collect())
    }

    /// The value, unless it is empty.
    pub fn get(&self, key: &str) -> Option<&str> {
        let same = |k: &String| if cfg!(windows) { k.eq_ignore_ascii_case(key) } else { k == key };
        let value = self.0.get(key).or_else(|| self.0.iter().find(|(k, _)| same(k)).map(|(_, v)| v))?;
        (!value.is_empty()).then_some(value)
    }
}

/// What an agent may see of the server's environment.
const ALLOWED: &[&str] = &[
    "PATH", "HOME", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "NODE_ENV", "TZ", "USER", "SHELL", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
    "http_proxy", "https_proxy", "no_proxy", "all_proxy",
    // Without these the known agents start and die at the first turn on authentication.
    "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT",
];

/// Added by the runtime under Bun: a Windows program does not start without them.
const WINDOWS_REQUIRED: &[&str] = &[
    "HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME",
    "USERPROFILE", "WINDIR",
];

pub(crate) fn agent_env(env: &Env, extra: Option<&BTreeMap<String, String>>) -> BTreeMap<String, String> {
    let required = if cfg!(windows) { WINDOWS_REQUIRED } else { &[] };
    let mut out: BTreeMap<_, _> = ALLOWED
        .iter()
        .chain(required)
        .filter_map(|key| Some(((*key).to_owned(), env.get(key)?.to_owned())))
        .collect();
    out.extend(extra.into_iter().flatten().map(|(k, v)| (k.clone(), v.clone())));
    out
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(windows)]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

fn executable_at(path: &Path) -> Option<String> {
    let found = |path: &Path| is_executable(path).then(|| path.to_string_lossy().into_owned());
    if !cfg!(windows) {
        return found(path);
    }
    let runnable = ["exe", "cmd", "bat"];
    if path.extension().is_some_and(|e| runnable.iter().any(|r| e.eq_ignore_ascii_case(r))) {
        return found(path);
    }
    runnable.iter().find_map(|extension| {
        let mut name = path.as_os_str().to_owned();
        name.push(".");
        name.push(extension);
        found(Path::new(&name))
    })
}

/// The executable behind `command`. A path is good only if the file is there: a
/// provider that says "ready" on a stale path dies at the first chat.
pub fn resolve_binary(command: &str, env: &Env) -> Option<String> {
    if command.contains('/') {
        return Path::new(command).exists().then(|| command.to_owned());
    }
    if command.is_empty() {
        return None;
    }
    if Path::new(command).is_absolute() {
        return executable_at(Path::new(command));
    }
    std::env::split_paths(env.get("PATH")?)
        .filter(|dir| !dir.as_os_str().is_empty())
        .filter_map(|dir| std::path::absolute(dir).ok())
        .find_map(|dir| executable_at(&dir.join(command)))
}

/// Why a process did not start, in the words Bun gives to the same failure:
/// they reach the chat.
pub(crate) enum SpawnError {
    /// Bun throws from `spawn`.
    Thrown(String),
    /// Bun emits `error` on a child that never lived, which reads as a death.
    Died(String),
}

fn spawn_error(bin: &str, error: &std::io::Error) -> SpawnError {
    use std::io::ErrorKind::{NotADirectory, NotFound, PermissionDenied};
    if cfg!(windows) {
        let path = Path::new(bin);
        return if matches!(error.kind(), NotFound | NotADirectory) || path.is_dir() || path.extension().is_none() {
            SpawnError::Died(format!("ENOENT: no such file or directory, uv_spawn '{bin}'"))
        } else {
            SpawnError::Thrown("EUNKNOWN: unknown error, uv_spawn".to_owned())
        };
    }
    match error.kind() {
        NotFound => SpawnError::Died(format!("ENOENT: no such file or directory, posix_spawn '{bin}'")),
        PermissionDenied => SpawnError::Died(format!("EACCES: permission denied, posix_spawn '{bin}'")),
        NotADirectory => SpawnError::Died(format!("ENOTDIR: not a directory, posix_spawn '{bin}'")),
        _ => SpawnError::Thrown(format!("{error}, posix_spawn '{bin}'")),
    }
}

/// The hold on a running agent. The process itself belongs to its watcher.
pub(crate) struct ChildHandle {
    exited: AtomicBool,
    killed: AtomicBool,
    kill: mpsc::UnboundedSender<()>,
    exit: Notify,
}

impl ChildHandle {
    pub fn is_alive(&self) -> bool {
        !self.exited.load(Ordering::SeqCst) && !self.killed.load(Ordering::SeqCst)
    }

    /// Asks it to end; the watcher insists after the grace.
    pub fn terminate(&self) {
        self.killed.store(true, Ordering::SeqCst);
        let _ = self.kill.send(());
    }

    pub async fn exited(&self, cap: Duration) {
        let exit = self.exit.notified();
        tokio::pin!(exit);
        exit.as_mut().enable();
        if !self.exited.load(Ordering::SeqCst) {
            let _ = tokio::time::timeout(cap, exit).await;
        }
    }
}

pub(crate) struct Started {
    pub handle: Arc<ChildHandle>,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
    /// One message, one line written to the agent.
    pub lines: mpsc::UnboundedSender<String>,
    pub watcher: Watcher,
}

pub(crate) struct Watcher {
    child: Child,
    handle: Arc<ChildHandle>,
    kill: mpsc::UnboundedReceiver<()>,
    /// Keeps the agent's stdin open until it has exited.
    _lines: mpsc::UnboundedSender<String>,
}

fn is_batch(bin: &str) -> bool {
    let batch = |e: &std::ffi::OsStr| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat");
    cfg!(windows) && Path::new(bin).extension().is_some_and(batch)
}

/// Must run inside a tokio runtime.
pub(crate) fn start(
    bin: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    cwd: &str,
) -> Result<Started, SpawnError> {
    if is_batch(bin) {
        // Bun refuses to start a batch file without a shell: an agent installed
        // by npm, which is one, never starts on Windows. Kept as it is.
        return Err(SpawnError::Thrown(format!("spawn {bin} EINVAL")));
    }
    let mut command = Command::new(bin);
    command
        .args(args)
        .env_clear()
        .envs(env)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    let mut child = command.spawn().map_err(|error| spawn_error(bin, &error))?;

    let (lines, mut written) = mpsc::unbounded_channel::<String>();
    if let Some(mut stdin) = child.stdin.take() {
        tokio::spawn(async move {
            while let Some(line) = written.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err() {
                    break; // The agent closed its end; its exit tells the rest.
                }
                let _ = stdin.flush().await;
            }
        });
    }
    let (kill, killed) = mpsc::unbounded_channel();
    let handle =
        Arc::new(ChildHandle { exited: AtomicBool::new(false), killed: AtomicBool::new(false), kill, exit: Notify::new() });
    Ok(Started {
        stdout: child.stdout.take(),
        stderr: child.stderr.take(),
        watcher: Watcher { child, handle: handle.clone(), kill: killed, _lines: lines.clone() },
        handle,
        lines,
    })
}

/// No console window for a program started by a server that has none.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn ask_to_end(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id().and_then(|id| i32::try_from(id).ok()) {
        // SAFETY: `kill` only takes numbers, and the pid is of a child not reaped yet.
        unsafe { libc::kill(pid, libc::SIGTERM) };
    }
    #[cfg(windows)]
    let _ = child.start_kill();
}

impl Watcher {
    /// Waits for the end, kills when asked. Returns the code or the signal.
    pub async fn wait(mut self, grace: Duration) -> String {
        let mut hard_kill: Option<Instant> = None;
        let mut asked = false;
        let status = loop {
            let deadline = hard_kill.unwrap_or_else(Instant::now);
            tokio::select! {
                status = self.child.wait() => break status,
                Some(()) = self.kill.recv(), if !asked => {
                    asked = true;
                    hard_kill = Some(Instant::now() + grace);
                    ask_to_end(&mut self.child);
                }
                _ = tokio::time::sleep_until(deadline), if hard_kill.is_some() => {
                    hard_kill = None;
                    let _ = self.child.start_kill();
                }
            }
        };
        self.handle.exited.store(true, Ordering::SeqCst);
        self.handle.exit.notify_waiters();
        status.ok().and_then(ending).unwrap_or_else(|| "unknown".to_owned())
    }
}

#[cfg(unix)]
fn ending(status: ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    if let Some(code) = status.code() {
        return Some(code.to_string());
    }
    let signal = status.signal()?;
    let name = match signal {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGILL => "SIGILL",
        libc::SIGTRAP => "SIGTRAP",
        libc::SIGABRT => "SIGABRT",
        libc::SIGBUS => "SIGBUS",
        libc::SIGFPE => "SIGFPE",
        libc::SIGKILL => "SIGKILL",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGALRM => "SIGALRM",
        libc::SIGTERM => "SIGTERM",
        _ => return Some(format!("SIG{signal}")),
    };
    Some(name.to_owned())
}

/// Bun keeps only the low byte of a Windows exit code: 300 reads 44.
#[cfg(windows)]
fn ending(status: ExitStatus) -> Option<String> {
    Some((status.code()? & 0xff).to_string())
}

/// Text cut by the pipe in the middle of a character waits for the rest.
#[derive(Default)]
pub(crate) struct TextDecoder {
    tail: Vec<u8>,
}

impl TextDecoder {
    pub fn push(&mut self, chunk: &[u8]) -> String {
        self.tail.extend_from_slice(chunk);
        let keep = match self.tail.utf8_chunks().last() {
            Some(last) if std::str::from_utf8(last.invalid()).is_err_and(|e| e.error_len().is_none()) => {
                last.invalid().len()
            }
            _ => 0,
        };
        let rest = self.tail.split_off(self.tail.len() - keep);
        String::from_utf8_lossy(&std::mem::replace(&mut self.tail, rest)).into_owned()
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Probe {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// `<path> --version`, with the whole environment of the server.
pub async fn probe_binary(path: &str, env: &Env) -> Probe {
    async fn read(pipe: Option<impl AsyncRead + Unpin>) -> String {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut bytes).await;
        }
        String::from_utf8_lossy(&bytes).into_owned()
    }
    if is_batch(path) {
        return Probe::default();
    }
    let mut command = Command::new(path);
    command.arg("--version").env_clear().envs(&env.0).kill_on_drop(true);
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    let Ok(mut child) = command.spawn() else { return Probe::default() };
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let output = tokio::time::timeout(PROBE_TIMEOUT, async {
        let (out, err, _) = tokio::join!(read(stdout), read(stderr), child.wait());
        if out.is_empty() { err } else { out }
    });
    let version = output.await.ok().and_then(|output| parse_version(&output));
    Probe { available: true, path: Some(path.to_owned()), version }
}

/// The first `X.Y`, `X.Y.Z` or `vX.Y.Z-tag` of the first line, else that line.
pub fn parse_version(output: &str) -> Option<String> {
    let output = js::trim(output);
    if output.is_empty() {
        return None;
    }
    let clean = without_colors(output);
    let line = js::trim(js::trim(&clean).split('\n').next().unwrap_or_default());
    let found = line.char_indices().find_map(|(at, _)| line.get(at..).and_then(version_at));
    Some(found.unwrap_or(line).to_owned())
}

fn without_colors(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("\u{1b}[") {
        let (before, escape) = rest.split_at(at);
        out.push_str(before);
        let after = escape.get(2..).unwrap_or_default().trim_start_matches(|c: char| c.is_ascii_digit() || c == ';');
        rest = match after.strip_prefix('m') {
            Some(rest) => rest,
            None => {
                out.push('\u{1b}');
                escape.get(1..).unwrap_or_default()
            }
        };
    }
    out + rest
}

fn version_at(text: &str) -> Option<&str> {
    let digits = |from: usize| text.get(from..).unwrap_or_default().bytes().take_while(u8::is_ascii_digit).count();
    let dot = |at: usize| text.as_bytes().get(at) == Some(&b'.');
    let start = usize::from(text.starts_with('v'));
    let major = digits(start);
    let mut end = start + major;
    if major == 0 || !dot(end) || digits(end + 1) == 0 {
        return None;
    }
    end += 1 + digits(end + 1);
    if dot(end) && digits(end + 1) > 0 {
        end += 1 + digits(end + 1);
    }
    if text.as_bytes().get(end) == Some(&b'-') {
        let tag = |b: &u8| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'.';
        let length = text.get(end + 1..).unwrap_or_default().bytes().take_while(tag).count();
        if length > 0 {
            end += 1 + length;
        }
    }
    text.get(..end)
}
