//! The wiring of `server-worktrees/src/cleanup/loose_folders.rs` to the end of a turn.

use std::sync::Arc;

use topics_server_chat::api::TurnEnded;
use topics_server_worktrees::api as wt;

use super::{card_closed, chat_archived};
use crate::App;

/// At the end of a turn the loose folders of `media/` it wrote get their owner.
pub(crate) fn claim(app: &Arc<App>) {
    let (Some(ended), Some(closer)) = (app.services.find::<TurnEnded>(), app.services.find::<wt::CardCloser>()) else {
        return eprintln!("[loose-folders] not wired: server-chat::TurnEnded, no folder gets an owner");
    };
    let weak = Arc::downgrade(app);
    ended.on_turn_ended(move |session| {
        let (closer, weak, session) = (closer.clone(), weak.clone(), session.to_string());
        // Off the turn's thread: it reads folders.
        std::thread::spawn(move || {
            let over = closer.claim_written(&session);
            let Some(app) = weak.upgrade() else { return };
            match over {
                Some(wt::ClosedOwner::Card(id)) => card_closed(&app, &id),
                Some(wt::ClosedOwner::Chat(id)) => chat_archived(&app, &id),
                None => {}
            }
        });
    });
}
