//! Who weighs most on the whole computer, Topics and the system included.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;

use super::jobs::{cause_kind_of, tool_name, CauseKind, HeatProcess, HeatRow};

/// What weighs most on the computer, in the words a person has for it.
#[derive(Debug, Clone, PartialEq)]
pub struct Heaviest {
    pub kind: Weight,
    /// The name of a program; empty for the groups, which the surfaces word.
    pub name: String,
    /// Percent of one core.
    pub cpu_pct: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Weight {
    /// The server, what it runs for itself and the app's own windows.
    Topics,
    /// The chats' and the cards' own processes.
    Agents,
    /// Work of theirs that has a name: a build, a check, a test run.
    Work(CauseKind),
    /// What comes with the operating system.
    System,
    Program,
}

impl Weight {
    pub fn as_str(self) -> &'static str {
        match self {
            Weight::Topics => "topics",
            Weight::Agents => "agents",
            Weight::Work(kind) => kind.as_str(),
            Weight::System => "system",
            Weight::Program => "program",
        }
    }
}

/// CPU of processes born and gone between two readings, percent of one core: a
/// server that runs a hundred short commands a minute shows them in no row.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct GoneCpu {
    pub server: f64,
    pub agents: f64,
}

/// Below this share of a core nothing stands out: it is all of them together.
pub(super) const STANDS_OUT_CPU_PCT: f64 = 50.0;

static APP_BUNDLE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"/([^/]+)\.app/").ok());
const SYSTEM_FOLDERS: [&str; 5] = ["/System/", "/usr/libexec/", "/usr/sbin/", "/sbin/", "/usr/lib/systemd/"];

/// Whose a process that is no agent's is.
fn owner_of(command: &str) -> (Weight, &str) {
    // The tools inside Xcode are not the Xcode a person has open.
    let app = APP_BUNDLE.as_ref().filter(|_| !command.contains("/Contents/Developer/")).and_then(|re| re.captures(command)).and_then(|c| c.get(1));
    let of_the_system = SYSTEM_FOLDERS.iter().any(|folder| command.starts_with(folder)) && !command.starts_with("/System/Applications/");
    match app.map(|app| app.as_str()) {
        _ if of_the_system => (Weight::System, ""),
        Some("Topics") => (Weight::Topics, ""),
        // «Google Chrome» is Chrome to everybody.
        Some(app) => (Weight::Program, ["Google ", "Microsoft ", "Adobe "].iter().find_map(|maker| app.strip_prefix(maker)).unwrap_or(app)),
        None => (Weight::Program, ""),
    }
}

/// What weighs most over the whole table, every process of a group counted
/// together: a browser is thirty processes and none of them stands out alone.
/// Topics and its agents are weighed like everybody else.
pub fn weighs_most(rows: &[HeatRow], agents: &[HeatProcess], server_pid: i64, gone: GoneCpu) -> Option<Heaviest> {
    let ours: HashMap<i64, &HeatProcess> = agents.iter().map(|p| (p.pid, p)).collect();
    let mut groups: Vec<Heaviest> = Vec::new();
    let mut add = |kind: Weight, name: String, cpu_pct: f64| match groups.iter_mut().find(|g| g.kind == kind && g.name == name) {
        Some(group) => group.cpu_pct += cpu_pct,
        None => groups.push(Heaviest { kind, name, cpu_pct }),
    };
    add(Weight::Topics, String::new(), gone.server);
    add(Weight::Agents, String::new(), gone.agents);
    for row in rows {
        let (kind, name) = match ours.get(&row.pid) {
            Some(p) => match cause_kind_of(p) {
                Some(kind) => (Weight::Work(kind), String::new()),
                // Below the server and of no chat: its own.
                None if p.session_key.is_none() => (Weight::Topics, String::new()),
                None => (Weight::Agents, String::new()),
            },
            None if row.pid == server_pid => (Weight::Topics, String::new()),
            None => match owner_of(&row.command) {
                (Weight::Program, "") => (Weight::Program, tool_name(&row.command)),
                (kind, name) => (kind, name.to_string()),
            },
        };
        add(kind, name, row.cpu_pct);
    }
    // The first of the heaviest.
    groups.into_iter().reduce(|best, group| if group.cpu_pct > best.cpu_pct { group } else { best })
}

#[cfg(test)]
mod tests {
    use super::super::{agent_processes, HeatOwners};
    use super::*;

    const CHROME: &str = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const HELPER: &str = "/Applications/Google Chrome.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper --type=renderer";

    /// Who weighs most in a table where the server is pid 100 and pid 200 is a chat's CLI.
    fn weighed(rows: &[HeatRow], gone: GoneCpu) -> (Weight, String) {
        let owners = HeatOwners { server_pid: 100, sessions: vec![("topic:chat".into(), vec![200])], ..HeatOwners::default() };
        let found = weighs_most(rows, &agent_processes(rows, &owners), 100, gone).unwrap();
        (found.kind, found.name)
    }

    /// @covers TURN-CEILING-08
    #[test]
    fn a_programs_processes_are_counted_together() {
        let zoom = "/Applications/zoom.us.app/Contents/MacOS/zoom.us";
        let rows = [row(1, 0, CHROME, 30.0), row(2, 1, HELPER, 30.0), row(3, 0, zoom, 55.0)];
        assert_eq!(weighed(&rows, GoneCpu::default()), (Weight::Program, "Chrome".into()));
        // One that comes in no bundle is named by its command, wherever it lives.
        assert_eq!(weighed(&[row(1, 0, CHROME, 60.0), row(4, 1, "/opt/homebrew/bin/litestream replicate", 90.0)], GoneCpu::default()), (Weight::Program, "litestream".into()));
    }

    /// The night of 30/12: the notice said Helium, at 55% of a core, while the
    /// server with its short git commands took twice that.
    ///
    /// @covers TURN-CEILING-08
    #[test]
    fn topics_its_agents_and_the_system_are_weighed_like_everybody_else() {
        let helium = row(700, 1, "/Applications/Helium.app/Contents/MacOS/Helium", 55.0);
        let server = row(100, 1, "/r/topics-server-rs /r", 60.0);
        let night = [helium.clone(), server.clone(), row(101, 100, "/usr/bin/git status", 10.0)];
        assert_eq!(weighed(&night, GoneCpu { server: 48.0, agents: 0.0 }), (Weight::Topics, String::new()));
        let window = row(710, 1, "/Applications/Topics.app/Contents/MacOS/topics", 50.0);
        assert_eq!(weighed(&[helium.clone(), server.clone(), window], GoneCpu::default()).0, Weight::Topics);

        let agents = [helium.clone(), server.clone(), row(200, 100, "claude --resume chat", 40.0), row(201, 200, "node work.js", 45.0)];
        assert_eq!(weighed(&agents, GoneCpu::default()).0, Weight::Agents);
        let build = [helium.clone(), server.clone(), row(200, 100, "claude --resume chat", 40.0), row(201, 200, "cargo build", 90.0)];
        assert_eq!(weighed(&build, GoneCpu::default()).0, Weight::Work(CauseKind::Compile));
        let system = [helium, server, row(300, 1, "/usr/libexec/opendirectoryd", 60.0), row(301, 1, "/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer -daemon", 40.0)];
        assert_eq!(weighed(&system, GoneCpu::default()).0, Weight::System);
    }

    /// The notice said «Application»: the name was cut at the first space of the path.
    ///
    /// @covers TURN-CEILING-08
    #[test]
    fn a_program_whose_path_holds_spaces_is_called_by_its_executable() {
        let top = std::env::temp_dir().join(format!("weight-{}", std::process::id()));
        let folder = top.join("Application Support/Some Tool");
        std::fs::create_dir_all(&folder).unwrap();
        let (agent, script) = (folder.join("sync agent"), folder.join("cli tool.js"));
        std::fs::write(&agent, "").unwrap();
        std::fs::write(&script, "").unwrap();
        let named = |command: String| weighed(&[row(1, 0, &command, 90.0)], GoneCpu::default()).1;
        assert_eq!(named(format!("{} --watch /tmp/x", agent.display())), "sync agent");
        assert_eq!(named(format!("node {} run", script.display())), "cli tool");
        std::fs::remove_dir_all(top).unwrap();
    }

    fn row(pid: i64, ppid: i64, command: &str, cpu_pct: f64) -> HeatRow {
        HeatRow { pid, ppid, pgid: 0, command: command.into(), cpu_pct }
    }
}
