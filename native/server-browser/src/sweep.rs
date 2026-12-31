//! Reaping the Chromiums a server that died uncleanly left behind.
//!
//! Every browser we launch carries `--topics-browser=<role>:<owner pid>`; the
//! one whose owner is gone is killed with its helpers. Pure planning first, the
//! signals last. Same plan as `server/lib/browser-orphan-sweep.ts`.

use std::collections::{BTreeMap, HashSet};

pub const MARK_FLAG: &str = "--topics-browser=";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Agent,
    Sidecar,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Agent => "agent",
            Role::Sidecar => "sidecar",
        }
    }
}

pub fn mark_arg(role: Role, owner_pid: u32) -> String {
    format!("{MARK_FLAG}{}:{owner_pid}", role.as_str())
}

pub fn parse_mark(command: &str) -> Option<(Role, u64)> {
    let rest = &command[command.find(MARK_FLAG)? + MARK_FLAG.len()..];
    let (role, rest) = match rest.split_once(':')? {
        ("agent", r) => (Role::Agent, r),
        ("sidecar", r) => (Role::Sidecar, r),
        _ => return None,
    };
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    let pid: u64 = digits.parse().ok()?;
    // Number.isSafeInteger.
    (pid > 0 && pid < (1 << 53)).then_some((role, pid))
}

fn is_helper(command: &str) -> bool {
    command.starts_with("--type=") || command.match_indices("--type=").any(|(i, _)| command[..i].ends_with(char::is_whitespace))
}

pub fn user_data_dir_of(command: &str) -> Option<String> {
    const KEY: &str = "--user-data-dir=";
    let rest = &command[command.find(KEY)? + KEY.len()..];
    let end = rest.match_indices("--").find(|(i, _)| rest[..*i].ends_with(char::is_whitespace)).map(|(i, _)| i).unwrap_or(rest.len());
    let dir = rest[..end].trim();
    (!dir.is_empty()).then(|| dir.to_owned())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcRow {
    pub pid: u32,
    pub ppid: u32,
    pub command: String,
}

/// Output of `ps -axo pid=,ppid=,command=`.
pub fn parse_snapshot(ps: &str) -> Vec<ProcRow> {
    ps.lines()
        .filter_map(|line| {
            let line = line.trim_start();
            let (pid, rest) = line.split_once(char::is_whitespace)?;
            let (ppid, command) = rest.trim_start().split_once(char::is_whitespace)?;
            let command = command.trim();
            (!command.is_empty()).then_some(())?;
            Some(ProcRow { pid: pid.parse().ok()?, ppid: ppid.parse().ok()?, command: command.to_owned() })
        })
        .collect()
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Plan {
    /// (pid, why), by pid.
    pub kill: Vec<(u32, String)>,
    pub spared: Vec<(u32, String)>,
    pub marked_browsers: usize,
    pub rows_seen: usize,
}

pub fn plan_boot_sweep(rows: &[ProcRow], own_pid: u32) -> Plan {
    let live: HashSet<u64> = rows.iter().map(|r| u64::from(r.pid)).collect();
    let mut kill: BTreeMap<u32, String> = BTreeMap::new();
    let mut spared: Vec<(u32, String)> = Vec::new();
    let mut spared_dirs: HashSet<String> = HashSet::new();
    let mut protected: HashSet<u32> = HashSet::new();
    let mut marked: Vec<(&ProcRow, u64, Role)> = Vec::new();
    for row in rows {
        let Some((role, owner)) = parse_mark(&row.command) else { continue };
        if is_helper(&row.command) {
            protected.insert(row.pid);
            continue;
        }
        marked.push((row, owner, role));
    }
    let mut orphans = Vec::new();
    for &(row, owner, role) in &marked {
        let dead = !live.contains(&owner);
        let ours = owner == u64::from(own_pid);
        if dead || ours {
            orphans.push(row);
            let why = if ours {
                format!("{}: marked with our pid {owner} but not opened by us (recycled pid)", role.as_str())
            } else {
                format!("{}: the server {owner} that opened it is gone", role.as_str())
            };
            kill.insert(row.pid, why);
        } else {
            spared.push((row.pid, format!("{}: the server {owner} is alive", role.as_str())));
            protected.insert(row.pid);
            if let Some(dir) = user_data_dir_of(&row.command) {
                spared_dirs.insert(dir);
            }
        }
    }
    for orphan in orphans {
        let dir = user_data_dir_of(&orphan.command);
        let shared = dir.as_ref().is_some_and(|d| spared_dirs.contains(d));
        if let Some(d) = dir.as_ref().filter(|_| shared) {
            spared.push((orphan.pid, format!("profile {d} shared with a live browser: helpers not included")));
        }
        for row in rows {
            if row.pid == orphan.pid || kill.contains_key(&row.pid) || protected.contains(&row.pid) {
                continue;
            }
            let same_profile = dir.is_some() && !shared && user_data_dir_of(&row.command) == dir;
            let child = row.ppid == orphan.pid;
            if same_profile || child {
                let how = if child { "child" } else { "same profile" };
                kill.insert(row.pid, format!("part of orphan {} ({how})", orphan.pid));
            }
        }
    }
    spared.sort_by_key(|s| s.0);
    Plan { kill: kill.into_iter().collect(), spared, marked_browsers: marked.len(), rows_seen: rows.len() }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Sweep,
    Dry,
    Off,
}

/// `TOPICS_BROWSER_SWEEP`.
pub fn mode_from_env(raw: Option<&str>) -> Mode {
    match raw.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "0" | "off" | "false" => Mode::Off,
        "dry" | "dryrun" | "dry-run" => Mode::Dry,
        _ => Mode::Sweep,
    }
}

/// `None` where the process table cannot be read, Windows included (as Bun).
pub fn ps_snapshot() -> Option<String> {
    if cfg!(windows) {
        return None;
    }
    let out = std::process::Command::new("ps").args(["-axo", "pid=,ppid=,command="]).stderr(std::process::Stdio::null()).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    (out.status.success() && !text.trim().is_empty()).then_some(text)
}

pub fn kill_pid(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Ok(pid) = i32::try_from(pid) else { return false };
        // SAFETY: a plain signal; the caller refuses pid 0, 1 and itself.
        unsafe { libc::kill(pid, libc::SIGKILL) == 0 }
    }
    #[cfg(not(unix))]
    {
        std::process::Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).status().is_ok_and(|s| s.success())
    }
}

/// Plan and, unless dry, kill. Returns the pids actually killed.
pub fn reap(snapshot: Option<String>, own_pid: u32, mode: Mode, kill: impl Fn(u32) -> bool) -> (Option<Plan>, Vec<u32>) {
    if mode == Mode::Off {
        eprintln!("[browser-sweep] switched off by TOPICS_BROWSER_SWEEP");
        return (None, Vec::new());
    }
    let Some(raw) = snapshot else {
        eprintln!("[browser-sweep] cannot read the process table: no sweep");
        return (None, Vec::new());
    };
    let plan = plan_boot_sweep(&parse_snapshot(&raw), own_pid);
    if !plan.kill.is_empty() || mode == Mode::Dry {
        eprintln!("[browser-sweep] {} processes, {} marked chromium, {} to sweep", plan.rows_seen, plan.marked_browsers, plan.kill.len());
        for (pid, why) in &plan.kill {
            eprintln!("  kill {pid} · {why}");
        }
    }
    let mut killed = Vec::new();
    if mode == Mode::Sweep {
        for (pid, _) in &plan.kill {
            if *pid > 1 && *pid != own_pid && kill(*pid) {
                killed.push(*pid);
            }
        }
    }
    (Some(plan), killed)
}

/// The sweep the server runs once, before it launches any browser.
pub fn reap_at_boot() {
    let mode = mode_from_env(std::env::var("TOPICS_BROWSER_SWEEP").ok().as_deref());
    reap(ps_snapshot(), std::process::id(), mode, kill_pid);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers RETIRE-08
    #[test]
    fn dead_owner_is_swept_with_its_helpers_live_owner_is_spared() {
        let ps = "  10 1 /x/chrome --topics-browser=agent:999 --user-data-dir=/tmp/a --headless\n  11 10 /x/chrome --type=renderer\n  12 1 /x/chrome --type=gpu --user-data-dir=/tmp/a\n  20 1 /x/chrome --topics-browser=agent:5 --user-data-dir=/tmp/b\n  5 1 bun server.ts\n";
        let plan = plan_boot_sweep(&parse_snapshot(ps), 7);
        assert_eq!(plan.kill.iter().map(|k| k.0).collect::<Vec<_>>(), [10, 11, 12]);
        assert_eq!(plan.spared.iter().map(|s| s.0).collect::<Vec<_>>(), [20]);
        assert_eq!(plan.marked_browsers, 2);
    }

    #[test]
    fn mark_and_profile_parsing() {
        assert_eq!(parse_mark("c --topics-browser=sidecar:42 x"), Some((Role::Sidecar, 42)));
        assert_eq!(parse_mark("c --topics-browser=agent:0"), None);
        assert_eq!(user_data_dir_of("c --user-data-dir=/a b/c --x"), Some("/a b/c".into()));
        assert_eq!(mode_from_env(Some(" DRY ")), Mode::Dry);
    }
}
