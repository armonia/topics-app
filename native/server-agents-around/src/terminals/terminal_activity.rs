//! `server/routes/terminal-activity.ts`: busy on output, idle after a quiet
//! window. The host drives the timer: it calls `tick` at `next_idle_deadline`.

use std::collections::{HashMap, HashSet};

use serde_json::json;

use super::terminal_state::TerminalState;
use crate::ports::TerminalEvents;

pub const TERMINAL_IDLE_MS: i64 = 1500;

/// The per-session marks the output filter reads.
#[derive(Default)]
pub struct ActivityMarks {
    /// Last visible-text signature, to tell cosmetic repaints apart.
    pub last_visible_sig: HashMap<String, String>,
    /// Re-attached sessions whose next frame is a repaint, not work.
    pub awaiting_baseline: HashSet<String>,
    pub last_input_at: HashMap<String, i64>,
    pub last_resize_at: HashMap<String, i64>,
}

impl ActivityMarks {
    pub fn note_reattached(&mut self, id: &str) {
        self.awaiting_baseline.insert(id.to_owned());
    }
    pub fn note_input(&mut self, id: &str, now: i64) {
        self.last_input_at.insert(id.to_owned(), now);
    }
    pub fn note_resize(&mut self, id: &str, now: i64) {
        self.last_resize_at.insert(id.to_owned(), now);
    }
}

pub fn mark_activity<R>(state: &mut TerminalState<R>, events: &dyn TerminalEvents, id: &str, now: i64) {
    let Some(session) = state.sessions.get(id) else { return };
    let a = state.activity.entry(id.to_owned()).or_default();
    a.last_at = now;
    a.idle_at = Some(now + TERMINAL_IDLE_MS);
    if !a.busy {
        a.busy = true;
        events.broadcast(&json!({ "type": "terminal:activity", "id": id, "busy": true, "kind": session.kind }));
        events.attention(id, session, true);
    }
}

pub fn next_idle_deadline<R>(state: &TerminalState<R>) -> Option<i64> {
    state.activity.values().filter_map(|a| a.idle_at).min()
}

/// Fires every idle transition that is due, oldest deadline first.
pub fn tick<R>(state: &mut TerminalState<R>, events: &dyn TerminalEvents, now: i64) {
    let mut due: Vec<(i64, String)> = state.activity.iter().filter_map(|(id, a)| a.idle_at.filter(|&at| at <= now).map(|at| (at, id.clone()))).collect();
    due.sort_by_key(|(at, _)| *at);
    for (_, id) in due {
        if let Some(a) = state.activity.get_mut(&id) {
            a.busy = false;
            a.idle_at = None;
        }
        let Some(session) = state.sessions.get(&id) else { continue };
        events.broadcast(&json!({ "type": "terminal:activity", "id": id, "busy": false, "finished": true, "kind": session.kind }));
        events.attention(&id, session, false);
        // Codex and opencode have no hooks: this is their turn boundary.
        match session.claude_session_id.as_deref().filter(|s| !s.is_empty()) {
            Some(rollout) if session.kind == "codex" => events.auto_name_codex(rollout),
            _ if session.kind == "opencode" => events.auto_name_opencode(&session.id),
            _ => {}
        }
    }
}

pub fn clear_activity<R>(state: &mut TerminalState<R>, marks: &mut ActivityMarks, events: &dyn TerminalEvents, id: &str) {
    let busy = state.activity.shift_remove(id).is_some_and(|a| a.busy);
    marks.last_visible_sig.remove(id);
    marks.last_input_at.remove(id);
    marks.last_resize_at.remove(id);
    marks.awaiting_baseline.remove(id);
    // No `finished`: an exit is not a completed turn.
    if busy {
        events.broadcast(&json!({ "type": "terminal:activity", "id": id, "busy": false }));
    }
}

/// How long the PTY of a claude session has been quiet; busy is 0.
pub fn claude_session_pty_idle_ms<R>(state: &TerminalState<R>, claude_session_id: &str, now: i64) -> Option<i64> {
    let (id, _) = state.sessions.iter().find(|(_, s)| s.claude_session_id.as_deref() == Some(claude_session_id))?;
    let a = state.activity.get(id)?;
    if a.busy {
        return Some(0);
    }
    (a.last_at != 0).then(|| now - a.last_at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminals::terminal_state::TerminalSession;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Events(Mutex<Vec<String>>);
    impl TerminalEvents for Events {
        fn broadcast(&self, frame: &serde_json::Value) {
            self.0.lock().unwrap().push(frame.to_string());
        }
        fn attention(&self, id: &str, _: &TerminalSession, busy: bool) {
            self.0.lock().unwrap().push(format!("attention {id} {busy}"));
        }
        fn auto_name_codex(&self, id: &str) {
            self.0.lock().unwrap().push(format!("codex {id}"));
        }
        fn auto_name_opencode(&self, id: &str) {
            self.0.lock().unwrap().push(format!("opencode {id}"));
        }
    }

    #[test]
    fn busy_then_finished_once() {
        let mut state: TerminalState = TerminalState::default();
        let session = TerminalSession { id: "a".into(), kind: "codex".into(), claude_session_id: Some("r".into()), ..Default::default() };
        state.sessions.insert("a".into(), session);
        let events = Events::default();
        mark_activity(&mut state, &events, "nobody", 1);
        mark_activity(&mut state, &events, "a", 1000);
        mark_activity(&mut state, &events, "a", 2000);
        assert_eq!(claude_session_pty_idle_ms(&state, "r", 2000), Some(0));
        assert_eq!(next_idle_deadline(&state), Some(3500));
        tick(&mut state, &events, 3000);
        assert_eq!(events.0.lock().unwrap().len(), 2);
        tick(&mut state, &events, 3500);
        let log = events.0.lock().unwrap().clone();
        assert_eq!(log[2], r#"{"type":"terminal:activity","id":"a","busy":false,"finished":true,"kind":"codex"}"#);
        assert_eq!(&log[3..], ["attention a false", "codex r"]);
        assert_eq!(claude_session_pty_idle_ms(&state, "r", 4000), Some(2000));
        clear_activity(&mut state, &mut ActivityMarks::default(), &events, "a");
        assert_eq!(events.0.lock().unwrap().len(), 5, "an idle exit says nothing");
        assert_eq!(claude_session_pty_idle_ms(&state, "r", 4000), None);
    }
}
