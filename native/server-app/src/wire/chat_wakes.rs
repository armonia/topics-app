//! One door for the wakes of a chat that waits: a mail, a pull request, a file or
//! a process (`server/mail/waits/chat-wake.ts` and its wiring in
//! `boot/reattach.ts`). The rounds come back every few seconds with every wake
//! still owed, so whoever cannot take one now is told before the chat route is.

use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex, OnceLock, PoisonError, Weak};
use std::time::{Duration, Instant};

use axum::Router;
use topics_server_attention::api::{mark_wakes_delivered, wake_batch};
use topics_server_attention::post::chat_door::{wake_through_router, Ask, ChatState};
use topics_server_attention::post::waits::wake::{refused_lately, ChatWakeTarget, Wake};
use topics_server_chat::api::TurnLedger;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{Caller, Ctx, Role};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::quiet_mode::quiet_skip;

use crate::App;

/// The name Bun gives to every wake at `whenResumeAllowed`.
const WAKES: &str = "chat wakes (owed answers, process exits, mail, sub-agents, card outcomes, goals)";

/// How long a chat whose provider is not connected is left alone.
const UNAVAILABLE_PAUSE: Duration = Duration::from_secs(60);

#[derive(Default)]
struct ChatWakes {
    /// Every area's routes, for the in-process wake.
    routes: OnceLock<Router<Ctx>>,
    /// The chats a wake is on its way to, until its turn ends. One at a time per
    /// chat: a second one, of the same wait or of another, could only be refused.
    delivering: Mutex<HashSet<String>>,
    /// The chats the route answered 503 for, with the moment to try again: the
    /// rounds would otherwise post every wake owed every few seconds.
    paused: Mutex<HashMap<String, Instant>>,
}

impl ChatWakes {
    fn pause(&self, session_key: &str) {
        self.paused.lock().unwrap_or_else(PoisonError::into_inner).insert(session_key.to_string(), Instant::now() + UNAVAILABLE_PAUSE);
    }

    fn is_paused(&self, session_key: &str) -> bool {
        let mut paused = self.paused.lock().unwrap_or_else(PoisonError::into_inner);
        paused.retain(|_, until| *until > Instant::now());
        paused.contains_key(session_key)
    }
}

/// Frees the chat however its wake ends.
struct Delivering(Arc<ChatWakes>, String);

impl Delivering {
    fn start(wakes: &Arc<ChatWakes>, session_key: &str) -> Option<Self> {
        let first = wakes.delivering.lock().unwrap_or_else(PoisonError::into_inner).insert(session_key.to_string());
        first.then(|| Self(wakes.clone(), session_key.to_string()))
    }
}

impl Drop for Delivering {
    fn drop(&mut self) {
        self.0.delivering.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.1);
    }
}

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(ChatWakes::default()));
}

/// What the chat route answers 409 `stream_in_flight` for: a stream, or a turn
/// the ledger holds open (one the CLI started, one the boot is picking up).
fn is_busy(app: &App, session_key: &str) -> bool {
    app.services.find::<PromptService>().is_some_and(|p| p.streams().is_streaming(session_key).is_some())
        || app.services.find::<Mutex<TurnLedger>>().is_some_and(|l| l.lock().unwrap_or_else(PoisonError::into_inner).is_open(session_key, &[]))
}

/// The provider of the chat is out of quota or down: the wake waits for it.
fn provider_held(app: &App, session_key: &str) -> bool {
    let Some(holds) = app.services.find::<ProviderHolds>() else { return false };
    let key = session_key.to_string();
    let pinned = app.ctx.db.read_blocking(move |db| db.query_row("SELECT provider FROM topics WHERE session_key = ?", [key], |r| r.get::<_, Option<String>>(0)).optional());
    let provider = pinned
        .ok()
        .flatten()
        .flatten()
        .filter(|p| !p.is_empty())
        .or_else(|| app.services.find::<Registry>()?.default_name())
        .unwrap_or_else(|| "claude-code".into());
    holds.is_provider_held(&provider, holds.now())
}

/// `ask` of the server while it runs; `closing` once it is gone.
fn asked(app: &Weak<App>, closing: bool, ask: fn(&App, &str) -> bool) -> Ask {
    let app = app.clone();
    Arc::new(move |key: &str| app.upgrade().map_or(closing, |app| ask(&app, key)))
}

/// One turn in a chat that `open` says may take one, where Bun allows a resume:
/// not on a quiet copy, only on the primary. `Retry` leaves the wake owed.
pub(crate) async fn wake_chat(app: &Arc<App>, target: &ChatWakeTarget, open: Ask) -> Wake {
    let session_key = target.owner_id.as_str();
    if quiet_skip(WAKES, &topics_server_shared::api::process_env()) || app.services.find::<PrimaryRole>().is_some_and(|role| !role.is_primary()) {
        return Wake::Retry;
    }
    if !open(session_key) {
        return Wake::Gone;
    }
    let wakes = app.services.get::<ChatWakes>();
    let Some(_delivering) = Delivering::start(&wakes, session_key) else { return Wake::Retry };
    // Asked before the place on the machine: a chat that cannot take the turn must not hold one.
    if wakes.is_paused(session_key) || is_busy(app, session_key) || provider_held(app, session_key) || refused_lately(session_key) {
        return Wake::Retry;
    }
    // Read under the hold on the chat: this message takes every wake the chat is owed.
    let (session, id, text) = (session_key.to_string(), target.id.clone(), target.wake_text.clone().unwrap_or_default());
    let batch = match app.ctx.db.write(move |db| wake_batch(db, &session, &id, &text)).await {
        Ok(Some(batch)) => batch,
        Ok(None) => return Wake::Done,
        Err(error) => {
            eprintln!("[wake] the wakes owed to {session_key} were not read: {error}");
            return Wake::Retry;
        }
    };
    // Over the machine ceiling the wake stays owed, its place in line kept.
    if !super::turn_ceiling::take_place(app, session_key) {
        return Wake::Retry;
    }
    let weak = Arc::downgrade(app);
    let pauses = wakes.clone();
    let chat = ChatState { open, busy: asked(&weak, true, is_busy), provider_held: asked(&weak, true, provider_held), unavailable: Arc::new(move |key| pauses.pause(key)) };
    let routes = wakes.routes.get_or_init(|| super::chat_api::turn::own_routes(app)).clone();
    let owner = Caller { role: Some(Role::Owner), address: Ipv4Addr::LOCALHOST.into(), via_tunnel: false, ..Caller::unknown() };
    let message = ChatWakeTarget { id: batch.ids.join(","), owner_id: target.owner_id.clone(), wake_text: Some(batch.text) };
    let verdict = wake_through_router(routes, app.ctx.clone(), owner, chat, &message).await;
    if verdict == Wake::Done {
        // The one asked for is marked by whoever asked; the ones it took along, here.
        let taken: Vec<String> = batch.ids.into_iter().filter(|id| *id != target.id).collect();
        if let Err(error) = app.ctx.db.write(move |db| mark_wakes_delivered(db, &taken)).await {
            eprintln!("[wake] the wakes sent to {} were not marked: {error}", target.owner_id);
        }
    }
    verdict
}

/// Every request to the chat route by a wake goes through `count` first.
#[cfg(test)]
pub(crate) fn count_posts(app: &Arc<App>, count: Arc<std::sync::atomic::AtomicUsize>) {
    use axum::extract::Request;
    use axum::middleware::{from_fn, Next};
    let counted = from_fn(move |request: Request, next: Next| {
        count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        next.run(request)
    });
    let routes = super::chat_api::turn::own_routes(app).layer(counted);
    assert!(app.services.get::<ChatWakes>().routes.set(routes).is_ok(), "a wake went out before the count");
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use axum::routing::post;
    use topics_server_shared::server::turn_ceiling::{turn_ceiling_defaults, TurnCeiling, TurnCeilingHost};
    use topics_server_shared::server::turn_ceiling_door::TurnDoor;

    use super::*;

    struct Idle;

    impl TurnCeilingHost for Idle {
        fn now_ms(&self) -> i64 {
            0
        }
        fn active_sessions(&self) -> Vec<String> {
            Vec::new()
        }
        fn load_per_core(&self) -> Option<f64> {
            None
        }
    }

    /// A machine with one place, and nobody on it.
    fn one_place(app: &App) -> Arc<TurnCeiling> {
        let ceiling = Arc::new(TurnCeiling::new(Arc::new(Idle), turn_ceiling_defaults(1, Some("1"))));
        app.services.swap(Arc::new(TurnDoor::new(Some(ceiling.clone()), app.ctx.data_dir.join("held-turns.json"))));
        ceiling
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_wake_just_refused_as_busy_takes_no_place_on_the_machine() {
        let app = crate::wire::nodes::test_app("wake-refused");
        let busy = Router::new().route("/api/chat", post(|| async { (StatusCode::CONFLICT, r#"{"code":"stream_in_flight"}"#) }));
        assert!(app.services.get::<ChatWakes>().routes.set(busy).is_ok());
        let target = ChatWakeTarget { id: "wake-refused".into(), owner_id: "topic:w".into(), wake_text: Some("hi".into()) };
        let wake = || wake_chat(&app, &target, Arc::new(|_: &str| true));

        // The first one is posted: it takes the place, and is refused.
        let asked = one_place(&app);
        assert_eq!(wake().await, Wake::Retry);
        assert!(asked.full().is_some());
        // The next round finds the machine free again, and leaves it so; another wait of the chat too.
        let left = one_place(&app);
        assert_eq!(wake().await, Wake::Retry);
        let other = ChatWakeTarget { id: "wake-other".into(), ..target.clone() };
        assert_eq!(wake_chat(&app, &other, Arc::new(|_: &str| true)).await, Wake::Retry);
        assert_eq!(left.full(), None);
    }
}
