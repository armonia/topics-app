//! The `bash` tool of the native runtime. Port of the `bash` arm of
//! `executeTool` and of `runCommand` (`tools.ts`), with `bash-timeout.ts` and
//! the signal guard (`signal-guard.ts`, whose scripts live in `src/shell/` and
//! are compared with the server's by `signal-guard-parity.test.ts`).
//!
//! The command runs in its own process group, so a timeout or a Stop stops the
//! whole tree, not the shell alone. Output is merged in arrival order and kept
//! as head plus tail while it comes in; its last part goes out live on the
//! journal (`tool_update`) while the command runs. The deadline can be frozen and thawed
//! by pid (the swap freezer of the server). A heavy command stands in the
//! machine-wide line first (`heavy.rs`); its deadline starts when it does.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

const DEFAULT_TIMEOUT_MS: u64 = 120_000;
const MAX_TIMEOUT_MS: u64 = 600_000;
const TIMEOUT_HINT: &str = "Pass a larger \"timeout\" (milliseconds, up to 600000), or start a longer command with run_command and follow it with wait_for_process. A background command is capped too (10 minutes by default): if that is not enough, shorten the work or schedule it.";
/// Windows with no Git Bash: said plainly instead of a spawn error naming a missing file.
const NO_BASH: &str = "bash is not available on this machine: install Git for Windows (it ships Git Bash), then run the command again.";
const CANCELLED: &str = "[comando interrotto: il turno è stato annullato mentre girava]";
const HEAD_CHARS: usize = 4_000;
const TAIL_CHARS: usize = 10_000;
const MAX_OUTPUT_CHARS: usize = 30_000;
/// How much of a running command's output the live tail keeps, in bytes: the last part, whatever it prints.
const LIVE_TAIL_BYTES: usize = 16 * 1024;
/// The live tail goes out at most this often.
const LIVE_TAIL_EVERY: Duration = Duration::from_millis(250);
const DRAIN_AFTER_EXIT: Duration = Duration::from_millis(250);
const GRACE_AFTER_KILL: Duration = Duration::from_millis(2_000);
/// Same limit as `MAX_BY_CWD` in `signal-guard.ts`.
#[cfg(unix)]
const GUARD_MAX_BY_CWD: &str = "20";
#[cfg(unix)]
const GUARD: &str = include_str!("shell/guard.sh");
#[cfg(unix)]
const PREAMBLE: &str = include_str!("shell/preamble.sh");

/// The variables an agent's command inherits (`agent-env.ts`, `ENV_ALLOWLIST`).
const ENV_ALLOWLIST: &[&str] = &[
    "PATH", "HOME", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "NODE_ENV", "TZ", "USER", "SHELL", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "ANTHROPIC_API_KEY",
];
/// Windows only, as in `agent-env.ts`: where a CLI keeps its login and finds the
/// system (without APPDATA `gh` reads no hosts.yml). Paths and machine facts, no secrets.
#[cfg(windows)]
const ENV_ALLOWLIST_WINDOWS: &[&str] = &[
    "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SystemRoot", "SystemDrive", "windir", "ComSpec",
    "PATHEXT", "TEMP", "TMP", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles",
    "USERNAME", "USERDOMAIN", "COMPUTERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
];
#[cfg(not(windows))]
const ENV_ALLOWLIST_WINDOWS: &[&str] = &[];
const ENV_DENY: &[&str] = &["API_KEY", "TOKEN", "SECRET", "PASSWORD", "PRIVATE_KEY", "CREDENTIAL", "AUTH"];

/// What reaches a running command from the pipe, besides a Stop.
#[derive(Debug)]
pub enum CmdControl {
    Freeze(u64),
    Thaw(u64, u64),
}

pub struct Outcome {
    pub content: String,
    pub is_error: bool,
}

/// The agent's environment: the allowlist that passes the blocklist, the browser preload, and the session key when there is one.
pub(crate) fn agent_env(session: Option<&str>, home: &Path) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = Vec::new();
    for key in ENV_ALLOWLIST.iter().chain(ENV_ALLOWLIST_WINDOWS) {
        let Ok(value) = std::env::var(key) else { continue };
        if value.is_empty() {
            continue;
        }
        let upper = key.to_uppercase();
        if *key != "ANTHROPIC_API_KEY" && ENV_DENY.iter().any(|d| upper.contains(d)) {
            continue;
        }
        env.push((key.to_string(), value));
    }
    if std::env::var("PW_OFFLOAD").as_deref() != Ok("off") {
        let preload = home.join(".claude/setup/shared/pw-offload/preload.cjs");
        if preload.exists() {
            env.push(("NODE_OPTIONS".into(), format!("--require={}", preload.to_string_lossy())));
        }
    }
    if let Some(session) = session {
        env.push(("TOPICS_SESSION_KEY".into(), session.to_string()));
    }
    env
}

fn single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// FNV-1a, enough to name a directory by the content of the scripts.
#[cfg(unix)]
fn fnv(parts: &[&str]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for p in parts {
        for b in p.bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    }
    h
}

/// Writes the guard scripts once per content version and returns their directory.
#[cfg(unix)]
fn signal_guard_dir() -> Option<PathBuf> {
    let guard = GUARD.replace("__MAX__", GUARD_MAX_BY_CWD);
    let dir = std::env::temp_dir().join(format!("topics-signal-guard-rs-{:012x}", fnv(&[&guard, PREAMBLE]) & 0xffff_ffff_ffff));
    write_guard(&dir, &guard).ok()?;
    Some(dir)
}

/// Two calls can start at once: a script run while it is open for writing fails
/// with `Text file busy`. One writer at a time, each file appears whole by
/// rename, and each is run once before the folder is declared ready, because a
/// command another thread is spawning holds the writer's descriptor until its `exec`.
#[cfg(unix)]
fn write_guard(dir: &Path, guard: &str) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    if dir.join("preamble.sh").exists() {
        return Ok(());
    }
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    let put = |name: &str, text: &str, mode: u32| {
        // Another host process may be writing the same folder.
        let part = dir.join(format!(".{name}.{}", std::process::id()));
        std::fs::write(&part, text)?;
        std::fs::set_permissions(&part, std::fs::Permissions::from_mode(mode))?;
        std::fs::rename(part, dir.join(name))
    };
    for name in ["kill", "pkill", "killall"] {
        put(name, guard, 0o755)?;
        wait_until_runnable(&dir.join(name));
    }
    // Last: its presence says the folder is whole.
    put("preamble.sh", PREAMBLE, 0o644)
}

/// Runs a guard script with no target, which signals nothing, until the system
/// lets it: no descriptor is left writing it, and none can appear any more.
#[cfg(unix)]
fn wait_until_runnable(script: &Path) {
    for _ in 0..200 {
        let ran = std::process::Command::new(script).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
        if ran.err().and_then(|e| e.raw_os_error()) != Some(libc::ETXTBSY) {
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Windows cannot tell whose a process is (no `ps -axo`, no `lsof`), so its
/// guard lets a signal reach only the shell's own jobs. `taskkill` is not covered,
/// on any platform.
#[cfg(windows)]
fn signal_guard_dir() -> Option<PathBuf> {
    let dir = std::env::temp_dir().join(format!("topics-signal-guard-rs-{}", std::process::id()));
    if !dir.join("preamble.sh").exists() {
        write_windows_guard(&dir).ok()?;
    }
    Some(dir)
}

#[cfg(any(windows, test))]
fn write_windows_guard(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    // The scripts are LF whatever the checkout did: bash reads no CR.
    for name in ["kill", "pkill", "killall"] {
        std::fs::write(dir.join(name), include_str!("shell/refuse-windows.sh").replace('\r', ""))?;
    }
    // Last: its presence says the folder is whole.
    std::fs::write(dir.join("preamble.sh"), include_str!("shell/preamble-windows.sh").replace('\r', ""))
}

fn shell_path(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    if cfg!(windows) {
        text.replace('\\', "/")
    } else {
        text
    }
}

/// The agent's command with the guard sourced in front, on the same line.
fn guarded_command(command: &str, workspace: &Path) -> String {
    match signal_guard_dir() {
        // Forward slashes: the preamble takes the folder of its own path.
        Some(dir) => format!("source {} {}; {command}", single_quote(&shell_path(&dir.join("preamble.sh"))), single_quote(&workspace.to_string_lossy())),
        None => command.to_string(),
    }
}

/// `resolveBashTimeoutMs`: the model's `timeout` when positive, capped.
fn timeout_ms(requested: &Value) -> u64 {
    match requested.as_f64() {
        Some(n) if n.is_finite() && n > 0.0 => (n.round() as u64).min(MAX_TIMEOUT_MS),
        _ => DEFAULT_TIMEOUT_MS,
    }
}

/// Head and tail of a stream, counting what fell out between them (`createHeadTail`).
struct HeadTail {
    head: Vec<char>,
    tail: Vec<char>,
    dropped: usize,
}

impl HeadTail {
    fn new() -> Self {
        Self { head: Vec::new(), tail: Vec::new(), dropped: 0 }
    }

    fn append(&mut self, s: &str) {
        let mut chars = s.chars();
        while self.head.len() < HEAD_CHARS {
            match chars.next() {
                Some(c) => self.head.push(c),
                None => return,
            }
        }
        self.tail.extend(chars);
        if self.tail.len() > TAIL_CHARS * 2 {
            let cut = self.tail.len() - TAIL_CHARS;
            self.dropped += cut;
            self.tail.drain(..cut);
        }
    }

    fn text(&self) -> String {
        let mut gone = self.dropped;
        let mut tail: &[char] = &self.tail;
        if tail.len() > TAIL_CHARS {
            gone += tail.len() - TAIL_CHARS;
            tail = &tail[tail.len() - TAIL_CHARS..];
        }
        let head: String = self.head.iter().collect();
        let tail: String = tail.iter().collect();
        if gone > 0 {
            format!("{head}\n\n[...troncato: {gone} caratteri nel mezzo, restano l'inizio e la fine]\n\n{tail}")
        } else {
            head + &tail
        }
    }
}

/// The last `LIVE_TAIL_BYTES` of the output and when they are next due. Bytes,
/// decoded only when they go out, so a character split across two reads is whole.
struct LiveTail {
    bytes: Vec<u8>,
    sent_at: Instant,
    due: Option<Instant>,
}

impl LiveTail {
    fn new() -> Self {
        Self { bytes: Vec::new(), sent_at: Instant::now(), due: None }
    }

    fn append(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        if self.bytes.len() > LIVE_TAIL_BYTES {
            self.bytes.drain(..self.bytes.len() - LIVE_TAIL_BYTES);
            // Cut at a line start when a line follows it. One line longer than the
            // buffer (a `\r` progress bar) has none, even once closed by its newline:
            // cutting there would send an empty tail, so it goes from a whole character.
            let line_start = self.bytes.iter().position(|b| *b == b'\n').map_or(0, |i| i + 1);
            let from = if line_start < self.bytes.len() { line_start } else { 0 };
            let split = self.bytes[from..].iter().take_while(|b| **b & 0xc0 == 0x80).count();
            self.bytes.drain(..from + split);
        }
        self.due.get_or_insert(self.sent_at + LIVE_TAIL_EVERY);
    }

    fn take_due(&mut self) -> String {
        self.due = None;
        self.sent_at = Instant::now();
        String::from_utf8_lossy(&self.bytes).into_owned()
    }
}

/// Number of UTF-16 units, what JavaScript calls a string's length.
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `truncate` of `tools.ts`: the first `max` units and a count of the rest.
pub(crate) fn truncate(s: &str, max: usize) -> String {
    let total = utf16_len(s);
    if total <= max {
        return s.to_string();
    }
    let mut units = 0;
    let mut head = String::new();
    for c in s.chars() {
        let w = c.len_utf16();
        if units + w > max {
            break;
        }
        units += w;
        head.push(c);
    }
    format!("{head}\n\n[...troncato: altri {} caratteri]", total - units)
}

/// A UTF-8 decoder that keeps the bytes of a character split across two reads.
#[derive(Default)]
struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        match std::str::from_utf8(&self.pending) {
            Ok(s) => {
                let out = s.to_string();
                self.pending.clear();
                out
            }
            Err(e) => {
                let valid = e.valid_up_to();
                let mut out = String::from_utf8_lossy(&self.pending[..valid]).into_owned();
                match e.error_len() {
                    // A real error in the middle: replace it and go on.
                    Some(n) => {
                        out.push('\u{fffd}');
                        let rest = self.pending.split_off(valid + n);
                        self.pending = rest;
                        out.push_str(&self.push(&[]));
                    }
                    // An incomplete character at the end: wait for the rest.
                    None => {
                        self.pending.drain(..valid);
                    }
                }
                out
            }
        }
    }
}

/// The argv of the command at agent priority (`lowPriorityArgv`). Unchanged on Windows, as there.
pub(crate) fn priority_argv(argv: Vec<String>) -> Vec<String> {
    let mut out = argv;
    if cfg!(windows) {
        return out;
    }
    if Path::new("/usr/bin/nice").exists() {
        out = [vec!["/usr/bin/nice".into(), "-n".into(), "15".into()], out].concat();
    }
    if cfg!(target_os = "macos") && Path::new("/usr/sbin/taskpolicy").exists() {
        out = [vec!["/usr/sbin/taskpolicy".into(), "-c".into(), "utility".into()], out].concat();
    }
    out
}

pub(crate) struct Ran {
    pub out: String,
    pub code: Option<i32>,
    pub cancelled: bool,
}

/// One process run by `run_command`: what `runCommand` of `tools.ts` takes.
pub(crate) struct Job<'a> {
    /// The argv as it is spawned (priority wrapper already applied).
    pub argv: Vec<String>,
    pub cwd: &'a Path,
    pub timeout: u64,
    pub env: Vec<(String, String)>,
    /// The command line announced on the journal (`cmd_start`/`cmd_end`); none for a search the server runs.
    pub announce: Option<&'a str>,
    /// The server whose line a heavy `announce` stands in before it starts; none = it just runs.
    pub line: Option<&'a str>,
    /// The tool call its running output is shown under (`tool_update`); none = nothing goes out live.
    pub live: Option<&'a str>,
    /// The line added after the kill notice when the deadline expires.
    pub kill_note: Option<&'a str>,
}

/// Reads a pipe to its end, also past the answer: closed earlier, it would kill
/// what the command left in the background at its next line.
async fn pump(mut pipe: impl tokio::io::AsyncRead + Unpin, is_err: bool, tx: mpsc::UnboundedSender<(bool, Vec<u8>)>) {
    let mut buf = vec![0u8; 16 * 1024];
    while let Ok(n) = pipe.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let _ = tx.send((is_err, buf[..n].to_vec()));
    }
}

pub(crate) async fn run_command(
    job: Job<'_>,
    mut abort: watch::Receiver<Option<String>>,
    mut ctl: mpsc::UnboundedReceiver<CmdControl>,
    emit: &mut (dyn FnMut(Value) + Send),
) -> Ran {
    let Job { argv, cwd, timeout, env, announce, line, live, kill_note } = job;
    if abort.borrow().is_some() {
        return Ran { out: CANCELLED.into(), code: None, cancelled: true };
    }
    // A missing cwd is named, not left to the spawn.
    match std::fs::metadata(cwd) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return Ran { out: format!("working directory is not a directory: {}", cwd.display()), code: None, cancelled: false },
        Err(_) => {
            return Ran {
                out: format!("working directory does not exist: {} (the session's folder was removed or moved; nothing was run)", cwd.display()),
                code: None,
                cancelled: false,
            }
        }
    }
    // The place is held to the end of this function: dropped with the command's answer.
    let crate::heavy::Queued { place: _place, note } = match (line, announce) {
        (Some(server), Some(command)) => crate::heavy::place_for(server, command, &abort).await,
        _ => Default::default(),
    };
    if abort.borrow().is_some() {
        return Ran { out: CANCELLED.into(), code: None, cancelled: true };
    }
    let mut cmd = tokio::process::Command::new(&argv[0]);
    cmd.args(&argv[1..]).current_dir(cwd).env_clear().envs(env);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    crate::platform::isolate(&mut cmd);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return Ran { out: e.to_string(), code: None, cancelled: false },
    };
    let tree = crate::platform::Tree::of(&child);
    let pid = tree.pid();
    if let Some(command) = announce {
        emit(json!({"e":"cmd_start","pid":pid,"command":command,"at":crate::turn::now_ms()}));
    }

    // Both pipes feed one channel, so the output keeps its arrival order.
    let (tx, mut rx) = mpsc::unbounded_channel::<(bool, Vec<u8>)>();
    if let Some(out) = child.stdout.take() {
        tokio::spawn(pump(out, false, tx.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(pump(err, true, tx.clone()));
    }
    drop(tx);

    let mut collected = HeadTail::new();
    let mut tail = LiveTail::new();
    let mut decoders = [Utf8Stream::default(), Utf8Stream::default()];
    let mut cancelled = false;
    let mut code: Option<i32> = None;
    let mut exited = false;
    let mut deadline: Option<Instant> = Some(Instant::now() + Duration::from_millis(timeout));
    let mut left = Duration::from_millis(timeout);
    // Set once the command is dead or asked to die: the answer goes out at it.
    let mut finish_at: Option<Instant> = None;
    let mut streams_open = true;
    let mut abort_open = true;

    loop {
        let wait_deadline = async {
            match deadline {
                Some(d) => tokio::time::sleep_until(d).await,
                None => std::future::pending::<()>().await,
            }
        };
        let wait_finish = async {
            match finish_at {
                Some(d) => tokio::time::sleep_until(d).await,
                None => std::future::pending::<()>().await,
            }
        };
        let wait_tail = async {
            match tail.due {
                Some(d) => tokio::time::sleep_until(d).await,
                None => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            _ = wait_tail, if live.is_some() => {
                emit(json!({"e":"tool_update","id":live,"r":tail.take_due()}));
            }
            chunk = rx.recv(), if streams_open => match chunk {
                Some((is_err, bytes)) => {
                    if live.is_some() {
                        tail.append(&bytes);
                    }
                    let text = decoders[is_err as usize].push(&bytes);
                    collected.append(&text);
                }
                None => {
                    streams_open = false;
                    // Every pipe is closed: nothing more can come. A killed command still
                    // has to be seen exiting: the pipes close before the process is gone.
                    // `finish_at` caps the wait.
                    if exited {
                        break;
                    }
                }
            },
            status = child.wait(), if !exited => {
                exited = true;
                // Killed by a signal: no exit code, which the caller reports as `[exit null]`.
                code = status.ok().and_then(|s| s.code());
                if !streams_open {
                    break;
                }
                // What is still in the pipe gets a short drain, then the answer goes out.
                finish_at = Some(Instant::now() + DRAIN_AFTER_EXIT);
            }
            _ = wait_deadline, if deadline.is_some() => {
                deadline = None;
                tree.stop();
                collected.append(&format!("\n[comando ucciso dopo {timeout}ms]{}", kill_note.map(|n| format!("\n{n}")).unwrap_or_default()));
                finish_at = Some(Instant::now() + GRACE_AFTER_KILL);
            }
            changed = abort.changed(), if abort_open => {
                if changed.is_err() {
                    abort_open = false;
                } else if abort.borrow().is_some() && !cancelled {
                    cancelled = true;
                    deadline = None;
                    tree.stop();
                    collected.append(&format!("\n{CANCELLED}"));
                    finish_at = Some(Instant::now() + GRACE_AFTER_KILL);
                    abort_open = false;
                }
            }
            Some(c) = ctl.recv() => match c {
                CmdControl::Freeze(p) if p as u32 == pid => {
                    if let Some(d) = deadline.take() {
                        left = d.saturating_duration_since(Instant::now());
                    }
                }
                CmdControl::Thaw(p, frozen_ms) if p as u32 == pid => {
                    collected.append(&format!("\n[fermo {} s: Topics lo ha congelato con il Mac in swap, poi e' ripreso]", (frozen_ms as f64 / 1000.0).round() as u64));
                    if finish_at.is_none() {
                        deadline = Some(Instant::now() + left);
                    }
                }
                _ => {}
            },
            _ = wait_finish, if finish_at.is_some() => break,
        }
    }
    if !exited {
        // The grace ran out and the answer goes: the signals already under way end it, this reaps it.
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
    }
    if announce.is_some() {
        emit(json!({"e":"cmd_end","pid":pid}));
    }
    let out = match note {
        Some(note) => format!("{note}\n{}", collected.text()),
        None => collected.text(),
    };
    Ran { out, code, cancelled }
}

/// What this host saw each chat leave running: the spec's list is from the
/// start of the turn, so a later command of the same turn reads this one too.
static STARTED: std::sync::Mutex<Vec<(String, String)>> = std::sync::Mutex::new(Vec::new());

fn remember(session: &str, left: &[crate::chat_procs::ChatProcess]) {
    let mut started = STARTED.lock().unwrap_or_else(|e| e.into_inner());
    started.extend(left.iter().map(|p| (session.to_string(), p.key())));
}

/// The server's list (`spec.processes.owned`) plus this host's, space separated.
fn owned(session: &str, listed: &Value) -> String {
    let started = STARTED.lock().unwrap_or_else(|e| e.into_inner());
    let mine = started.iter().filter(|(s, _)| s == session).map(|(_, key)| key.as_str());
    listed.as_array().into_iter().flatten().filter_map(Value::as_str).chain(mine).collect::<Vec<_>>().join(" ")
}

/// What marks a command's processes, and what its signal guard reads.
fn chat_env(mark: &str, server_pid: u32, owned: &str) -> [(String, String); 3] {
    [
        (crate::chat_procs::MARK_ENV.into(), mark.into()),
        ("TOPICS_SIGNAL_GUARD_OWNED".into(), owned.into()),
        ("TOPICS_SIGNAL_GUARD_PROTECT".into(), server_pid.to_string()),
    ]
}

/// One `bash` call, `call` its id. `abort` flips on a Stop; `ctl` carries freeze and thaw lines.
#[allow(clippy::too_many_arguments)]
pub async fn run(
    call: &str,
    input: &Value,
    workspace: &Path,
    home: &Path,
    spec: &Value,
    abort: watch::Receiver<Option<String>>,
    ctl: mpsc::UnboundedReceiver<CmdControl>,
    emit: &mut (dyn FnMut(Value) + Send),
) -> Outcome {
    let cwd = match input["cwd"].as_str().filter(|c| !c.is_empty()) {
        Some(c) => match crate::tools::resolve_in_workspace(workspace, c) {
            Ok(p) => p,
            Err(e) => return Outcome { content: e, is_error: true },
        },
        None => crate::tools::normalized(workspace),
    };
    let command = input["command"].as_str().unwrap_or("");
    let Some(shell) = crate::platform::bash_program() else {
        return Outcome { content: NO_BASH.into(), is_error: true };
    };
    let session = spec["sessionKey"].as_str().unwrap_or("unknown");
    let server_pid = spec["processes"]["serverPid"].as_u64().unwrap_or(0) as u32;
    let mark = crate::chat_procs::new_mark();
    let mut env = agent_env(Some(session), home);
    env.extend(chat_env(&mark, server_pid, &owned(session, &spec["processes"]["owned"])));
    let job = Job {
        argv: priority_argv(vec![shell.to_string_lossy().into_owned(), "-lc".into(), guarded_command(command, &crate::tools::normalized(workspace))]),
        cwd: &cwd,
        timeout: timeout_ms(&input["timeout"]),
        env,
        announce: Some(command),
        line: spec["server"]["baseUrl"].as_str(),
        live: Some(call),
        kill_note: Some(TIMEOUT_HINT),
    };
    let mut shell_pid = 0;
    let ran = run_command(job, abort, ctl, &mut |e: Value| {
        if e["e"] == "cmd_start" {
            shell_pid = e["pid"].as_u64().unwrap_or(0) as u32;
        }
        emit(e);
    })
    .await;
    let keep = command.contains("TOPICS_KEEP=1");
    let left = tokio::task::spawn_blocking(move || crate::chat_procs::left_behind(&mark, server_pid, shell_pid, keep)).await.unwrap_or_default();
    if !left.is_empty() {
        remember(session, &left);
        let list: Vec<Value> = left.iter().map(|p| json!({"pid": p.pid, "started": p.started, "keep": p.keep})).collect();
        emit(json!({"e": "procs_started", "list": list, "at": crate::turn::now_ms()}));
    }
    let trimmed = ran.out.trim();
    let body = truncate(if trimmed.is_empty() { "(nessun output)" } else { trimmed }, MAX_OUTPUT_CHARS);
    // A cancelled command did not fail: `[exit null]` would send the model looking for a fault that never was.
    if ran.cancelled {
        return Outcome { content: body, is_error: true };
    }
    match ran.code {
        Some(0) => Outcome { content: body, is_error: false },
        Some(n) => Outcome { content: format!("[exit {n}]\n{body}"), is_error: true },
        None => Outcome { content: format!("[exit null]\n{body}"), is_error: true },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn head_and_tail_keep_both_ends_of_a_long_stream() {
        let mut h = HeadTail::new();
        h.append(&"a".repeat(100_000));
        h.append("THE-END");
        let t = h.text();
        assert!(t.contains("[...troncato:"));
        assert!(t.ends_with("THE-END"));
        assert!(t.chars().count() < 15_000);
    }

    #[test]
    fn a_split_character_is_kept_whole() {
        let mut d = Utf8Stream::default();
        let bytes = "è".as_bytes();
        assert_eq!(d.push(&bytes[..1]), "");
        assert_eq!(d.push(&bytes[1..]), "è");
    }

    #[test]
    fn the_timeout_is_capped_and_defaults() {
        assert_eq!(timeout_ms(&json!(900_000)), 600_000);
        assert_eq!(timeout_ms(&json!(-1)), 120_000);
        assert_eq!(timeout_ms(&json!(null)), 120_000);
        assert_eq!(timeout_ms(&json!(600)), 600);
    }

    /// One `bash` call on this machine's real shell (Git Bash on Windows).
    fn run_here(input: Value) -> (Outcome, Duration) {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let dir = std::env::temp_dir();
        let (_abort_tx, abort) = watch::channel(None);
        let (_ctl_tx, ctl) = mpsc::unbounded_channel();
        let started = std::time::Instant::now();
        let out = rt.block_on(run("call", &input, &dir, &dir, &json!({"sessionKey": "s"}), abort, ctl, &mut |_: Value| {}));
        // The drop counts: on Windows it waits for the blocking pipe readers, so a
        // survivor still holding the output shows up as time here.
        drop(rt);
        (out, started.elapsed())
    }

    #[test]
    fn a_command_runs_in_bash_and_its_exit_code_is_reported() {
        let (out, _) = run_here(json!({"command": "echo \"$((40 + 2))\"; exit 3"}));
        assert!(out.is_error);
        assert_eq!(out.content, "[exit 3]\n42");
    }

    #[test]
    fn a_command_past_its_deadline_is_killed_with_its_children() {
        // A background child that would write a file after the deadline: only a
        // kill of the whole tree stops it, killing the shell alone does not.
        let marker = std::env::temp_dir().join(format!("turn-host-tree-kill-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let late = marker.to_string_lossy().replace('\\', "/");
        let (out, took) = run_here(json!({"command": format!("(sleep 2; echo late > '{late}') & sleep 30"), "timeout": 500}));
        assert!(out.content.contains("[comando ucciso dopo 500ms]"), "{}", out.content);
        assert!(took < Duration::from_secs(10), "the call or its pipes outlived the kill: {took:?}");
        std::thread::sleep(Duration::from_secs(3));
        assert!(!marker.exists(), "a child outlived the kill");
    }

    #[test]
    fn the_wait_in_the_heavy_line_is_in_the_result_of_the_command() {
        let granted = json!({"state": "granted", "id": "w1", "reason": "load high (2.4 per core)"});
        let base = crate::heavy::tests::fake_line(vec![(1_100, granted)]);
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let dir = std::env::temp_dir();
        let (_abort_tx, abort) = watch::channel(None);
        let (_ctl_tx, ctl) = mpsc::unbounded_channel();
        // Heavy to the recogniser, instant to run: `cargo` is never reached.
        let input = json!({"command": "echo ran; true || cargo test"});
        let spec = json!({"sessionKey": "s", "server": {"baseUrl": base}});
        let out = rt.block_on(run("call", &input, &dir, &dir, &spec, abort, ctl, &mut |_: Value| {}));
        assert_eq!(out.content, "[heavy commands queue: waited 1s (load high (2.4 per core)), then got its place]\nran");
    }

    #[test]
    fn truncate_counts_utf16_units() {
        assert_eq!(truncate("abc", 5), "abc");
        assert_eq!(truncate("abcdef", 4), "abcd\n\n[...troncato: altri 2 caratteri]");
    }
}

/// The Windows guard is plain bash, so its verdicts are checked wherever bash is.
#[cfg(all(test, unix))]
mod windows_guard_tests {
    use super::*;

    #[test]
    fn only_the_jobs_of_the_shell_take_a_signal() {
        let dir = std::env::temp_dir().join(format!("topics-windows-guard-{}", std::process::id()));
        write_windows_guard(&dir).unwrap();
        for name in ["kill", "pkill", "killall"] {
            std::fs::set_permissions(dir.join(name), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        }
        let mut other = std::process::Command::new("sleep").arg("60").spawn().unwrap();
        let pid = other.id();
        let run = |command: &str| {
            let line = format!("source {}; {command}", single_quote(&dir.join("preamble.sh").to_string_lossy()));
            let out = std::process::Command::new("/bin/bash").args(["-c", &line]).env_remove("BASH_ENV").output().unwrap();
            (out.status.success(), String::from_utf8_lossy(&out.stderr).into_owned())
        };
        for command in [
            format!("kill {pid}"),
            format!("kill -9 {pid}"),
            format!("kill -s TERM {pid}"),
            format!("command kill {pid}"),
            format!("env kill {pid}"),
            format!("bash -c 'kill {pid}'"),
            format!("sleep 5 & kill $! {pid}"),
            "kill -9 -1".into(),
            "pkill sleep".into(),
            "killall sleep".into(),
        ] {
            let (ok, said) = run(&command);
            assert!(!ok && said.contains("topics signal guard: refused"), "{command}: {ok} {said}");
        }
        assert!(other.try_wait().unwrap().is_none(), "a refused signal was sent");
        for command in ["sleep 30 & kill $!", "sleep 30 & kill %1", "sleep 30 & kill -9 $!", "sleep 30 & kill -s TERM $!", "kill -l", &format!("kill -0 {pid}")] {
            let (ok, said) = run(command);
            assert!(ok, "{command}: {said}");
        }
        let _ = other.kill();
        let _ = other.wait();
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// `server/lib/chat-processes.test.ts` on the road every native turn takes.
#[cfg(all(test, unix))]
#[path = "bash_chat_tests.rs"]
mod chat_process_tests;
