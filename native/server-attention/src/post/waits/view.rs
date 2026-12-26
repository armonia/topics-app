//! `server/mail/waits/view.ts`: the wait as a person reads it.

use serde::Serialize;

use super::store::MailWait;
use crate::api::WaitOwnerKind;
use crate::post::js;

/// The part of the mailbox's `InboxState` the view reads.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MailboxFacts {
    pub readable: bool,
    pub failures: i64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitView {
    pub id: String,
    pub owner_kind: WaitOwnerKind,
    pub owner_id: String,
    pub mailbox: String,
    pub from: String,
    pub subject_contains: Option<String>,
    pub since: String,
    pub expires_at: String,
    pub status: String,
    /// `ok`, `noMailbox`, `lastReadFailed` or `expired`.
    pub health: &'static str,
    pub error: Option<String>,
    pub failures: i64,
}

pub fn describe_waits(waits: Vec<MailWait>, facts: impl Fn(&str) -> MailboxFacts) -> Vec<WaitView> {
    waits
        .into_iter()
        .map(|wait| {
            let mut view = WaitView {
                id: wait.id,
                owner_kind: wait.owner_kind,
                owner_id: wait.owner_id,
                mailbox: wait.mailbox,
                from: wait.from_match,
                subject_contains: wait.subject_contains,
                since: wait.since,
                expires_at: wait.expires_at,
                status: wait.status,
                health: "ok",
                error: None,
                failures: 0,
            };
            if view.status == "expired" {
                view.health = "expired";
                return view;
            }
            let found = facts(&view.mailbox);
            if !found.readable {
                view.health = "noMailbox";
            } else if let Some(error) = found.last_error.filter(|e| found.failures > 0 && !e.is_empty()) {
                view.health = "lastReadFailed";
                view.error = Some(js::cut(&js::collapse(&error), 140).to_string());
                view.failures = found.failures;
            }
            view
        })
        .collect()
}
