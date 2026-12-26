//! `server/lib/turn-ceiling-door.ts`: the machine ceiling at the chat route's
//! door.
//!
//! A request from outside (an agent's `send_chat_message`, a channel) is
//! answered at once with `held` and sent again when its turn comes. Its copy is
//! written to disk, so a restart does not lose it.

use std::collections::HashSet;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};

use super::atomic_write::write_file_atomic;
use super::turn_ceiling::TurnCeiling;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldTurn {
    pub id: String,
    pub session_key: String,
    pub payload: String,
}

pub type SendHeld = Arc<dyn Fn(String, String) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> + Send + Sync>;

/// The ceiling and the messages waiting at it. `ceiling` is `None` when it is
/// off: messages parked before must still go.
pub struct TurnDoor {
    ceiling: Option<Arc<TurnCeiling>>,
    file: PathBuf,
    /// Serialises the read-modify-write of `file`.
    store: Mutex<()>,
    waiting: Mutex<HashSet<String>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl TurnDoor {
    pub fn new(ceiling: Option<Arc<TurnCeiling>>, file: PathBuf) -> Self {
        TurnDoor { ceiling, file, store: Mutex::default(), waiting: Mutex::default() }
    }

    pub fn ceiling(&self) -> Option<&Arc<TurnCeiling>> {
        self.ceiling.as_ref()
    }

    /// The messages still on disk.
    pub fn held(&self) -> Vec<HeldTurn> {
        std::fs::read(&self.file).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default()
    }

    fn change(&self, id: &str, add: Option<&HeldTurn>) {
        let _held = lock(&self.store);
        let mut turns = self.held();
        turns.retain(|t| t.id != id);
        turns.extend(add.cloned());
        let written = serde_json::to_vec(&turns).map_err(|e| e.to_string()).and_then(|body| {
            if let Some(dir) = self.file.parent() {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
            write_file_atomic(&self.file, &body, None).map_err(|e| e.to_string())
        });
        if let Err(error) = written {
            eprintln!("[turn-ceiling] held turns not written: {error}");
        }
    }

    fn park(self: &Arc<Self>, ceiling: &Arc<TurnCeiling>, turn: HeldTurn, send: SendHeld) {
        if !lock(&self.waiting).insert(turn.id.clone()) {
            return;
        }
        let (place, door) = (ceiling.admit(&turn.session_key), self.clone());
        tokio::spawn(async move {
            place.await;
            // Out before the send: a send the route parks again takes the entry back.
            lock(&door.waiting).remove(&turn.id);
            // The copy on disk is the newest: the same key may have been parked again with another body.
            let turn = door.held().into_iter().find(|t| t.id == turn.id).unwrap_or(turn);
            door.deliver(turn, send).await;
        });
    }

    async fn deliver(&self, turn: HeldTurn, send: SendHeld) {
        match send(turn.session_key.clone(), turn.payload).await {
            Ok(()) => {
                if !lock(&self.waiting).contains(&turn.id) {
                    self.change(&turn.id, None);
                }
            }
            // Still on disk: the next boot sends it.
            Err(error) => eprintln!("[turn-ceiling] the held turn of {} did not start: {error}", turn.session_key),
        }
    }

    /// True when the message was parked: the route answers 202 and starts
    /// nothing. `key` identifies it, so a repeated send is parked once.
    pub fn hold(self: &Arc<Self>, session_key: &str, key: &str, payload: String, send: SendHeld) -> bool {
        let Some(ceiling) = self.ceiling.clone() else { return false };
        if ceiling.try_admit(session_key) {
            return false;
        }
        let turn = HeldTurn { id: format!("{session_key}\u{0}{key}"), session_key: session_key.to_string(), payload };
        self.change(&turn.id.clone(), Some(&turn));
        self.park(&ceiling, turn, send);
        true
    }

    /// The messages a restart found still in line.
    pub fn restore(self: &Arc<Self>, send: SendHeld) {
        for turn in self.held() {
            match self.ceiling.clone() {
                Some(ceiling) => self.park(&ceiling, turn, send.clone()),
                // The ceiling was turned off since they were parked: nothing to wait for.
                None => {
                    let (door, send) = (self.clone(), send.clone());
                    tokio::spawn(async move { door.deliver(turn, send).await });
                }
            }
        }
    }

    /// Waits for a place if there is none; `on_wait` runs first. True when it
    /// had to wait.
    pub async fn wait_place(&self, session_key: &str, on_wait: impl FnOnce()) -> bool {
        let Some(ceiling) = &self.ceiling else { return false };
        if ceiling.try_admit(session_key) {
            return false;
        }
        let place = ceiling.admit(session_key);
        on_wait();
        place.await;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::super::turn_ceiling::{turn_ceiling_defaults, TurnCeilingHost};
    use super::*;

    struct Full(Mutex<Vec<String>>);
    impl TurnCeilingHost for Full {
        fn now_ms(&self) -> i64 {
            0
        }
        fn active_sessions(&self) -> Vec<String> {
            self.0.lock().unwrap().clone()
        }
        fn load_per_core(&self) -> Option<f64> {
            None
        }
    }

    fn sender(sent: Arc<Mutex<Vec<(String, String)>>>) -> SendHeld {
        Arc::new(move |session, payload| {
            sent.lock().unwrap().push((session, payload));
            Box::pin(async { Ok(()) })
        })
    }

    #[tokio::test]
    async fn a_parked_message_is_on_disk_survives_a_restart_and_is_sent_once() {
        let dir = std::env::temp_dir().join(format!("turn-door-{}", uuid::Uuid::new_v4()));
        let file = dir.join("held-turns.json");
        let host = Arc::new(Full(Mutex::new(vec!["busy".into()])));
        let mut config = turn_ceiling_defaults(1, Some("1"));
        config.poll_ms = 5;
        let sent = Arc::new(Mutex::new(Vec::new()));
        let before = Arc::new(TurnDoor::new(Some(Arc::new(TurnCeiling::new(host.clone(), config))), file.clone()));
        assert!(before.hold("topic:a", "k1", "body".into(), sender(sent.clone())));
        assert!(before.hold("topic:a", "k1", "body".into(), sender(sent.clone())));
        assert_eq!(before.held().len(), 1);
        before.ceiling().unwrap().stop();

        let after = Arc::new(TurnDoor::new(Some(Arc::new(TurnCeiling::new(host.clone(), config))), file));
        after.restore(sender(sent.clone()));
        assert!(sent.lock().unwrap().is_empty());
        host.0.lock().unwrap().clear();
        for _ in 0..400 {
            if after.held().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert_eq!(*sent.lock().unwrap(), [("topic:a".to_string(), "body".to_string())]);
        assert!(after.held().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
