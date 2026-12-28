//! Where one area of this crate fills a port of another. What the director has
//! to wire is only what belongs to other owners (`crate::ports`).

use std::sync::Arc;

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

use crate::inbox::mailboxes::{is_readable, Mailbox};
use crate::inbox::rules::store::owe_messages;
use crate::inbox::store::StoredMessage;
use crate::notices::types::NoticeType;
use crate::notify::service::PushService;
use crate::notify::triggers::{build_announcement, AnnounceFact};
use crate::ports::inbox::{InboxHooks, SentMail, WaitWords};
use crate::ports::{NotificationPorts, TurnWords};
use crate::post::waits::service::MailWaits;
use crate::post::waits::store::{WaitMailbox, WaitMessage};

/// `AttentionPorts::record_row` over the door of the notification log.
pub fn record_row(ports: &dyn NotificationPorts, input: &Value) -> Result<Option<Value>, String> {
    let input = serde_json::from_value(input.clone()).map_err(|e| e.to_string())?;
    Ok(crate::notify::log::record_notification_row(ports, &input))
}

/// `AttentionPorts::build_announcement` over the words of `push-triggers`.
pub fn announcement(words: &dyn TurnWords, fact: &Value) -> Option<Value> {
    let fact: AnnounceFact = serde_json::from_value(fact.clone()).ok()?;
    serde_json::to_value(build_announcement(words, &fact)?).ok()
}

/// `AttentionPorts::send_push`: queued on the runtime, not waited for.
pub fn send_push(push: Arc<PushService>, runtime: &tokio::runtime::Handle, payload: Value, notice: NoticeType) -> Result<(), String> {
    let payload = serde_json::from_value(payload).map_err(|e| e.to_string())?;
    runtime.spawn(async move {
        if let Err(error) = push.send_notice(notice, payload, None).await {
            eprintln!("[attention] push failed: {error}");
        }
    });
    Ok(())
}

/// The helpers of the mail waits, as the inbox rules use them.
pub struct PostWords;

impl WaitWords for PostWords {
    fn sender_fits(&self, criterion: &str, from: &str) -> bool {
        crate::post::waits::store::sender_fits(criterion, from)
    }
    fn sender_verified(&self, auth_results: Option<&str>, trusted_authserv: &str, from: &str) -> bool {
        crate::post::waits::store::sender_verified(auth_results, trusted_authserv, from).ok
    }
    fn flat(&self, value: &str, max: usize) -> String {
        crate::post::waits::wake_text::flat(value, max)
    }
    fn fence_for(&self, lines: &[String]) -> String {
        crate::post::waits::wake_text::fence_for(lines)
    }
}

/// `originOfSent` over the ledger of sent mail.
pub struct PostLedger;

impl SentMail for PostLedger {
    fn origin_of_sent(&self, db: &Connection, ids: &[String]) -> Option<String> {
        // An unreadable ledger is a message with no origin: the rules still run.
        crate::post::ledger::origin_of_sent(db, ids).ok().flatten().map(|(_, session_key)| session_key)
    }
}

pub fn wait_mailbox(b: &Mailbox) -> WaitMailbox {
    WaitMailbox {
        name: b.name.clone(),
        trusted_authserv: b.trusted_authserv.clone(),
        agents_may_wait: b.agents_may_wait,
        pec: b.pec,
        readable: is_readable(b),
    }
}

fn wait_message(m: &StoredMessage) -> WaitMessage {
    let c = &m.message;
    WaitMessage {
        row_id: m.row_id,
        id: c.id.clone(),
        thread_id: c.thread_id.clone(),
        message_id: c.message_id.clone(),
        in_reply_to: c.in_reply_to.clone(),
        from: c.from.clone(),
        subject: c.subject.clone(),
        auth_results: c.auth_results.clone(),
        received_at: c.received_at.clone(),
        own: m.own,
    }
}

/// The two listeners of the receiving round (`boot/dispatch-prep.ts`): the waits
/// first, then the rules, both inside the transaction of the round.
pub struct RoundHooks {
    pub waits: MailWaits,
}

impl InboxHooks for RoundHooks {
    fn on_stored(&self, db: &Connection, mailbox: &Mailbox, fresh: &[StoredMessage]) -> Result<(), String> {
        let messages: Vec<WaitMessage> = fresh.iter().map(wait_message).collect();
        self.waits.on_stored(db, &wait_mailbox(mailbox), &messages).map_err(|e| e.to_string())?;
        owe_messages(db, fresh, self.waits.ports.now_ms(), mailbox.rules_enabled).map_err(|e| e.to_string())
    }
    fn next_wait_expiry(&self, mailbox: &str) -> Option<i64> {
        let found = crate::ports::with_db(&*self.waits.db, |db| crate::post::waits::store::next_expiry(db, mailbox));
        found.ok()?.ok()?.and_then(|at| crate::inbox::js::date_parse(&at))
    }
    fn open_waits(&self, mailbox: &str) -> i64 {
        crate::ports::with_db(&*self.waits.db, |db| crate::post::waits::store::count_open(db, mailbox)).ok().and_then(Result::ok).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    struct Log(Mutex<Vec<String>>);
    impl NotificationPorts for Log {
        fn is_topic_archived(&self, topic_id: &str) -> bool {
            topic_id == "old"
        }
        fn record_notification(&self, input: &crate::api::NotificationRecordInput) -> Option<Value> {
            self.0.lock().unwrap().push(input.dedupe_key.clone());
            Some(json!({ "id": "row" }))
        }
    }

    /// What the attention store hands over reaches the one door of the log.
    #[test]
    fn a_row_of_the_store_passes_the_gate_of_archived_topics() {
        let log = Log(Mutex::new(Vec::new()));
        let row = |id: &str| json!({ "kind": "chat-message", "title": "t", "targetKind": "topic", "targetId": id, "dedupeKey": id });
        assert!(record_row(&log, &row("live")).unwrap().is_some());
        assert!(record_row(&log, &row("old")).unwrap().is_none());
        assert_eq!(*log.0.lock().unwrap(), ["live"]);
    }

    #[test]
    fn the_rules_read_the_helpers_of_the_waits() {
        assert!(PostWords.sender_fits("@example.org", "A <a@example.org>"));
        assert!(!PostWords.sender_fits("b@example.org", "a@example.org"));
        assert_eq!(PostWords.fence_for(&["````".into()]), "`````");
    }
}
