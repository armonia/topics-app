//! What a terminal tells the attention store (`server/attention/terminal-turns.ts`).
//!
//! The store reads and writes the database, and the terminals report from async
//! threads: one task takes the facts in the order they happened and applies each
//! off the async threads.

use std::sync::{Arc, Mutex, PoisonError, Weak};

use serde_json::json;
use tokio::sync::mpsc;
use topics_server_attention::api::{terminal_activity, terminal_closed, terminal_exited, AttentionStore};
use topics_server_claude_code::api::SessionTracker;
use topics_server_claude_code::session::tracker::Tracker;

use crate::App;

enum Fact {
    Activity { id: String, kind: String, claude: Option<String>, busy: bool },
    Exited { id: String, by_person: bool },
    Closed { id: String },
}

pub(super) struct Feed(mpsc::UnboundedSender<Fact>);

impl Feed {
    pub(super) fn start(app: Weak<App>, runtime: &tokio::runtime::Handle) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<Fact>();
        runtime.spawn(async move {
            let mut said = false;
            while let Some(fact) = rx.recv().await {
                let Some(app) = app.upgrade() else { return };
                let Some(store) = app.services.find::<Mutex<AttentionStore>>() else {
                    if !said {
                        eprintln!("[terminals] not wired: server-attention::AttentionStore");
                        said = true;
                    }
                    continue;
                };
                let tracker = app.services.find::<Tracker>();
                if let Err(error) = tokio::task::spawn_blocking(move || apply(fact, &store, tracker)).await {
                    eprintln!("[terminals] the attention state was not updated: {error}");
                }
            }
        });
        Feed(tx)
    }

    pub(super) fn activity(&self, id: &str, kind: &str, claude_session_id: Option<&str>, busy: bool) {
        self.send(Fact::Activity { id: id.into(), kind: kind.into(), claude: claude_session_id.map(str::to_string), busy });
    }

    pub(super) fn exited(&self, id: &str, by_person: bool) {
        self.send(Fact::Exited { id: id.into(), by_person });
    }

    pub(super) fn closed(&self, id: &str) {
        self.send(Fact::Closed { id: id.into() });
    }

    fn send(&self, fact: Fact) {
        // Fails only while the server stops.
        let _ = self.0.send(fact);
    }
}

fn apply(fact: Fact, store: &Mutex<AttentionStore>, tracker: Option<Arc<Tracker>>) {
    match fact {
        Fact::Activity { id, kind, claude, busy } => {
            // Read before the store is locked: the tracker writes into the store too.
            let hooked_at = claude.as_deref().filter(|c| !c.is_empty()).and_then(|c| tracker?.get_session(c)?.last_hook_at);
            let session = json!({ "type": kind, "claudeSessionId": claude });
            terminal_activity(&mut store.lock().unwrap_or_else(PoisonError::into_inner), &id, &session, busy, &|_| hooked_at);
        }
        Fact::Exited { id, by_person } => terminal_exited(&mut store.lock().unwrap_or_else(PoisonError::into_inner), &id, by_person),
        Fact::Closed { id } => terminal_closed(&mut store.lock().unwrap_or_else(PoisonError::into_inner), &id),
    }
}
