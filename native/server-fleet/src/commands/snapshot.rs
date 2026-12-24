//! `routes/processes-snapshot.ts`: the rows as they travel, and who owns them.

use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{json, Map, Value};
use topics_server_core::js;

use super::groups::lock;
use super::state::{Commands, Effect, Effects, ScriptProcess, State};

fn flag(map: &mut Map<String, Value>, key: &str, on: bool) {
    if on {
        map.insert(key.into(), Value::Bool(true));
    }
}

/// `publicRow`: one shape for the WebSocket frame and the HTTP answer.
pub fn public_row(row: &ScriptProcess) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("processId".into(), json!(row.process_id));
    out.insert("scriptName".into(), json!(row.script_name));
    out.insert("command".into(), json!(row.command));
    out.insert("projectPath".into(), json!(row.project_path));
    out.insert("status".into(), json!(row.status));
    out.insert("pid".into(), json!(row.pid));
    out.insert("startedAt".into(), json!(row.started_at));
    if let Some(at) = &row.completed_at {
        out.insert("completedAt".into(), json!(at));
    }
    if let Some(code) = row.exit_code {
        out.insert("exitCode".into(), json!(code));
    }
    out.insert("source".into(), json!(row.source.as_deref().unwrap_or("script")));
    if let Some(shell) = &row.shell {
        out.insert("shellId".into(), json!(shell.shell_id));
        out.insert("topicId".into(), json!(shell.topic_id));
    }
    if let Some(cmd) = &row.cmd {
        out.insert("topicId".into(), json!(cmd.topic_id));
        flag(&mut out, "stopped", cmd.is_stopped());
        flag(&mut out, "timedOut", cmd.timed_out == Some(true));
        flag(&mut out, "closing", cmd.closing == Some(true));
        flag(&mut out, "stopFailed", cmd.stop_failed == Some(true));
    }
    if let Some(card) = &row.card_run {
        out.insert("topicId".into(), json!(card.topic_id));
        flag(&mut out, "stopped", row.stopped);
        flag(&mut out, "closing", row.closing);
        flag(&mut out, "stopFailed", row.stop_failed);
    }
    out
}

/// The line a row is printing now; a progress bar's last drawing.
pub(crate) fn last_line_of(row: Option<&ScriptProcess>, strip: &dyn Fn(&str) -> String) -> String {
    let Some(row) = row else { return String::new() };
    let clip = |line: &str| {
        let units: Vec<u16> = line.encode_utf16().collect();
        // `lastIndexOf("\r", length - 2)`: a trailing return does not count.
        let last = units.len().saturating_sub(2);
        let from = units.iter().enumerate().take(last + 1).rfind(|(_, u)| **u == u16::from(b'\r')).map_or(0, |(i, _)| i + 1);
        let shown = strip(&String::from_utf16_lossy(&units[from..]));
        let shown = shown.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if shown.encode_utf16().count() > 200 {
            let head: Vec<u16> = shown.encode_utf16().take(199).collect();
            format!("{}…", String::from_utf16_lossy(&head))
        } else {
            shown.to_string()
        }
    };
    for pending in [&row.follow_pending, &row.pending_line] {
        if !pending.is_empty() {
            let line = clip(pending);
            if !line.is_empty() {
                return line;
            }
        }
    }
    row.output.iter().rev().take(50).map(|l| clip(l)).find(|l| !l.is_empty()).unwrap_or_default()
}

impl Commands {
    pub(crate) fn line_of(&self, row: Option<&ScriptProcess>) -> String {
        last_line_of(row, &|line| self.host.strip_ansi(line))
    }

    /// `getScriptsSnapshot` with the registry locked and loaded.
    fn snapshot_locked(state: &State) -> Vec<Value> {
        state
            .running
            .iter()
            .chain(state.recent.iter())
            .map(|row| {
                let mut out = public_row(row);
                out.insert("ports".into(), json!([]));
                Value::Object(out)
            })
            .collect()
    }

    /// `getScriptsSnapshot`.
    pub fn scripts_snapshot(&self) -> Vec<Value> {
        self.with(|state, effects| {
            self.load_locked(state, effects);
            Self::snapshot_locked(state)
        })
    }

    /// `broadcastScriptsUpdate`: an identical snapshot is not sent again.
    pub(crate) fn broadcast(&self, state: &mut State, effects: &mut Effects) {
        if !self.attached.load(Ordering::Relaxed) {
            return;
        }
        self.load_locked(state, effects);
        let scripts = Value::Array(Self::snapshot_locked(state));
        let frame = js::stringify(&scripts);
        if frame == state.last_frame {
            return;
        }
        state.last_frame = frame;
        effects.push(Effect::Frame(json!({ "type": "scripts:updated", "scripts": scripts })));
    }

    /// `notifyScriptOutput`: at most one notification per second.
    pub(crate) fn notify_script_output(&self, state: &mut State, id: &str) {
        if !state.output_ids.iter().any(|i| i == id) {
            state.output_ids.push(id.to_string());
        }
        if state.output_timer {
            return;
        }
        state.output_timer = true;
        let me = self.me.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(1));
            let Some(commands) = me.upgrade() else { return };
            let frames: Vec<Value> = {
                let mut state = lock(&commands.state);
                state.output_timer = false;
                let ids = std::mem::take(&mut state.output_ids);
                ids.iter().map(|id| json!({ "type": "scripts:output", "processId": id, "line": commands.line_of(state.running(id)) })).collect()
            };
            for frame in frames {
                commands.host.publish(frame);
            }
        });
    }

    /// `getPortsForProcesses`: each listening port to the first tree that owns it.
    pub fn ports_for_processes(&self, pids: &[u32]) -> Vec<(u32, Vec<u16>)> {
        if pids.is_empty() {
            return Vec::new();
        }
        let ports = self.host.listening_ports();
        let trees: Vec<_> = pids.iter().map(|pid| (*pid, self.host.descendant_pids(*pid))).collect();
        let mut out: Vec<(u32, Vec<u16>)> = Vec::new();
        for pid in pids {
            if !out.iter().any(|(p, _)| p == pid) {
                out.push((*pid, Vec::new()));
            }
        }
        for (port, owner) in ports {
            if let Some((root, _)) = trees.iter().find(|(_, tree)| tree.contains(&owner)) {
                if let Some(entry) = out.iter_mut().find(|(p, _)| p == root) {
                    entry.1.push(port);
                }
            }
        }
        out
    }

    /// `getPortsForProcess`.
    pub fn ports_for_process(&self, pid: u32) -> Vec<u16> {
        let ports = self.host.listening_ports();
        let tree = self.host.descendant_pids(pid);
        ports.into_iter().filter(|(_, owner)| tree.contains(owner)).map(|(port, _)| port).collect()
    }

    fn loaded<R>(&self, read: impl FnOnce(&State) -> R) -> R {
        self.with(|state, effects| {
            self.load_locked(state, effects);
            read(state)
        })
    }

    /// `listOwnedScripts`: what the worktree guards and the reaper read.
    pub fn list_owned_scripts(&self) -> Vec<Value> {
        self.loaded(|state| {
            state
                .running
                .iter()
                .filter(|r| self.host.is_topics_spawned(r.source.as_deref()) && r.status == super::state::Status::Running && r.pid_u32().is_some())
                .map(|r| {
                    let mut out = Map::new();
                    out.insert("processId".into(), json!(r.process_id));
                    out.insert("pid".into(), json!(r.pid));
                    if let Some(lstart) = &r.pid_lstart {
                        out.insert("pidLstart".into(), json!(lstart));
                    }
                    out.insert("projectPath".into(), json!(r.project_path));
                    out.insert("source".into(), json!(if r.cmd.is_some() { "command" } else { "script" }));
                    out.insert("status".into(), json!(r.status));
                    Value::Object(out)
                })
                .collect()
        })
    }

    /// `listSessionOwnedProcesses`: `(session key, pid)`.
    pub fn list_session_owned_processes(&self) -> Vec<(String, u32)> {
        self.loaded(|state| {
            state
                .running
                .iter()
                .filter(|r| r.status == super::state::Status::Running)
                .filter_map(|r| Some((session_of(r)?.to_string(), r.pid_u32()?)))
                .collect()
        })
    }

    /// `listRunningScriptPids`.
    pub fn list_running_script_pids(&self) -> Vec<u32> {
        self.loaded(|state| state.running.iter().filter(|r| r.status == super::state::Status::Running).filter_map(ScriptProcess::pid_u32).collect())
    }

    /// `listUnownedScriptPids`.
    pub fn list_unowned_script_pids(&self) -> Vec<u32> {
        self.loaded(|state| {
            state
                .running
                .iter()
                .filter(|r| r.status == super::state::Status::Running && self.host.is_topics_spawned(r.source.as_deref()) && session_of(r).is_none())
                .filter_map(ScriptProcess::pid_u32)
                .collect()
        })
    }
}

/// `cmd ?? cardRun ?? agentRun ?? shell`: the first that names a session.
fn session_of(row: &ScriptProcess) -> Option<&str> {
    row.cmd
        .as_ref()
        .map(|c| c.session_key.as_str())
        .or_else(|| row.card_run.as_ref().map(|c| c.session_key.as_str()))
        .or_else(|| row.agent_run.as_ref().map(|c| c.session_key.as_str()))
        .or_else(|| row.shell.as_ref().map(|c| c.session_key.as_str()))
        .filter(|s| !s.is_empty())
}
