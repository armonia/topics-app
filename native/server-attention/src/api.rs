//! The public surface of the crate: the shared types and the functions the rest
//! of the server calls. The names follow the TypeScript exports.
//!
//! Table functions are synchronous and take a `rusqlite::Connection`, so they run
//! inside `Db::read` and `Db::write`. Time is always a parameter or a port.

use serde::{Deserialize, Serialize};
use serde_json::Value;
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

pub use crate::attention::background::{
    finished_tasks_of_transcript_line, queued_tasks_of_transcript_line, task_changes_of_hook, with_command_task, with_subagent_task, FinishedTask,
    Folded, TaskChange,
};
pub use crate::attention::boot::DbBootReader;
pub use crate::attention::card_sync::sync_card;
pub use crate::attention::compose::{badge_count, ProcessEnd, TaskMap, EXTERNAL_WAIT_KINDS, SEEN_DWELL_MS};
pub use crate::attention::external::{read_external_waits, with_external_waits, ExternalWaits, Waits};
pub use crate::attention::named::{with_named_chats, NamedChat};
pub use crate::attention::needs_you::{collect_needs_you, merge_needs_you, NEEDS_YOU_REASONS};
/// The one writer of `subject_attention`; snapshots and frames are JSON values.
pub use crate::attention::store::{AttentionStore, BootReader, Focus, TurnEnd};
pub use crate::attention::tracker::{hook_tasks, sync_attention, transcript_turn_started, TranscriptEnds};
pub use crate::attention::waiting::{validate_waiting_open, CardLookup, WaitingStore};
pub use crate::attention::wire::{
    chat_background_changed, pane_tombstoned, plan_approval_opened, record_subject_notice, terminal_activity, terminal_closed, terminal_exited,
    wait_subject_of_session, HumanHolds, SystemNotices,
};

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
    #[serde(skip_serializing_if = "Option::is_none")]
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

pub use crate::notify::actions::{build_notify_action_bundle, build_notify_actions, decode_notify_action, is_board_action_path, notify_action_request, project_pause_action_bundle, ActionBundle, NotifyAction, NotifyActionRequest, NotifyEvent, NotifyVerb, MAX_NOTIFY_ACTIONS};
pub use crate::notify::delivery::{deliver_push, DeliveryTarget, PushResponse, PushTransport};
pub use crate::notify::devices::{deliverable_subscriptions, device_label_from_user_agent, parse_when_open, to_device_view, DeliverableSubscription, PushDeviceRow, PushDeviceView, DEFAULT_WHEN_OPEN};
pub use crate::notify::land::{is_on_published_main, merge_message_refused, neutralize_refused_merge_message, pre_push_verdict, settle_unpushed_cards, SettleCounts, UnpushedCard, Verdict};
pub use crate::notify::log::{chat_error_notification_key, chat_notification_key, chat_waiting_notification_key, default_notification_group_key, is_notification_kind, notification_target_url, parse_notification_input, record_notification_row, task_parked_notification_key, task_review_notification_key, NOTIFICATION_DEDUPE_MS, NOTIFICATION_KINDS, NOTIFICATION_MAX_AGE_DAYS, NOTIFICATION_MAX_ROWS, NOTIFICATION_PAGE_SIZE};
pub use crate::notify::service::{adopt_legacy_vapid_keys, load_vapid, PushService};
pub use crate::notify::settings::{resolve_dock_count, resolve_finished_seen_after_hours, resolve_finished_session_phrases};
pub use crate::notify::transport::HttpTransport;
pub use crate::notify::triggers::{build_announcement, classify_turn_end, is_topic_silenced, read_question, AnnounceFact, Announcement, PushPayload, Question, SilenceableTopic, TurnEndFacts, TurnVerdict};
pub use crate::notify::webpush::{VapidDetails, VapidKeys};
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
pub use crate::inbox::address::{addresses_of, domain_of, sender_address_of};
pub use crate::inbox::contract::{ContractMessage, ListRequest, ListResponse};
pub use crate::inbox::inbox::{Inbox, InboxAlert, InboxWorld};
pub use crate::inbox::mailboxes::{is_own_address, is_readable, is_whole_address, merge_mailboxes, parse_mailboxes, Mailbox, MailboxAdapter};
/// `frameMailText`, `read_mail`, `search_mail` and `handleMailRead`.
pub use crate::inbox::read::{frame_mail_text, handle_mail_read, read_mail, search_mail, SearchQuery};
pub use crate::inbox::rules::engine::{MailRules, RulesPorts};
/// `server/mail/rules/store.ts`.
pub use crate::inbox::rules::store::{action_history, create_rule as create_mail_rule, list_rules as list_mail_rules, move_rule as move_mail_rule, remove_rule as remove_mail_rule, update_rule as update_mail_rule, MailRule, RuleActionRow};
pub use crate::inbox::wiring::{current_mailboxes, start_mail_inbox, start_mail_rules, ServerMail};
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
/// `mailWaitHoldSql`: the SQL the claim of a card appends to its WHERE.
pub fn mail_wait_hold_sql(db: &Connection) -> Result<&'static str, String> {
    crate::post::mail_wait_hold_sql(db)
}

pub use crate::post::digest::apply::ApplyResult;
pub use crate::post::digest::service::{board_comment_poster, card_question_of, DigestSendResult, DigestService};
pub use crate::post::digest::wiring::{project_label, run_digest};
pub use crate::post::ledger::{mail_delivery_key, message_id_of, origin_of_sent, MailLedger, MailPayload, MAIL_DELIVERY_KIND};
pub use crate::post::send::{child_env, short_subject, MailChatVerdict, MailSend, MailSendOptions, MailSender, MailTask};
pub use crate::post::waits::batch::{mark_wakes_delivered, wake_batch, WakeBatch};
pub use crate::post::waits::routes::mail_wait_screen_routes;
pub use crate::post::waits::service::MailWaits;
pub use crate::post::waits::store::{count_open as count_open_waits, next_expiry as next_wait_expiry, WaitError};
pub use crate::post::waits::wake::{chat_wake, ChatWakeTarget, ChatWakeTiming, Wake};
pub use crate::post::waits::wiring::mail_waits;
pub use crate::post::OWNED_TABLES as POST_OWNED_TABLES;
// ---- post end ----

pub use crate::local_waits::probe::SystemProbes as LocalSystemProbes;
pub use crate::local_waits::service::{wait_state, LocalWaitError, LocalWaitPorts, LocalWaits, NewLocalWait};
