//! The pull request waits (`boot/dispatch-prep.ts`): `server-review` keeps the
//! state, `server-attention` wakes the chat through the server's own routes.
//!
//! Armed at boot, and again (a no-op) when the routes ask about their doors.

use std::future::Future;
use std::net::Ipv4Addr;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use axum::Router;
use topics_server_attention::api::{ChatWakeTarget, Wake};
use topics_server_attention::post::chat_door::wake_through_router;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{Caller, Ctx, Db, Role};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_review::api::ci::{GhPrReader, PrWaits};
use topics_server_review::ports::ci::{Chats, Got, Wake as Woken};
use topics_server_shared::server::quiet_mode::quiet_skip;

use crate::App;

const WAKES: &str = "chat wakes (owed answers, process exits, mail, sub-agents, card outcomes, goals)";

pub(super) struct Door {
    app: Weak<App>,
    db: Db,
    /// Every area's routes, for the in-process wake.
    routes: OnceLock<Router<Ctx>>,
}

pub(super) fn quiet(what: &str) -> bool {
    quiet_skip(what, &topics_server_shared::api::process_env())
}

/// A chat that exists and is not archived.
fn open_in(db: &Db, session_key: &str) -> Result<bool, String> {
    let key = session_key.to_string();
    db.read_blocking(move |db| db.query_row("SELECT archived FROM topics WHERE session_key = ?", [key], |r| r.get::<_, Option<i64>>(0)).optional())
        .map(|row| row.is_some_and(|archived| archived.unwrap_or(0) == 0))
        .map_err(|error| error.to_string())
}

impl Door {
    pub(super) fn new(app: &Arc<App>) -> Self {
        Self { app: Arc::downgrade(app), db: app.ctx.db.clone(), routes: OnceLock::new() }
    }

    /// One turn in a chat `is_open` says may take one, through the server's own routes.
    pub(super) async fn wake(&self, target: ChatWakeTarget, is_open: fn(&Db, &str) -> bool) -> Wake {
        let Some(app) = self.app.upgrade() else { return Wake::Retry };
        if quiet(WAKES) || app.services.find::<PrimaryRole>().is_some_and(|role| !role.is_primary()) {
            return Wake::Retry;
        }
        let routes = self.routes.get_or_init(|| crate::wire::chat_api::turn::own_routes(&app)).clone();
        let owner = Caller { role: Some(Role::Owner), address: Ipv4Addr::LOCALHOST.into(), via_tunnel: false, ..Caller::unknown() };
        let db = self.db.clone();
        let open = Arc::new(move |key: &str| is_open(&db, key));
        // Over the machine ceiling the wake stays owed, its place in line kept.
        if open(&target.owner_id) && !crate::wire::turn_ceiling::take_place(&app, &target.owner_id) {
            return Wake::Retry;
        }
        wake_through_router(routes, app.ctx.clone(), owner, open, &target).await
    }

    async fn turn(&self, target: ChatWakeTarget) -> Woken {
        // A wake that cannot read the chat is told "gone" by nobody: it retries.
        match self.wake(target, |db, key| open_in(db, key).unwrap_or(true)).await {
            Wake::Done => Woken::Done,
            Wake::Retry => Woken::Retry,
            Wake::Gone => Woken::Gone,
        }
    }
}

type Boxed<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

impl Chats for Door {
    // A chat that cannot be read counts as open: a failure never cancels a wait.
    fn is_open<'s, 'k, 'z>(&'s self, session_key: &'k str) -> Boxed<'z, bool>
    where
        's: 'z,
        'k: 'z,
        Self: 'z,
    {
        Box::pin(async move { open_in(&self.db, session_key).unwrap_or(true) })
    }

    fn wake<'s, 'w, 'k, 't, 'z>(&'s self, wait_id: &'w str, session_key: &'k str, text: Option<&'t str>) -> Boxed<'z, Got<Woken>>
    where
        's: 'z,
        'w: 'z,
        'k: 'z,
        't: 'z,
        Self: 'z,
    {
        let target = ChatWakeTarget { id: wait_id.into(), owner_id: session_key.into(), wake_text: text.map(String::from) };
        Box::pin(async move { Ok(self.turn(target).await) })
    }
}

/// Puts [`PrWaits`] in the registry once, unless another area already did.
pub(in crate::wire::tasks_api) fn arm(app: &Arc<App>) {
    static ONCE: Mutex<()> = Mutex::new(());
    let _held = ONCE.lock().unwrap_or_else(|p| p.into_inner());
    // The rounds need the runtime: without one, nothing is installed.
    if app.services.find::<PrWaits>().is_some() || tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    let door = Door::new(app);
    let reader = GhPrReader { spawn: super::card::spawner(), cwd: app.root.to_string_lossy().into_owned() };
    // `onChanged` of Bun rereads the external waits, which `server-attention` does not have armed.
    let waits = Arc::new(PrWaits::new(app.ctx.db.clone(), Arc::new(reader), Arc::new(door), Arc::new(|_: &str| {})));
    app.services.put(waits.clone());
    if !quiet("pull request waits") {
        waits.start();
    }
}
