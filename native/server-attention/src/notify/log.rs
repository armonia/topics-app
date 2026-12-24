//! `shared/notification-log.ts` and `server/notification-registry.ts`. The table
//! `notification_log` has one writer, `server/db/notification-log.ts`, which is
//! not part of this crate: rows go through [`NotificationPorts`].

use serde_json::Value;

use super::text;
use crate::api::NotificationRecordInput;
use crate::ports::NotificationPorts;

pub const NOTIFICATION_KINDS: [&str; 9] = ["task-review", "task-parked", "chat-message", "chat-error", "session", "terminal", "approval", "system", "other"];
pub const NOTIFICATION_DEDUPE_MS: i64 = 10_000;
pub const NOTIFICATION_MAX_ROWS: i64 = 500;
pub const NOTIFICATION_MAX_AGE_DAYS: i64 = 30;
pub const NOTIFICATION_PAGE_SIZE: i64 = 50;

pub fn is_notification_kind(value: &str) -> bool {
    NOTIFICATION_KINDS.contains(&value)
}

/// `/task/<id>` or `/topic/<id>`, `None` when the row is not clickable.
pub fn notification_target_url(kind: Option<&str>, id: Option<&str>) -> Option<String> {
    let (kind, id) = (text::truthy(kind)?, text::truthy(id)?);
    Some(if kind == "task" { format!("/task/{id}") } else { format!("/topic/{id}") })
}

pub fn chat_notification_key(topic: &str) -> String {
    format!("chat:{topic}")
}
pub fn chat_error_notification_key(topic: &str) -> String {
    format!("chat-error:{topic}")
}
pub fn chat_waiting_notification_key(topic: &str) -> String {
    format!("session:{topic}:awaiting-approval")
}
pub fn task_review_notification_key(task: &str) -> String {
    format!("task-review:{task}")
}
pub fn task_parked_notification_key(task: &str) -> String {
    format!("task-parked:{task}")
}
pub fn default_notification_group_key(kind: Option<&str>, id: Option<&str>) -> Option<String> {
    Some(format!("{}:{}", text::truthy(kind)?, text::truthy(id)?))
}

/// What arrives from the network. `None` without a title or a dedup key.
pub fn parse_notification_input(raw: &Value) -> Option<NotificationRecordInput> {
    let o = raw.as_object()?;
    let said = |key: &str| o.get(key).and_then(Value::as_str);
    let title = text::trim(said("title").unwrap_or(""));
    let dedupe_key = text::trim(said("dedupeKey").unwrap_or(""));
    if title.is_empty() || dedupe_key.is_empty() {
        return None;
    }
    let target = said("targetKind").filter(|k| *k == "task" || *k == "topic").zip(text::truthy(said("targetId")));
    Some(NotificationRecordInput {
        kind: said("kind").filter(|k| is_notification_kind(k)).unwrap_or("other").into(),
        title: text::head(title, 140),
        body: Some(said("body").map(|b| text::head(b, 400)).unwrap_or_default()),
        target_kind: target.map(|(kind, _)| kind.into()),
        target_id: target.map(|(_, id)| id.into()),
        dedupe_key: text::head(dedupe_key, 200),
        group_key: text::truthy(said("groupKey")).map(|g| text::head(g, 200)),
        source: Some(if said("source") == Some("push") { "push" } else { "banner" }.into()),
        seen: (o.get("seen") == Some(&Value::Bool(true))).then_some(true),
    })
}

/// The one door of the log: an archived topic gets no row.
pub fn record_notification_row(ports: &dyn NotificationPorts, input: &NotificationRecordInput) -> Option<Value> {
    if input.target_kind.as_deref() == Some("topic") {
        if let Some(id) = text::truthy(input.target_id.as_deref()) {
            if ports.is_topic_archived(id) {
                return None;
            }
        }
    }
    ports.record_notification(input)
}
