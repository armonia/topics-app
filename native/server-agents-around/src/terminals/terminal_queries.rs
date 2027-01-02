//! `server/routes/terminal-queries.ts`: the read side of the roster, and the
//! text written into a PTY from outside its pane.

use std::collections::HashMap;

use indexmap::IndexSet;
use serde_json::{json, Value};

use super::fleet_summary::FleetSessionRef;
use crate::agents::subagent_seed::prompt_as_paste;
use super::terminal_bridge_send::{is_paste_tui, is_plain_text, normalize_line_breaks, send_to_bridge, BridgeWriter, PASTE_MIN_BYTES};
use super::terminal_screen::{render_screen, screen_to_text};
use super::terminal_state::TerminalState;
use crate::ports::{SessionProject, SessionProjects};

/// Pause between a pasted text and its Enter.
pub const PASTE_ENTER_DELAY_MS: u64 = 150;

fn truthy(s: &Option<String>) -> Option<&String> {
    s.as_ref().filter(|s| !s.is_empty())
}

/// Every PTY that is an agent, with the pid of its CLI, for the swap freezer.
pub fn agent_pty_cli_pids<R>(state: &TerminalState<R>) -> Vec<Value> {
    state
        .sessions
        .values()
        .filter(|s| s.pty_pid.is_some_and(|p| p > 0) && s.kind != "shell")
        .map(|s| json!({ "sessionId": s.id, "pid": s.pty_pid, "topicId": s.topic_id, "claudeSessionId": s.claude_session_id }))
        .collect()
}

/// The PTYs as owners of work, for the per-session consumption.
pub fn terminal_owners<R>(state: &TerminalState<R>) -> Vec<Value> {
    state
        .sessions
        .values()
        .map(|s| {
            json!({
                "id": s.id, "name": s.name, "topicId": s.topic_id, "parentSessionKey": s.parent_session_key,
                "createdAt": s.created_at, "busy": state.activity.get(&s.id).is_some_and(|a| a.busy),
                "pid": s.pty_pid.filter(|&p| p > 0),
            })
        })
        .collect()
}

/// Terminals AND chats with a CLI pid, each with its project.
pub fn fleet_session_refs<R>(state: &TerminalState<R>, ports: &dyn SessionProjects) -> Vec<FleetSessionRef> {
    with_projects(running_sessions(state, ports.session_cli_pids()), |keys| ports.resolve_session_projects(keys))
}

/// Terminals and the `chats` with a CLI pid, by name. PTYs win over duplicates.
pub fn running_sessions<R>(state: &TerminalState<R>, chats: Vec<(String, i64)>) -> Vec<FleetSessionRef> {
    let mut out = Vec::new();
    let mut seen = IndexSet::new();
    for s in state.sessions.values() {
        let Some(pid) = s.pty_pid.filter(|&p| p > 0) else { continue };
        seen.insert(s.id.clone());
        out.push(FleetSessionRef {
            session_id: s.id.clone(),
            name: s.name.clone(),
            pid,
            topic_id: truthy(&s.topic_id).cloned(),
            cwd: Some(s.cwd.clone()).filter(|c| !c.is_empty()),
            ..Default::default()
        });
    }
    for (session_key, pid) in chats {
        if session_key.is_empty() || pid <= 0 || !seen.insert(session_key.clone()) {
            continue;
        }
        let name = state.sessions.get(&session_key).map_or_else(|| session_key.clone(), |s| s.name.clone());
        out.push(FleetSessionRef { session_id: session_key, name, pid, ..Default::default() });
    }
    out
}

/// One lookup for the whole batch; attribution is a decoration, so a failure
/// leaves every row without a project. Apart from the roster: the lookup reads
/// the database, and nobody holds the terminals meanwhile.
pub fn with_projects(mut out: Vec<FleetSessionRef>, resolve: impl FnOnce(&[String]) -> Result<HashMap<String, SessionProject>, String>) -> Vec<FleetSessionRef> {
    let keys: Vec<String> = out.iter().map(|r| r.topic_id.clone().unwrap_or_else(|| r.session_id.clone())).collect();
    let Ok(projects) = resolve(&keys) else { return out };
    for r in &mut out {
        if let Some(hit) = projects.get(r.topic_id.as_ref().unwrap_or(&r.session_id)) {
            if r.topic_id.is_none() {
                r.topic_id = Some(hit.topic_id.clone());
            }
            if let Some(path) = truthy(&hit.project_path) {
                r.project_path = Some(path.clone());
                r.project_source = Some("topic");
            }
        }
        if r.project_path.is_none() && r.cwd.is_some() {
            r.project_path = r.cwd.clone();
            r.project_source = Some("cwd");
        }
    }
    out
}

pub fn claude_sessions_for_detection<R>(state: &TerminalState<R>) -> Vec<Value> {
    state
        .sessions
        .values()
        .filter(|s| (s.kind == "claude-code" || s.kind == "claude-code-team") && s.pty_pid.is_some_and(|p| p > 0))
        .map(|s| json!({ "ptyPid": s.pty_pid, "cwd": s.cwd, "sessionId": s.id, "name": s.name }))
        .collect()
}

pub fn terminal_session_snapshot<R>(state: &TerminalState<R>) -> Vec<Value> {
    state
        .sessions
        .iter()
        .map(|(id, s)| {
            json!({
                "id": id,
                "attached": state.session_sockets.get(id).is_some_and(|set| !set.is_empty()),
                "isSubAgent": truthy(&s.parent_session_key).is_some(),
            })
        })
        .collect()
}

/// The `LiveTerminal` rows of Topics' PTYs; sub-agents stay out.
pub fn topics_live_terminals<R>(state: &TerminalState<R>) -> Vec<Value> {
    state
        .sessions
        .iter()
        .filter(|(_, s)| truthy(&s.parent_session_key).is_none())
        .map(|(id, s)| {
            json!({
                "id": format!("topics:{id}"), "source": "topics", "title": s.name, "command": s.kind,
                "cwd": truthy(&Some(s.cwd.clone())), "tty": null,
                "busy": state.activity.get(id).is_some_and(|a| a.busy), "sessionId": id,
            })
        })
        .collect()
}

pub fn count_attached_sessions<R>(state: &TerminalState<R>) -> usize {
    state.session_sockets.values().filter(|set| !set.is_empty()).count()
}

/// Agents in a terminal producing output now; shells stay out.
pub fn count_busy_agent_terminals<R>(state: &TerminalState<R>) -> usize {
    state.activity.iter().filter(|(id, a)| a.busy && state.sessions.get(*id).is_some_and(|s| s.kind != "shell")).count()
}

/// The screen (not the scrollback) of a session whose buffer is `buffer`.
pub fn topics_terminal_screen<R>(state: &TerminalState<R>, id: &str, buffer: Option<&[u8]>) -> Option<String> {
    let session = state.sessions.get(id)?;
    let bytes = buffer.unwrap_or_default();
    let text = String::from_utf8_lossy(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes));
    Some(screen_to_text(&render_screen(&text, Some(session.cols.into()), Some(session.rows.into()), true)))
}

#[derive(Debug, PartialEq)]
pub enum TerminalWrite {
    SessionGone,
    Sent,
    /// Pasted: send `\r` after `PASTE_ENTER_DELAY_MS`, if the session is still there.
    SentEnterLater,
}

/// Writes into the PTY like the `/send` route. The caller notes the input first.
pub fn write_topics_terminal<R>(state: &TerminalState<R>, writer: &dyn BridgeWriter, id: &str, data: &str) -> Result<TerminalWrite, String> {
    let Some(session) = state.sessions.get(id) else { return Ok(TerminalWrite::SessionGone) };
    let kind = session.kind.clone();
    let send = |data: &str| send_to_bridge(writer, |_| Some(kind.clone()), json!({ "type": "write", "id": id, "data": data }));
    let enter = data.ends_with('\r');
    let body = normalize_line_breaks(data.strip_suffix('\r').unwrap_or(data));
    if is_paste_tui(Some(&kind)) && body.len() > PASTE_MIN_BYTES && is_plain_text(&body) {
        send(&prompt_as_paste(&body))?;
        return Ok(if enter { TerminalWrite::SentEnterLater } else { TerminalWrite::Sent });
    }
    send(data)?;
    Ok(TerminalWrite::Sent)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::SessionProject;
    use crate::terminals::terminal_state::{TerminalActivity, TerminalSession};
    use std::cell::RefCell;
    use std::collections::HashMap;

    fn state() -> TerminalState {
        let mut state = TerminalState::default();
        let session = |id: &str, kind: &str, pid, parent: Option<&str>| TerminalSession {
            id: id.into(), name: format!("n-{id}"), kind: kind.into(), pty_pid: pid, parent_session_key: parent.map(Into::into), cwd: "/w".into(), cols: 20, rows: 4, ..Default::default()
        };
        for s in [session("a", "claude-code", Some(5), None), session("b", "shell", Some(6), None), session("c", "codex", None, Some("p"))] {
            state.sessions.insert(s.id.clone(), s);
        }
        for id in ["a", "b", "c"] {
            state.activity.insert(id.into(), TerminalActivity { busy: true, ..Default::default() });
        }
        state.session_sockets.insert("a".into(), [1].into());
        state
    }

    struct Projects;
    impl SessionProjects for Projects {
        fn session_cli_pids(&self) -> Vec<(String, i64)> {
            vec![("a".into(), 9), ("chat".into(), 8), ("".into(), 1), ("z".into(), 0)]
        }
        fn resolve_session_projects(&self, _: &[String]) -> Result<HashMap<String, SessionProject>, String> {
            Ok([("chat".into(), SessionProject { topic_id: "t".into(), project_path: Some("/proj".into()) })].into())
        }
    }

    #[test]
    fn rosters() {
        let state = state();
        assert_eq!(agent_pty_cli_pids(&state).len(), 1);
        assert_eq!(terminal_owners(&state).len(), 3);
        assert_eq!(claude_sessions_for_detection(&state)[0]["ptyPid"], 5);
        assert_eq!(terminal_session_snapshot(&state)[2]["isSubAgent"], true);
        assert_eq!(topics_live_terminals(&state)[1]["command"], "shell");
        assert_eq!((count_attached_sessions(&state), count_busy_agent_terminals(&state)), (1, 2));
        let refs = fleet_session_refs(&state, &Projects);
        assert_eq!(refs.iter().map(|r| (r.session_id.as_str(), r.pid, r.project_source)).collect::<Vec<_>>(), [("a", 5, Some("cwd")), ("b", 6, Some("cwd")), ("chat", 8, Some("topic"))]);
        assert_eq!(topics_terminal_screen(&state, "a", Some(b"hi\r\n")).as_deref(), Some("hi"));
        assert_eq!(topics_terminal_screen(&state, "zz", None), None);
    }

    struct Wire(RefCell<usize>);
    impl BridgeWriter for Wire {
        fn write_line(&self, _: String) -> Result<(), String> {
            *self.0.borrow_mut() += 1;
            Ok(())
        }
    }

    #[test]
    fn long_text_to_a_claude_tui_pastes_then_enters() {
        let (state, wire) = (state(), Wire(RefCell::new(0)));
        let long = format!("{}\r", "a".repeat(1001));
        assert_eq!(write_topics_terminal(&state, &wire, "a", &long), Ok(TerminalWrite::SentEnterLater));
        assert_eq!(write_topics_terminal(&state, &wire, "b", &long), Ok(TerminalWrite::Sent));
        assert_eq!(write_topics_terminal(&state, &wire, "zz", "x"), Ok(TerminalWrite::SessionGone));
        assert_eq!(*wire.0.borrow(), 2);
    }
}
