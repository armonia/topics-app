//! `routes/processes-detection.ts`: servers an agent started with a bare shell
//! command, found by the ports they listen on and attributed to a session.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use topics_server_core::{js, paths};

use super::state::{Commands, ScriptProcess, Status};

pub const DETECTION_INTERVAL_MS: u64 = 4_000;
pub const DETECTION_INTERVAL_MAX_MS: u64 = 32_000;
pub const GHOST_CWD_PROBE_MIN_INTERVAL_MS: i64 = 120_000;

/// The next wait: fast while things move, doubling while nothing does.
pub fn next_detection_delay(current: u64, changed: bool) -> u64 {
    if changed {
        DETECTION_INTERVAL_MS
    } else {
        (current * 2).min(DETECTION_INTERVAL_MAX_MS)
    }
}

/// A live agent terminal.
#[derive(Debug, Clone)]
pub struct DetectionSession {
    pub session_id: String,
    pub pty_pid: u32,
    pub cwd: String,
}

/// One listening socket.
#[derive(Debug, Clone)]
pub struct Listener {
    pub port: u16,
    pub pid: u32,
    pub command: String,
}

pub trait DetectionProbes: Send + Sync {
    fn listening(&self) -> Vec<Listener>;
    /// cwd of each pid; a pid without one is left out.
    fn cwds(&self, pids: &[u32]) -> HashMap<u32, String>;
    fn descendants(&self, pid: u32) -> HashSet<u32>;
    /// `ps -o command= -p`, "" on failure.
    fn command_of(&self, pid: u32) -> String;
}

/// A cwd that stands for no project: `/`, HOME or an ancestor of HOME.
fn broad(cwd: &str, home: &Path) -> bool {
    cwd.is_empty() || Path::new(cwd).parent().is_none() || Path::new(cwd) == home || paths::is_inside(home, Path::new(cwd))
}

fn noise(command: &str) -> bool {
    let c = command.to_lowercase();
    c.contains("claude") || c.contains("topics-mcp")
}

impl Commands {
    fn drop_detected(&self, keep: impl Fn(&str) -> bool) -> bool {
        self.with(|state, _| {
            let before = state.running.len();
            state.running.retain(|r| r.source.as_deref() != Some("detected") || keep(&r.process_id));
            state.running.len() != before
        })
    }

    /// The port pass of a detector cycle. `interested`: somebody looks at the
    /// panel. True when the list changed (the caller broadcasts).
    pub fn detect_servers(&self, sessions: &[DetectionSession], home: &Path, own_port: u16, interested: bool, probes: &dyn DetectionProbes) -> bool {
        // Services of the Claude config tree are not the person's projects.
        let infra = home.join(".claude");
        let sessions: Vec<&DetectionSession> = sessions.iter().filter(|s| s.pty_pid > 0 && !paths::is_inside(Path::new(&s.cwd), &infra)).collect();
        if sessions.is_empty() {
            return self.drop_detected(|_| false);
        }
        if !interested {
            return false;
        }
        let all = probes.listening();
        let managed: HashSet<u16> = {
            let roots: Vec<u32> = self.running_rows().iter().filter(|r| r.source.as_deref() != Some("detected")).filter_map(ScriptProcess::pid_u32).collect();
            roots.into_iter().flat_map(|p| self.ports_for_process(p)).collect()
        };
        let candidates: Vec<&Listener> = all.iter().filter(|l| l.port != own_port && !managed.contains(&l.port) && !noise(&l.command)).collect();
        let pids: Vec<u32> = candidates.iter().map(|c| c.pid).collect::<HashSet<_>>().into_iter().collect();
        let cwds = probes.cwds(&pids);
        let trees: Vec<(&DetectionSession, HashSet<u32>)> = sessions.iter().map(|s| (*s, probes.descendants(s.pty_pid))).collect();
        // Most specific directory first; a broad one gets tree attribution only.
        let mut by_depth: Vec<&DetectionSession> = sessions.iter().copied().filter(|s| !broad(&s.cwd, home)).collect();
        by_depth.sort_by_key(|s| std::cmp::Reverse(s.cwd.len()));
        let mut desired: Vec<(String, u32, String, String)> = Vec::new();
        for listener in candidates {
            let cwd = cwds.get(&listener.pid);
            let owner = cwd
                .and_then(|c| by_depth.iter().copied().find(|s| paths::is_inside(Path::new(c), Path::new(&s.cwd))))
                .or_else(|| trees.iter().find(|(_, tree)| tree.contains(&listener.pid)).map(|(s, _)| *s));
            let Some(owner) = owner.filter(|o| o.pty_pid != listener.pid) else { continue };
            let key = format!("detected:{}", listener.pid);
            if !desired.iter().any(|(k, ..)| *k == key) {
                desired.push((key, listener.pid, owner.cwd.clone(), listener.command.clone()));
            }
        }
        let mut changed = self.drop_detected(|id| desired.iter().any(|(k, ..)| k == id));
        for (key, pid, cwd, short) in desired {
            if self.row(&key).is_some_and(|r| r.status == Status::Running) {
                continue;
            }
            let full = probes.command_of(pid);
            self.insert_running(ScriptProcess {
                process_id: key,
                script_name: if short.is_empty() { "server".into() } else { short.clone() },
                command: if full.is_empty() { short } else { full },
                project_path: cwd,
                status: Status::Running,
                pid: Some(i64::from(pid)),
                started_at: js::iso_time(js::now_ms()),
                output: vec!["[auto-detected running server. Topics did not launch it, so its logs are not captured here]".into()],
                source: Some("detected".into()),
                ..Default::default()
            });
            changed = true;
        }
        changed
    }

    /// The rows whose worktree may have gone: scripts running under `worktrees`.
    fn ghost_candidates(&self, worktrees: &Path) -> Vec<ScriptProcess> {
        self.running_rows()
            .into_iter()
            .filter(|r| self.host.is_topics_spawned(r.source.as_deref()) && r.status == Status::Running && r.pid_u32().is_some() && paths::is_inside(Path::new(&r.project_path), worktrees))
            .collect()
    }

    pub fn has_ghost_candidates(&self, worktrees: &Path) -> bool {
        !self.ghost_candidates(worktrees).is_empty()
    }

    /// `reapGhostScripts`: scripts whose worktree was removed under them. Only a
    /// log unless `armed` (`TOPICS_GHOST_REAP=1`). True when a row was removed.
    pub fn reap_ghost_scripts(&self, worktrees: &Path, armed: bool, probes: &dyn DetectionProbes) -> bool {
        let candidates = self.ghost_candidates(worktrees);
        if candidates.is_empty() {
            return false;
        }
        let pids: Vec<u32> = candidates.iter().filter_map(ScriptProcess::pid_u32).collect();
        let cwds = probes.cwds(&pids);
        let mut changed = false;
        for row in candidates {
            let Some(pid) = row.pid_u32() else { continue };
            let raw = cwds.get(&pid).map_or_else(|| PathBuf::from(&row.project_path), PathBuf::from);
            let real = topics_server_core::paths::real(&raw).unwrap_or(raw);
            let Ok(below) = real.strip_prefix(worktrees) else { continue };
            // `<worktrees>/<project-slug>/<worktree-name>` is the root.
            let parts: Vec<_> = below.components().take(2).collect();
            if parts.len() < 2 {
                continue;
            }
            let root = worktrees.join(parts[0]).join(parts[1]);
            if root.exists() {
                continue;
            }
            let ports = self.ports_for_process(pid).iter().map(u16::to_string).collect::<Vec<_>>().join(",");
            println!(
                "[ghost-reap] pid={pid} port={} cwd sparito ({}) — {}",
                if ports.is_empty() { "?" } else { &ports },
                root.display(),
                if armed { "KILLING" } else { "only log (imposta TOPICS_GHOST_REAP=1 per armare)" }
            );
            if armed {
                self.host.kill_process_tree(pid, 2000, false);
                self.with(|state, _| {
                    state.take_running(&row.process_id);
                    self.save(state);
                });
                changed = true;
            }
        }
        changed
    }
}
