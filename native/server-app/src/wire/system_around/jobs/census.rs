//! `whatIsStillWorking` (`server/boot/quiescence.ts`), as far as the two timers
//! read it: is anything computing now. The count is the one a planned restart
//! waits on (`wire/landing/live.rs`): card turns, lands, and the chats with a
//! turn open that are not parked on a question. Bun also probes the broker for
//! turns nobody adopted; here the ledger stands for them.

use std::sync::{Arc, Weak};

use topics_server_system_around::processes::census::{Census, WorkCensus, Working};

use crate::wire::landing::{live, Live};
use crate::App;

struct Turns(Weak<App>);

impl WorkCensus for Turns {
    fn still_working(&self) -> Result<Working, String> {
        let app = self.0.upgrade().ok_or("the server is stopping")?;
        Ok(verdict(&live(&app)?))
    }
}

/// `working` and `workingBusy` name the same set: the parked ones are out of both.
fn verdict(live: &Live) -> Working {
    let working = live.cards > 0 || live.lands > 0 || !live.chats.is_empty();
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
        let chat = || vec!["topic:a".to_string()];
        assert!(!verdict(&Live { parked: chat(), ..Live::default() }).working);
        assert!(verdict(&Live { chats: chat(), ..Live::default() }).working_busy);
        assert!(verdict(&Live { cards: 1, ..Live::default() }).working);
        assert!(verdict(&Live { lands: 1, ..Live::default() }).working);
        assert!(!verdict(&Live::default()).working);
    }
}
