//! The timers of the self-check (`server/boot/post-listen.ts`): every five
//! minutes the round (sample, "this Mac only" sweep, cures, ping of the dead
//! man's switch) and once a day the model's reading, on the primary only.
//!
//! The logic is `server-chat/src/checks`; `self_check/host.rs` answers what it
//! asks of the rest of the server. Both jobs run off the async threads, on a
//! database connection of their own: a round waits on proof commands and on the
//! network and must not hold the server's one writer meanwhile.

use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::Duration;

use tokio::runtime::Handle;
use tokio::time::{Instant, MissedTickBehavior};
use topics_server_chat::api::topics_check::{self, parse_settings, Sample, TopicsCheckSettings, FIRST_ROUND_DELAY_MS, SAMPLE_INTERVAL_MS};
use topics_server_chat::api::topics_check_daily::{run_daily, CHECK_EVERY_MS, FIRST_CHECK_DELAY_MS};
use topics_server_chat::api::Cures;
use topics_server_core::js;
use topics_server_core::rusqlite::{Connection, OpenFlags, OptionalExtension};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_providers::api::Provider;
use topics_server_providers::registry::registry::Registry;
use topics_server_shared::api::{process_env, Env};
use topics_server_shared::server::boot_timer_delay::boot_timer_delay;
use topics_server_shared::server::quiet_mode::quiet_skip;

use crate::App;

mod host;
#[cfg(test)]
mod tests;

const ROUND: &str = "self-check round (dead man's switch ping)";
const DAILY: &str = "daily self-check model reading";
/// How often a server that does not hold the lease looks again.
const LEASE_LOOK: Duration = Duration::from_secs(5);

/// The connected provider, read when asked.
type ProviderNow = Arc<dyn Fn() -> Option<Arc<dyn Provider>> + Send + Sync>;

/// What the boot decides from the environment, and what a test replaces.
#[derive(Clone)]
struct Setup {
    /// `TOPICS_E2E=1`: the round measures, and changes no card and pays no model.
    e2e: bool,
    /// Quiet copy: no round (it would ping the switch of the primary).
    round_off: bool,
    daily_off: bool,
    /// Epoch milliseconds now.
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    provider: ProviderNow,
    first_round: Duration,
    first_daily: Duration,
}

impl Setup {
    fn of(app: &Arc<App>, env: &Env) -> Self {
        let e2e = env.get("TOPICS_E2E").is_some_and(|v| v == "1");
        let delay = |ms: i64| Duration::from_millis(boot_timer_delay(ms as f64, env) as u64);
        let weak = Arc::downgrade(app);
        Setup {
            e2e,
            round_off: quiet_skip(ROUND, env),
            daily_off: e2e || quiet_skip(DAILY, env),
            clock: Arc::new(js::now_ms),
            provider: Arc::new(move || weak.upgrade()?.services.find::<Registry>()?.try_get(None)),
            first_round: delay(FIRST_ROUND_DELAY_MS),
            first_daily: delay(FIRST_CHECK_DELAY_MS),
        }
    }
}

/// A connection of its own on the server's database.
fn own_connection(app: &App) -> Result<Connection, String> {
    let path = app.ctx.db.read_blocking(|c| Ok(c.path().map(str::to_string))).map_err(|e| e.to_string())?.filter(|p| !p.is_empty()).ok_or("the database has no path")?;
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
    db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
    Ok(db)
}

fn settings_of(db: &Connection) -> Result<TopicsCheckSettings, String> {
    let raw: Option<Option<String>> = db.query_row("SELECT topics_check_json FROM app_settings WHERE id = 1", [], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    Ok(parse_settings(raw.flatten().as_deref()))
}

/// One round of five minutes.
fn round(app: &Arc<App>, setup: &Setup, runtime: &Handle, cures: &mut Cures) -> Result<(), String> {
    let db = own_connection(app)?;
    let settings = settings_of(&db)?;
    let host = host::Host::new(app.clone(), setup.clone(), runtime.clone());
    let now = (setup.clock)();
    let mut cure = |sample: &Sample, s: &TopicsCheckSettings| {
        // The cures change real cards: the e2e server keeps them off.
        if setup.e2e {
            return Ok(Vec::new());
        }
        // A step of the same round: a pin born after boot is judged within minutes.
        if let Err(error) = host.stay_local_sweep(&db) {
            eprintln!("[topics-check] stay-local sweep failed: {error}");
        }
        cures.run(&db, &host.with_db(&db), sample, &s.thresholds, &s.investigation)
    };
    topics_check::tick(&db, now, &settings, &host, Some(&mut cure)).map(drop)
}

/// One look for the daily reading: it claims the day, so only one of them asks.
fn daily(app: &Arc<App>, setup: &Setup, runtime: &Handle) -> Result<(), String> {
    let db = own_connection(app)?;
    let host = host::Host::new(app.clone(), setup.clone(), runtime.clone());
    run_daily(&db, &host, Some(&host.with_db(&db))).map(drop)
}

/// `setTimeout` then `setInterval`, never two rounds at once; a round that
/// fails or panics does not stop the next ones. Ends with the app.
fn repeat<S: Send + 'static>(app: &Arc<App>, what: &'static str, first: Duration, period: Duration, state: S, job: impl Fn(&Arc<App>, &mut S, &Handle) -> Result<(), String> + Send + Sync + 'static) {
    let weak: Weak<App> = Arc::downgrade(app);
    let (state, job) = (Arc::new(Mutex::new(state)), Arc::new(job));
    let runtime = Handle::current();
    let start = Instant::now() + first;
    tokio::spawn(async move {
        let mut beat = tokio::time::interval_at(start, period);
        beat.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            beat.tick().await;
            let Some(app) = weak.upgrade() else { return };
            let (state, job, inside) = (state.clone(), job.clone(), runtime.clone());
            let done = tokio::task::spawn_blocking(move || job(&app, &mut state.lock().unwrap_or_else(PoisonError::into_inner), &inside)).await;
            match done {
                Ok(Ok(())) => {}
                Ok(Err(error)) => eprintln!("[topics-check] {what} failed: {error}"),
                Err(error) => eprintln!("[topics-check] {what} failed: {error}"),
            }
        }
    });
}

/// `whenResumeAllowed`: with the lease configured, only the server holding it.
fn may_resume(app: &App) -> bool {
    app.services.find::<PrimaryRole>().is_none_or(|role| !role.lease_attached() || (!role.is_boot_hold_active() && role.is_primary()))
}

fn arm(app: &Arc<App>, setup: Setup) {
    if !setup.round_off {
        let mine = setup.clone();
        let every = Duration::from_millis(SAMPLE_INTERVAL_MS as u64);
        repeat(app, "round", setup.first_round, every, Cures::default(), move |app, cures, runtime| round(app, &mine, runtime, cures));
    }
    if !setup.daily_off {
        let weak = Arc::downgrade(app);
        tokio::spawn(async move {
            // A secondary that acquires the lease starts the reading then.
            loop {
                match weak.upgrade() {
                    Some(app) if may_resume(&app) => {
                        let every = Duration::from_millis(CHECK_EVERY_MS as u64);
                        let mine = setup.clone();
                        return repeat(&app, "daily", setup.first_daily, every, (), move |app, (), runtime| daily(app, &mine, runtime));
                    }
                    Some(_) => tokio::time::sleep(LEASE_LOOK).await,
                    None => return,
                }
            }
        });
    }
}

pub(super) fn start(app: &Arc<App>) {
    if Handle::try_current().is_err() {
        eprintln!("[topics-check] no runtime at start: no self-check round");
        return;
    }
    arm(app, Setup::of(app, &process_env()));
}
