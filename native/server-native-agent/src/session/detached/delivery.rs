//! The delivery watch of a detached turn: a journal that stays empty means the
//! host never got its spec.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::json;

use super::{lock, Follow};

/// DELIVERY OF A TURN IS PROVED BY ITS JOURNAL (`detached-turn.ts`): the host
/// writes `start` as soon as it reads its spec, so a journal still empty means
/// the spec never reached it, or the host is not reading. After each of the
/// broker's first answers the spec is written again; after `DELIVERY_ROUNDS` the
/// turn is run once more in a process of its own, then closed with
/// `NEVER_STARTED_MESSAGE`. A turn silent because it works has written `start`.
const DELIVERY_ROUNDS: u32 = 3;
pub(super) const FIRST_BYTE_MS: f64 = 30_000.0;
pub const NEVER_STARTED_MESSAGE: &str =
    "The turn never started: the process that runs it did not answer, not even after a second try. Your message is still here: send it again.";

/// A name no other spawn of a turn has: this process, the moment, a counter.
pub(super) fn delivery_id() -> String {
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!("{}-{now}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed))
}

impl Follow {
    /// Ends the follow of a turn that never ran, without telling the handler.
    pub(super) fn give_up(&self) {
        self.close(None, true);
    }

    fn heard_nothing(&self) -> bool {
        lock(&self.bytes).consumed == 0
    }

    /// Ends a turn whose host has said nothing yet; `false` once it has.
    pub(super) fn abort_unheard(&self, cause: &str) -> bool {
        let turn_end = json!({ "end": "cancelled", "cause": cause });
        {
            let mut bytes = lock(&self.bytes);
            if self.is_settled() || bytes.consumed != 0 {
                return false;
            }
            bytes.reader.state.terminal = Some(json!({ "e": "aborted", "m": { "turnEnd": turn_end } }));
        }
        if let Some(handler) = &self.handler {
            handler.event("onAborted", vec![json!({ "result": "", "turnEnd": turn_end })]);
        }
        self.finish(None);
        true
    }

    /// Watches the journal until its first byte; `resend` is the spec to write again.
    pub(super) fn watch_delivery(self: &Arc<Self>, every: Duration, resend: Option<String>) {
        let follow = Arc::downgrade(self);
        let task = self.runtime.spawn(async move {
            let mut answers = 0;
            loop {
                tokio::time::sleep(every).await;
                let Some(follow) = follow.upgrade() else { return };
                let Some(owner) = follow.owner.upgrade() else { return };
                if follow.is_settled() || !follow.heard_nothing() {
                    return;
                }
                // It also re-attaches a socket that lost this session, replaying the journal.
                let attached = match owner.broker.attach_whole(&follow.id, 0, Some(1)).await {
                    Ok(attached) => attached,
                    Err(e) => {
                        eprintln!("[native-detached] {}: could not look at the turn's journal: {e}", follow.id);
                        continue;
                    }
                };
                // The replay arrives before the answer: still nothing means an empty journal.
                if follow.is_settled() || !follow.heard_nothing() {
                    return;
                }
                answers += 1;
                if attached.missing || !attached.alive || answers >= DELIVERY_ROUNDS {
                    match resend {
                        Some(_) => follow.give_up(),
                        // Nobody here has the spec: the turn can only be closed.
                        None => follow.finish(attached.exit_code),
                    }
                    return;
                }
                let again = if resend.is_some() { ", sending it its spec again" } else { "" };
                eprintln!("[native-detached] {}: the turn's journal is still empty{again}", follow.id);
                if let Some(line) = &resend {
                    if let Err(e) = owner.broker.write(&follow.id, line) {
                        eprintln!("[native-detached] {}: could not send the spec: {e}", follow.id);
                    }
                }
            }
        });
        *lock(&self.undo.delivery) = Some(task.abort_handle());
    }
}
