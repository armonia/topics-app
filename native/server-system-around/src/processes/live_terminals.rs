//! `lib/live-terminals.ts`: all the live terminals of the machine, from Topics'
//! own PTYs, tmux panes and Terminal.app tabs.
//!
//! Bun reads Terminal.app in the background once a good list exists. Here `list`
//! sets `refresh_due`, and the caller runs `refresh_terminal_app` off the request.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use regex::Regex;
use serde::{Deserialize, Serialize};
use topics_server_core::js::iso_time;

use super::jsish;
use super::ports::TopicsTerminalsPort;
use super::probes::lsof;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveTerminal {
    pub id: String,
    pub source: String,
    pub title: String,
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub tty: Option<String>,
    pub busy: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct RunError {
    pub message: String,
    pub stderr: String,
    pub code: Option<serde_json::Value>,
    pub killed: Option<bool>,
    pub signal: Option<String>,
}

pub trait Runner {
    fn run(&mut self, file: &str, args: &[&str], timeout_ms: u64) -> Result<String, RunError>;
}

/// The production runner: `execFile` with its timeout.
pub struct SystemRunner;

impl Runner for SystemRunner {
    fn run(&mut self, file: &str, args: &[&str], timeout_ms: u64) -> Result<String, RunError> {
        let failed = |message: String| RunError { message, ..Default::default() };
        let mut child = Command::new(file)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| RunError {
                code: (e.kind() == std::io::ErrorKind::NotFound).then(|| "ENOENT".into()),
                ..failed(format!("spawn {file}: {e}"))
            })?;
        fn drain(pipe: Option<impl std::io::Read + Send + 'static>) -> std::thread::JoinHandle<String> {
            std::thread::spawn(move || {
                let mut bytes = Vec::new();
                if let Some(mut pipe) = pipe {
                    let _ = pipe.read_to_end(&mut bytes);
                }
                String::from_utf8_lossy(&bytes).into_owned()
            })
        }
        let (out, err) = (drain(child.stdout.take()), drain(child.stderr.take()));
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
                _ => break None,
            }
        };
        let line = format!("Command failed: {file} {}", args.join(" "));
        let Some(status) = status else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RunError { killed: Some(true), signal: Some("SIGTERM".into()), ..failed(line) });
        };
        let stdout = out.join().unwrap_or_default();
        if status.success() {
            return Ok(stdout);
        }
        let stderr = err.join().unwrap_or_default();
        let code = status.code().map(Into::into);
        Err(RunError { message: format!("{line}\n{stderr}"), stderr, code, killed: Some(false), signal: None })
    }
}

/// `createChangeLogger` of `lib/log-on-change.ts`: a line is printed when it
/// changes. `None` forgets the key.
pub trait ChangeLog {
    fn changed(&mut self, key: &str, line: Option<&str>);
    fn log(&mut self, line: &str);
}

const TMUX_FORMAT: &str = "#{pane_id}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_tty}\t#{pane_current_command}\t#{pane_current_path}\t#{window_name}";

fn row(id: String, source: &str, title: String, tty: Option<String>) -> LiveTerminal {
    LiveTerminal { id, source: source.into(), title, command: None, cwd: None, tty, busy: None, session_id: None }
}

pub fn parse_tmux_panes(stdout: &str) -> Vec<LiveTerminal> {
    let filled = |s: &str| (!s.is_empty()).then(|| s.to_string());
    stdout
        .split('\n')
        .filter_map(|line| {
            let f: Vec<&str> = line.split('\t').collect();
            if f.len() < 8 || !is_pane_id(f[0]) {
                return None;
            }
            let title = format!("{}:{}.{}", f[1], f[2], f[3]);
            let mut pane = row(format!("tmux:{}", f[0]), "tmux", title, filled(f[4]));
            pane.command = filled(f[5]);
            pane.cwd = filled(f[6]);
            Some(pane)
        })
        .collect()
}

fn is_pane_id(text: &str) -> bool {
    text.strip_prefix('%').is_some_and(|d| !d.is_empty() && d.chars().all(|c| c.is_ascii_digit()))
}

/// The tmux args pointing at the right server; `-u` because a server under
/// launchd has no UTF-8 locale.
pub fn tmux_base(socket: Option<&str>) -> Vec<String> {
    match socket.filter(|s| !s.is_empty()) {
        Some(socket) => vec!["-u".into(), "-S".into(), socket.into()],
        None => vec!["-u".into()],
    }
}

// `is running` before every `tell`: telling a closed Terminal opens it.
// Terminal.app may hold a window that answers -1728 to everything (31/12): it is skipped,
// or that one window leaves the whole list empty.
const TERMINAL_LIST_SCRIPT: &str = r#"
if application "Terminal" is not running then return ""
set out to ""
tell application "Terminal"
  repeat with w in windows
    try
      repeat with t in tabs of w
        set out to out & (tty of t) & (character id 9) & (custom title of t) & linefeed
      end repeat
    end try
  end repeat
end tell
return out"#;

const TERMINAL_READ_SCRIPT: &str = r#"
on run argv
  if application "Terminal" is not running then return "__missing__"
  tell application "Terminal"
    repeat with w in windows
      set n to 0
      try
        set n to count tabs of w
      end try
      repeat with i from 1 to n
        if tty of tab i of w is (item 1 of argv) then return contents of tab i of w
      end repeat
    end repeat
  end tell
  return "__missing__"
end run"#;

const TERMINAL_SEND_SCRIPT: &str = r#"
on run argv
  if application "Terminal" is not running then return "missing"
  tell application "Terminal"
    repeat with w in windows
      set n to 0
      try
        set n to count tabs of w
      end try
      repeat with i from 1 to n
        if tty of tab i of w is (item 1 of argv) then
          do script (item 2 of argv) in tab i of w
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  return "missing"
end run"#;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TerminalTab {
    pub tty: String,
    pub title: String,
}

pub fn parse_terminal_tabs(stdout: &str) -> Vec<TerminalTab> {
    stdout
        .split('\n')
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let tty = parts.next().unwrap_or("");
            let title = parts.next().unwrap_or("");
            tty.starts_with("/dev/").then(|| TerminalTab { tty: jsish::trim(tty).into(), title: jsish::trim(title).into() })
        })
        .collect()
}

pub const PS_ARGS: [&str; 3] = ["-A", "-o", "pid=,ppid=,tt=,tpgid=,comm="];

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TtyProc {
    pub pid: i64,
    pub ppid: i64,
    pub tty: String,
    pub tpgid: i64,
    pub command: String,
}

fn basename(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}

pub fn parse_ps(out: &str) -> Vec<TtyProc> {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([0-9]+)\s+([0-9]+)\s+(\S+)\s+(-?[0-9]+)\s+([^\r\n\u{2028}\u{2029}]+)$").expect("static pattern")
    });
    out.split('\n')
        .filter_map(|line| {
            let m = RE.captures(jsish::trim(line))?;
            if &m[3] == "??" {
                return None;
            }
            let command = basename(jsish::trim(&m[5]));
            Some(TtyProc {
                pid: m[1].parse().ok()?,
                ppid: m[2].parse().ok()?,
                tty: format!("/dev/tty{}", &m[3]),
                tpgid: m[4].parse().ok()?,
                command: command.strip_prefix('-').unwrap_or(command).to_string(),
            })
        })
        .collect()
}

/// The foreground process of each tty: the leader of the group it declares.
pub fn parse_foreground(procs: &[TtyProc]) -> BTreeMap<String, (i64, String)> {
    procs.iter().filter(|p| p.pid == p.tpgid).map(|p| (p.tty.clone(), (p.pid, p.command.clone()))).collect()
}

/// Who opened the session on each tty: the process on it whose parent is not.
pub fn parse_session_openers(procs: &[TtyProc]) -> BTreeMap<String, i64> {
    let tty_of: HashMap<i64, &str> = procs.iter().map(|p| (p.pid, p.tty.as_str())).collect();
    let mut best: BTreeMap<&str, &TtyProc> = BTreeMap::new();
    for p in procs {
        if tty_of.get(&p.ppid) == Some(&p.tty.as_str()) {
            continue;
        }
        let login = p.command == "login";
        let better = best.get(p.tty.as_str()).is_none_or(|current| {
            let current_login = current.command == "login";
            (login && !current_login) || (login == current_login && p.pid < current.pid)
        });
        if better {
            best.insert(&p.tty, p);
        }
    }
    best.into_iter().map(|(tty, p)| (tty.to_string(), p.pid)).collect()
}

/// `lsof -Fpn` → pid → cwd.
pub fn parse_lsof_cwd(out: &str) -> BTreeMap<i64, String> {
    let mut found = BTreeMap::new();
    let mut pid = 0;
    for line in out.split('\n') {
        if let Some(rest) = line.strip_prefix('p') {
            pid = jsish::trim(rest).parse().unwrap_or(0);
        } else if let Some(name) = line.strip_prefix('n') {
            if pid != 0 {
                found.insert(pid, name.to_string());
            }
        }
    }
    found
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAppRead {
    pub state: &'static str,
    pub read_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LiveScreen {
    pub id: String,
    pub text: String,
}

/// The terminal is there but cannot take that input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendRefused(pub String);

const TERMINAL_LIST_TIMEOUT_MS: u64 = 4000;
const DEFAULT_TIMEOUT_MS: u64 = 4000;
const TERMINAL_PAUSE_MS: i64 = 60_000;
const TERMINAL_STALE_MAX_MS: i64 = 5 * 60_000;
/// How long an unchanged set of tabs is served without asking Terminal.app again.
/// A title changes with no tty changing, so it cannot be kept for ever.
const TERMINAL_TITLES_MAX_MS: i64 = 10 * 60_000;

/// What `ps` says about Terminal.app: its tabs are the ttys of its children.
/// Every `osascript` costs WindowServer a Mach port it gives back only at logout,
/// `is not running` included, so `ps` answers first.
#[derive(Debug, PartialEq, Eq)]
enum TerminalProcs {
    Closed,
    Open(BTreeSet<(String, i64)>),
}

fn terminal_procs(ps: &str) -> TerminalProcs {
    let apps: BTreeSet<i64> = ps
        .split('\n')
        .map(jsish::trim)
        .filter(|line| line.ends_with("/Terminal.app/Contents/MacOS/Terminal"))
        .filter_map(|line| line.split_whitespace().next()?.parse().ok())
        .collect();
    if apps.is_empty() {
        return TerminalProcs::Closed;
    }
    TerminalProcs::Open(parse_ps(ps).into_iter().filter(|p| apps.contains(&p.ppid)).map(|p| (p.tty, p.pid)).collect())
}

/// The one-line reason of a failed command.
fn failure_reason(error: &RunError) -> String {
    if let Some(line) = error.stderr.split('\n').map(jsish::trim).find(|l| !l.is_empty()) {
        return line.to_string();
    }
    let first = jsish::trim(error.message.split('\n').next().unwrap_or("")).to_string();
    if first.starts_with("Command failed:") {
        String::new()
    } else {
        first
    }
}

fn failure_facts(error: &RunError) -> String {
    let mut facts = Vec::new();
    if let Some(code) = error.code.as_ref().filter(|c| !c.is_null()) {
        facts.push(format!("code={}", code.as_str().map(str::to_string).unwrap_or_else(|| code.to_string())));
    }
    if let Some(killed) = error.killed {
        facts.push(format!("killed={killed}"));
    }
    if let Some(signal) = &error.signal {
        facts.push(format!("signal={signal}"));
    }
    facts.join(" ")
}

struct LastTabs {
    tabs: Vec<TerminalTab>,
    at: i64,
    openers: Option<BTreeMap<String, i64>>,
    /// When Terminal.app itself was last asked, and the ttys it had then.
    asked_at: i64,
    ttys: Option<BTreeSet<(String, i64)>>,
}

pub struct LiveTerminals {
    pub ttl_ms: i64,
    tmux_on: bool,
    terminal_on: bool,
    tmux_socket: Option<String>,
    cache: Vec<LiveTerminal>,
    cached_at: i64,
    paused_until: i64,
    failing: bool,
    last_tabs: Option<LastTabs>,
    read_once: bool,
    read: TerminalAppRead,
    pub refresh_due: bool,
}

/// What a call reaches outside.
pub struct Outside<'a> {
    pub runner: &'a mut dyn Runner,
    pub topics: &'a dyn TopicsTerminalsPort,
    pub log: &'a mut dyn ChangeLog,
    pub now: i64,
}

impl LiveTerminals {
    /// `terminal_on` is off outside macOS.
    pub fn new(tmux_on: bool, terminal_on: bool, tmux_socket: Option<String>) -> Self {
        LiveTerminals {
            ttl_ms: 2000,
            tmux_on,
            terminal_on,
            tmux_socket,
            cache: Vec::new(),
            cached_at: 0,
            paused_until: 0,
            failing: false,
            last_tabs: None,
            read_once: false,
            read: TerminalAppRead { state: if terminal_on { "unread" } else { "off" }, read_at: None },
            refresh_due: false,
        }
    }

    pub fn terminal_app_read(&self) -> TerminalAppRead {
        self.read.clone()
    }

    fn tmux(&self, out: &mut Outside, args: &[&str]) -> Result<String, RunError> {
        let mut all = tmux_base(self.tmux_socket.as_deref());
        all.extend(args.iter().map(|a| a.to_string()));
        let all: Vec<&str> = all.iter().map(String::as_str).collect();
        out.runner.run("tmux", &all, DEFAULT_TIMEOUT_MS)
    }

    fn scan_tmux(&self, out: &mut Outside) -> Vec<LiveTerminal> {
        static QUIET: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)no server running|error connecting").expect("static pattern"));
        if !self.tmux_on {
            return Vec::new();
        }
        match self.tmux(out, &["list-panes", "-a", "-F", TMUX_FORMAT]) {
            Ok(text) => parse_tmux_panes(&text),
            Err(error) => {
                if !QUIET.is_match(&error.message) {
                    out.log.log(&format!("tmux non risponde {}", error.message)); // allow-italian: log line, as in Bun
                }
                Vec::new()
            }
        }
    }

    fn last_good_rows(&mut self, now: i64) -> Vec<LiveTerminal> {
        let read_at = self.last_tabs.as_ref().map(|t| iso_time(t.at));
        if let Some(last) = self.last_tabs.as_ref().filter(|t| now - t.at <= TERMINAL_STALE_MAX_MS) {
            self.read = TerminalAppRead { state: if self.failing { "stale" } else { "fresh" }, read_at };
            return last
                .tabs
                .iter()
                .map(|t| row(format!("terminal:{}", basename(&t.tty)), "terminal", t.title.clone(), Some(t.tty.clone())))
                .collect();
        }
        self.read = TerminalAppRead { state: "unread", read_at };
        Vec::new()
    }

    /// `ps`, then a Terminal.app read only when its ttys changed or the titles are old.
    pub fn refresh_terminal_app(&mut self, out: &mut Outside) {
        self.refresh_due = false;
        let ps = out.runner.run("ps", &PS_ARGS, DEFAULT_TIMEOUT_MS).ok();
        let openers = ps.as_deref().map(|ps| parse_session_openers(&parse_ps(ps)));
        let ttys = match ps.as_deref().map(terminal_procs) {
            Some(TerminalProcs::Closed) => return self.keep_tabs(Vec::new(), openers, None, out),
            Some(TerminalProcs::Open(ttys)) => Some(ttys),
            None => None,
        };
        if let Some(last) = self.last_tabs.as_mut().filter(|_| !self.failing && ttys.is_some()) {
            if last.ttys == ttys && out.now - last.asked_at < TERMINAL_TITLES_MAX_MS {
                last.at = out.now;
                last.openers = openers;
                self.read_once = true;
                return;
            }
        }
        match out.runner.run("osascript", &["-e", TERMINAL_LIST_SCRIPT], TERMINAL_LIST_TIMEOUT_MS) {
            Ok(text) => self.keep_tabs(parse_terminal_tabs(&text), openers, ttys, out),
            Err(error) => {
                self.paused_until = out.now + TERMINAL_PAUSE_MS;
                self.failing = true;
                let reason = failure_reason(&error);
                let what = if error.killed == Some(true) {
                    format!("osascript ucciso dopo {TERMINAL_LIST_TIMEOUT_MS} ms (Mac lento, o permesso di Automazione in attesa/negato)") // allow-italian: log line, as in Bun
                } else if format!("{}\n{}", error.stderr, error.message).contains("(-1743)") {
                    "osascript fallito (permesso di Automazione negato)".into() // allow-italian: log line, as in Bun
                } else {
                    "osascript fallito".into() // allow-italian: log line, as in Bun
                };
                let facts = failure_facts(&error);
                let reason = if reason.is_empty() { reason } else { format!(": {reason}") };
                let facts = if facts.is_empty() { facts } else { format!(" {facts}") };
                out.log.changed("terminal", Some(&format!("Terminal.app: {what}{reason}{facts}")));
                self.read_once = true;
            }
        }
    }

    /// A good answer: the tabs to serve from now on.
    fn keep_tabs(&mut self, tabs: Vec<TerminalTab>, openers: Option<BTreeMap<String, i64>>, ttys: Option<BTreeSet<(String, i64)>>, out: &mut Outside) {
        self.last_tabs = Some(LastTabs { tabs, at: out.now, openers, asked_at: out.now, ttys });
        self.read_once = true;
        if self.failing {
            self.failing = false;
            out.log.changed("terminal", None);
            out.log.log("Terminal.app di nuovo raggiungibile"); // allow-italian: log line, as in Bun
        }
    }

    fn scan_terminal(&mut self, out: &mut Outside) -> Vec<LiveTerminal> {
        if !self.terminal_on {
            return Vec::new();
        }
        if out.now >= self.paused_until {
            if self.read_once {
                self.refresh_due = true;
            } else {
                self.refresh_terminal_app(out);
            }
        }
        self.last_good_rows(out.now)
    }

    /// Foreground program and folder, for sources that do not report them.
    fn enrich(&self, rows: &mut [LiveTerminal], out: &mut Outside) -> Option<Vec<TtyProc>> {
        if !rows.iter().any(|r| r.tty.is_some()) {
            return None;
        }
        let procs = parse_ps(&out.runner.run("ps", &PS_ARGS, DEFAULT_TIMEOUT_MS).ok()?);
        let foreground = parse_foreground(&procs);
        let mut pids = Vec::new();
        for r in rows.iter_mut() {
            let Some((pid, command)) = r.tty.as_ref().and_then(|t| foreground.get(t)) else { continue };
            r.command = Some(command.clone());
            if r.cwd.is_none() {
                pids.push(pid.to_string());
            }
        }
        if !pids.is_empty() {
            if let Ok(text) = out.runner.run(lsof(), &["-a", "-d", "cwd", "-Fpn", "-p", &pids.join(",")], DEFAULT_TIMEOUT_MS) {
                let cwds = parse_lsof_cwd(&text);
                for r in rows.iter_mut() {
                    let pid = r.tty.as_ref().and_then(|t| foreground.get(t)).map(|(pid, _)| *pid);
                    if let (Some(pid), None) = (pid, &r.cwd) {
                        r.cwd = cwds.get(&pid).cloned();
                    }
                }
            }
        }
        Some(procs)
    }

    fn stale_tab_alive(&self, tty: &str, procs: &[TtyProc]) -> bool {
        match self.last_tabs.as_ref().and_then(|t| t.openers.as_ref()) {
            None => procs.iter().any(|p| p.tty == tty),
            Some(openers) => openers.get(tty).is_some_and(|opener| procs.iter().any(|p| p.pid == *opener && p.tty == tty)),
        }
    }

    fn scan(&mut self, out: &mut Outside) -> Vec<LiveTerminal> {
        let mut external = self.scan_tmux(out);
        external.extend(self.scan_terminal(out));
        let procs = self.enrich(&mut external, out);
        if self.read.state == "stale" {
            if let Some(procs) = &procs {
                external.retain(|r| r.source != "terminal" || r.tty.as_deref().is_some_and(|t| self.stale_tab_alive(t, procs)));
            }
        }
        let mut rows = out.topics.topics().unwrap_or_else(|| {
            out.log.log("roster Topics illeggibile"); // allow-italian: log line, as in Bun
            Vec::new()
        });
        rows.extend(external);
        rows
    }

    pub fn list(&mut self, force: bool, out: &mut Outside) -> Vec<LiveTerminal> {
        if force || self.cached_at == 0 || out.now - self.cached_at >= self.ttl_ms {
            self.cache = self.scan(out);
            self.cached_at = out.now;
        }
        self.cache.clone()
    }

    pub fn screen(&self, id: &str, out: &mut Outside) -> Option<LiveScreen> {
        let (source, key) = parse_id(id)?;
        let text = match source {
            "topics" => out.topics.topics_screen(key).ok()??,
            "tmux" => trim_trailing_blank(&self.tmux(out, &["capture-pane", "-p", "-J", "-t", key]).ok()?),
            _ => {
                let device = format!("/dev/{key}");
                let text = out.runner.run("osascript", &["-e", TERMINAL_READ_SCRIPT, &device], DEFAULT_TIMEOUT_MS).ok()?;
                if text.starts_with("__missing__") {
                    return None;
                }
                trim_trailing_blank(&text)
            }
        };
        Some(LiveScreen { id: id.to_string(), text })
    }

    /// `Ok(false)` when the terminal is gone.
    pub fn send(&mut self, id: &str, text: &str, enter: bool, out: &mut Outside) -> Result<bool, SendRefused> {
        let Some((source, key)) = parse_id(id) else { return Ok(false) };
        if source == "terminal" && !enter {
            return Err(SendRefused("Terminal.app accepts text only with Enter (enter must be true)".into()));
        }
        let sent = match source {
            "topics" => out.topics.topics_send(key, &if enter { format!("{text}\r") } else { text.to_string() }),
            "tmux" => (|| {
                // `-l`: the text arrives literal; Enter goes in a call of its own.
                if !text.is_empty() {
                    self.tmux(out, &["send-keys", "-t", key, "-l", "--", text])?;
                }
                if enter {
                    self.tmux(out, &["send-keys", "-t", key, "Enter"])?;
                }
                Ok::<bool, RunError>(true)
            })()
            .unwrap_or(false),
            _ => {
                let device = format!("/dev/{key}");
                out.runner
                    .run("osascript", &["-e", TERMINAL_SEND_SCRIPT, &device, text], DEFAULT_TIMEOUT_MS)
                    .is_ok_and(|res| jsish::trim(&res) == "ok")
            }
        };
        // The screen changed: the next list must not reuse the old one.
        self.cached_at = 0;
        Ok(sent)
    }
}

/// The source and key of an id; the key must have the shape its source makes,
/// so an id cannot become an option.
fn parse_id(id: &str) -> Option<(&str, &str)> {
    let (source, key) = id.split_once(':')?;
    if key.is_empty() || key.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    let tty = || key.strip_prefix("ttys").is_some_and(|d| !d.is_empty() && d.chars().all(|c| c.is_ascii_digit()));
    match source {
        "topics" => Some((source, key)),
        "tmux" if is_pane_id(key) => Some((source, key)),
        "terminal" if tty() => Some((source, key)),
        _ => None,
    }
}

fn trim_trailing_blank(text: &str) -> String {
    jsish::trim_end(&text.replace("\r\n", "\n").replace('\r', "\n")).to_string()
}
