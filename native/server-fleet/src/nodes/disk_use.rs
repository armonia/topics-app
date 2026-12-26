//! WHO IS USING A CACHE RIGHT NOW (`lib/disk-space-use.ts`). Asked just before
//! clearing, and "I do not know" always reads as "in use".
//!
//! A reading that failed, was cut short or misses one of our own processes is
//! "I do not know", never a shorter list.

use std::collections::HashSet;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;

use crate::api::processes::SpawnOptions;
use crate::ports::nodes::Runner;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunningCommand {
    pub command: String,
    /// Started less than an hour ago.
    pub lately: bool,
}

#[derive(Debug, Clone, Default)]
pub struct MachineUse {
    pub commands: Vec<RunningCommand>,
    /// Every path a process holds: open files, working folders, loaded programs.
    pub held_paths: Vec<String>,
}

struct Row {
    pid: String,
    ours: bool,
    command: RunningCommand,
}

/// The whole answer of a command that ended well by itself.
async fn answer(runner: &impl Runner, argv: &[&str], timeout: Duration) -> Option<String> {
    let argv = argv.iter().map(|a| a.to_string()).collect();
    let r = runner.run(argv, SpawnOptions { timeout, ..Default::default() }).await;
    (!r.spawn_failed && !r.timed_out && r.exit_code == Some(0) && r.stdout.ends_with('\n')).then_some(r.stdout)
}

async fn processes(runner: &impl Runner) -> Option<Vec<Row>> {
    // `-ww`: a `COLUMNS` in the environment would cut the command lines.
    let out = answer(runner, &["ps", "-ww", "-Ao", "pid=,uid=,stat=,etime=,command="], Duration::from_secs(20)).await?;
    #[cfg(unix)]
    // SAFETY: getuid has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() }.to_string();
    #[cfg(not(unix))]
    let uid = String::new();
    Some(out.split('\n').filter_map(|line| row(line, &uid)).collect())
}

fn row(line: &str, uid: &str) -> Option<Row> {
    let mut rest = line.trim_start();
    let mut field = || {
        let end = rest.find(char::is_whitespace)?;
        let (word, tail) = rest.split_at(end);
        rest = tail.trim_start();
        Some(word)
    };
    let (pid, owner, stat, etime) = (field()?, field()?, field()?, field()?);
    // A process that ended and waits for its parent holds nothing, and lsof does not list it.
    if !pid.bytes().chain(owner.bytes()).all(|b| b.is_ascii_digit()) || stat.starts_with('Z') {
        return None;
    }
    // `ps` writes the age as mm:ss, and adds the hours only from the first one on.
    let lately = etime.split_once(':').is_some_and(|(m, s)| [m, s].iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())));
    Some(Row { pid: pid.into(), ours: owner == uid, command: RunningCommand { command: rest.trim().into(), lately } })
}

/// lsof writes the bytes it cannot print as `\xc3\xa8`.
pub fn readable(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let escaped = bytes.get(at..at + 4).filter(|w| w[0] == b'\\' && w[1].eq_ignore_ascii_case(&b'x'));
        let byte = escaped.and_then(|w| std::str::from_utf8(&w[2..]).ok()).filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit())).and_then(|h| u8::from_str_radix(h, 16).ok());
        match byte {
            Some(byte) => {
                out.push(byte);
                at += 4;
            }
            None => {
                out.push(bytes[at]);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// One reading of the whole machine, or `None` when any part of it is missing.
pub async fn read_machine_use(runner: &impl Runner) -> Option<MachineUse> {
    if cfg!(windows) {
        return None;
    }
    let before = processes(runner).await?;
    let held = answer(runner, &["lsof", "-nP", "-Fpn"], Duration::from_secs(60)).await?;
    let after = processes(runner).await?;
    let lines: Vec<&str> = held.split('\n').collect();
    let seen: HashSet<&str> = lines.iter().filter_map(|l| l.strip_prefix('p')).collect();
    // Ours and alive both before and after: lsof must have looked at it.
    let alive: HashSet<&str> = after.iter().map(|p| p.pid.as_str()).collect();
    if before.iter().any(|p| p.ours && alive.contains(p.pid.as_str()) && !seen.contains(p.pid.as_str())) {
        return None;
    }
    Some(MachineUse {
        held_paths: lines.iter().filter(|l| l.starts_with("n/")).map(|l| readable(&l[1..])).collect(),
        commands: before.into_iter().chain(after).map(|p| p.command).collect(),
    })
}

/// True when a process holds something under `dir` (a resolved path), or names it in its command line.
pub fn is_held(dir: &str, machine: &MachineUse) -> bool {
    let under = format!("{dir}/");
    machine.held_paths.iter().any(|p| p == dir || p.starts_with(&under)) || machine.commands.iter().any(|c| c.command.contains(dir))
}

fn pattern(cell: &'static OnceLock<Option<Regex>>, text: &str) -> Option<&'static Regex> {
    cell.get_or_init(|| Regex::new(text).ok()).as_ref()
}

/// True when the tool of this entry may be reading or filling its cache right
/// now. The tool alive is enough; the words that start a program and then only
/// wait for it count in their first hour. An entry with no rule is always busy.
pub fn is_tool_busy(id: &str, machine: &MachineUse) -> bool {
    static NPM: OnceLock<Option<Regex>> = OnceLock::new();
    static PIP: OnceLock<Option<Regex>> = OnceLock::new();
    static GO: OnceLock<Option<Regex>> = OnceLock::new();
    static BEFORE: OnceLock<Option<Regex>> = OnceLock::new();
    let (name, launches): (_, &[&str]) = match id {
        "npm" => (pattern(&NPM, r"^(npm|npx|npm-cli\.js|npx-cli\.js)$"), &["exec", "x", "run", "run-script", "start", "test"]),
        "pip" => (pattern(&PIP, r"^(pip[\d.]*|pipx|__pip-runner__\.py)$"), &[]),
        "go-build" => (pattern(&GO, r"^go$"), &["run", "tool"]),
        _ => return true,
    };
    // What may stand before the tool: an interpreter, a wrapper, their options.
    let before = pattern(&BEFORE, r"(?i)^(-.*|\d+|\w+=.*|(node|bun|python[\d.]*|sh|bash|zsh|sudo|nice|env)$)");
    let (Some(name), Some(before)) = (name, before) else { return true };
    let base = |word: &str| Path::new(word).file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
    machine.commands.iter().any(|running| {
        let words: Vec<&str> = running.command.split_whitespace().collect();
        let Some(at) = words.iter().position(|w| !before.is_match(&base(w))) else { return false };
        let tool = base(words[at]);
        if !name.is_match(&tool) {
            return false;
        }
        let asked = words[at + 1..].iter().find(|w| !w.starts_with('-')).copied().unwrap_or("");
        running.lately || !(tool.starts_with("npx") || launches.contains(&asked))
    })
}
