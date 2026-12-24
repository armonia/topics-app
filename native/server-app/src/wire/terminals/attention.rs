//! What a terminal tells the attention store (`attention/terminal-turns.ts`).
//! A store method reads and writes the database, so the facts are applied on a
//! thread of their own, in the order the terminals said them.

use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::json;
use topics_server_attention::api::AttentionStore;
use topics_server_attention::attention::wire;

pub(super) enum Fact {
    Activity { id: String, kind: String, claude_session_id: Option<String>, busy: bool, last_hook_at: Option<i64> },
    Exited { id: String, by_person: bool },
    Closed { id: String },
}

type Told = (Arc<Mutex<AttentionStore>>, Fact);

pub(super) struct Queue(Sender<Told>);

impl Queue {
    pub(super) fn start() -> Self {
        let (sender, facts) = channel::<Told>();
        let spawned = std::thread::Builder::new().name("terminal-attention".into()).spawn(move || {
            for (store, fact) in facts {
                apply(&mut store.lock().unwrap_or_else(PoisonError::into_inner), fact);
            }
        });
        if let Err(error) = spawned {
            eprintln!("[terminals] the attention thread did not start: {error}");
        }
        Self(sender)
    }

    pub(super) fn tell(&self, store: Arc<Mutex<AttentionStore>>, fact: Fact) {
        if self.0.send((store, fact)).is_err() {
            eprintln!("[terminals] the attention thread is gone: a fact of a terminal was dropped");
        }
    }
}

fn apply(store: &mut AttentionStore, fact: Fact) {
    match fact {
        Fact::Activity { id, kind, claude_session_id, busy, last_hook_at } => {
            let session = json!({ "type": kind, "claudeSessionId": claude_session_id });
            wire::terminal_activity(store, &id, &session, busy, &|_| last_hook_at);
        }
        Fact::Exited { id, by_person } => wire::terminal_exited(store, &id, by_person),
        Fact::Closed { id } => wire::terminal_closed(store, &id),
    }
}
