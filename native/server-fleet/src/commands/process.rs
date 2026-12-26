//! `lib/command-process.ts`: the shape of the spawn and the reads that decide
//! how a row closes. The shell texts in `sh/` are the ones Bun builds, byte for
//! byte (the parity test compares the argv).

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;
use topics_server_core::{js, paths};

const DRAIN: &str = include_str!("sh/drain.sh");
const LISTENS_LINUX: &str = include_str!("sh/listens_linux.sh");
const LISTENS_DARWIN: &str = include_str!("sh/listens_darwin.sh");
const DRAIN_IGNORES_TERM: &str = include_str!("sh/drain_ignores_term.sh");
const START_UNLESS_STOPPING: &str = include_str!("sh/start_unless_stopping.sh");
pub const WATCHDOG_TERM_HANDLER: &str = include_str!("sh/watchdog_term_handler.sh");
pub const WATCHDOG_TICK_SEC: u64 = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Linux,
    Darwin,
    Windows,
    OtherPosix,
}

impl Platform {
    pub fn current() -> Self {
        if cfg!(windows) {
            Platform::Windows
        } else if cfg!(target_os = "macos") {
            Platform::Darwin
        } else if cfg!(target_os = "linux") {
            Platform::Linux
        } else {
            Platform::OtherPosix
        }
    }
    pub fn from_node(name: &str) -> Self {
        match name {
            "win32" => Platform::Windows,
            "darwin" => Platform::Darwin,
            "linux" => Platform::Linux,
            _ => Platform::OtherPosix,
        }
    }
    fn shell(self) -> &'static str {
        if self == Platform::Darwin {
            "/bin/zsh"
        } else {
            "/bin/sh"
        }
    }
}

/// `hasCommandShell`: not on Windows.
pub fn has_command_shell(platform: Platform) -> bool {
    platform != Platform::Windows
}

/// The time limit of a `run_command` wrapper.
#[derive(Debug, Clone)]
pub struct WatchdogCap {
    pub mark_path: String,
    pub seconds: f64,
}

fn strings(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|p| p.to_string()).collect()
}

/// `commandArgv`: `None` where there is no POSIX shell.
pub fn command_argv(command: &str, exit_path: &str, stop_path: &str, platform: Platform, cap: Option<&WatchdogCap>) -> Option<Vec<String>> {
    if !has_command_shell(platform) {
        return None;
    }
    let shell = platform.shell();
    let cap = cap.filter(|c| c.seconds > 0.0);
    let seconds = cap.map_or(0, |c| (c.seconds.floor() as u64).max(1));
    let watchdog = if seconds > 0 {
        let listens = if platform == Platform::Linux { LISTENS_LINUX } else { LISTENS_DARWIN };
        [
            listens.to_string(),
            format!(r#"( trap '{WATCHDOG_TERM_HANDLER}' TERM; _topics_deadline=$(( $(date +%s) + $6 )); while [ "$(date +%s)" -lt "$_topics_deadline" ]; do sleep 1 & wait "$!"; done; _topics_group_listens || {{ printf 1 > "$5"; kill -TERM "-$$"; }} ) &"#),
            "_topics_watchdog=$!".to_string(),
        ]
        .join("\n")
    } else {
        "_topics_watchdog=".to_string()
    };
    let script = format!(
        "{DRAIN}\n_topics_stop=$4\n{watchdog}\ntrap ':' TERM\ntrap 'rc=$?; trap - EXIT; [ -z \"$_topics_watchdog\" ] || kill \"$_topics_watchdog\" 2>/dev/null; {DRAIN_IGNORES_TERM}; wait; _topics_wait_for_group_members; printf \"%s\\n\" \"$rc\" > \"$3\"; exit \"$rc\"' EXIT; {START_UNLESS_STOPPING} \"$4\" \"$1\" -c \"$2\"; exit \"$?\""
    );
    let mut argv = strings(&[shell, "-c", &script, "_", shell, command, exit_path, stop_path]);
    if let (true, Some(cap)) = (seconds > 0, cap) {
        argv.push(cap.mark_path.clone());
        argv.push(seconds.to_string());
    }
    Some(argv)
}

/// `jobArgv`: the wrapper of a scheduled command (CMDRUN-07).
pub fn job_argv(argv: &[String], exit_path: &str, stop_path: &str, timeout_path: &str, timeout_sec: f64, platform: Platform) -> Option<Vec<String>> {
    if !has_command_shell(platform) || argv.is_empty() {
        return None;
    }
    let script = [
        DRAIN.to_string(),
        "_topics_exit=$1; _topics_stop=$2; _topics_mark=$3; _topics_limit=$4; shift 4".to_string(),
        format!(r#"( trap '{WATCHDOG_TERM_HANDLER}' TERM; _topics_deadline=$(( $(date +%s) + _topics_limit )); while :; do _topics_left=$(( _topics_deadline - $(date +%s) )); [ "$_topics_left" -le 0 ] && break; [ "$_topics_left" -gt {WATCHDOG_TICK_SEC} ] && _topics_left={WATCHDOG_TICK_SEC}; sleep "$_topics_left" & wait "$!"; done; printf 1 > "$_topics_mark"; kill -TERM "-$$" ) &"#),
        "_topics_watchdog=$!".to_string(),
        "trap ':' TERM".to_string(),
        format!(r#"trap 'rc=$?; trap - EXIT; kill "$_topics_watchdog" 2>/dev/null; {DRAIN_IGNORES_TERM}; wait; _topics_wait_for_group_members; printf "%s\n" "$rc" > "$_topics_exit"; exit "$rc"' EXIT"#),
        format!(r#"{START_UNLESS_STOPPING} "$_topics_stop" "$@"; exit "$?""#),
    ]
    .join("\n");
    let seconds = (timeout_sec.floor().max(1.0) as u64).to_string();
    let mut out = strings(&[platform.shell(), "-c", &script, "_", exit_path, stop_path, timeout_path, &seconds]);
    out.extend(argv.iter().cloned());
    Some(out)
}

/// `commandGroupArgv`: keeps the registered group leader alive through TERM.
pub fn command_group_argv(argv: &[String], stop_path: &str, platform: Platform) -> Vec<String> {
    if platform == Platform::Windows {
        return argv.to_vec();
    }
    let script = format!(
        "{DRAIN}\n_topics_stop=$1; shift; trap ':' TERM; trap 'trap - EXIT; {DRAIN_IGNORES_TERM}; wait; _topics_wait_for_group_members' EXIT; {START_UNLESS_STOPPING} \"$_topics_stop\" \"$@\""
    );
    let mut out = strings(&[platform.shell(), "-c", &script, "_", stop_path]);
    out.extend(argv.iter().cloned());
    out
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// `readExitCode`: `None` is «unknown», never success.
pub fn read_exit_code(exit_path: &Path) -> Option<i64> {
    let bytes = fs::read(exit_path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let raw = js_trim(&text);
    let digits = raw.strip_prefix('-').unwrap_or(raw);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse::<f64>().ok().map(|n| n as i64)
}

fn mtime_ms(path: &Path) -> Option<f64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_secs_f64() * 1000.0)
}

/// `Date.parse` of the ISO instants the registry writes.
pub(crate) fn parse_iso_ms(text: &str) -> Option<i64> {
    let number = |from: usize, to: usize| -> Option<i64> {
        let part = text.get(from..to)?;
        part.bytes().all(|b| b.is_ascii_digit()).then(|| part.parse().ok()).flatten()
    };
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 24 || minute > 59 || second > 59 {
        return None;
    }
    let mut rest = text.get(19..)?;
    let mut millis = 0;
    if let Some(fraction) = rest.strip_prefix('.') {
        let digits: String = fraction.chars().take_while(char::is_ascii_digit).collect();
        millis = format!("{:0<3}", digits.get(..digits.len().min(3))?).parse().ok()?;
        rest = fraction.get(digits.len()..)?;
    }
    let offset_min = match rest {
        "Z" => 0,
        _ => {
            let sign = match rest.chars().next()? {
                '+' => 1,
                '-' => -1,
                _ => return None,
            };
            let (h, m) = rest.get(1..)?.split_once(':')?;
            sign * (h.parse::<i64>().ok()? * 60 + m.parse::<i64>().ok()?)
        }
    };
    // Days since 1970-01-01 (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    Some((((days * 24 + hour) * 60 + minute - offset_min) * 60 + second) * 1000 + millis)
}

/// `endedWhileAway`. `None` where Bun throws: no file and a `startedAt` that is
/// not a date.
pub fn ended_while_away(exit_path: &Path, log_path: &Path, started_at: &str) -> Option<String> {
    let at = mtime_ms(exit_path).or_else(|| mtime_ms(log_path));
    let start = parse_iso_ms(started_at);
    match (at, start) {
        (Some(at), Some(start)) if at > start as f64 => Some(js::iso_time(at as i64)),
        (_, start) => start.map(js::iso_time),
    }
}

/// `confineCommandCwd`: the directory the command runs in, or `None` when it is
/// outside the project or not a directory.
pub fn confine_command_cwd(root: &Path, cwd: Option<&Value>) -> Option<PathBuf> {
    let asked = match cwd {
        None | Some(Value::Null) => "",
        Some(Value::String(s)) => js_trim(s),
        Some(_) => return None,
    };
    let real_root = paths::real(root).ok()?;
    let wanted = if asked.is_empty() { "." } else { asked };
    let target = paths::real(&paths::resolve(real_root.join(wanted))).ok()?;
    if !paths::is_inside(&target, &real_root) {
        return None;
    }
    target.is_dir().then_some(target)
}
