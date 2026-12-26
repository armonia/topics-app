//! `whatIsStillWorking` (`server/boot/quiescence.ts`), as far as the two timers
//! read it: is anything computing now. Everything it asks is in memory, so it is
//! safe to call while the database writer is held.
//!
//! - Cards: no `TaskDispatcher` runs in this server, so no card turn lives here.
//!   When one is wired, its `busy_turns` belong in this count.
//! - Lands: the lanes of the landing desk.
//! - Chats: the sessions the turn ledger holds open (the route's streams and what
//!   the CLI and the boot report). Bun also probes the broker for turns nobody
//!   adopted; here the ledger stands for them.
//! - A chat parked on a question its bridge still polls is not working.

use std::sync::{Arc, Mutex, PoisonError, Weak};

use topics_server_chat::api::TurnLedger;
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_system_around::processes::census::{Census, WorkCensus, Working};

use crate::wire::landing::LandingDesk;
use crate::App;

struct Turns(Weak<App>);

impl WorkCensus for Turns {
    fn still_working(&self) -> Result<Working, String> {
        let app = self.0.upgrade().ok_or("the server is stopping")?;
        let ledger = app.services.find::<Mutex<TurnLedger>>().ok_or("not wired: server-chat::api::TurnLedger")?;
        let open: Vec<String> = ledger.lock().unwrap_or_else(PoisonError::into_inner).snapshot().open.into_iter().map(|t| t.session_key).collect();
        let asks = app.services.find::<AskUserBridge>();
        let lands = app.services.find::<LandingDesk>().map_or(0, |desk| desk.queue.in_flight());
        Ok(verdict(lands, &open, |key| asks.as_ref().is_some_and(|a| a.ask_still_polled(key, None))))
    }
}

/// `working` and `workingBusy` name the same set: the parked ones are out of both.
fn verdict(lands: usize, open: &[String], parked: impl Fn(&str) -> bool) -> Working {
    let working = lands > 0 || open.iter().any(|key| !parked(key));
    Working { working, working_busy: working }
}

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(Census(Arc::new(Turns(Arc::downgrade(app))))));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chat_that_waits_for_a_person_is_not_work() {
        let open = vec!["topic:a".to_string()];
        assert!(!verdict(0, &open, |_| true).working);
        assert!(verdict(0, &open, |_| false).working_busy);
        assert!(verdict(1, &[], |_| true).working);
        assert!(!verdict(0, &[], |_| false).working);
    }
}
