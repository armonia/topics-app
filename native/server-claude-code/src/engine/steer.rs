//! A message written while a turn runs, handed to the CLI on its stdin.
//!
//! The CLI keeps it and puts it in the conversation at the next tool boundary,
//! saying so with `command_lifecycle` under the uuid the line carried:
//! `started` is the only proof the model has it. One still waiting when the
//! turn ends is taken back with `cancel_async_message`, so that it is read once:
//! by this turn, or by the one the chat route opens for it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
use topics_server_chat::api::{SteerItem, SteerTarget, TurnSteer};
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

/// The steering of one send, from its line on stdin to the end of its turn.
pub(super) struct Steering {
    steer: TurnSteer,
    target: SteerTarget,
    session_key: String,
    written: Written,
    said: UnboundedReceiver<Lifecycle>,
}

impl Steering {
    /// Opens the chat to messages for the turn just written on `id`.
    pub(super) fn open(inner: &Arc<Inner>, key: &str, id: u64) -> Option<Self> {
        let steer = inner.deps.host.turn_steer()?;
        let (tx, said) = unbounded_channel();
        inner.with(id, |_, rec| rec.lifecycle = Some(tx))?;
        let target = steer.open(key);
        let written = Written::default();
        let (engine, sent) = (Arc::downgrade(inner), written.clone());
        steer.forward_to(
            &target,
            Arc::new(move |item: SteerItem| {
                let Some(engine) = engine.upgrade() else { return };
                let uuid = uuid::Uuid::new_v4().to_string();
                let line = json!({ "type": "user", "uuid": uuid, "message": { "role": "user", "content": item.text } });
                lock(&sent).insert(uuid, item);
                engine.with(id, |_, rec| rec.pp.io.write_stdin(&format!("{}\n", js::stringify(&line)), None));
            }),
        );
        Some(Self { steer, target, session_key: key.to_owned(), written, said })
    }

    /// The next thing the CLI said of one of the lines. Pends once the record is gone.
    pub(super) async fn next(&mut self) -> Lifecycle {
        match self.said.recv().await {
            Some(said) => said,
            None => std::future::pending().await,
        }
    }

    pub(super) fn heard(&mut self, (uuid, state): Lifecycle) {
        match state.as_str() {
            "started" | "completed" => {
                if let Some(item) = lock(&self.written).remove(&uuid) {
                    self.steer.taken(&self.session_key, &[item]);
                }
            }
            // Out of the CLI's queue unread: the queue of the chat has it again.
            "cancelled" | "discarded" => {
                if let Some(item) = lock(&self.written).remove(&uuid) {
                    self.steer.take_back(&self.target, &item.id);
                }
            }
            _ => {}
        }
    }

    /// The turn is over. `stopped`: how, when it did not end by itself.
    pub(super) async fn close(mut self, inner: &Arc<Inner>, id: u64, stopped: Option<AbortReason>) {
        while let Ok(said) = self.said.try_recv() {
            self.heard(said);
        }
        let by_person = stopped == Some(AbortReason::User);
        // A child that outlives this server still holds its queue.
        let cut = stopped == Some(AbortReason::ServerShutdown);
        if stopped.is_none() {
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
        let alive = inner.with(id, |_, rec| rec.pp.alive) == Some(true);
        let unanswered = !lock(&self.written).is_empty();
        if unanswered && !by_person && !cut && !alive {
            for item in lock(&self.written).values() {
                self.steer.take_back(&self.target, &item.id);
            }
        }
        let may_have_it = unanswered && (cut || (stopped.is_none() && alive));
        self.steer.close(&self.target, by_person, may_have_it);
    }
}

/// A `command_lifecycle` line, for the send that is listening.
pub(super) fn lifecycle_of(event: &Value) -> Option<Lifecycle> {
    if event["type"] != "command_lifecycle" {
        return None;
    }
    Some((event["command_uuid"].as_str()?.to_owned(), event["state"].as_str()?.to_owned()))
}
