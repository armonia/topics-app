//! From the events the server already has to the store: `wire.ts`,
//! `terminal-turns.ts`, `owner-notices.ts` and `system-notices.ts`.

use std::collections::HashMap;

use serde_json::{json, Value};

use super::compose::{ProcessEnd, TaskMap};
use super::js::head;
use super::store::{AttentionStore, TurnEnd};
use crate::api::{system_subject, task_subject, terminal_subject};
use crate::ports::{NoticeLog, SessionSubjects};

/// Where a session's wait goes: the card of a board agent in flight, otherwise the chat.
pub fn wait_subject_of_session(lookup: &dyn SessionSubjects, session_key: &str) -> Option<String> {
    match lookup.card_for_session(session_key).filter(|c| !c.is_empty()) {
        Some(card) => Some(task_subject(&card)),
        None => lookup.subject_for_session_key(session_key),
    }
}

/// The waits of the ask and permission bridges (`wireHumanHolds`).
#[derive(Default)]
pub struct HumanHolds {
    /// Where each session's wait went, so the release closes the same subject.
    placed: HashMap<(String, String), String>,
}

impl HumanHolds {
    /// One `onHumanHoldChange` event: `{sessionKey, phase, source, id?, text?}`.
    pub fn on_change(&mut self, store: &mut AttentionStore, lookup: &dyn SessionSubjects, event: &Value) {
        let s = |k: &str| event[k].as_str().unwrap_or("");
        let (session, source) = (s("sessionKey"), s("source"));
        let key = (source.to_string(), session.to_string());
        if event["phase"] == "held" {
            let Some(subject) = wait_subject_of_session(lookup, session) else { return };
            self.placed.insert(key, subject.clone());
            let kind = if source == "ask" { "question" } else { "permission" };
            let id = event["id"].as_str().map(str::to_string).unwrap_or_else(|| format!("{source}:{}", store.ports().now_ms()));
            store.open_hold(&subject, source, kind, &id, event["text"].as_str(), None);
            return;
        }
        let subject = self.placed.remove(&key).or_else(|| wait_subject_of_session(lookup, session));
        if let Some(subject) = subject {
            store.close_hold(&subject, source);
        }
    }
}

/// The plan panel of a plan-mode turn: a wait like a question.
pub fn plan_approval_opened(store: &mut AttentionStore, lookup: &dyn SessionSubjects, session_key: &str, tool_call_id: &str, said: Option<&str>) {
    let Some(subject) = wait_subject_of_session(lookup, session_key) else { return };
    let line = said.and_then(|t| t.split('\n').map(super::js::trim).find(|l| !l.is_empty())).map(|l| head(l, 200).to_string());
    store.open_hold(&subject, "plan", "plan", tool_call_id, line.as_deref(), None);
}

/// The chat's tasks as its CLI's snapshot lists them now.
pub fn chat_background_changed(store: &mut AttentionStore, lookup: &dyn SessionSubjects, session_key: &str, tasks: &TaskMap) {
    if let Some(subject) = lookup.subject_for_session_key(session_key) {
        store.set_background_tasks(&subject, tasks);
    }
}

/// A pane closed for good: a terminal's pane is the terminal.
pub fn pane_tombstoned(store: &mut AttentionStore, pane_id: &str) {
    if pane_id.starts_with("terminal:") {
        store.set_closed(pane_id, None, None, Some(true));
    }
}

/// A terminal's session was retired.
pub fn terminal_closed(store: &mut AttentionStore, terminal_id: &str) {
    store.set_closed(&terminal_subject(terminal_id), None, None, Some(true));
}

/// The PTY went busy or quiet, for a claude-code terminal whose hooks never
/// spoke. `session`: `{type, claudeSessionId?}`; `last_hook_at` from the tracker.
pub fn terminal_activity(store: &mut AttentionStore, id: &str, session: &Value, busy: bool, last_hook_at: &dyn Fn(&str) -> Option<i64>) {
    if !matches!(session["type"].as_str(), Some("claude-code" | "claude-code-team")) {
        return;
    }
    if let Some(claude) = session["claudeSessionId"].as_str().filter(|c| !c.is_empty()) {
        if last_hook_at(claude).is_some_and(|at| at != 0) {
            return;
        }
    }
    if busy {
        store.turn_started(&terminal_subject(id), None, None);
    } else {
        let turn = format!("pty:{id}:{}", store.ports().now_ms());
        store.turn_ended(&terminal_subject(id), TurnEnd { turn_id: Some(turn), outcome: Some("done".into()), ..Default::default() });
    }
}

/// The PTY exited; `by_person`: a clean exit or a reload they asked for.
pub fn terminal_exited(store: &mut AttentionStore, id: &str, by_person: bool) {
    store.process_ended(&terminal_subject(id), &ProcessEnd { cause: "pty-exit".into(), by_person, ..Default::default() });
}

/// A notice for the owner under a subject of its own (`recordSubjectNotice`).
pub fn record_subject_notice(store: &mut AttentionStore, subject: &str, title: &str, body: Option<&str>, dedupe_key: &str, lights: bool) {
    store.record_history_row(&json!({ "kind": "other", "title": title, "body": body.unwrap_or(""), "targetKind": null, "targetId": null,
        "groupKey": subject, "dedupeKey": dedupe_key, "source": "push" }));
    if lights {
        let end = TurnEnd { turn_id: Some(dedupe_key.to_string()), outcome: Some("error".into()), detail: Some(title.to_string()), ..Default::default() };
        store.turn_ended(subject, end);
    }
}

/// Infrastructure notices are the system's, not a chat's: one row per cycle.
#[derive(Default)]
pub struct SystemNotices {
    /// The cycle each key has open.
    open: HashMap<String, String>,
}

impl SystemNotices {
    pub fn record(&self, store: &mut AttentionStore, log: &dyn NoticeLog, key: &str, cycle: &str, title: &str, body: Option<&str>) -> bool {
        let dedupe = format!("system:{key}:{cycle}");
        if log.update_by_dedupe_key(&dedupe, title, body) {
            return true;
        }
        store.record_history_row(&json!({ "kind": "system", "title": title, "body": body.unwrap_or(""), "targetKind": null, "targetId": null,
            "groupKey": system_subject(key), "dedupeKey": dedupe, "source": "push" }))
            .is_some()
    }

    pub fn open_cycle(&mut self, store: &mut AttentionStore, log: &dyn NoticeLog, key: &str, title: &str, body: Option<&str>, at: i64) {
        let cycle = at.to_string();
        self.open.insert(key.to_string(), cycle.clone());
        self.record(store, log, key, &cycle, title, body);
    }

    /// With no open cycle known (a restart in between), a row of its own.
    pub fn close_cycle(&mut self, store: &mut AttentionStore, log: &dyn NoticeLog, key: &str, title: &str, body: Option<&str>, at: i64) {
        let cycle = self.open.remove(key).unwrap_or_else(|| at.to_string());
        self.record(store, log, key, &cycle, title, body);
    }
}
