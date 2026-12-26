//! Which processes are an agent's heavy work, and what of it may be stopped
//! (`server/lib/heat-jobs.ts`, `server/lib/heat-targets.ts`). Pure.
//!
//! «An agent's» means born of a chat or a card: under a session's CLI, under the
//! server, or detached by a chat. A test run is never slowed or paused.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;

use super::super::governor::FreezableRun;

#[derive(Debug, Clone, Default)]
pub struct HeatRow {
    pub pid: i64,
    pub ppid: i64,
    pub command: String,
    pub cpu_pct: f64,
}

pub struct HeatOwners<'a> {
    /// Everything below this pid was started by Topics.
    pub server_pid: i64,
    /// Session key and a pid it owns.
    pub sessions: &'a [(String, i64)],
    /// Folders of the known projects: they only name a process's project.
    pub roots: &'a [String],
    /// Sessions that are a person's own shell: nothing below them is an agent's.
    pub personal: &'a HashSet<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeatKind {
    Compile,
    Test,
    Other,
}

#[derive(Debug, Clone)]
pub struct HeatProcess {
    pub pid: i64,
    pub command: String,
    pub name: String,
    pub kind: HeatKind,
    pub cpu_pct: f64,
    pub session_key: Option<String>,
    pub root: Option<String>,
}

static TEST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:vitest|jest|playwright|pytest|xctest)\b|\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?(?:test|e2e)\b|\b(?:cargo\s+(?:nextest|test)|swift\s+test|go\s+test|node\s+--test)\b|\bxcodebuild\b.*\btest\b")
        .expect("static pattern")
});

const COMPILERS: [&str; 14] =
    ["swiftc", "swift-build", "swift-frontend", "swift-driver", "xcodebuild", "rustc", "cargo", "clang", "gcc", "g++", "tsc", "tsgo", "eslint", "knip"];
/// Static checks among them: a person calls these a check, not a build.
const CHECKERS: [&str; 4] = ["tsc", "tsgo", "eslint", "knip"];

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The tool a command line runs: `node …/bin/tsc -p x` is `tsc`, `swift build` is `swift-build`.
pub fn tool_name(command: &str) -> String {
    let words: Vec<&str> = command.split_whitespace().collect();
    let mut name = base(words.first().copied().unwrap_or("")).to_string();
    if ["node", "bun", "bunx", "npx"].contains(&name.as_str()) {
        if let Some(script) = words.iter().skip(1).find(|w| !w.starts_with('-') && **w != "run" && **w != "x") {
            let script = base(script);
            name = [".cjs", ".mjs", ".js"].iter().find_map(|ext| script.strip_suffix(ext)).unwrap_or(script).to_string();
        }
    }
    if ["swift", "go", "vite"].contains(&name.as_str()) && words.contains(&"build") {
        return format!("{name}-build");
    }
    name
}

pub fn classify(command: &str) -> HeatKind {
    if TEST.is_match(command) {
        return HeatKind::Test;
    }
    let name = tool_name(command);
    if COMPILERS.contains(&name.as_str()) || name == "esbuild" || name.ends_with("-build") {
        HeatKind::Compile
    } else {
        HeatKind::Other
    }
}

/// What a person would call this process, or `None` when there is no word for it.
pub fn cause_kind(name: &str, kind: HeatKind) -> Option<&'static str> {
    match kind {
        HeatKind::Test => Some("test"),
        HeatKind::Compile if CHECKERS.contains(&name) => Some("check"),
        HeatKind::Compile => Some("compile"),
        HeatKind::Other => None,
    }
}

/// The agent-owned processes of a table. A process below a test run is a test run too.
pub fn agent_processes(rows: &[HeatRow], owners: &HeatOwners) -> Vec<HeatProcess> {
    let by_pid: HashMap<i64, &HeatRow> = rows.iter().map(|r| (r.pid, r)).collect();
    let session_of: HashMap<i64, &str> = owners.sessions.iter().map(|(session, pid)| (*pid, session.as_str())).collect();
    let mut out = Vec::new();
    for row in rows.iter().filter(|r| r.pid != owners.server_pid) {
        let (mut session, mut root) = (None::<&str>, None::<&String>);
        let (mut under_server, mut under_test) = (false, false);
        let mut at = Some(row);
        for _ in 0..32 {
            let Some(current) = at else { break };
            session = session.or_else(|| session_of.get(&current.pid).copied());
            root = root.or_else(|| owners.roots.iter().find(|r| current.command.contains(&format!("{r}/"))));
            if current.pid == owners.server_pid {
                under_server = true;
                break;
            }
            under_test |= classify(&current.command) == HeatKind::Test;
            at = (current.ppid > 1).then(|| by_pid.get(&current.ppid).copied()).flatten();
        }
        let agents = session.map_or(under_server, |s| !owners.personal.contains(s));
        if !agents {
            continue;
        }
        out.push(HeatProcess {
            pid: row.pid,
            command: row.command.clone(),
            name: tool_name(&row.command),
            kind: if under_test { HeatKind::Test } else { classify(&row.command) },
            cpu_pct: row.cpu_pct,
            session_key: session.map(str::to_string),
            root: root.cloned(),
        });
    }
    out
}

/// A command the ladder may pause.
#[derive(Clone)]
pub struct PausableJob {
    pub id: String,
    pub name: String,
    pub project: Option<String>,
    pub session_key: Option<String>,
    pub cpu_pct: f64,
    /// A hobby project: paused first.
    pub hobby: bool,
    /// What is stopped and continued.
    pub run: FreezableRun,
}

/// A pid and everything below it.
fn tree_of(rows: &[HeatRow], root: i64) -> HashSet<i64> {
    let mut tree = HashSet::from([root]);
    loop {
        let before = tree.len();
        for r in rows {
            if tree.contains(&r.ppid) {
                tree.insert(r.pid);
            }
        }
        if tree.len() == before {
            return tree;
        }
    }
}

/// The agents' commands, and what a hobby project left detached; never a tree with a test run inside.
pub fn targets(
    rows: &[HeatRow],
    processes: &[HeatProcess],
    commands: Vec<FreezableRun>,
    detached: &[i64],
    hobbies: &[String],
    stoppable: &dyn Fn(i64) -> bool,
) -> Vec<PausableJob> {
    let job_of = |run: FreezableRun| -> Option<PausableJob> {
        let tree = tree_of(rows, i64::from(run.pid));
        let inside: Vec<&HeatProcess> = processes.iter().filter(|p| tree.contains(&p.pid)).collect();
        if inside.iter().any(|p| p.kind == HeatKind::Test) {
            return None;
        }
        let heaviest = inside.iter().max_by(|a, b| a.cpu_pct.total_cmp(&b.cpu_pct))?;
        Some(PausableJob {
            id: run.id.clone(),
            name: heaviest.name.clone(),
            project: inside.iter().find_map(|p| p.root.as_deref()).map(|r| base(r).to_string()),
            session_key: heaviest.session_key.clone(),
            cpu_pct: inside.iter().map(|p| p.cpu_pct).sum(),
            hobby: inside.iter().any(|p| hobbies.iter().any(|h| p.command.contains(&format!("{h}/")))),
            run,
        })
    };
    let mut out = Vec::new();
    let mut covered: HashSet<i64> = HashSet::new();
    for run in commands {
        covered.extend(tree_of(rows, i64::from(run.pid)));
        out.extend(job_of(run));
    }
    for &pid in detached {
        if covered.contains(&pid) {
            continue;
        }
        let run = FreezableRun { id: format!("detached:{pid}"), pid: pid as i32, name: "detached".into(), ..Default::default() };
        let Some(mut job) = job_of(run).filter(|j| j.hobby) else { continue };
        if !stoppable(pid) {
            continue;
        }
        covered.extend(tree_of(rows, pid));
        job.run.name = job.name.clone();
        out.push(job);
    }
    out
}
