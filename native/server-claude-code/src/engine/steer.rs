//! A message written while a turn runs, handed to the CLI on its stdin.
//!
//! The CLI keeps it and puts it in the conversation at the next tool boundary,
//! saying so with `command_lifecycle` under the uuid the line carried:
//! `started` is the only proof the model has it. One still waiting when the
//! turn ends is taken back with `cancel_async_message`, so that it is read once:
//! by this turn, or by the one the chat route opens for it. The uuid is kept
//! with the waiting message, so a server that restarts asks the CLI.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
use topics_server_chat::api::{model_words, SteerItem, SteerOutcome, SteerTarget, TurnSteer};
use topics_server_core::js;

use super::Inner;
use crate::api::AbortReason;

/// How long the CLI has to answer a take-back.
const TAKE_BACK_WAIT: Duration = Duration::from_secs(5);

/// What the CLI said of a line it was given: `(uuid, state)`.
pub(crate) type Lifecycle = (String, String);

/// The messages on the CLI's stdin that it has not said it read.
type Written = Arc<Mutex<HashMap<String, SteerItem>>>;

fn lock(written: &Written) -> MutexGuard<'_, HashMap<String, SteerItem>> {
    written.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Where a message goes once the CLI is done with it.
enum Fate {
    /// The turn of this server: its queue in the chat.
    Live(SteerTarget),
    /// A turn adopted after a restart: no queue of this process holds it.
    Adopted,
}

/// The steering of one send, from its line on stdin to the end of its turn.
pub(super) struct Steering {
    steer: TurnSteer,
    fate: Fate,
    session_key: String,
    written: Written,
    said: UnboundedReceiver<Lifecycle>,
}

impl Steering {
    fn listen(inner: &Arc<Inner>, id: u64) -> Option<UnboundedReceiver<Lifecycle>> {
        let (tx, said) = unbounded_channel();
        inner.with(id, |_, rec| rec.lifecycle = Some(tx))?;
        Some(said)
    }

    /// Opens the chat to messages for the turn just written on `id`.
    pub(super) fn open(inner: &Arc<Inner>, key: &str, id: u64) -> Option<Self> {
        let steer = inner.deps.host.turn_steer()?;
        let said = Self::listen(inner, id)?;
        let target = steer.open(key);
        let written = Written::default();
        let (engine, sent) = (Arc::downgrade(inner), written.clone());
        let (chat, session) = (steer.clone(), key.to_owned());
        steer.forward_to(
            &target,
            Arc::new(move |item: SteerItem| {
                let (engine, chat, session) = (engine.clone(), chat.clone(), session.clone());
                let uuid = uuid::Uuid::new_v4().to_string();
                // Listed here, under the queue's lock: a turn that ends from now on takes it back and
                // does not hand it to the next one.
                lock(&sent).insert(uuid.clone(), item.clone());
                Box::new(move || {
                    let Some(engine) = engine.upgrade() else { return };
                    let line = json!({ "type": "user", "uuid": uuid, "message": { "role": "user", "content": model_words(&item) } });
                    // Kept with the message before the CLI has it: a server that dies from here on asks the CLI.
                    chat.written(&session, &item, &uuid);
                    engine.with(id, |_, rec| rec.pp.io.write_stdin(&format!("{}\n", js::stringify(&line)), None));
                })
            }),
        );
        Some(Self { steer, fate: Fate::Live(target), session_key: key.to_owned(), written, said })
    }

    /// The turn adopted after a restart: what the last server wrote on stdin is
    /// still the CLI's, and its journal says what it did with it. `None` when it
    /// left nothing.
    pub(super) fn resume(inner: &Arc<Inner>, key: &str, id: u64) -> Option<Self> {
        let steer = inner.deps.host.turn_steer()?;
        let carried = steer.claim(key);
        if carried.is_empty() {
            return None;
        }
        let said = Self::listen(inner, id)?;
        let written = Arc::new(Mutex::new(carried.into_iter().collect()));
        Some(Self { steer, fate: Fate::Adopted, session_key: key.to_owned(), written, said })
    }

    /// The next thing the CLI said of one of the lines. Pends once the record is gone.
    pub(super) async fn next(&mut self) -> Lifecycle {
        match self.said.recv().await {
            Some(said) => said,
            None => std::future::pending().await,
        }
    }

    /// The CLI does not have it: the chat sends it.
    fn take_back(&self, item: SteerItem) {
        match &self.fate {
            Fate::Live(target) => self.steer.take_back(target, &item.id),
            Fate::Adopted => self.steer.settled(&self.session_key, &[item], SteerOutcome::Returned),
        }
    }

    pub(super) fn heard(&mut self, (uuid, state): Lifecycle) {
        match state.as_str() {
            "started" | "completed" => {
                let item = lock(&self.written).remove(&uuid);
                if let Some(item) = item {
                    self.steer.taken(&self.session_key, &[item]);
                }
            }
            // Out of the CLI's queue unread: the queue of the chat has it again.
            "cancelled" | "discarded" => {
                let item = lock(&self.written).remove(&uuid);
                if let Some(item) = item {
                    self.take_back(item);
                }
            }
            _ => {}
        }
    }

    /// The turn is over. `stopped`: how, when it did not end by itself.
    pub(super) async fn close(mut self, inner: &Arc<Inner>, id: u64, stopped: Option<AbortReason>) {
        // From here what is written is only waited for: a later message goes back to the chat.
        if let Fate::Live(target) = &self.fate {
            self.steer.seal(target);
        }
        while let Ok(said) = self.said.try_recv() {
            self.heard(said);
        }
        let by_person = stopped == Some(AbortReason::User);
        // A child that outlives this server still holds its queue.
        let cut = stopped == Some(AbortReason::ServerShutdown);
        let is_alive = || inner.with(id, |_, rec| rec.pp.alive) == Some(true);
        if stopped.is_none() && is_alive() {
            let asked: Vec<String> = lock(&self.written).keys().cloned().collect();
            for uuid in &asked {
                let line = json!({ "type": "control_request", "request_id": format!("take-back-{uuid}"), "request": { "subtype": "cancel_async_message", "message_uuid": uuid } });
                inner.with(id, |_, rec| rec.pp.io.write_stdin(&format!("{}\n", js::stringify(&line)), None));
            }
            let answered = tokio::time::timeout(TAKE_BACK_WAIT, async {
                while !lock(&self.written).is_empty() {
                    let Some(said) = self.said.recv().await else { return };
                    self.heard(said);
                }
            });
            let _ = answered.await;
        }
        // Still unanswered: a child that died never read it (`started` says so
        // before the model is called); a live one that says nothing may have.
        let alive = is_alive();
        let unanswered = !lock(&self.written).is_empty();
        if unanswered && !by_person && !cut && !alive {
            let left: Vec<SteerItem> = lock(&self.written).drain().map(|(_, item)| item).collect();
            left.into_iter().for_each(|item| self.take_back(item));
        }
        match &self.fate {
            Fate::Live(target) => {
                let may_have_it = unanswered && (cut || (stopped.is_none() && alive));
                self.steer.close(target, by_person, may_have_it);
            }
            Fate::Adopted if by_person => {
                let left: Vec<SteerItem> = lock(&self.written).values().cloned().collect();
                self.steer.settled(&self.session_key, &left, SteerOutcome::Held);
            }
            Fate::Adopted => {}
        }
    }
}

/// A `command_lifecycle` line, for the send that is listening.
pub(super) fn lifecycle_of(event: &Value) -> Option<Lifecycle> {
    if event["type"] != "command_lifecycle" {
        return None;
    }
    Some((event["command_uuid"].as_str()?.to_owned(), event["state"].as_str()?.to_owned()))
}
