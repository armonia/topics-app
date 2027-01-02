//! The messages of a chat that wait for a turn, and the hold on a chat whose
//! turn is opening.
//!
//! Whoever cannot start now (queued until idle, not read by the running turn,
//! held under the machine ceiling) is listed here. The next turn that opens on
//! the chat takes the whole list: one row each, in order of arrival, and one
//! request to the model. Each keeps sending itself by its own key, and finds
//! its row already stored.
//!
//! The list is written to the store: a message answered with 202 survives a
//! restart. A turn that takes one binds it to its row and keeps it listed until
//! the model speaks ([`Batch`]); a turn that never gets there gives it back, and
//! the next one carries it again without writing a second row.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde_json::Value;

/// The body field of a message the project pause holds: the id of its project.
pub const PAUSED_PROJECT: &str = "pausedProject";

/// The rows of a chat whose message the project pause still holds.
pub const HELD_ROWS_SQL: &str =
    "SELECT row_id FROM waiting_messages WHERE session_key = ? AND row_id IS NOT NULL AND json_extract(body, '$.pausedProject') IS NOT NULL";

/// The block such a row is read with while it waits. Never stored on the row:
/// the line says what is held, so nothing has to be cleared once it goes.
pub fn held_mark() -> Value {
    serde_json::json!({ "kind": "held", "reason": "project-paused" })
}

/// Adds [`held_mark`] to the row of a page that is in `held`.
pub fn mark_held_row(row: &mut Value, held: &[String]) {
    if !row["id"].as_str().is_some_and(|id| held.iter().any(|h| h == id)) {
        return;
    }
    match row["blocks"].as_array_mut() {
        Some(blocks) => blocks.push(held_mark()),
        None => row["blocks"] = Value::Array(vec![held_mark()]),
    }
}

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
    /// Its row, once a turn has written it.
    pub row: Option<String>,
    /// A turn has it and the model has not spoken yet.
    pub taken: bool,
    /// Not written to the store: nobody was told it is taken, or another store
    /// keeps it. It is written once a turn binds it to a row.
    pub volatile: bool,
    /// Written to the agent CLI's stdin: `{ uuid, meta }`, the uuid its
    /// `command_lifecycle` names and what its row needs.
    pub wire: Option<Value>,
    /// Read back with a `wire` and not yet claimed by the turn that survived
    /// with the CLI.
    pub restored: bool,
    /// A person's Stop came before the running turn read it. The chat's next turn
    /// carries it; after a restart it opens none by itself.
    pub stopped: bool,
}

/// Where the line is written.
pub trait WaitingStore: Send + Sync + std::fmt::Debug {
    fn save(&self, session_key: &str, waiting: &Waiting) -> Result<(), String>;
    fn delete(&self, session_key: &str, key: &str);
    /// Writes down that a person's Stop gave this message back to its phone.
    fn hand_back(&self, _session_key: &str, _key: &str, _id: &str) {}
    /// The key is accepted in line again: what an earlier Stop said of it is over.
    fn forget_handed_back(&self, _session_key: &str, _key: &str) {}
    /// Asked by the message's id or by its key.
    fn was_handed_back(&self, _session_key: &str, _id_or_key: &str) -> bool {
        false
    }
}

impl Waiting {
    /// Who sent it, for a sender that resends without a key.
    fn from(&self) -> (&Option<Value>, &Value) {
        (&self.author, &self.sender["route"])
    }

    pub fn held_by_pause(&self) -> bool {
        self.body[PAUSED_PROJECT].is_string()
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
    /// One writer at a time for a chat, so the disk says what memory says. A
    /// write can wait on the database: it never holds the lock of every chat.
    writers: HashMap<String, Arc<Mutex<()>>>,
}

#[derive(Debug, Clone, Default)]
pub struct WaitingRoom {
    inner: Arc<Mutex<Inner>>,
    store: Option<Arc<dyn WaitingStore>>,
}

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
    /// A line that survives the process.
    pub fn stored(store: Arc<dyn WaitingStore>) -> Self {
        Self { store: Some(store), ..Self::default() }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn writer(&self, session_key: &str) -> Arc<Mutex<()>> {
        self.lock().writers.entry(session_key.to_string()).or_default().clone()
    }

    fn save(&self, session_key: &str, waiting: &Waiting) -> Result<(), String> {
        self.store.as_ref().map_or(Ok(()), |store| store.save(session_key, waiting))
    }

    fn delete(&self, session_key: &str, key: &str) {
        if let Some(store) = &self.store {
            store.delete(session_key, key);
        }
    }

    /// Takes the chat for one opening turn. `None`: somebody else is opening one.
    pub fn open(&self, session_key: &str) -> Option<Arc<Opening>> {
        self.lock().opening.insert(session_key.to_string()).then(|| Arc::new(Opening { room: self.clone(), session_key: session_key.to_string() }))
    }

    /// A turn of this chat is opening: its message may be written, its stream is not registered yet.
    pub fn is_opening(&self, session_key: &str) -> bool {
        self.lock().opening.contains(session_key)
    }

    /// The same message already in line: the same key, or the same sender and
    /// text. One a turn already took is not in line: the same words again are
    /// a new message. One the CLI holds is still found by its key.
    pub fn find(&self, session_key: &str, key: Option<&str>, text: &str, author: &Option<Value>, sender: &Value) -> Option<Waiting> {
        let probe = Waiting { author: author.clone(), sender: sender.clone(), ..Waiting::default() };
        let inner = self.lock();
        inner.lines.get(session_key)?.iter().find(|w| match key {
            Some(key) => w.key == key && (!w.taken || w.wire.is_some()),
            None => !w.taken && w.text == text && w.from() == probe.from(),
        }).cloned()
    }

    /// At the back of the line. A key already there keeps its place, and is
    /// written now if only memory held it: whoever joins says it is taken.
    /// `Err`: the disk did not take it, and nothing may answer that it did.
    pub fn join(&self, session_key: &str, waiting: Waiting) -> Result<(), String> {
        let writer = self.writer(session_key);
        let _one = writer.lock().unwrap_or_else(PoisonError::into_inner);
        let listed = self.get(session_key, &waiting.key);
        if let Some(listed) = listed {
            if listed.volatile && !waiting.volatile {
                self.save(session_key, &listed)?;
                self.change(session_key, &listed.key, |w| w.volatile = false);
            }
            return Ok(());
        }
        if !waiting.volatile {
            self.save(session_key, &waiting)?;
            if let Some(store) = &self.store {
                store.forget_handed_back(session_key, &waiting.key);
            }
        }
        self.lock().lines.entry(session_key.to_string()).or_default().push(waiting);
        Ok(())
    }

    fn change(&self, session_key: &str, key: &str, change: impl FnOnce(&mut Waiting)) -> Option<Waiting> {
        let mut inner = self.lock();
        let waiting = inner.lines.get_mut(session_key)?.iter_mut().find(|w| w.key == key)?;
        change(waiting);
        Some(waiting.clone())
    }

    /// The sender of a listed message asks about it by `id` from now on.
    pub fn rename(&self, session_key: &str, key: &str, id: &str) {
        let writer = self.writer(session_key);
        let _one = writer.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(waiting) = self.change(session_key, key, |w| w.id = id.to_string()) {
            if let Err(error) = self.save(session_key, &waiting) {
                eprintln!("[chat] waiting line, {session_key} {key}: {error}");
            }
        }
    }
    /// Back in line as the store held it: nothing to write. One the CLI was
    /// given stays taken, so no turn carries it while the CLI may still read it.
    pub fn restore(&self, session_key: &str, mut waiting: Waiting) {
        if waiting.wire.is_some() {
            (waiting.taken, waiting.restored) = (true, true);
        }
        let mut inner = self.lock();
        let line = inner.lines.entry(session_key.to_string()).or_default();
        if !line.iter().any(|w| w.key == waiting.key) {
            line.push(waiting);
        }
    }

    /// The listed message is about to be written to the CLI's stdin.
    pub fn bind_wire(&self, session_key: &str, key: &str, wire: Value) {
        let writer = self.writer(session_key);
        let _one = writer.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(waiting) = self.change(session_key, key, |w| w.wire = Some(wire)) {
            if let Err(error) = self.save(session_key, &waiting) {
                eprintln!("[chat] waiting line, {session_key} {key}: {error}");
            }
        }
    }

    /// What the last server wrote to a CLI that lived on, handed once to
    /// whoever adopts its turn.
    pub fn claim_wired(&self, session_key: &str) -> Vec<Waiting> {
        let mut inner = self.lock();
        let line = inner.lines.get_mut(session_key).into_iter().flatten();
        line.filter(|w| w.restored && w.wire.is_some()).map(|w| {
            w.restored = false;
            w.clone()
        }).collect()
    }

    pub fn get(&self, session_key: &str, key: &str) -> Option<Waiting> {
        self.lock().lines.get(session_key)?.iter().find(|w| w.key == key).cloned()
    }

    fn remove(&self, session_key: &str, key: &str, keep: impl Fn(&Waiting) -> bool) {
        let writer = self.writer(session_key);
        let _one = writer.lock().unwrap_or_else(PoisonError::into_inner);
        {
            let mut inner = self.lock();
            let Some(line) = inner.lines.get_mut(session_key) else { return };
            let Some(at) = line.iter().position(|w| w.key == key && !keep(w)) else { return };
            line.remove(at);
            if line.is_empty() {
                inner.lines.remove(session_key);
            }
        }
        self.delete(session_key, key);
    }

    pub fn leave(&self, session_key: &str, key: &str) {
        self.remove(session_key, key, |_| false);
    }

    /// Its sender is done with it. A message with a row stays until a turn
    /// hears the model: that is what confirms it.
    pub fn settle(&self, session_key: &str, key: &str) {
        self.remove(session_key, key, |w| w.row.is_some());
    }

    /// Takes what the turn of `body` carries: those that arrived before its own
    /// message (`own_key`, or the row `own_row` it sends again), those that
    /// arrived after, and its own when it was in line. They stay listed as taken.
    pub fn take(&self, session_key: &str, own_key: Option<&str>, own_row: Option<&str>, body: &Value) -> Taken {
        let mut inner = self.lock();
        let mut taken = Taken::default();
        let Some(line) = inner.lines.get_mut(session_key) else { return taken };
        for waiting in line.iter_mut().filter(|w| !w.taken) {
            let own = Some(waiting.key.as_str()) == own_key || (own_row.is_some() && waiting.row.as_deref() == own_row);
            if own {
                (waiting.taken, waiting.stopped) = (true, false);
                taken.own = Some(waiting.clone());
            } else if waiting.rides_with(body) {
                (waiting.taken, waiting.stopped) = (true, false);
                if taken.own.is_some() { &mut taken.after } else { &mut taken.before }.push(waiting.clone());
            }
        }
        taken
    }

    /// The turn wrote the row of `waiting`, or sends it again: listed as taken,
    /// before the message `before` when it was not there yet.
    pub fn bind(&self, session_key: &str, mut waiting: Waiting, before: Option<&str>) {
        waiting.taken = true;
        let writer = self.writer(session_key);
        let _one = writer.lock().unwrap_or_else(PoisonError::into_inner);
        // Its row is written already: a copy the disk refuses changes nothing for the sender.
        if let Err(error) = self.save(session_key, &waiting) {
            eprintln!("[chat] waiting line, {session_key} {}: {error}", waiting.key);
        }
        let mut inner = self.lock();
        let line = inner.lines.entry(session_key.to_string()).or_default();
        match line.iter().position(|w| w.key == waiting.key) {
            Some(at) => line[at] = waiting,
            None => {
                let at = before.and_then(|key| line.iter().position(|w| w.key == key)).unwrap_or(line.len());
                line.insert(at, waiting);
            }
        }
    }

    /// The rows no turn holds, taken by a turn that carries no words of its own
    /// (a reattach, a wake): hearing the model confirms them.
    pub fn adopt(&self, session_key: &str) -> Vec<String> {
        let mut inner = self.lock();
        let line = inner.lines.get_mut(session_key).into_iter().flatten();
        // What the pause holds was never read: the turn being adopted started without it.
        line.filter(|w| !w.taken && w.row.is_some() && !w.held_by_pause()).map(|w| {
            w.taken = true;
            w.key.clone()
        }).collect()
    }

    /// A person's Stop came before the turn read it: it waits, on disk, for the
    /// chat's next turn.
    pub fn hold_for_stop(&self, session_key: &str, key: &str) {
        let writer = self.writer(session_key);
        let _one = writer.lock().unwrap_or_else(PoisonError::into_inner);
        let held = self.change(session_key, key, |w| {
            (w.taken, w.restored, w.volatile, w.stopped, w.wire) = (false, false, false, true, None);
        });
        if let Some(waiting) = held {
            if let Err(error) = self.save(session_key, &waiting) {
                eprintln!("[chat] waiting line, {session_key} {key}: {error}");
            }
        }
    }

    /// A person's Stop: what a phone handed over leaves the line unsent, for
    /// the phone kept its copy. Written down first. Their ids.
    pub fn drop_handed_over(&self, session_key: &str) -> Vec<String> {
        let back: Vec<Waiting> = self.lock().lines.get(session_key).into_iter().flatten()
            .filter(|w| !w.taken && w.body["handedOver"] == Value::Bool(true)).cloned().collect();
        for waiting in &back {
            if let Some(store) = &self.store {
                store.hand_back(session_key, &waiting.key, &waiting.id);
            }
            self.leave(session_key, &waiting.key);
        }
        back.into_iter().map(|w| w.id).collect()
    }

    pub fn was_handed_back(&self, session_key: &str, id_or_key: &str) -> bool {
        self.store.as_ref().is_some_and(|store| store.was_handed_back(session_key, id_or_key))
    }

    /// A handed-over message asked to join the running turn: out of the line,
    /// for that turn to take.
    pub fn leave_handed_over(&self, session_key: &str, key: &str) {
        if self.get(session_key, key).is_some_and(|w| !w.taken && w.body["handedOver"] == Value::Bool(true)) {
            self.leave(session_key, key);
        }
    }

    /// The turn never reached the model: its messages wait again, rows and all.
    pub fn release(&self, session_key: &str, keys: &[String]) {
        let writer = self.writer(session_key);
        let _one = writer.lock().unwrap_or_else(PoisonError::into_inner);
        let mut unwired = Vec::new();
        for waiting in self.lock().lines.get_mut(session_key).into_iter().flatten() {
            if keys.contains(&waiting.key) {
                (waiting.taken, waiting.restored) = (false, false);
                if waiting.wire.take().is_some() {
                    unwired.push(waiting.clone());
                }
            }
        }
        for waiting in unwired {
            if let Err(error) = self.save(session_key, &waiting) {
                eprintln!("[chat] waiting line, {session_key} {}: {error}", waiting.key);
            }
        }
    }
}

/// What a turn took from the line.
#[derive(Debug, Default)]
pub struct Taken {
    pub before: Vec<Waiting>,
    pub after: Vec<Waiting>,
    pub own: Option<Waiting>,
}

/// The listed messages one turn holds. Confirmed when the model speaks (or the
/// person stops the turn); dropped unconfirmed, they go back to waiting.
#[derive(Debug)]
pub struct Batch {
    room: WaitingRoom,
    session_key: String,
    keys: Vec<String>,
    done: AtomicBool,
}

impl Batch {
    pub fn new(room: &WaitingRoom, session_key: &str, keys: Vec<String>) -> Option<Arc<Self>> {
        (!keys.is_empty()).then(|| Arc::new(Self { room: room.clone(), session_key: session_key.to_string(), keys, done: AtomicBool::new(false) }))
    }

    pub fn confirm(&self) {
        if !self.done.swap(true, Ordering::SeqCst) {
            for key in &self.keys {
                self.room.leave(&self.session_key, key);
            }
        }
    }
}

impl Drop for Batch {
    fn drop(&mut self) {
        if !self.done.load(Ordering::SeqCst) {
            self.room.release(&self.session_key, &self.keys);
        }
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
            room.join("s", waiting(key, key, "x")).unwrap();
        }
        let Taken { before, after, .. } = room.take("s", Some("b"), None, &json!({}));
        let keys = |list: &[Waiting]| list.iter().map(|w| w.key.clone()).collect::<Vec<_>>();
        assert_eq!((keys(&before), keys(&after)), (vec!["a".to_string()], vec!["c".to_string()]));
        assert_eq!(room.take("s", None, None, &json!({})).before.len(), 0);
    }

    /// @covers CHAT-QUEUE-12
    #[test]
    fn a_stop_takes_only_what_a_phone_handed_over() {
        let room = WaitingRoom::default();
        room.join("s", Waiting { id: "w1".into(), key: "k1".into(), body: serde_json::json!({ "handedOver": true }), ..Waiting::default() }).unwrap();
        room.join("s", waiting("k2", "from the desk", "a")).unwrap();
        assert_eq!(room.drop_handed_over("s"), ["w1"]);
        assert!(room.get("s", "k1").is_none() && room.get("s", "k2").is_some());
    }

    /// @covers CHAT-QUEUE-12
    #[test]
    fn a_handed_over_message_leaves_the_line_to_join_the_turn() {
        let room = WaitingRoom::default();
        room.join("s", Waiting { id: "w1".into(), key: "k1".into(), body: serde_json::json!({ "handedOver": true }), ..Waiting::default() }).unwrap();
        room.join("s", waiting("k2", "from the desk", "a")).unwrap();
        room.leave_handed_over("s", "k1");
        room.leave_handed_over("s", "k2");
        assert!(room.get("s", "k1").is_none() && room.get("s", "k2").is_some());
    }

    #[test]
    fn a_resend_is_recognised_by_key_or_by_sender_and_text() {
        let room = WaitingRoom::default();
        room.join("s", waiting("a", "hello", "x")).unwrap();
        let sender = |from: &str| json!({ "route": { "from": from } });
        assert!(room.find("s", Some("a"), "other", &None, &sender("y")).is_some());
        assert!(room.find("s", None, "hello", &None, &sender("x")).is_some());
        assert!(room.find("s", None, "hello", &None, &sender("y")).is_none());
        assert!(room.find("s", Some("b"), "hello", &None, &sender("x")).is_none());
    }

    #[test]
    fn a_message_that_asked_for_another_model_waits_for_its_own_turn() {
        let room = WaitingRoom::default();
        room.join("s", Waiting { body: json!({ "model": "m2" }), ..waiting("a", "a", "x") }).unwrap();
        assert_eq!(room.take("s", None, None, &json!({})).before.len(), 0);
        assert_eq!(room.take("s", None, None, &json!({ "model": "m2" })).before.len(), 1);
    }

    #[test]
    fn one_opening_turn_per_chat_until_it_is_dropped() {
        let room = WaitingRoom::default();
        let held = room.open("s");
        assert!(held.is_some() && room.open("s").is_none() && room.open("t").is_some());
        drop(held);
        assert!(room.open("s").is_some());
    }

    #[test]
    fn a_turn_that_never_reaches_the_model_gives_its_messages_back_with_their_rows() {
        let room = WaitingRoom::default();
        room.bind("s", Waiting { row: Some("r1".into()), ..waiting("a", "a", "x") }, None);
        drop(Batch::new(&room, "s", vec!["a".into()]));
        let again = room.take("s", None, None, &json!({})).before;
        assert_eq!(again.iter().map(|w| w.row.as_deref()).collect::<Vec<_>>(), [Some("r1")]);
        Batch::new(&room, "s", vec!["a".into()]).inspect(|batch| batch.confirm());
        assert!(room.get("s", "a").is_none());
    }
}
