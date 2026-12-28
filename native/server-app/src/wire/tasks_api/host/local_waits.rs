//! The waits for a file, a process or a launchd job (`boot/dispatch-prep.ts`):
//! `server-attention` keeps and watches them, here is how a chat is woken.

use std::sync::{Arc, Weak};

use topics_server_attention::api::{ChatWakeTarget, LocalSystemProbes, LocalWaitPorts, LocalWaits, Wake};
use topics_server_attention::ports::inbox::BoxFuture;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::Db;
use topics_server_shared::server::wake_adoption::chat_takes_turns;

use super::pr_waits::{quiet, Door};
use crate::App;

struct Ports {
    app: Weak<App>,
    db: Db,
    door: Door,
}

impl LocalWaitPorts for Ports {
    // A chat that cannot be read counts as open: a failure never cancels a wait.
    fn chat_open(&self, session_key: &str) -> bool {
        takes_turns(&self.db, session_key)
    }

    fn wake_chat(&self, target: ChatWakeTarget) -> BoxFuture<'_, Wake> {
        Box::pin(self.door.wake(target, takes_turns))
    }

    fn changed(&self, wait_id: &str) {
        if let Some(app) = self.app.upgrade() {
            app.ctx.events.publish(serde_json::json!({ "type": "local-wait:changed", "waitId": wait_id }));
        }
    }
}

fn takes_turns(db: &Db, session_key: &str) -> bool {
    let read = db.read_blocking(|db| {
        let topic = db
            .query_row("SELECT id, archived FROM topics WHERE session_key = ?", [session_key], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?)))
            .optional()?;
        Ok(topic.is_some_and(|(id, archived)| chat_takes_turns(db, Some(&id), archived.unwrap_or(0) != 0, session_key)))
    });
    read.unwrap_or(true)
}

/// The service, for the routes. [`start`] sets it looking.
pub(in crate::wire::tasks_api) fn install(app: &Arc<App>) {
    let db = app.ctx.db.clone();
    let ports = Ports { app: Arc::downgrade(app), db: db.clone(), door: Door::new(app) };
    app.services.put(Arc::new(LocalWaits::new(db, Arc::new(ports), Arc::new(LocalSystemProbes))));
}

/// The waits of an earlier run are looked at from boot, whoever made them.
pub(in crate::wire::tasks_api) fn start(app: &Arc<App>) {
    if let Some(waits) = app.services.find::<LocalWaits>().filter(|_| !quiet("local waits")) {
        tokio::spawn(waits.run());
    }
}
