//! The pull request waits (`boot/dispatch-prep.ts`): `server-review` keeps the
//! state, `server-attention` wakes the chat through the server's own routes.
//!
//! Armed at boot, and again (a no-op) when the routes ask about their doors.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use topics_server_attention::api::{ChatWakeTarget, Wake};
use serde_json::Value;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::Db;
use topics_server_dispatcher::ports::{PortError, PortFuture, PortResult};
use topics_server_review::api::ci::{argv, repo_from_remote, GhPrReader, PrReader, PrSnapshot, PrWaits, Spawn, CALL_TIMEOUT_MS};
use topics_server_review::ports::ci::{Chats, Got, Wake as Woken};
use topics_server_shared::server::quiet_mode::quiet_skip;

use crate::App;

pub(super) struct Door {
    app: Weak<App>,
    db: Db,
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
        Self { app: Arc::downgrade(app), db: app.ctx.db.clone() }
    }

    /// One turn in a chat `is_open` says may take one, through the server's own routes.
    pub(super) async fn wake(&self, target: ChatWakeTarget, is_open: fn(&Db, &str) -> bool) -> Wake {
        let Some(app) = self.app.upgrade() else { return Wake::Retry };
        let db = self.db.clone();
        crate::wire::chat_wakes::wake_chat(&app, &target, Arc::new(move |key: &str| is_open(&db, key))).await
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
    // `onChanged`: the chat that waits reads its external waits again.
    let weak = Arc::downgrade(app);
    let changed = move |_: &str| {
        if let Some(app) = weak.upgrade() {
            crate::wire::attention::external_waits_changed(&app);
        }
    };
    let waits = Arc::new(PrWaits::new(app.ctx.db.clone(), Arc::new(reader), Arc::new(door), Arc::new(changed)));
    app.services.put(waits.clone());
    if !quiet("pull request waits") {
        waits.start();
    }
}

/// The dispatcher asks on every pass, GitHub once a minute for each pull request.
const CARD_PR_EVERY: Duration = Duration::from_secs(60);

type CardPrSeen = Mutex<HashMap<(String, i64), (Instant, Got<Option<PrSnapshot>>)>>;

/// The reader of the pull requests the cards wait for, with what it answered in the last minute.
pub(in crate::wire) struct CardPrReads {
    pub reader: Arc<dyn PrReader>,
    seen: CardPrSeen,
}

impl CardPrReads {
    pub fn new(reader: Arc<dyn PrReader>) -> Self {
        Self { reader, seen: Mutex::default() }
    }

    async fn read(&self, repo: &str, pr: i64) -> Got<Option<PrSnapshot>> {
        let key = (repo.to_string(), pr);
        let held = self.seen.lock().unwrap_or_else(|p| p.into_inner()).get(&key).filter(|(at, _)| at.elapsed() < CARD_PR_EVERY).map(|(_, got)| got.clone());
        if let Some(got) = held {
            return got;
        }
        // Failures are kept too: an unreachable GitHub is not asked harder.
        let got = self.reader.read(repo, pr).await;
        self.seen.lock().unwrap_or_else(|p| p.into_inner()).insert(key, (Instant::now(), got.clone()));
        got
    }
}

/// `HostPorts::read_card_pr`.
pub(in crate::wire) fn read_card_pr(app: Arc<App>, path: String, pr: i64) -> PortFuture<PortResult<Option<Value>>> {
    Box::pin(async move { card_pr(app, path, pr).await.map_err(PortError::new) })
}

async fn card_pr(app: Arc<App>, path: String, pr: i64) -> Got<Option<Value>> {
    let origin = super::card::spawner().run(&argv(&["git", "remote", "get-url", "origin"]), &path, CALL_TIMEOUT_MS).await;
    let Some(repo) = (origin.code == 0).then(|| repo_from_remote(&origin.out)).flatten() else { return Ok(None) };
    let cwd = app.root.to_string_lossy().into_owned();
    let reads = app.services.get_or_put(|| CardPrReads::new(Arc::new(GhPrReader { spawn: super::card::spawner(), cwd })));
    let found = reads.read(&repo, pr).await?;
    serde_json::to_value(found).map(Some).map_err(|e| e.to_string())
}
