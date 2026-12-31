//! Which processes of the machine are an agent's heavy work (`lib/heat-jobs.ts`)
//! and which of them may be stopped (`lib/heat-targets.ts`). Pure.
//!
//! «An agent's» means born of a chat or a card: under a session's CLI, under the
//! server, or detached by a chat. A folder name in a command line proves nothing.
//! A test run is never slowed or paused: its deadlines would turn a slow machine
//! into a red result that means nothing.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use crate::machine::governor::FreezableRun;

#[derive(Debug, Clone, PartialEq)]
pub struct HeatRow {
    pub pid: i64,
    pub ppid: i64,
    /// Process group, 0 when the table's reader could not tell.
    pub pgid: i64,
    pub command: String,
    pub cpu_pct: f64,
}

#[derive(Default)]
pub struct HeatOwners {
    /// Everything below the server was started by Topics.
    pub server_pid: i64,
    /// Session key and the pids it owns: CLI, detached processes, commands.
    pub sessions: Vec<(String, Vec<i64>)>,
    /// Folders Topics knows: they only name a process's project.
    pub roots: Vec<String>,
    /// The sessions that are a person's own shell: nothing below them is an agent's.
    pub personal: HashSet<String>,
    /// What the person left running in a shell that now runs an agent: still theirs, with all below it.
    pub personal_jobs: HashSet<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeatKind {
    Compile,
    Test,
    Other,
}

/// What a person would call a piece of work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CauseKind {
    Compile,
    Check,
    Test,
}

impl CauseKind {
    pub fn as_str(self) -> &'static str {
        match self {
            CauseKind::Compile => "compile",
            CauseKind::Check => "check",
            CauseKind::Test => "test",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct HeatProcess {
    pub pid: i64,
    pub command: String,
    pub name: String,
    pub kind: HeatKind,
    pub cpu_pct: f64,
    pub session_key: Option<String>,
    /// The known project folder it works in, when the command line names one.
    pub root: Option<String>,
}

static TEST: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?-u:\b)(?:vitest|jest|playwright|pytest|xctest)(?-u:\b)",
        r"|(?-u:\b)(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?(?:test|e2e)(?-u:\b)",
        r"|(?-u:\b)(?:cargo\s+(?:nextest|test)|swift\s+test|go\s+test|node\s+--test)(?-u:\b)",
        r"|(?-u:\b)xcodebuild(?-u:\b).*(?-u:\b)test(?-u:\b)",
    ))
    .ok()
});
const COMPILERS: [&str; 15] = [
    "swiftc", "swift-build", "swift-frontend", "swift-driver", "xcodebuild", "rustc", "cargo", "clang", "gcc", "g++", "tsc", "tsgo", "eslint",
    "knip", "esbuild",
];
/// Static checks among them: a person calls these a check, not a build.
const CHECKERS: [&str; 4] = ["tsc", "tsgo", "eslint", "knip"];
/// A runtime that carries the real tool as its first script argument.
const RUNTIMES: [&str; 4] = ["node", "bun", "bunx", "npx"];

fn base(path: &str) -> &str {
    let separators: &[char] = if cfg!(windows) { &['/', '\\'] } else { &['/'] };
    path.rsplit(separators).next().unwrap_or(path)
}

/// The most spaces looked past for the end of a path.
const SPACES_IN_A_PATH: usize = 8;

/// The path `text` starts with. `ps` quotes nothing, so a folder with a space
/// («Application Support») cuts it: the first longer piece that is a file on
/// disk is the whole of it. None found: the first word.
fn leading_path(text: &str) -> &str {
    let first = text.split(char::is_whitespace).next().unwrap_or_default();
    let rooted = first.starts_with('/') || (cfg!(windows) && Path::new(first).is_absolute());
    if !rooted || Path::new(first).is_file() {
        return first;
    }
    let mut end = first.len();
    for _ in 0..SPACES_IN_A_PATH {
        let Some(rest) = text[end..].strip_prefix(' ') else { break };
        let word = rest.split(' ').next().unwrap_or_default();
        // A new argument: the path ended before it.
        if word.starts_with('-') || word.starts_with('/') {
            break;
        }
        end += 1 + word.len();
        if Path::new(&text[..end]).is_file() {
            return &text[..end];
        }
    }
    first
}

/// The tool a command line runs: `node …/bin/tsc -p x` is `tsc`, `swift build` is `swift-build`.
pub fn tool_name(command: &str) -> String {
    let command = command.trim_start();
    let program = leading_path(command);
    let rest = &command[program.len()..];
    let words: Vec<&str> = rest.split_whitespace().collect();
    let mut name = base(program);
    if RUNTIMES.contains(&name) {
        if let Some(script) = words.iter().find(|w| !w.starts_with('-') && **w != "run" && **w != "x") {
            let script = base(leading_path(&rest[rest.find(script).unwrap_or_default()..]));
            name = [".cjs", ".mjs", ".js"].iter().find_map(|end| script.strip_suffix(end)).unwrap_or(script);
        }
    }
    if matches!(name, "swift" | "go" | "vite") && words.contains(&"build") {
        return format!("{name}-build");
    }
    name.to_string()
}

/// Percent of one core. Below it a process is waiting: it is not timed or named, and no brake stops its job.
pub(super) const ON_CPU_PCT: f64 = 20.0;

/// Whether stopping work of this weight would give this computer anything back.
pub(super) fn loads_this_computer(local_cpu_pct: f64) -> bool {
    local_cpu_pct >= ON_CPU_PCT
}

/// The pids of the launches to another machine and of everything they start.
fn launched_elsewhere(rows: &[HeatRow], launcher: &str) -> HashSet<i64> {
    let mut elsewhere = HashSet::new();
    for row in rows {
        if !elsewhere.contains(&row.pid) && is_remote_launch(&row.command, launcher) {
            elsewhere.extend(tree_of(rows, row.pid));
        }
    }
    elsewhere
}

/// What a tree loads THIS computer, in percent of one core.
fn local_cpu_pct(rows: &[HeatRow], tree: &HashSet<i64>, elsewhere: &HashSet<i64>) -> f64 {
    rows.iter().filter(|r| tree.contains(&r.pid) && !elsewhere.contains(&r.pid)).map(|r| r.cpu_pct).sum()
}

/// The one rule of who a brake may stop, asked by the budget governor as the
/// heat ladder asks it of its jobs: a command that loads this computer. One in
/// `stopped` stays listed, or nobody would continue it: stopped, it weighs nothing.
pub fn weighing_commands(commands: Vec<FreezableRun>, rows: &[HeatRow], launcher: &str, stopped: &[String]) -> Vec<FreezableRun> {
    let elsewhere = launched_elsewhere(rows, launcher);
    let weighs = |run: &FreezableRun| loads_this_computer(local_cpu_pct(rows, &tree_of(rows, i64::from(run.pid)), &elsewhere));
    commands.into_iter().filter(|run| stopped.contains(&run.id) || weighs(run)).collect()
}

/// The command that routes work to another machine; `offload-guard.json` may name one more.
const LAUNCHER: &str = "offload";
const SHELLS: [&str; 4] = ["sh", "bash", "zsh", "dash"];

fn without_script_end(name: &str) -> &str {
    [".sh", ".py", ".ts", ".cjs", ".mjs", ".js"].iter().find_map(|end| name.strip_suffix(end)).unwrap_or(name)
}

fn is_python(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.strip_prefix("python").is_some_and(|version| version.chars().all(|c| c.is_ascii_digit() || c == '.'))
}

/// A short option cluster with `c` in it: `-c`, `-lc`.
fn takes_text(flag: &str) -> bool {
    flag.strip_prefix('-').is_some_and(|letters| letters.chars().take_while(char::is_ascii_lowercase).any(|c| c == 'c'))
}

/// Whether a process is a launch to another machine, so it and what it starts do
/// their work elsewhere. A shell given its text (`-c`) is not: that text may run
/// anything beside the launch, which is then a process of its own.
pub fn is_remote_launch(command: &str, launcher: &str) -> bool {
    let words: Vec<&str> = command.split_whitespace().collect();
    let mut name = base(words.first().unwrap_or(&""));
    let shell = SHELLS.contains(&name);
    if shell || RUNTIMES.contains(&name) || is_python(name) {
        let Some(at) = (1..words.len()).find(|i| !words[*i].starts_with('-') && words[*i] != "run" && words[*i] != "x") else {
            return false;
        };
        if shell && words[1..at].iter().any(|w| takes_text(w)) {
            return false;
        }
        name = base(words[at]);
    }
    let name = without_script_end(name);
    name == LAUNCHER || (!launcher.is_empty() && name == without_script_end(base(launcher)))
}

pub fn classify_command(command: &str) -> HeatKind {
    if TEST.as_ref().is_some_and(|test| test.is_match(command)) {
        return HeatKind::Test;
    }
    let name = tool_name(command);
    if COMPILERS.contains(&name.as_str()) || name.ends_with("-build") {
        HeatKind::Compile
    } else {
        HeatKind::Other
    }
}

/// `None` when there is no word for it.
pub fn cause_kind_of(p: &HeatProcess) -> Option<CauseKind> {
    match p.kind {
        HeatKind::Test => Some(CauseKind::Test),
        HeatKind::Compile if CHECKERS.contains(&p.name.as_str()) => Some(CauseKind::Check),
        HeatKind::Compile => Some(CauseKind::Compile),
        HeatKind::Other => None,
    }
}

/// The agent-owned processes of a table. A process below a test run is a test
/// run too: the compiler `cargo test` spawned is inside its deadline.
pub fn agent_processes(rows: &[HeatRow], owners: &HeatOwners) -> Vec<HeatProcess> {
    let by_pid: HashMap<i64, &HeatRow> = rows.iter().map(|r| (r.pid, r)).collect();
    let session_of: HashMap<i64, &str> = owners.sessions.iter().flat_map(|(key, pids)| pids.iter().map(move |pid| (*pid, key.as_str()))).collect();
    // Asked once per process: every row is walked up through the same ancestors.
    let is_test: HashMap<i64, bool> = rows.iter().map(|r| (r.pid, classify_command(&r.command) == HeatKind::Test)).collect();
    let folders: Vec<(&String, String)> = owners.roots.iter().map(|r| (r, format!("{r}/"))).collect();
    let mut out = Vec::new();
    for row in rows.iter().filter(|r| r.pid != owners.server_pid) {
        let (mut session, mut root) = (None::<&str>, None::<&String>);
        let (mut under_server, mut under_test, mut theirs) = (false, false, false);
        let mut at = Some(row);
        for _ in 0..32 {
            let Some(here) = at else { break };
            if owners.personal_jobs.contains(&here.pid) {
                theirs = true;
                break;
            }
            session = session.or_else(|| session_of.get(&here.pid).copied());
            root = root.or_else(|| folders.iter().find(|(_, inside)| here.command.contains(inside.as_str())).map(|(r, _)| *r));
            if here.pid == owners.server_pid {
                under_server = true;
                break;
            }
            under_test = under_test || is_test.get(&here.pid).copied().unwrap_or(false);
            // Reparented to init, it is still its group leader's work.
            let parent = if here.ppid > 1 { Some(here.ppid) } else { Some(here.pgid).filter(|group| *group > 1 && *group != here.pid) };
            at = parent.and_then(|pid| by_pid.get(&pid).copied());
        }
        let not_an_agents = match session {
            Some(key) => owners.personal.contains(key),
            None => !under_server,
        };
        if theirs || not_an_agents {
            continue;
        }
        out.push(HeatProcess {
            pid: row.pid,
            command: row.command.clone(),
            name: tool_name(&row.command),
            kind: if under_test { HeatKind::Test } else { classify_command(&row.command) },
            cpu_pct: row.cpu_pct,
            session_key: session.map(str::to_string),
            root: root.cloned(),
        });
    }
    out
}

/// The sessions that are a person's own shell: opened by no agent, running no
/// agent CLI. Remembered after they close, because what was left in one with
/// `nohup` stays on its account and is still the person's.
#[derive(Default)]
pub struct PersonalShells {
    seen: HashSet<String>,
    /// Pid → command, which tells a recycled pid.
    jobs: HashMap<i64, String>,
}

/// What a look at the person's shells reads besides the list of terminals.
#[derive(Default)]
pub struct ShellProcesses<'a> {
    /// The process table: pid, parent, command.
    pub rows: &'a [HeatRow],
    /// The head pid of each open terminal.
    pub terminals: &'a [(String, i64)],
    /// The pid of each agent CLI running in a terminal.
    pub agent_pids: &'a [i64],
    /// Session key and what it left detached.
    pub detached: &'a [(String, Vec<i64>)],
}

/// Every pid below the given ones.
fn below(rows: &[HeatRow], roots: &[i64]) -> HashSet<i64> {
    let mut seen: HashSet<i64> = roots.iter().copied().collect();
    let mut out = HashSet::new();
    loop {
        let grown: Vec<i64> = rows.iter().filter(|r| seen.contains(&r.ppid) && !seen.contains(&r.pid)).map(|r| r.pid).collect();
        if grown.is_empty() {
            return out;
        }
        seen.extend(grown.iter().copied());
        out.extend(grown);
    }
}

impl PersonalShells {
    /// `terminals`: id, and whether an agent opened it. `agents`: those running a CLI.
    pub fn see(&mut self, terminals: &[(String, bool)], agents: &[String]) -> &HashSet<String> {
        self.seen.extend(terminals.iter().filter(|(id, of_agent)| !of_agent && !agents.contains(id)).map(|(id, _)| id.clone()));
        // Listed before its CLI was known: an agent's after all.
        for id in agents {
            self.seen.remove(id);
        }
        &self.seen
    }

    /// Remembers, process by process, what runs in the shells seen so far: an
    /// agent's CLI started there later takes the session, not the jobs the
    /// person had already started. Answers with those still alive.
    pub fn jobs(&mut self, now: &ShellProcesses<'_>) -> HashSet<i64> {
        if !now.rows.is_empty() {
            let by_pid: HashMap<i64, &str> = now.rows.iter().map(|r| (r.pid, r.command.as_str())).collect();
            self.jobs.retain(|pid, command| by_pid.get(pid) == Some(&command.as_str()));
            let shells: Vec<i64> = now.terminals.iter().filter(|(id, _)| self.seen.contains(id)).map(|(_, pid)| *pid).collect();
            let mut found = below(now.rows, &shells);
            found.extend(now.detached.iter().filter(|(key, _)| self.seen.contains(key)).flat_map(|(_, pids)| pids.iter().copied()));
            for pid in found {
                if let Some(command) = by_pid.get(&pid) {
                    self.jobs.insert(pid, (*command).to_string());
                }
            }
            // A CLI seen before it was known as one is nobody's job.
            for pid in now.agent_pids.iter().copied().chain(below(now.rows, now.agent_pids)) {
                self.jobs.remove(&pid);
            }
        }
        self.jobs.keys().copied().collect()
    }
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

pub struct TargetsInput<'a> {
    pub rows: &'a [HeatRow],
    /// The agents' processes of the same table.
    pub processes: &'a [HeatProcess],
    /// Commands already screened by the freezer.
    pub commands: Vec<FreezableRun>,
    /// What each session left detached.
    pub detached: Vec<Vec<i64>>,
    /// Folders of the `pauseFirst` projects.
    pub hobbies: &'a [String],
    /// The command `offload-guard.json` routes work elsewhere with; empty when none.
    pub launcher: &'a str,
}

/// A pid, everything below it, and the group it leads: a child left behind by a
/// subshell is reparented to init, and a stop to the group still reaches it.
fn tree_of(rows: &[HeatRow], root: i64) -> HashSet<i64> {
    let mut tree = HashSet::from([root]);
    tree.extend(rows.iter().filter(|r| r.pgid == root).map(|r| r.pid));
    loop {
        let grown: Vec<i64> = rows.iter().filter(|r| tree.contains(&r.ppid) && !tree.contains(&r.pid)).map(|r| r.pid).collect();
        if grown.is_empty() {
            return tree;
        }
        tree.extend(grown);
    }
}

/// The first of the heaviest.
pub(super) fn heaviest<'a>(processes: impl IntoIterator<Item = &'a HeatProcess>) -> Option<&'a HeatProcess> {
    processes.into_iter().fold(None, |best, p| match best {
        Some(b) if b.cpu_pct >= p.cpu_pct => Some(b),
        _ => Some(p),
    })
}

fn job_of(input: &TargetsInput<'_>, run: FreezableRun, tree: &HashSet<i64>, elsewhere: &HashSet<i64>) -> Option<PausableJob> {
    let inside: Vec<&HeatProcess> = input.processes.iter().filter(|p| tree.contains(&p.pid)).collect();
    if inside.iter().any(|p| p.kind == HeatKind::Test) {
        return None;
    }
    let top = heaviest(inside.iter().copied())?;
    let hobby = inside.iter().any(|p| input.hobbies.iter().any(|h| p.command.contains(&format!("{h}/"))));
    Some(PausableJob {
        id: run.id.clone(),
        name: top.name.clone(),
        project: inside.iter().find_map(|p| p.root.as_deref()).map(|r| base(r).to_string()),
        session_key: top.session_key.clone(),
        cpu_pct: local_cpu_pct(input.rows, tree, elsewhere),
        hobby,
        run,
    })
}

/// What the ladder may stop: the agents' commands, and what a `pauseFirst`
/// project left detached once `stoppable`, the freezer's own screen, passes it.
/// Never a tree with a test run inside. A job weighs what it loads THIS machine:
/// a launch to another one, and everything below it, weighs nothing.
pub fn heat_targets(mut input: TargetsInput<'_>, stoppable: &mut dyn FnMut(i64) -> bool) -> Vec<PausableJob> {
    let mut out = Vec::new();
    let mut covered = HashSet::new();
    let elsewhere = launched_elsewhere(input.rows, input.launcher);
    for run in std::mem::take(&mut input.commands) {
        let tree = tree_of(input.rows, i64::from(run.pid));
        out.extend(job_of(&input, run, &tree, &elsewhere));
        covered.extend(tree);
    }
    for pid in input.detached.iter().flatten().copied() {
        let Some(short) = i32::try_from(pid).ok().filter(|_| !covered.contains(&pid)) else { continue };
        let tree = tree_of(input.rows, pid);
        let run = FreezableRun { id: format!("detached:{pid}"), pid: short, name: "detached".into(), ..FreezableRun::default() };
        let Some(mut job) = job_of(&input, run, &tree, &elsewhere).filter(|job| job.hobby) else { continue };
        if !stoppable(pid) {
            continue;
        }
        covered.extend(tree);
        job.run.name.clone_from(&job.name);
        out.push(job);
    }
    out
}
