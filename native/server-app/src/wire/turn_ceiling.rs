//! `server/boot/turn-ceiling-wiring.ts`: the server's machine ceiling on turns,
//! fed by the turns this server has open and said in the chats that wait. Off
//! with `TOPICS_MAX_ACTIVE_TURNS=0`, and on an e2e server, whose runner's load
//! is not what its turns are about.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError, Weak};

use serde_json::{json, Value};
use topics_server_chat::api::{TurnLedger, TurnSource};
use topics_server_chat_api::api::resend_held_chat;
use topics_server_core::js::now_ms;
use topics_server_fleet::machine::cpu::machine_cores;
use topics_server_fleet::machine::host::load_average;
use topics_server_prompt::service::PromptService;
use topics_server_shared::server::turn_ceiling::{machine_noun, turn_ceiling_defaults, TurnCeiling, TurnCeilingHost};
use topics_server_shared::server::turn_ceiling_door::{SendHeld, TurnDoor};

use crate::wire::chat_api::turn::Again;
use crate::App;

struct Host {
    app: Weak<App>,
    cores: usize,
}

impl TurnCeilingHost for Host {
    fn now_ms(&self) -> i64 {
        now_ms()
    }

    /// The route's streams and the turns the CLI opened by itself. A boot hold
    /// is not a turn.
    fn active_sessions(&self) -> Vec<String> {
        let Some(app) = self.app.upgrade() else { return Vec::new() };
        let mut open: HashSet<String> =
            app.services.find::<PromptService>().map(|p| p.streams().session_keys().into_iter().collect()).unwrap_or_default();
        if let Some(ledger) = app.services.find::<Mutex<TurnLedger>>() {
            let ledger = ledger.lock().unwrap_or_else(PoisonError::into_inner);
            for turn in ledger.snapshot().open {
                if ledger.sources_of(&turn.session_key).iter().any(|s| *s != TurnSource::Boot) {
                    open.insert(turn.session_key);
                }
            }
        }
        open.into_iter().collect()
    }

    fn load_per_core(&self) -> Option<f64> {
        // Windows reports a zero load average: not measured there, never a block.
        load_average().filter(|load| *load > 0.0).map(|load| load / self.cores.max(1) as f64)
    }

    /// From level 3 up self-started turns wait for the computer to cool.
    fn heat(&self) -> Option<String> {
        let hot = self.app.upgrade().is_some_and(|app| crate::wire::metering::heat::level(&app) >= 3);
        hot.then(|| "the computer is too hot".into())
    }

    fn on_queued(&self, session_key: &str, queued: bool) {
        println!("[turn-ceiling] {session_key}: {}", if queued { "waits its place" } else { "starts" });
        if let Some(app) = self.app.upgrade() {
            app.ctx.events.publish(queued_frame(session_key, queued));
        }
    }
}

pub(crate) fn queued_frame(session_key: &str, queued: bool) -> Value {
    json!({ "type": "turn:queued", "sessionKey": session_key, "queued": queued, "machine": machine_noun() })
}

pub(super) fn install(app: &Arc<App>) {
    let asked = std::env::var("TOPICS_MAX_ACTIVE_TURNS").ok();
    let off = asked.as_deref().is_some_and(|v| v.trim() == "0") || std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1");
    let ceiling = (!off).then(|| {
        let cores = machine_cores();
        let host = Arc::new(Host { app: Arc::downgrade(app), cores });
        Arc::new(TurnCeiling::new(host, turn_ceiling_defaults(cores, asked.as_deref())))
    });
    let file = topics_server_core::dirs::state_dir(&app.root).join(".state/held-turns.json");
    app.services.put(Arc::new(TurnDoor::new(ceiling, file)));
}

pub(crate) fn door(app: &App) -> Option<Arc<TurnDoor>> {
    app.services.find::<TurnDoor>()
}

/// The sessions in line, for a window that has just connected.
pub(crate) fn queued_frames(app: &App) -> Vec<Value> {
    let ceiling = door(app).and_then(|d| d.ceiling().cloned());
    ceiling.map(|c| c.queued().iter().map(|key| queued_frame(key, true)).collect()).unwrap_or_default()
}

/// May a turn nobody typed start now? Takes the place when it may.
pub(crate) fn has_place(app: &App, session_key: &str) -> bool {
    door(app).and_then(|d| d.ceiling().cloned()).is_none_or(|c| c.try_admit(session_key))
}

/// The same for a caller that comes back by itself: it keeps the session's
/// place in line while it is away.
pub(crate) fn take_place(app: &App, session_key: &str) -> bool {
    let Some(ceiling) = door(app).and_then(|d| d.ceiling().cloned()) else { return true };
    if ceiling.try_admit(session_key) {
        return true;
    }
    if !ceiling.is_queued(session_key) {
        let place = ceiling.admit(session_key);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(place);
        }
    }
    false
}

/// Waits for a place if there is none. True when it had to wait.
pub(crate) async fn wait_place(app: &App, session_key: &str) -> bool {
    match door(app) {
        Some(door) => door.wait_place(session_key, || {}).await,
        None => false,
    }
}

/// Sends a held message through the chat route again, waiting out a busy chat.
pub(crate) fn held_sender(app: &Arc<App>) -> SendHeld {
    let app = Arc::downgrade(app);
    Arc::new(move |session_key, payload| {
        let app = app.clone();
        Box::pin(async move {
            let app = app.upgrade().ok_or("the server is closing")?;
            let runtime = tokio::runtime::Handle::current();
            let sending = runtime.clone().spawn_blocking(move || runtime.block_on(resend_held_chat(&Again(app), &session_key, &payload)));
            sending.await.map_err(|e| e.to_string())
        })
    })
}

/// The messages a restart found still in line.
pub(crate) fn restore_held(app: &Arc<App>) {
    if let Some(door) = door(app) {
        door.restore(held_sender(app));
    }
}
