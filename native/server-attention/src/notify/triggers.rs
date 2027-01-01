//! `server/push-triggers.ts`: the words of a new epoch, what a turn end means,
//! and the mute gate. Pure: the two rules of other owners come through [`TurnWords`].

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::actions::{build_notify_action_bundle, NotifyAction, NotifyEvent};
use super::{log, text};
use crate::api::NotificationRecordInput;
use crate::ports::TurnWords;

/// The pending question, checked rather than trusted.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Question {
    pub text: String,
    pub options: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AnnounceFact {
    /// `review`, `parked`, `finished`, `error`, `waiting`.
    pub kind: String,
    pub subject: String,
    pub project_id: Option<String>,
    pub task_id: Option<String>,
    pub task_title: Option<String>,
    pub question: Value,
    pub is_ask: Option<bool>,
    pub state: Option<String>,
    pub topic_id: Option<String>,
    pub terminal_id: Option<String>,
    pub name: Option<String>,
    pub detail: Option<String>,
    pub error: Option<String>,
    pub reason: Option<String>,
    pub prompt: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct PushPayload {
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<NotifyAction>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requests: Option<serde_json::Map<String, Value>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Announcement {
    pub push: PushPayload,
    pub record: NotificationRecordInput,
}

fn push(title: &str, body: &str, tag: String, url: String) -> PushPayload {
    PushPayload { title: title.into(), body: body.into(), tag: Some(tag), url: Some(url), ..Default::default() }
}

fn record(kind: &str, payload: &PushPayload, subject: &str, dedupe_key: String, target: Option<(&str, &str)>) -> NotificationRecordInput {
    NotificationRecordInput {
        kind: kind.into(),
        title: payload.title.clone(),
        body: Some(payload.body.clone()),
        target_kind: target.map(|t| t.0.into()),
        target_id: target.map(|t| t.1.into()),
        dedupe_key,
        group_key: Some(subject.into()),
        source: Some("push".into()),
        seen: None,
    }
}

fn with_actions(mut payload: PushPayload, event: NotifyEvent, project: Option<&str>, task: Option<&str>) -> PushPayload {
    let (Some(project), Some(task)) = (project, task) else { return payload };
    let bundle = build_notify_action_bundle(&event, project, task);
    if !bundle.actions.is_empty() {
        payload.actions = Some(bundle.actions);
        payload.requests = Some(bundle.requests);
    }
    payload
}

/// An object or an array is a question, even a malformed one; anything else is none.
pub fn read_question(raw: &Value) -> Option<Question> {
    if !raw.is_object() && !raw.is_array() {
        return None;
    }
    Some(Question {
        text: raw.get("text").and_then(Value::as_str).unwrap_or("").into(),
        options: raw.get("options").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default(),
    })
}

fn url_of(kind: &str, id: Option<&str>) -> String {
    text::truthy(id).map(|id| format!("/{kind}/{id}")).unwrap_or_else(|| "/".into())
}

fn without_warning_sign(s: &str) -> &str {
    match s.strip_prefix('\u{26a0}') {
        Some(rest) => rest.strip_prefix('\u{fe0f}').unwrap_or(rest).trim_start_matches(text::is_js_space),
        None => s,
    }
}

/// `None` when there is nothing to say.
pub fn build_announcement(words: &dyn TurnWords, fact: &AnnounceFact) -> Option<Announcement> {
    let kind = fact.kind.as_str();
    let topic = text::truthy(fact.topic_id.as_deref());
    let terminal = text::truthy(fact.terminal_id.as_deref());
    let task = text::truthy(fact.task_id.as_deref());
    let project = text::truthy(fact.project_id.as_deref());
    let name = text::truthy(fact.name.as_deref());
    let subject = fact.subject.as_str();
    if matches!(kind, "finished" | "error" | "waiting") && topic.is_none() && terminal.is_none() && !(kind == "waiting" && task.is_some()) {
        return None;
    }
    // An automation waiting to be switched on is parked too, but there is no card to name or open.
    if kind == "parked" && task.is_none() {
        return None;
    }
    let topic_word = topic.unwrap_or("null");
    let chat_target = topic.map(|id| ("topic", id));
    let task_target = task.map(|id| ("task", id));
    let (payload, row) = match kind {
        "review" => {
            let question = read_question(&fact.question);
            let asks = fact.is_ask.unwrap_or_else(|| words.question_asks_human(question.as_ref()));
            let title = if asks { "L'agente ti sta chiedendo una cosa" } else { "Task pronto per la review" };
            let body = question
                .as_ref()
                .and_then(|q| text::truthy(Some(&q.text)))
                .or_else(|| text::truthy(fact.task_title.as_deref()))
                .unwrap_or("Un task è pronto per la review");
            let new = task.unwrap_or("new");
            let payload = push(title, body, format!("task-review-{new}"), url_of("task", task));
            let event = NotifyEvent::ReviewReady { question: question.as_ref().map(|q| q.options.as_slice()) };
            let payload = with_actions(payload, event, project, task);
            let row = record("task-review", &payload, subject, log::task_review_notification_key(new), task_target);
            (payload, row)
        }
        "parked" => {
            let title = match fact.state.as_deref() {
                Some("blocked") => "Task da sistemare",
                Some("waited_out") => "Task in attesa, decidi tu",
                _ => "Task non consegnato",
            };
            let body = text::truthy(fact.task_title.as_deref()).unwrap_or("Un task è stato parcheggiato");
            let new = task.unwrap_or("new");
            let payload = with_actions(push(title, body, format!("task-park-{new}"), url_of("task", task)), NotifyEvent::Parked, project, task);
            let row = record("task-parked", &payload, subject, log::task_parked_notification_key(new), task_target);
            (payload, row)
        }
        "finished" if terminal.is_some() => {
            let payload = push(name.unwrap_or("Il terminale ha finito"), "Il terminale ha finito il turno", subject.into(), "/".into());
            let row = record("terminal", &payload, subject, subject.into(), None);
            (payload, row)
        }
        "finished" => {
            let payload = push(name.unwrap_or("Risposta pronta"), "Claude ha finito di rispondere", format!("chat-end-{topic_word}"), url_of("topic", topic));
            let row = record("chat-message", &payload, subject, log::chat_notification_key(topic.unwrap_or(subject)), chat_target);
            (payload, row)
        }
        "error" => {
            let title = name.unwrap_or(if terminal.is_some() { "Il terminale si è fermato" } else { "La chat si è fermata" });
            let said = text::head(without_warning_sign(text::trim(fact.error.as_deref().unwrap_or(""))), 120);
            let body = text::truthy(Some(&said)).unwrap_or("Il turno si è fermato");
            if terminal.is_some() {
                let payload = push(title, body, subject.into(), "/".into());
                let row = record("terminal", &payload, subject, format!("{subject}:error"), None);
                (payload, row)
            } else {
                let payload = push(title, body, format!("chat-error-{topic_word}"), url_of("topic", topic));
                let row = record("chat-error", &payload, subject, log::chat_error_notification_key(topic.unwrap_or(subject)), chat_target);
                (payload, row)
            }
        }
        "waiting" => {
            let asked = text::trim(fact.prompt.as_deref().unwrap_or(""));
            let prompt = if !asked.is_empty() && fact.reason.as_deref() == Some("permission") && terminal.is_none() { format!("Permesso: {asked}") } else { asked.to_string() };
            let said = text::head(&prompt, 120);
            if let Some(task) = task {
                let body = if prompt.is_empty() { name.unwrap_or("Un agente aspetta una tua risposta") } else { said.as_str() };
                let payload = push("L'agente ti sta chiedendo una cosa", body, format!("task-wait-{task}"), url_of("task", Some(task)));
                let row = record("session", &payload, subject, format!("task-wait:{task}"), Some(("task", task)));
                (payload, row)
            } else {
                let title = name.unwrap_or("Claude ti sta aspettando");
                let body = if prompt.is_empty() { "Claude aspetta una tua risposta per andare avanti" } else { said.as_str() };
                if terminal.is_some() {
                    let payload = push(title, body, subject.into(), "/".into());
                    let row = record("terminal", &payload, subject, format!("{subject}:wait"), None);
                    (payload, row)
                } else {
                    let payload = push(title, body, format!("chat-wait-{topic_word}"), url_of("topic", topic));
                    let row = record("session", &payload, subject, log::chat_waiting_notification_key(topic.unwrap_or(subject)), chat_target);
                    (payload, row)
                }
            }
        }
        _ => return None,
    };
    Some(Announcement { push: payload, record: row })
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnEndFacts {
    pub completed: Option<bool>,
    pub reason: Option<String>,
    pub error: Option<String>,
    pub stop_cause: Option<String>,
    pub stop_reason: Option<String>,
    pub dispatched: Option<bool>,
    pub discarded: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct TurnVerdict {
    /// `done`, `error` or nothing to announce.
    pub outcome: Option<&'static str>,
    pub resumes: bool,
    pub detail: Option<String>,
}

pub fn classify_turn_end(words: &dyn TurnWords, end: &TurnEndFacts) -> TurnVerdict {
    if end.dispatched == Some(true) {
        return TurnVerdict::default();
    }
    let error = text::trim(end.error.as_deref().unwrap_or(""));
    if end.reason.as_deref() == Some("error") && !error.is_empty() {
        let resumes = end.stop_cause.as_deref() == Some("server-shutdown") || words.notice_promises_resume(error);
        return TurnVerdict { outcome: (!resumes).then_some("error"), resumes, detail: Some(text::head(without_warning_sign(error), 200)) };
    }
    let clean = end.completed == Some(true)
        && end.reason.as_deref() != Some("user_abort")
        && end.stop_cause.as_deref() != Some("watchdog")
        && end.stop_reason.as_deref() != Some("cancelled");
    let done = clean && end.discarded != Some(true);
    TurnVerdict { outcome: done.then_some("done"), resumes: false, detail: None }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SilenceableTopic {
    pub archived: Option<bool>,
    pub muted: Option<bool>,
    pub project_path: Option<String>,
}

/// A topic that does not exist is silenced.
pub fn is_topic_silenced(topic: Option<&SilenceableTopic>, muted_projects: &[String]) -> bool {
    let Some(topic) = topic else { return true };
    if topic.archived == Some(true) || topic.muted == Some(true) {
        return true;
    }
    text::truthy(topic.project_path.as_deref()).is_some_and(|p| muted_projects.iter().any(|m| m == p))
}
