//! `lib/turn-steer.ts`: a message written while a native turn runs reaches
//! that turn. What becomes of each message (taken, returned, held, unknown) is
//! decided here and acted on by the sink: no message is ever forgotten.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

pub use crate::api::{SteerItem, SteerOutcome};

const STATE_TTL_MS: i64 = 6 * 60 * 60_000;

impl SteerOutcome {
    pub fn word(self) -> &'static str {
        match self {
            SteerOutcome::Taken => "taken",
            SteerOutcome::Returned => "returned",
            SteerOutcome::Held => "held",
            SteerOutcome::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum SteerState {
    Pending,
    Done { outcome: SteerOutcome, message_id: Option<String> },
    Failed { message_id: Option<String> },
}

impl SteerState {
    pub fn to_json(&self) -> Value {
        match self {
            SteerState::Pending => json!({ "state": "pending" }),
            SteerState::Failed { message_id: None } => json!({ "state": "failed" }),
            SteerState::Failed { message_id: Some(id) } => json!({ "state": "failed", "messageId": id }),
            SteerState::Done { outcome, message_id: None } => json!({ "state": outcome.word() }),
            SteerState::Done { outcome, message_id: Some(id) } => json!({ "state": outcome.word(), "messageId": id }),
        }
    }
}

/// The chat route's hands: it writes the rows and sends the returned messages.
pub trait SteerSink: Send + Sync {
    fn taken(&self, session_key: &str, item: &SteerItem) -> Result<(), String>;
    fn returned(&self, session_key: &str, item: &SteerItem) -> Result<(), String>;
    /// The person pressed Stop before the turn read it: it is not sent.
    fn held(&self, _session_key: &str, _item: &SteerItem) -> Result<(), String> {
        Ok(())
    }
    /// About to be written to the agent CLI's stdin under `uuid`.
    fn written(&self, _session_key: &str, _item: &SteerItem, _uuid: &str) {}
    /// What a previous server wrote to the CLI of this session, still unaccounted for.
    fn claim(&self, _session_key: &str) -> Vec<(String, SteerItem)> {
        Vec::new()
    }
}

/// What the model reads of a message: with the note of its mentions, worked out
/// when it arrived.
pub fn model_words(item: &SteerItem) -> String {
    item.meta["prompt"].as_str().map_or_else(|| topics_server_shared::shared::mention::with_mention_note(&item.text), str::to_string)
}

/// The control channel of a detached turn. Called under the queue's lock, so no
/// end of turn falls between the queue saying a message left and the channel
/// knowing it: it lists the message, without calling back here, and returns the
/// sending, which runs after.
pub type Forward = Arc<dyn Fn(SteerItem) -> Sending + Send + Sync>;

pub type Sending = Box<dyn FnOnce() + Send>;

/// Names one opening of a session to steering; a later one replaces it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SteerTarget {
    session_key: String,
    generation: u64,
}

struct Pending {
    item: SteerItem,
    forwarded: bool,
}

#[derive(Default)]
struct Inner {
    generation: u64,
    targets: HashMap<String, (u64, Option<Forward>)>,
    queues: HashMap<String, Vec<Pending>>,
    states: HashMap<String, (String, i64, SteerState)>,
    sink: Option<Arc<dyn SteerSink>>,
}

impl Inner {
    fn set_state(&mut self, session_key: &str, id: &str, state: SteerState, now: i64) {
        self.states.retain(|_, (_, at, _)| now - *at <= STATE_TTL_MS);
        self.states.insert(id.to_string(), (session_key.to_string(), now, state));
    }

    fn state(&self, session_key: &str, id: &str) -> Option<SteerState> {
        self.states.get(id).filter(|s| s.0 == session_key).map(|s| s.2.clone())
    }

    fn current(&self, target: &SteerTarget) -> bool {
        self.targets.get(&target.session_key).is_some_and(|t| t.0 == target.generation)
    }
}

/// Clones share the queues.
#[derive(Clone)]
pub struct TurnSteer {
    inner: Arc<Mutex<Inner>>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    ids: Arc<dyn Fn() -> String + Send + Sync>,
}

impl Default for TurnSteer {
    fn default() -> Self {
        Self::new(Arc::new(topics_server_core::js::now_ms), Arc::new(random_id))
    }
}

fn random_id() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        // Unique within the process, which is all the queue needs.
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        b = u128::from(n).to_be_bytes();
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("steer-{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

impl TurnSteer {
    pub fn new(clock: Arc<dyn Fn() -> i64 + Send + Sync>, ids: Arc<dyn Fn() -> String + Send + Sync>) -> Self {
        Self { inner: Arc::default(), clock, ids }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        super::lock(&self.inner)
    }

    pub fn set_sink(&self, sink: Option<Arc<dyn SteerSink>>) {
        self.lock().sink = sink;
    }

    /// Whether the turn running on `session_key` takes messages.
    pub fn takes(&self, session_key: &str) -> bool {
        self.lock().targets.contains_key(session_key)
    }

    /// Hands `text` to the turn running on the session. `None`: no turn there
    /// takes messages, the caller goes the usual way.
    pub fn offer(&self, session_key: &str, text: &str, meta: Value) -> Option<SteerItem> {
        let now = (self.clock)();
        let (item, sending) = {
            let mut inner = self.lock();
            let forward = inner.targets.get(session_key)?.1.clone();
            let item = SteerItem { id: (self.ids)(), text: text.to_string(), meta };
            inner.queues.entry(session_key.to_string()).or_default().push(Pending { item: item.clone(), forwarded: forward.is_some() });
            inner.set_state(session_key, &item.id, SteerState::Pending, now);
            let sending = forward.map(|forward| forward(item.clone()));
            (item, sending)
        };
        if let Some(sending) = sending {
            sending();
        }
        Some(item)
    }

    fn settle(&self, session_key: &str, items: &[SteerItem], outcome: SteerOutcome) {
        for item in items {
            let now = (self.clock)();
            let sink = {
                let mut inner = self.lock();
                inner.set_state(session_key, &item.id, SteerState::Done { outcome, message_id: None }, now);
                inner.sink.clone()
            };
            let Some(sink) = sink else { continue };
            let done = match outcome {
                SteerOutcome::Taken => sink.taken(session_key, item),
                SteerOutcome::Returned => sink.returned(session_key, item),
                SteerOutcome::Held => sink.held(session_key, item),
                SteerOutcome::Unknown => Ok(()),
            };
            if let Err(error) = done {
                eprintln!("[steer] {session_key} {}: the sink failed on {}: {error}", item.id, outcome.word());
            }
        }
    }

    pub fn written(&self, session_key: &str, item: &SteerItem, uuid: &str) {
        let sink = self.lock().sink.clone();
        if let Some(sink) = sink {
            sink.written(session_key, item, uuid);
        }
    }

    pub fn claim(&self, session_key: &str) -> Vec<(String, SteerItem)> {
        let sink = self.lock().sink.clone();
        sink.map_or_else(Vec::new, |sink| sink.claim(session_key))
    }

    /// What became of messages no queue of this process holds.
    pub fn settled(&self, session_key: &str, items: &[SteerItem], outcome: SteerOutcome) {
        self.settle(session_key, items, outcome);
    }

    fn drain(inner: &mut Inner, session_key: &str) -> Vec<Pending> {
        inner.queues.remove(session_key).unwrap_or_default()
    }

    /// The detached host took these. An id the queue does not know was offered
    /// before a restart: the journal carries it whole, so it is settled too.
    pub fn taken(&self, session_key: &str, items: &[SteerItem]) {
        {
            let mut inner = self.lock();
            if let Some(queue) = inner.queues.get_mut(session_key) {
                queue.retain(|p| !items.iter().any(|i| i.id == p.item.id));
                if queue.is_empty() {
                    inner.queues.remove(session_key);
                }
            }
        }
        self.settle(session_key, items, SteerOutcome::Taken);
    }

    /// The detached host ended and names what it never took: those the queue
    /// no longer holds (a restart) are handled here.
    pub fn left_by_host(&self, session_key: &str, items: &[SteerItem], stopped_by_person: bool) {
        let orphans: Vec<SteerItem> = {
            let inner = self.lock();
            let known = inner.queues.get(session_key);
            items
                .iter()
                .filter(|i| !known.is_some_and(|q| q.iter().any(|p| p.item.id == i.id)))
                .filter(|i| !matches!(inner.state(session_key, &i.id), Some(SteerState::Done { outcome: SteerOutcome::Taken, .. })))
                .cloned()
                .collect()
        };
        self.settle(session_key, &orphans, if stopped_by_person { SteerOutcome::Held } else { SteerOutcome::Returned });
    }

    /// The row a message became.
    pub fn note_message(&self, session_key: &str, id: &str, message_id: &str) {
        let mut inner = self.lock();
        if let Some((key, _, SteerState::Done { message_id: slot, .. } | SteerState::Failed { message_id: slot })) = inner.states.get_mut(id) {
            if key == session_key {
                *slot = Some(message_id.to_string());
            }
        }
    }

    /// A returned message the route could not send after all its attempts.
    pub fn note_failed(&self, session_key: &str, id: &str) {
        let now = (self.clock)();
        self.lock().set_state(session_key, id, SteerState::Failed { message_id: None }, now);
    }

    pub fn state(&self, session_key: &str, id: &str) -> Option<SteerState> {
        self.lock().state(session_key, id)
    }

    /// A message the chat route holds in line for a later turn.
    pub fn in_line(&self, session_key: &str, id: &str) {
        let now = (self.clock)();
        self.lock().set_state(session_key, id, SteerState::Pending, now);
    }

    /// A person's Stop took it out of the line: its sender keeps it.
    pub fn held_in_line(&self, session_key: &str, id: &str) {
        let now = (self.clock)();
        self.lock().set_state(session_key, id, SteerState::Done { outcome: SteerOutcome::Held, message_id: None }, now);
    }

    /// A turn carries it: its row is `message_id`. One a Stop held is taken now;
    /// any other outcome already said stays.
    pub fn carried(&self, session_key: &str, id: &str, message_id: &str) {
        let open = |s: SteerState| matches!(s, SteerState::Pending | SteerState::Done { outcome: SteerOutcome::Held, .. });
        if self.state(session_key, id).is_none_or(open) {
            let now = (self.clock)();
            self.lock().set_state(session_key, id, SteerState::Done { outcome: SteerOutcome::Taken, message_id: None }, now);
        }
        self.note_message(session_key, id, message_id);
    }

    /// Opens the session to steering for the length of one turn.
    pub fn open(&self, session_key: &str) -> SteerTarget {
        let mut inner = self.lock();
        inner.generation += 1;
        let generation = inner.generation;
        inner.targets.insert(session_key.to_string(), (generation, None));
        SteerTarget { session_key: session_key.to_string(), generation }
    }

    /// Every message waiting and every later one goes to `forward`.
    pub fn forward_to(&self, target: &SteerTarget, forward: Forward) {
        let sendings: Vec<Sending> = {
            let mut inner = self.lock();
            if !inner.current(target) {
                return;
            }
            if let Some(slot) = inner.targets.get_mut(&target.session_key) {
                slot.1 = Some(forward.clone());
            }
            let queue = inner.queues.get_mut(&target.session_key);
            queue.into_iter().flatten().filter(|p| !p.forwarded).map(|p| {
                p.forwarded = true;
                forward(p.item.clone())
            }).collect()
        };
        sendings.into_iter().for_each(|sending| sending());
    }

    /// The turn is ending: a message offered from here on is queued and not
    /// forwarded, so [`Self::close`] hands it back and it is sent once.
    pub fn seal(&self, target: &SteerTarget) {
        let mut inner = self.lock();
        if !inner.current(target) {
            return;
        }
        if let Some(slot) = inner.targets.get_mut(&target.session_key) {
            slot.1 = None;
        }
    }

    /// In-process: what is waiting, taken now, oldest first.
    pub fn take(&self, target: &SteerTarget) -> Vec<String> {
        let items: Vec<SteerItem> = {
            let mut inner = self.lock();
            if !inner.current(target) {
                return Vec::new();
            }
            Self::drain(&mut inner, &target.session_key).into_iter().map(|p| p.item).collect()
        };
        self.settle(&target.session_key, &items, SteerOutcome::Taken);
        items.iter().map(model_words).collect()
    }

    /// The host gave a forwarded message back unread.
    pub fn take_back(&self, target: &SteerTarget, id: &str) {
        let mut inner = self.lock();
        if !inner.current(target) {
            return;
        }
        for pending in inner.queues.get_mut(&target.session_key).into_iter().flatten() {
            if pending.item.id == id {
                pending.forwarded = false;
            }
        }
    }

    /// The turn is over: what it did not take is handed back, held after a
    /// person's Stop, unknown when the host had it and its journal was cut.
    pub fn close(&self, target: &SteerTarget, stopped_by_person: bool, journal_lost: bool) {
        let left = {
            let mut inner = self.lock();
            if !inner.current(target) {
                return;
            }
            inner.targets.remove(&target.session_key);
            Self::drain(&mut inner, &target.session_key)
        };
        let key = &target.session_key;
        if stopped_by_person {
            let held: Vec<SteerItem> = left.into_iter().map(|p| p.item).collect();
            return self.settle(key, &held, SteerOutcome::Held);
        }
        let (unknown, returned): (Vec<Pending>, Vec<Pending>) = left.into_iter().partition(|p| journal_lost && p.forwarded);
        self.settle(key, &unknown.into_iter().map(|p| p.item).collect::<Vec<_>>(), SteerOutcome::Unknown);
        self.settle(key, &returned.into_iter().map(|p| p.item).collect::<Vec<_>>(), SteerOutcome::Returned);
    }
}

/// The text of the request's last message when it is the person's, else empty.
pub fn last_user_text(messages: &[Value]) -> String {
    messages
        .last()
        .filter(|m| m.get("role").and_then(Value::as_str) == Some("user"))
        .and_then(|m| m.get("content").and_then(Value::as_str))
        .unwrap_or("")
        .to_string()
}
