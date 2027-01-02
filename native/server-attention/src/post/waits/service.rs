//! `server/mail/waits/service.ts`: creating, ending and waking.

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde::Serialize;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

use super::store::{self, CreatedWait, NewWait, WaitError, WaitMailbox, WaitMessage};
use super::view::{describe_waits, MailboxFacts, WaitView};
use super::wake::Wake;
use crate::api::WaitOwnerKind;
use crate::ports::{with_db, SqlAccess, WaitPorts};

pub const BEAT_MS: u64 = 5_000;

#[derive(Debug, Default, Clone, PartialEq, Serialize)]
pub struct SweepCounts {
    pub expired: usize,
    pub delivered: usize,
    pub dropped: usize,
    pub cancelled: usize,
}

#[derive(Clone)]
pub struct MailWaits {
    pub db: Arc<dyn SqlAccess>,
    pub ports: Arc<dyn WaitPorts>,
    /// The chat wakes on their way, until the turn each one opened ends.
    pub delivering: Arc<Mutex<HashSet<String>>>,
}

/// Where a wake ended: what the counts of a round add up.
#[derive(Debug, Clone, Copy)]
enum Ended {
    Delivered,
    Dropped,
}

/// One chat wake still to be run: it lasts as long as the turn it opens.
type Delivery = Pin<Box<dyn Future<Output = Result<Option<Ended>, WaitError>> + Send>>;

/// Takes a wait off the ones under way however its wake ends.
struct UnderWay(Arc<Mutex<HashSet<String>>>, String);

impl Drop for UnderWay {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.1);
    }
}

fn mark(db: &dyn SqlAccess, id: &str, verdict: Wake) -> Result<Option<Ended>, WaitError> {
    let (state, ended) = match verdict {
        Wake::Retry => return Ok(None),
        Wake::Done => ("delivered", Ended::Delivered),
        Wake::Gone => ("dropped", Ended::Dropped),
    };
    Ok(with_db(db, |c| store::mark_wake(c, id, state))??.then_some(ended))
}

impl SweepCounts {
    fn count(&mut self, ended: Option<Ended>) {
        match ended {
            Some(Ended::Delivered) => self.delivered += 1,
            Some(Ended::Dropped) => self.dropped += 1,
            None => {}
        }
    }
}

/// The health columns of `mail_inbox_state` (read only: the inbox writes them).
fn read_health(db: &Connection, mailbox: &str) -> rusqlite::Result<(i64, Option<String>)> {
    Ok(db
        .query_row("SELECT failures, last_error FROM mail_inbox_state WHERE mailbox = ?", [mailbox], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?
        .unwrap_or((0, None)))
}

impl MailWaits {
    pub fn create(&self, mut input: NewWait) -> Result<CreatedWait, WaitError> {
        input.id = self.ports.new_id();
        let (boxes, now) = (self.ports.mailboxes(), self.ports.now_ms());
        let created = with_db(&*self.db, |db| store::create_wait(db, &input, &boxes, now))??;
        self.ports.changed(&created.wait.id);
        Ok(created)
    }

    /// The hook of the receiving round, run inside its transaction on its connection.
    pub fn on_stored(&self, db: &Connection, boxed: &WaitMailbox, fresh: &[WaitMessage]) -> rusqlite::Result<()> {
        for id in store::match_waits(db, boxed, fresh, self.ports.now_ms())? {
            self.ports.changed(&id);
        }
        Ok(())
    }

    /// One check round, waiting for the turns it opens. A wake that fails stays
    /// owed to the next one.
    pub async fn sweep(&self) -> Result<SweepCounts, WaitError> {
        let (mut out, owed) = self.round()?;
        for delivery in owed {
            let ended = delivery.await?;
            out.count(ended);
        }
        Ok(out)
    }

    /// The round without the chat turns: those come back for the caller to run.
    fn round(&self) -> Result<(SweepCounts, Vec<Delivery>), WaitError> {
        let mut out = SweepCounts::default();
        let (db, ports) = (&*self.db, &*self.ports);
        let mut owed = Vec::new();
        let expired = with_db(db, |c| store::expire_due(c, ports.now_ms()))??;
        out.expired = expired.len();
        for wait in &expired {
            ports.changed(&wait.id);
        }
        for wait in with_db(db, |c| store::list_open_waits(c))?? {
            if !ports.is_open(wait.owner_kind, &wait.owner_id) && with_db(db, |c| store::cancel_wait(c, &wait.id, ports.now_ms(), "the owner is closed", false))?? {
                out.cancelled += 1;
                ports.changed(&wait.id);
            }
        }
        for wait in with_db(db, |c| store::pending_wakes(c))?? {
            if !ports.is_open(wait.owner_kind, &wait.owner_id) {
                if with_db(db, |c| store::mark_wake(c, &wait.id, "dropped"))?? {
                    out.dropped += 1;
                }
                continue;
            }
            match wait.owner_kind {
                WaitOwnerKind::Card => out.count(mark(db, &wait.id, ports.wake_card(&wait))?),
                WaitOwnerKind::Chat => owed.extend(self.deliver(wait)),
            }
        }
        Ok((out, owed))
    }

    /// `None` while an earlier round's turn for this wait is still running.
    fn deliver(&self, wait: store::MailWait) -> Option<Delivery> {
        if !self.delivering.lock().unwrap_or_else(PoisonError::into_inner).insert(wait.id.clone()) {
            return None;
        }
        let under_way = UnderWay(self.delivering.clone(), wait.id.clone());
        let waits = self.clone();
        Some(Box::pin(async move {
            let _under_way = under_way;
            let verdict = waits.ports.wake_chat(&wait).await;
            mark(&*waits.db, &wait.id, verdict)
        }))
    }

    /// The open and lately expired waits, with the health of each mailbox.
    pub fn view(&self, owner: Option<(WaitOwnerKind, &str)>) -> Result<Vec<WaitView>, WaitError> {
        let boxes = self.ports.mailboxes();
        let now = self.ports.now_ms();
        with_db(&*self.db, |db| {
            let waits = store::list_visible_waits(db, now, owner)?;
            let mut health = std::collections::HashMap::new();
            for wait in &waits {
                health.insert(wait.mailbox.clone(), read_health(db, &wait.mailbox)?);
            }
            Ok::<_, rusqlite::Error>(describe_waits(waits, |name| {
                let (failures, last_error) = health.get(name).cloned().unwrap_or((0, None));
                MailboxFacts { readable: boxes.iter().any(|b| b.name == name && b.readable), failures, last_error }
            }))
        })?
        .map_err(WaitError::from)
    }

    /// Withdraws a wait by request; a card parked on it goes back to the queue.
    pub fn cancel(&self, id: &str) -> Result<bool, WaitError> {
        let (db, ports) = (&*self.db, &*self.ports);
        if !with_db(db, |c| store::cancel_wait(c, id, ports.now_ms(), "cancelled by request", true))?? {
            return Ok(false);
        }
        ports.changed(id);
        let wait = with_db(db, |c| store::get_wait(c, id))??;
        if let Some(wait) = wait.filter(|w| w.owner_kind == WaitOwnerKind::Card && w.wake_state == "pending") {
            if ports.wake_card(&wait) == Wake::Done {
                with_db(db, |c| store::mark_wake(c, id, "delivered"))??;
            }
        }
        Ok(true)
    }

    /// The beat of `start()`: the caller spawns it; dropping the future stops it.
    /// Quiet mode builds the service but arms no round.
    pub async fn run(&self) {
        if self.ports.quiet() {
            return;
        }
        loop {
            tokio::time::sleep(Duration::from_millis(BEAT_MS)).await;
            // A long turn holds neither the next round nor the wakes of other chats.
            match self.round() {
                Ok((_, owed)) => {
                    for delivery in owed {
                        tokio::spawn(async move {
                            if let Err(error) = delivery.await {
                                eprintln!("[mail-wait] marking a wake failed: {error}");
                            }
                        });
                    }
                }
                Err(error) => eprintln!("[mail-wait] check round failed: {error}"),
            }
        }
    }
}
