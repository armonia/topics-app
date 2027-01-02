//! The helpers that ask the system: `lib/bounded-capture.ts`, `system-bins.ts`,
//! `background-shell-output.ts`, `tree-network-peers.ts`, `xpc-attribution.ts`,
//! `pinned-bun-path.ts`.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{mpsc, LazyLock};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::{Deserialize, Serialize};
use topics_server_core::Recent;

use super::jsish;

/// Milliseconds between the SIGTERM at the deadline and the SIGKILL that follows it.
const KILL_GRACE_MS: u64 = 250;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capture {
    pub text: String,
    pub exit_code: Option<i32>,
}

/// Runs `argv` with a deadline on the ANSWER. `None` for a timeout, a signal or a
/// spawn that failed: never "it answered nothing". Blocks the calling thread.
pub fn capture_with_deadline(argv: &[&str], timeout_ms: u64, env: &[(&str, &str)]) -> Option<Capture> {
    let (program, args) = argv.split_first()?;
    let mut child = Command::new(program)
        .args(args)
        .envs(env.iter().copied())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let read = stdout.read_to_end(&mut bytes);
        let _ = tx.send(read.ok().map(|_| String::from_utf8_lossy(&bytes).into_owned()));
    });
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let text = rx.recv_timeout(Duration::from_millis(timeout_ms)).ok().flatten();
    if let Some(text) = text {
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(status)) => return status.code().map(|code| Capture { text, exit_code: Some(code) }),
                Ok(None) => std::thread::sleep(Duration::from_millis(2)),
                Err(_) => break,
            }
        }
    }
    reap_later(child);
    None
}

/// SIGTERM now, SIGKILL after the grace, then collect the child, off the caller's path.
fn reap_later(mut child: std::process::Child) {
    #[cfg(unix)]
    // SAFETY: a signal to a child this function still owns and has not waited for.
    unsafe {
        libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(KILL_GRACE_MS));
        let _ = child.kill();
        let _ = child.wait();
    });
}

/// `lsof` by its full path: launchd starts the server without `/usr/sbin` in PATH.
pub fn lsof() -> &'static str {
    static LSOF: LazyLock<String> = LazyLock::new(|| {
        let found = std::env::var_os("PATH")
            .and_then(|path| std::env::split_paths(&path).map(|d| d.join("lsof")).find(|p| p.is_file()))
            .map(|p| p.to_string_lossy().into_owned());
        found.unwrap_or_else(|| if Path::new("/usr/sbin/lsof").exists() { "/usr/sbin/lsof".into() } else { "lsof".into() })
    });
    &LSOF
}

/// `lsof -a -p <pid> -d 1 -F ftn`: the path of fd 1 when it is a regular file.
pub fn parse_lsof_stdout(text: &str) -> Option<String> {
    let mut regular = false;
    for line in text.split('\n') {
        if let Some(fd) = line.strip_prefix('f') {
            if fd != "1" {
                regular = false;
                continue;
            }
        }
        if let Some(kind) = line.strip_prefix('t') {
            regular = kind == "REG";
            continue;
        }
        if let Some(name) = line.strip_prefix('n') {
            if regular {
                return Some(name.to_string());
            }
        }
    }
    None
}

pub fn stdout_file_of(pid: i64, timeout_ms: u64) -> Option<String> {
    let pid = pid.to_string();
    let capture = capture_with_deadline(&["/usr/sbin/lsof", "-a", "-p", &pid, "-d", "1", "-F", "ftn"], timeout_ms, &[])?;
    parse_lsof_stdout(&capture.text)
}

/// The line the agent reads in its next `BashOutput`.
pub fn frozen_note_line(frozen_ms: i64) -> String {
    let seconds = jsish::round(frozen_ms as f64 / 1000.0) as i64;
    format!(
        "\n[Topics: comando congelato {seconds} s dal freno della memoria (Mac in swap), poi ripreso. Un'operazione con un timeout scaduto durante il fermo e' un effetto del congelamento, non un difetto del codice: rilancia prima di indagare.]\n" // allow-italian: the agent's tool output, same text as Bun
    )
}

fn append_note(path: &Path, note: &str) -> bool {
    use std::io::Write;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| f.write_all(note.as_bytes()))
        .is_ok()
}

pub fn append_frozen_note(path: &Path, frozen_ms: i64) -> bool {
    append_note(path, &frozen_note_line(frozen_ms))
}

/// The same for the brakes of the processor: `why` says which (`FreezeCause::why`).
pub fn append_held_note(path: &Path, held_ms: i64, why: &str) -> bool {
    let seconds = jsish::round(held_ms as f64 / 1000.0) as i64;
    append_note(path, &format!("\n[Topics: comando fermo {seconds} s {why}, poi ripreso. Un'operazione con un timeout scaduto durante il fermo e' un effetto del fermo, non un difetto del codice: rilancia prima di indagare.]\n")) // allow-italian: the agent's tool output
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Peer {
    pub pid: i64,
    pub peer: String,
}

/// `lsof -nP -FpPn -iTCP -sTCP:ESTABLISHED`.
pub fn parse_established_peers(text: &str) -> Vec<Peer> {
    let mut out = Vec::new();
    let mut pid = 0i64;
    for line in text.split('\n') {
        if let Some(rest) = line.strip_prefix('p') {
            pid = jsish::trim(rest).parse().unwrap_or(0);
            continue;
        }
        if let Some(name) = line.strip_prefix('n') {
            if pid != 0 {
                out.push(Peer { pid, peer: name.to_string() });
            }
        }
    }
    out
}

/// The pids outside the tree connected to one of the tree's local endpoints.
pub fn outside_peers_of(rows: &[Peer], tree: &HashSet<i64>) -> Vec<i64> {
    let mine: HashSet<&str> = rows.iter().filter(|r| tree.contains(&r.pid)).filter_map(|r| r.peer.split("->").next()).filter(|l| !l.is_empty()).collect();
    let mut out = Vec::new();
    for r in rows.iter().filter(|r| !tree.contains(&r.pid)) {
        if r.peer.split("->").nth(1).is_some_and(|remote| !remote.is_empty() && mine.contains(remote)) && !out.contains(&r.pid) {
            out.push(r.pid);
        }
    }
    out
}

/// The freezer asks this for every tree of one pass, some seventeen in a row, and
/// each `lsof` lists the whole machine: one listing answers the pass. A mute
/// `lsof` stays mute only for who was already waiting for it.
const SHARED_LISTING: Duration = Duration::from_secs(1);

pub fn established_peers(timeout_ms: u64) -> Option<Vec<Peer>> {
    static LAST: Recent<Vec<Peer>> = Recent::new();
    shared_peers(&LAST, &|argv| capture_with_deadline(argv, timeout_ms, &[]))
}

fn shared_peers(last: &Recent<Vec<Peer>>, run: &dyn Fn(&[&str]) -> Option<Capture>) -> Option<Vec<Peer>> {
    last.get(SHARED_LISTING, || {
        let capture = run(&["/usr/sbin/lsof", "-nP", "-FpPn", "-iTCP", "-sTCP:ESTABLISHED"])?;
        Some(parse_established_peers(&capture.text))
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LaunchctlService {
    pub pid: i64,
    pub label: String,
}

/// The services with a live pid of the `services = { ... }` block.
pub fn parse_launchctl_services(text: &str) -> Vec<LaunchctlService> {
    static BLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n\tservices = \{\n((?s:.*?))\n\t\}").expect("static pattern"));
    static LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9]+)\s+\S+\s+(\S+)$").expect("static pattern"));
    let block = BLOCK.captures(text).map(|c| c.get(1).map_or("", |m| m.as_str())).unwrap_or("");
    block
        .split('\n')
        .filter_map(|line| {
            let m = LINE.captures(jsish::trim(line))?;
            if &m[1] == "0" {
                return None;
            }
            Some(LaunchctlService { pid: m[1].parse().ok()?, label: m[2].to_string() })
        })
        .collect()
}

fn argv0(command: &str) -> &str {
    jsish::trim(command).split(' ').next().unwrap_or("")
}

/// The directory that holds the `.app` bundle.
pub fn install_root_of(app_command: &str) -> Option<String> {
    let first = argv0(app_command);
    let at = first.find(".app/")?;
    let bundle = &first[..at + ".app".len()];
    let root = &bundle[..bundle.rfind('/').map_or(0, |i| i + 1)];
    (root.len() > 1).then(|| root.to_string())
}

pub fn attributable_service_pids(services: &[LaunchctlService], command_of: &dyn Fn(i64) -> Option<String>, install_root: &str) -> Vec<i64> {
    services
        .iter()
        .filter(|s| {
            command_of(s.pid).is_some_and(|cmd| {
                let first = argv0(&cmd);
                !cmd.is_empty() && !first.starts_with("/System/") && first.starts_with(install_root)
            })
        })
        .map(|s| s.pid)
        .collect()
}

pub fn looks_like_app_executable(command: &str) -> bool {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.app/Contents/MacOS/[^/\s]+").expect("static pattern"));
    RE.is_match(argv0(command))
}

const DOMAIN_TTL_MS: i64 = 60_000;

/// `createXpcAttribution`: a pid domain is printed at most once a minute.
#[derive(Default)]
pub struct XpcAttribution {
    cache: HashMap<i64, (i64, Vec<LaunchctlService>)>,
}

impl XpcAttribution {
    /// `print` answers `launchctl print pid/<pid>`, empty on any failure.
    pub fn service_pids_of(
        &mut self,
        app_pid: i64,
        app_command: &str,
        now_ms: i64,
        print: &mut dyn FnMut(i64) -> String,
        command_of: &dyn Fn(i64) -> Option<String>,
    ) -> Vec<i64> {
        let Some(root) = install_root_of(app_command) else { return Vec::new() };
        if self.cache.get(&app_pid).is_none_or(|(at, _)| now_ms - at > DOMAIN_TTL_MS) {
            let services = parse_launchctl_services(&print(app_pid));
            self.cache.insert(app_pid, (now_ms, services));
        }
        let services = self.cache.get(&app_pid).map(|(_, s)| s.as_slice()).unwrap_or(&[]);
        attributable_service_pids(services, command_of, &root)
    }

    pub fn reset(&mut self) {
        self.cache.clear();
    }
}

/// `launchctl print pid/<pid>` with a deadline, empty on any failure.
pub fn print_pid_domain(pid: i64, timeout_ms: u64) -> String {
    let domain = format!("pid/{pid}");
    match capture_with_deadline(&["/bin/launchctl", "print", &domain], timeout_ms, &[]) {
        Some(c) if c.exit_code == Some(0) => c.text,
        _ => String::new(),
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct PinnedBunPath {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// The PATH that puts the Bun pinned by the repo's `.bun-version` first.
pub fn pinned_bun_path(cwd: &str, base_path: Option<&str>, root: &str) -> PinnedBunPath {
    let Ok(want) = std::fs::read(Path::new(cwd).join(".bun-version")) else { return PinnedBunPath::default() };
    let want = String::from_utf8_lossy(&want);
    let want = jsish::trim(&want);
    if want.is_empty() || want.contains(['\\', '/']) {
        return PinnedBunPath::default();
    }
    let dir = Path::new(root).join(want);
    if !dir.join("bun").exists() {
        let note = format!("[pinned-bun] Bun {want} is pinned in {cwd} but not installed in {root}: checks run the PATH Bun");
        return PinnedBunPath { path: None, note: Some(note) };
    }
    let dir = dir.to_string_lossy().into_owned();
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    let path = match base_path {
        Some(base) if !base.is_empty() => format!("{dir}{delimiter}{base}"),
        _ => dir,
    };
    PinnedBunPath { path: Some(path), note: None }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    #[test]
    fn one_pass_of_the_freezer_starts_one_lsof() {
        let (last, started) = (Recent::new(), Cell::new(0));
        let run = |argv: &[&str]| {
            assert_eq!(argv[0], "/usr/sbin/lsof");
            started.set(started.get() + 1);
            Some(Capture { text: "p42\nn127.0.0.1:5000->127.0.0.1:6000\n".into(), exit_code: Some(0) })
        };
        for _ in 0..17 {
            let peers = shared_peers(&last, &run).expect("a listing");
            assert_eq!(peers, [Peer { pid: 42, peer: "127.0.0.1:5000->127.0.0.1:6000".into() }]);
        }
        assert_eq!(started.get(), 1);
    }

    #[test]
    fn a_mute_lsof_is_asked_again_and_never_reads_as_nobody() {
        let (last, started) = (Recent::new(), Cell::new(0));
        let mute = |_: &[&str]| {
            started.set(started.get() + 1);
            None
        };
        assert_eq!((shared_peers(&last, &mute), shared_peers(&last, &mute)), (None, None));
        assert_eq!(started.get(), 2);
    }
}
