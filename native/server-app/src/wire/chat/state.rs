//! The stateful services of `native/server-chat`, put in the registry once.
//!
//! `Mutex<TurnLedger>`, `TurnSteer`, `TurnBodyFlushers`, `TurnEnded`,
//! `HeldTurns`, `StrayAnswers`, `PermissionBridge`, `KeptPartials`,
//! `NativeChatLocks`, `HumanHoldEvents` (of `server-shared`, which keeps none of
//! its own) and [`TurnEnds`].

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};
use topics_server_chat::api::{
    HeldTurns, KeptPartials, PermissionBridge, StrayAnswers, TurnBodyFlushers, TurnEnded, TurnLedger, TurnSource, TurnState, TurnSteer,
};
use topics_server_chat::ports::{HoldChange, HumanHold};
use topics_server_chat::resume::native_chat_lock::NativeChatLocks;
use topics_server_core::js::now_ms;
use topics_server_shared::ports::SystemClock;
use topics_server_shared::server::human_hold_events::{HumanHoldChange, HumanHoldEvents};

use crate::App;

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// An id unique in this process and across restarts.
pub(crate) fn new_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!("{:x}-{:x}-{:x}", now_ms(), std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

/// Sessions whose end stays readable (`MAX_ENTRIES` of the registry in Bun).
const MAX_ENDS: usize = 200;

#[derive(Default)]
struct Ends {
    by_session: HashMap<String, Deposited>,
    order: VecDeque<String>,
}

struct Deposited {
    info: Value,
    at: i64,
    taken: bool,
}

/// `providers/turn-end-registry.ts`: the last end of each session's turn, with
/// when it was deposited. Kept in memory: after a restart there is none.
#[derive(Default)]
pub(crate) struct TurnEnds(Mutex<Ends>);

impl TurnEnds {
    pub fn record(&self, session_key: &str, info: Value) {
        if session_key.is_empty() {
            return;
        }
        let mut ends = lock(&self.0);
        ends.order.retain(|k| k != session_key);
        ends.order.push_back(session_key.to_string());
        ends.by_session.insert(session_key.to_string(), Deposited { info, at: now_ms(), taken: false });
        while ends.order.len() > MAX_ENDS {
            if let Some(oldest) = ends.order.pop_front() {
                ends.by_session.remove(&oldest);
            }
        }
    }

    /// Reads and consumes: a headless driver's own end.
    pub fn take(&self, session_key: &str) -> Option<Value> {
        let mut ends = lock(&self.0);
        let end = ends.by_session.get_mut(session_key).filter(|end| !end.taken)?;
        end.taken = true;
        Some(end.info.clone())
    }

    /// The end and when, left where it is.
    pub fn read(&self, session_key: &str) -> Option<(Value, i64)> {
        lock(&self.0).by_session.get(session_key).filter(|end| !end.taken).map(|end| (end.info.clone(), end.at))
    }

    /// The last end, even one its own driver took already: for who followed that turn too.
    pub fn last(&self, session_key: &str) -> Option<(Value, i64)> {
        lock(&self.0).by_session.get(session_key).map(|end| (end.info.clone(), end.at))
    }
}

/// Who waits for a person is told to the shared events of the server.
struct Hold(Arc<HumanHoldEvents>);

impl HumanHold for Hold {
    fn changed(&self, change: HoldChange) {
        self.0.emit_human_hold_change(&HumanHoldChange {
            session_key: change.session_key,
            phase: if change.held { "held" } else { "released" },
            source: change.source,
            id: change.id,
            text: change.text,
        });
    }
}

/// Sets who holds a session's turn open and tells the windows when it changed.
pub(crate) fn set_turn(app: &App, session_key: &str, source: TurnSource, on: bool) {
    let Some(ledger) = app.services.find::<Mutex<TurnLedger>>() else { return };
    let changed = lock(&ledger).set(session_key, source, on);
    if let Some(state) = changed {
        announce_turn(app, &state);
    }
}

pub(crate) fn announce_turn(app: &App, state: &TurnState) {
    let mut frame = state.to_json();
    if let Some(frame) = frame.as_object_mut() {
        frame.insert("type".into(), json!("turn:state"));
    }
    app.ctx.events.publish(frame);
}

pub(super) fn install(app: &Arc<App>) {
    let boot = new_id();
    app.services.put(Arc::new(Mutex::new(TurnLedger::new(boot))));
    app.services.put(Arc::new(TurnSteer::new(Arc::new(now_ms), Arc::new(new_id))));
    app.services.put(Arc::new(TurnBodyFlushers::default()));
    app.services.put(Arc::new(TurnEnded::default()));
    app.services.put(Arc::new(HeldTurns::default()));
    app.services.put(Arc::new(StrayAnswers::default()));
    let holds = Arc::new(HumanHoldEvents::new(Arc::new(SystemClock)));
    app.services.put(holds.clone());
    app.services.put(Arc::new(PermissionBridge::new(Arc::new(Hold(holds)))));
    app.services.put(Arc::new(KeptPartials::default()));
    app.services.put(Arc::new(NativeChatLocks::default()));
    app.services.put(Arc::new(TurnEnds::default()));
}
