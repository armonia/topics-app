//! The messages of a chat that wait for a turn, and the hold on a chat whose
//! turn is opening.
//!
//! Whoever cannot start now (queued until idle, not read by the running turn,
//! held under the machine ceiling) is listed here. The next turn that opens on
//! the chat takes the whole list: one row each, in order of arrival, and one
//! request to the model. Each keeps sending itself by its own key, and finds
//! its row already stored.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde_json::Value;

/// One message in line.
#[derive(Debug, Clone, Default)]
pub struct Waiting {
    /// The id the sender asks `GET /api/chat/steer` about.
    pub id: String,
    /// Its row is stored under this key, so sending it again stores nothing.
    pub key: String,
    pub text: String,
    pub author: Option<Value>,
    /// Who sent it (`route`, `cards`, `byPerson`), as worked out when it arrived.
    pub sender: Value,
    /// The fields of its request: the row's marks and the turn's options.
    pub body: Value,
}

impl Waiting {
    /// Who sent it, for a sender that resends without a key.
    fn from(&self) -> (&Option<Value>, &Value) {
        (&self.author, &self.sender["route"])
    }

    /// May the turn that `body` asks for carry this message too?
    fn rides_with(&self, body: &Value) -> bool {
        ["model", "provider"].iter().all(|name| {
            let asked = self.body[*name].as_str().filter(|v| !v.trim().is_empty());
            asked.is_none() || asked == body[*name].as_str()
        })
    }
}

#[derive(Debug, Default)]
struct Inner {
    lines: HashMap<String, Vec<Waiting>>,
    opening: HashSet<String>,
}

#[derive(Debug, Clone, Default)]
pub struct WaitingRoom(Arc<Mutex<Inner>>);

/// The chat is taken: a turn is opening and its stream is not registered yet.
/// Dropped when the stream is, or when the turn never starts.
#[derive(Debug)]
pub struct Opening {
    room: WaitingRoom,
    session_key: String,
}

impl Drop for Opening {
    fn drop(&mut self) {
        self.room.lock().opening.remove(&self.session_key);
    }
}

impl WaitingRoom {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Takes the chat for one opening turn. `None`: somebody else is opening one.
    pub fn open(&self, session_key: &str) -> Option<Arc<Opening>> {
        self.lock().opening.insert(session_key.to_string()).then(|| Arc::new(Opening { room: self.clone(), session_key: session_key.to_string() }))
    }

    /// The same message already in line: the same key, or the same sender and text.
    pub fn find(&self, session_key: &str, key: Option<&str>, text: &str, author: &Option<Value>, sender: &Value) -> Option<Waiting> {
        let probe = Waiting { author: author.clone(), sender: sender.clone(), ..Waiting::default() };
        let inner = self.lock();
        inner.lines.get(session_key)?.iter().find(|w| match key {
            Some(key) => w.key == key,
            None => w.text == text && w.from() == probe.from(),
        }).cloned()
    }

    /// At the back of the line. A key already there keeps its place.
    pub fn join(&self, session_key: &str, waiting: Waiting) {
        let mut inner = self.lock();
        let line = inner.lines.entry(session_key.to_string()).or_default();
        if !line.iter().any(|w| w.key == waiting.key) {
            line.push(waiting);
        }
    }

    pub fn leave(&self, session_key: &str, key: &str) {
        let mut inner = self.lock();
        if let Some(line) = inner.lines.get_mut(session_key) {
            line.retain(|w| w.key != key);
            if line.is_empty() {
                inner.lines.remove(session_key);
            }
        }
    }

    /// Takes out of the line what the turn of `body` carries: those that
    /// arrived before `own` (its sender's key) and those that arrived after.
    pub fn take(&self, session_key: &str, own: Option<&str>, body: &Value) -> (Vec<Waiting>, Vec<Waiting>) {
        let mut inner = self.lock();
        let Some(line) = inner.lines.remove(session_key) else { return Default::default() };
        let (mut before, mut after, mut left) = (Vec::new(), Vec::new(), Vec::new());
        let mut passed_own = false;
        for waiting in line {
            if Some(waiting.key.as_str()) == own {
                passed_own = true;
            } else if !waiting.rides_with(body) {
                left.push(waiting);
            } else if passed_own {
                after.push(waiting);
            } else {
                before.push(waiting);
            }
        }
        if !left.is_empty() {
            inner.lines.insert(session_key.to_string(), left);
        }
        (before, after)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn waiting(key: &str, text: &str, from: &str) -> Waiting {
        Waiting { id: format!("id-{key}"), key: key.into(), text: text.into(), sender: json!({ "route": { "from": from } }), ..Waiting::default() }
    }

    #[test]
    fn the_turn_that_opens_takes_the_whole_line_in_order_around_its_own_message() {
        let room = WaitingRoom::default();
        for key in ["a", "b", "c"] {
            room.join("s", waiting(key, key, "x"));
        }
        let (before, after) = room.take("s", Some("b"), &json!({}));
        let keys = |list: &[Waiting]| list.iter().map(|w| w.key.clone()).collect::<Vec<_>>();
        assert_eq!((keys(&before), keys(&after)), (vec!["a".to_string()], vec!["c".to_string()]));
        assert_eq!(room.take("s", None, &json!({})).0.len(), 0);
    }

    #[test]
    fn a_resend_is_recognised_by_key_or_by_sender_and_text() {
        let room = WaitingRoom::default();
        room.join("s", waiting("a", "hello", "x"));
        let sender = |from: &str| json!({ "route": { "from": from } });
        assert!(room.find("s", Some("a"), "other", &None, &sender("y")).is_some());
        assert!(room.find("s", None, "hello", &None, &sender("x")).is_some());
        assert!(room.find("s", None, "hello", &None, &sender("y")).is_none());
        assert!(room.find("s", Some("b"), "hello", &None, &sender("x")).is_none());
    }

    #[test]
    fn a_message_that_asked_for_another_model_waits_for_its_own_turn() {
        let room = WaitingRoom::default();
        room.join("s", Waiting { body: json!({ "model": "m2" }), ..waiting("a", "a", "x") });
        assert_eq!(room.take("s", None, &json!({})).0.len(), 0);
        assert_eq!(room.take("s", None, &json!({ "model": "m2" })).0.len(), 1);
    }

    #[test]
    fn one_opening_turn_per_chat_until_it_is_dropped() {
        let room = WaitingRoom::default();
        let held = room.open("s");
        assert!(held.is_some() && room.open("s").is_none() && room.open("t").is_some());
        drop(held);
        assert!(room.open("s").is_some());
    }
}
