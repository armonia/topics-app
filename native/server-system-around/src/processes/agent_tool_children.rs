//! `server/lib/agent-tool-children.ts`: which processes of an agent can be
//! paused, and which one of them would stop the server itself. Pure over one
//! `ps` table.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use super::jsish;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PsRow {
    pub pid: i64,
    pub ppid: i64,
    pub pgid: i64,
    pub cpu_seconds: f64,
    pub command: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundBashRecord {
    pub command: String,
    pub started_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionRef {
    pub session_key: String,
    pub cli_pid: i64,
    pub topic_id: Option<String>,
    pub terminal_id: Option<String>,
    pub task_id: Option<String>,
    #[serde(default)]
    pub background_bash: Vec<BackgroundBashRecord>,
    #[serde(default)]
    pub foreground_bash: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCommandRef {
    pub session_key: String,
    pub pid: i64,
    pub command: String,
    pub topic_id: Option<String>,
    pub terminal_id: Option<String>,
    pub task_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ToolRootKind {
    ClaudeBackground,
    Native,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRoot {
    pub kind: ToolRootKind,
    pub pid: i64,
    pub pgid: i64,
    pub session_key: String,
    pub command: String,
    pub topic_id: Option<String>,
    pub terminal_id: Option<String>,
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorded_at: Option<i64>,
}

pub const STALE_RECORD_SLACK_MS: i64 = 30_000;

pub fn record_claims_process(recorded_at: Option<i64>, lstart: Option<&str>) -> bool {
    let (Some(recorded_at), Some(lstart)) = (recorded_at, lstart) else { return true };
    match parse_lstart(lstart) {
        Some(started) => started <= recorded_at + STALE_RECORD_SLACK_MS,
        None => true,
    }
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// When a process started, in epoch ms, from any of the ways its start is written: the date of
/// `ps` (local time), the same in UTC joined by `_`, or the mark of the Linux kernel.
pub fn parse_lstart(text: &str) -> Option<i64> {
    if let Some(ticks) = text.split_once('.').and_then(|(_, ticks)| ticks.parse::<i64>().ok()) {
        // Linux counts a start in hundredths of a second from the boot.
        return Some(booted_ms()? + ticks * 10);
    }
    if text.contains('_') {
        let at = chrono::NaiveDateTime::parse_from_str(&text.replace('_', " "), "%a %b %d %H:%M:%S %Y").ok()?;
        return Some(at.and_utc().timestamp_millis());
    }
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +([0-9]{1,2}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) ([0-9]{4})$").expect("static pattern")
    });
    let m = RE.captures(jsish::trim(text))?;
    let month = MONTHS.iter().position(|name| *name == &m[1])?;
    let n = |i: usize| m[i].parse::<i64>().ok();
    jsish::local_time_ms(n(6)? as i32, month as u32, n(2)?, n(3)?, n(4)?, n(5)?)
}

fn booted_ms() -> Option<i64> {
    let stat = std::fs::read_to_string("/proc/stat").ok()?;
    stat.lines().find_map(|line| line.strip_prefix("btime ")?.trim().parse::<i64>().ok()).map(|seconds| seconds * 1000)
}

pub const AGENT_CLI_NAMES: [&str; 5] = ["claude", "codex", "jcode", "opencode", "kimi"];

pub fn parse_process_table(text: &str) -> Vec<PsRow> {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+(\S+)\s+([^\r\n\u{2028}\u{2029}]+)$").expect("static pattern"));
    text.split('\n')
        .filter_map(|line| {
            let m = RE.captures(jsish::trim(line))?;
            Some(PsRow {
                pid: m[1].parse().ok()?,
                ppid: m[2].parse().ok()?,
                pgid: m[3].parse().ok()?,
                cpu_seconds: parse_cpu_time(&m[4]),
                command: m[5].to_string(),
            })
        })
        .collect()
}

/// `Number(text)` for the parts of a `ps` time.
fn number(text: &str) -> f64 {
    let t = jsish::trim(text);
    if t.is_empty() {
        return 0.0;
    }
    if t.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) {
        t.parse().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

/// `12:34.56`, `0:01.58`, `1-02:03:04`: seconds, or 0 when it will not parse.
pub fn parse_cpu_time(text: &str) -> f64 {
    let (days, rest) = if text.contains('-') {
        let mut parts = text.split('-');
        (parts.next().unwrap_or(""), parts.next().unwrap_or(""))
    } else {
        ("0", text)
    };
    let parts: Vec<f64> = rest.split(':').map(number).collect();
    if parts.iter().any(|p| !p.is_finite()) {
        return 0.0;
    }
    let seconds = parts.iter().fold(0.0, |acc, p| acc * 60.0 + p);
    number(days) * 86_400.0 + seconds
}

pub fn normalize_command_line(text: &str) -> String {
    jsish::trim(&jsish::collapse_spaces(text)).to_string()
}

/// The shell quoting `eval '...'` forced on a command, undone.
pub fn decode_shell_quoting(text: &str) -> String {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"'\\''|'"'"'"#).expect("static pattern"));
    RE.replace_all(text, "'").into_owned()
}

/// A recorded command written in the alphabet `ps` prints in.
pub fn encode_as_ps_would(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte == 0x09 || byte == 0x0a {
            out.push_str(&format!("\\{byte:03o}"));
        } else if byte < 0x20 || byte == 0x7f {
            out.push('^');
            out.push((byte ^ 0x40) as char);
        } else if byte < 0x80 {
            out.push(byte as char);
        } else {
            let stripped = byte & 0x7f;
            if stripped == 0x20 {
                out.push_str(&format!("\\{byte:03o}"));
            } else if stripped < 0x20 || stripped == 0x7f {
                out.push_str("M^");
                out.push((stripped ^ 0x40) as char);
            } else {
                out.push_str("M-");
                out.push(stripped as char);
            }
        }
    }
    out
}

pub fn ps_needle(command: &str) -> String {
    normalize_command_line(&encode_as_ps_would(command))
}

fn command_name_of(command: &str) -> String {
    let line = normalize_command_line(command);
    let argv0 = line.split(' ').next().unwrap_or("");
    argv0.rsplit('/').next().unwrap_or("").to_string()
}

fn child_index(rows: &[PsRow]) -> HashMap<i64, Vec<&PsRow>> {
    let mut by_ppid: HashMap<i64, Vec<&PsRow>> = HashMap::new();
    for row in rows {
        by_ppid.entry(row.ppid).or_default().push(row);
    }
    by_ppid
}

/// `pid` and every descendant of it, in the order found.
pub fn descendant_pids(rows: &[PsRow], pid: i64) -> Vec<i64> {
    let by_ppid = child_index(rows);
    let mut out = vec![pid];
    let mut seen = HashSet::from([pid]);
    let mut stack = vec![pid];
    while let Some(next) = stack.pop() {
        for child in by_ppid.get(&next).into_iter().flatten() {
            if seen.insert(child.pid) {
                out.push(child.pid);
                stack.push(child.pid);
            }
        }
    }
    out
}

pub fn contains_agent_cli(rows: &[PsRow], tree: &[i64]) -> Option<i64> {
    let tree: HashSet<i64> = tree.iter().copied().collect();
    rows.iter().find(|r| tree.contains(&r.pid) && AGENT_CLI_NAMES.contains(&command_name_of(&r.command).as_str())).map(|r| r.pid)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardRoles {
    pub server_pid: i64,
    #[serde(default)]
    pub sidecar_pids: Vec<i64>,
    #[serde(default)]
    pub cli_pids: Vec<i64>,
    #[serde(default)]
    pub native_root_pids: Vec<i64>,
}

/// Pids in the order they were added, each once (a JavaScript `Set`).
#[derive(Debug, Clone, Default)]
pub struct Pids {
    order: Vec<i64>,
    seen: HashSet<i64>,
}

impl Pids {
    pub fn insert(&mut self, pid: i64) {
        if self.seen.insert(pid) {
            self.order.push(pid);
        }
    }

    pub fn extend(&mut self, pids: impl IntoIterator<Item = i64>) {
        for pid in pids {
            self.insert(pid);
        }
    }

    pub fn contains(&self, pid: &i64) -> bool {
        self.seen.contains(pid)
    }

    pub fn as_slice(&self) -> &[i64] {
        &self.order
    }
}

/// The pids no signal may ever reach.
pub fn guard_set(rows: &[PsRow], roles: &GuardRoles) -> Pids {
    let mut guard = Pids::default();
    guard.extend([1, roles.server_pid]);
    let by_pid: HashMap<i64, &PsRow> = rows.iter().map(|r| (r.pid, r)).collect();
    let mut native_trees = HashSet::new();
    for pid in &roles.native_root_pids {
        native_trees.extend(descendant_pids(rows, *pid));
    }
    native_trees.remove(&roles.server_pid);
    if let Some(group) = by_pid.get(&roles.server_pid).map(|r| r.pgid) {
        guard.extend(rows.iter().filter(|r| r.pgid == group && !native_trees.contains(&r.pid)).map(|r| r.pid));
    }
    for pid in &roles.sidecar_pids {
        guard.extend(descendant_pids(rows, *pid).into_iter().filter(|p| !native_trees.contains(p)));
    }
    let clis: HashSet<i64> = roles.cli_pids.iter().copied().collect();
    guard.extend(roles.cli_pids.iter().copied());
    for r in rows {
        if clis.contains(&r.pgid) || (clis.contains(&r.ppid) && r.pgid != r.pid) {
            guard.insert(r.pid);
        }
    }
    guard
}

pub fn group_members(rows: &[PsRow], pgid: i64) -> Vec<i64> {
    rows.iter().filter(|r| r.pgid == pgid).map(|r| r.pid).collect()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Group {
    pub pgid: i64,
    pub members: Vec<i64>,
}

/// The groups that may be signalled as groups: led by a member of the tree, no guarded pid inside.
pub fn allowed_groups(rows: &[PsRow], tree: &[i64], guard: &Pids) -> Vec<Group> {
    let tree: HashSet<i64> = tree.iter().copied().collect();
    rows.iter()
        .filter(|r| tree.contains(&r.pid) && r.pgid == r.pid)
        .map(|r| Group { pgid: r.pgid, members: group_members(rows, r.pgid) })
        .filter(|g| !g.members.iter().any(|m| guard.contains(m)))
        .collect()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedChild {
    pub pid: i64,
    pub session_key: String,
    pub command: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ToolRootsResult {
    pub roots: Vec<ToolRoot>,
    pub foreground: Vec<NamedChild>,
    pub unrecognised: Vec<NamedChild>,
}

struct Match {
    raw: String,
    needle: String,
    recorded_at: Option<i64>,
}

/// The longest needle contained in `text`; the first one wins a tie.
fn longest<'a>(candidates: &'a [Match], text: &str) -> Option<&'a Match> {
    let mut best: Option<&Match> = None;
    for c in candidates.iter().filter(|c| text.contains(&c.needle)) {
        if best.is_none_or(|b| jsish::len16(&b.needle) < jsish::len16(&c.needle)) {
            best = Some(c);
        }
    }
    best
}

pub fn tool_roots(rows: &[PsRow], sessions: &[AgentSessionRef], natives: &[NativeCommandRef]) -> ToolRootsResult {
    let mut result = ToolRootsResult::default();
    let by_ppid = child_index(rows);
    for s in sessions {
        let background: Vec<Match> = s
            .background_bash
            .iter()
            .map(|b| Match { raw: normalize_command_line(&b.command), needle: ps_needle(&b.command), recorded_at: Some(b.started_at) })
            .filter(|c| jsish::len16(&c.needle) >= 3)
            .collect();
        let foreground: Vec<Match> = s
            .foreground_bash
            .iter()
            .map(|c| Match { raw: c.clone(), needle: ps_needle(c), recorded_at: None })
            .filter(|f| jsish::len16(&f.needle) >= 3)
            .collect();
        for child in by_ppid.get(&s.cli_pid).into_iter().flatten() {
            if child.pgid != child.pid {
                continue;
            }
            let text = normalize_command_line(&decode_shell_quoting(&child.command));
            let fg = longest(&foreground, &text);
            let hit = longest(&background, &text);
            let named = |command: String| NamedChild { pid: child.pid, session_key: s.session_key.clone(), command };
            if let Some(fg) = fg {
                if hit.is_none_or(|h| jsish::len16(&fg.needle) >= jsish::len16(&h.needle)) {
                    result.foreground.push(named(fg.raw.clone()));
                    continue;
                }
            }
            let Some(hit) = hit else {
                result.unrecognised.push(named(jsish::head16(&text, 120)));
                continue;
            };
            result.roots.push(ToolRoot {
                kind: ToolRootKind::ClaudeBackground,
                pid: child.pid,
                pgid: child.pgid,
                session_key: s.session_key.clone(),
                command: hit.raw.clone(),
                topic_id: s.topic_id.clone(),
                terminal_id: s.terminal_id.clone(),
                task_id: s.task_id.clone(),
                recorded_at: hit.recorded_at,
            });
        }
    }
    for n in natives {
        let Some(row) = rows.iter().find(|r| r.pid == n.pid) else { continue };
        result.roots.push(ToolRoot {
            kind: ToolRootKind::Native,
            pid: n.pid,
            pgid: row.pgid,
            session_key: n.session_key.clone(),
            command: normalize_command_line(&n.command),
            topic_id: n.topic_id.clone(),
            terminal_id: n.terminal_id.clone(),
            task_id: n.task_id.clone(),
            recorded_at: None,
        });
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers PROC-CLOCK-02
    #[test]
    fn a_start_is_the_same_instant_however_it_is_written() {
        assert_eq!(parse_lstart("Fri_Jan_2_10:07:13_2026"), Some(1_767_348_433_000));
        assert_eq!(parse_lstart("Fri_Jan_2_2026"), None);
        if cfg!(target_os = "linux") {
            let second = parse_lstart("cfb9b65c.1000").expect("a mark of the kernel") - parse_lstart("cfb9b65c.900").expect("a mark");
            assert!((second - 1000).abs() <= 1000, "{second}");
        }
    }
}
