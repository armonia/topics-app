//! `server/mail/waits/wiring.ts`: the owners of the waits on the app's parts.

use std::sync::Arc;

use topics_server_core::rusqlite::OptionalExtension;

use super::service::MailWaits;
use super::store::{MailWait, WaitMailbox};
use super::wake::{wake_card_from_wait, Wake};
use crate::api::WaitOwnerKind;
use crate::ports::{with_db, BoxFuture, SqlAccess, WaitPorts, WaitWiringPorts};

struct Wired {
    db: Arc<dyn SqlAccess>,
    app: Arc<dyn WaitWiringPorts>,
}

impl WaitPorts for Wired {
    fn now_ms(&self) -> i64 {
        self.app.now_ms()
    }
    fn new_id(&self) -> String {
        self.app.new_id()
    }
    fn mailboxes(&self) -> Vec<WaitMailbox> {
        self.app.mailboxes()
    }
    fn quiet(&self) -> bool {
        self.app.quiet()
    }
    fn changed(&self, wait_id: &str) {
        self.app.changed(wait_id)
    }
    fn broadcast(&self, frame: serde_json::Value) {
        self.app.broadcast(frame)
    }
    fn is_open(&self, kind: WaitOwnerKind, id: &str) -> bool {
        if kind == WaitOwnerKind::Chat {
            return self.app.chat_open(id);
        }
        let row = with_db(&*self.db, |db| {
            db.query_row("SELECT status, archived FROM tasks WHERE id = ?", [id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?))).optional()
        });
        match row {
            Ok(Ok(row)) => row.is_some_and(|(status, archived)| status != "done" && archived != Some(1)),
            // A database that does not answer is no proof the card is closed.
            _ => true,
        }
    }
    fn wake_card(&self, wait: &MailWait) -> Wake {
        match wake_card_from_wait(&*self.db, self.app.as_ref(), wait, self.app.now_ms()) {
            Ok(requeued) => {
                if let Some(card) = requeued {
                    self.app.on_card_requeued(&card);
                }
                Wake::Done
            }
            Err(error) => {
                eprintln!("[mail-wait] wake of {} failed: {error}", wait.id);
                Wake::Retry
            }
        }
    }
    fn wake_chat<'a>(&'a self, wait: &'a MailWait) -> BoxFuture<'a, Wake> {
        self.app.wake_chat(wait)
    }
}

/// Builds the service; the caller spawns [`MailWaits::run`].
pub fn mail_waits(db: Arc<dyn SqlAccess>, app: Arc<dyn WaitWiringPorts>) -> MailWaits {
    MailWaits { db: db.clone(), ports: Arc::new(Wired { db, app }), delivering: Default::default() }
}
