//! The public surface of the crate: the shared types and the functions the rest
//! of the server calls. The names follow the TypeScript exports.
//!
//! Table functions are synchronous and take a `rusqlite::Connection`, so they run
//! inside `Db::read` and `Db::write`. Time is always a parameter or a port.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use topics_server_core::rusqlite::Connection;

// ---- attention ----

/// `shared/attention.ts`: the state of a subject.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AttentionState {
    Idle,
    Working,
    NeedsYou,
    Finished,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AttentionReason {
    Question,
    Permission,
    Plan,
    Review,
    Parked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AttentionOutcome {
    Done,
    Error,
}

pub fn topic_subject(id: &str) -> String {
    format!("topic:{id}")
}
pub fn terminal_subject(id: &str) -> String {
    format!("terminal:{id}")
}
pub fn task_subject(id: &str) -> String {
    format!("task:{id}")
}
pub fn job_subject(id: &str) -> String {
    format!("job:{id}")
}
pub fn system_subject(key: &str) -> String {
    format!("system:{key}")
}

fn id_after<'a>(subject: &'a str, prefix: &str) -> Option<&'a str> {
    subject.strip_prefix(prefix).filter(|id| !id.is_empty())
}
pub fn topic_id_of_subject(subject: &str) -> Option<&str> {
    id_after(subject, "topic:")
}
pub fn task_id_of_subject(subject: &str) -> Option<&str> {
    id_after(subject, "task:")
}
pub fn terminal_id_of_subject(subject: &str) -> Option<&str> {
    id_after(subject, "terminal:")
}
/// A subject the store keeps a state for (not a `system:` notice).
pub fn is_attention_subject(subject: &str) -> bool {
    ["topic:", "terminal:", "task:", "job:"].iter().any(|p| id_after(subject, p).is_some())
}

/// What a subject looks like on the wire (`attention:init`, `attention:updated`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionSnapshot {
    pub subject: String,
    pub state: AttentionState,
    pub reason: Option<AttentionReason>,
    pub outcome: Option<AttentionOutcome>,
    pub detail: Option<String>,
    pub since: String,
    pub epoch: i64,
    pub seen_epoch: i64,
    pub lit: bool,
    pub unread: i64,
    pub turn_unseen: bool,
    pub last_turn_at: Option<String>,
    pub background: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_call: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_title: Option<String>,
}

/// `TurnEnd` of the store: how a turn closed.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnEnd {
    pub turn_id: Option<String>,
    pub outcome: Option<AttentionOutcome>,
    pub detail: Option<String>,
    pub background: Option<Map<String, Value>>,
    pub resumes: bool,
    pub at: Option<String>,
}

/// The one writer of `subject_attention`: what `server/attention/store.ts` exports.
pub trait Attention {
    fn get_attention(&mut self, subject: &str) -> AttentionSnapshot;
    fn init_frame(&mut self) -> Value;
    fn lit_subject_count(&mut self) -> usize;
    fn list_snapshots(&mut self) -> Vec<AttentionSnapshot>;
    fn turn_started(&mut self, subject: &str, dispatched: Option<bool>, archived: Option<bool>) -> AttentionSnapshot;
    fn turn_ended(&mut self, subject: &str, end: TurnEnd) -> AttentionSnapshot;
    fn set_background_tasks(&mut self, subject: &str, tasks: Map<String, Value>) -> AttentionSnapshot;
    fn open_hold(&mut self, subject: &str, source: &str, hold: Value) -> AttentionSnapshot;
    fn close_hold(&mut self, subject: &str, source: &str) -> Option<AttentionSnapshot>;
    fn set_card(&mut self, subject: &str, card: Option<Value>) -> AttentionSnapshot;
    fn set_closed(&mut self, subject: &str, archived: Option<bool>, deleted: Option<bool>, closed: Option<bool>) -> AttentionSnapshot;
    fn process_ended(&mut self, subject: &str, end: Value);
    fn mark_seen(&mut self, items: &[Value]) -> Value;
    fn note_unread_changed(&mut self, subject: &str);
    fn set_socket_focus(&mut self, socket: &str, subject: Option<&str>);
    fn forget_socket(&mut self, socket: &str);
    fn age_finished_subjects(&mut self, after_hours: f64, now_ms: i64) -> usize;
    fn recompose_on_boot(&mut self);
}
// ---- attention end ----



// ---- notify ----

/// `shared/notification-log.ts`: what a writer of the notification log hands over.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NotificationRecordInput {
    pub kind: String,
    pub title: String,
    pub body: Option<String>,
    pub target_kind: Option<String>,
    pub target_id: Option<String>,
    pub dedupe_key: String,
    pub group_key: Option<String>,
    pub source: Option<String>,
    pub seen: Option<bool>,
}

/// The web push payload before the per-device `whenOpen` is added.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OutgoingPushPayload {
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actions: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requests: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badge: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct DeliverySummary {
    pub delivered: usize,
    pub failed: usize,
    pub expired: Vec<String>,
}
/// `recordNotificationRow`: `None` when nothing was written (duplicate, archived topic).
pub fn record_notification_row(db: &Connection, input: &NotificationRecordInput, now_ms: i64, topic_archived: &dyn Fn(&str) -> bool) -> Option<Value> {
    crate::notify::record_notification_row(db, input, now_ms, topic_archived)
}
/// `sendPushToAll`: one request per deliverable device.
pub async fn send_push_to_all(push: &dyn crate::ports::PushPorts, payload: OutgoingPushPayload) -> Result<DeliverySummary, String> {
    crate::notify::send_push_to_all(push, payload).await
}
/// `getVapidPublicKey`, from the keys file at `path` (written when absent).
pub fn vapid_public_key(path: &std::path::Path) -> Result<String, String> {
    crate::notify::vapid_public_key(path)
}
// ---- notify end ----



// ---- inbox ----

/// `server/mail/rules/types.ts` `RuleRefused`, `server/mail/read/read.ts` `MailReadRefused`.
#[derive(Debug, Clone, PartialEq)]
pub struct Refused(pub String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Refused {}
/// `listRules` / `createRule` / `removeRule` of `server/mail/rules/store.ts`.
pub fn list_mail_rules(db: &Connection, mailbox: Option<&str>) -> Result<Vec<Value>, Refused> {
    crate::inbox::list_rules(db, mailbox)
}
pub fn create_mail_rule(db: &Connection, id: &str, input: &Value, mailboxes: &[Value], now_ms: i64) -> Result<Value, Refused> {
    crate::inbox::create_rule(db, id, input, mailboxes, now_ms)
}
pub fn remove_mail_rule(db: &Connection, id: &str) -> Result<bool, Refused> {
    crate::inbox::remove_rule(db, id)
}
// ---- inbox end ----



// ---- post ----

/// `WaitOwnerKind` of `server/mail/waits/store.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WaitOwnerKind {
    Card,
    Chat,
}
/// `listVisibleWaits` of `server/mail/waits/store.ts`.
pub fn list_visible_waits(db: &Connection, now_ms: i64, owner: Option<(WaitOwnerKind, &str)>) -> Result<Vec<Value>, String> {
    crate::post::list_visible_waits(db, now_ms, owner)
}
/// `mailWaitHoldSql`: the condition the claim of a card adds.
pub fn mail_wait_hold_sql(card_column: &str) -> String {
    crate::post::mail_wait_hold_sql(card_column)
}
// ---- post end ----
