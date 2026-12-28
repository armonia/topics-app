//! The stateful services of the money area, and the quota sampler.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::Value;
use topics_server_core::{dirs, Db};
use topics_server_metering::api::{
    count_project_quota, list_transcripts, DispatchUsageReader, HttpHub, HubBudget, ProjectLimits, QuotaSampler,
    SharedProjectQuota, Counted, TranscriptCalls, TranscriptUsageReader, UsageStore,
};
use topics_server_metering::money::history::ReadingsCache;
use topics_server_metering::money::project_limit;
use topics_server_metering::money::history::{usage_history_file, QUOTA_SAMPLE_EVERY_MS};
use topics_server_metering::money::project_calls::OldStats;
use topics_server_metering::money::project_quota::{with_limits, QuotaSources};

use topics_server_metering::money::ports::{ContextTable, DeviceClock, PlanLogin};

use super::host::{MeteringClock, MeteringContext, MeteringLogin, MeteringWorkspace};
use super::{e2e, quiet_skip};
use crate::App;

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// What the routes and timers of this area share. A neighbour gets each piece
/// by its crate type: `HubBudget`, `SharedProjectQuota`, `ReadingsCache`,
/// `UsageStore`, `Mutex<TranscriptUsageReader>`, `Mutex<DispatchUsageReader>`,
/// `Mutex<QuotaSampler>`, `Box<dyn ContextTable>`, `Box<dyn DeviceClock>`,
/// `Box<dyn PlanLogin>`. The project limits are `project_limit::shared()`.
pub struct MoneyServices {
    pub hub_budget: Arc<HubBudget>,
    pub quota: Arc<SharedProjectQuota>,
    pub sampler: Arc<Mutex<QuotaSampler>>,
    pub history_file: PathBuf,
}

impl MoneyServices {
    /// The limits of the process, the same book every reader shares.
    pub fn limits(&self) -> &'static ProjectLimits {
        project_limit::shared()
    }
}

/// Works on the cache with its lock free: a count that never ends keeps the copy
/// it took, and the next one starts from an empty one instead of waiting for it.
fn with_taken<T: Default, R>(cache: &Mutex<T>, work: impl FnOnce(&mut T) -> R) -> R {
    let mut taken = std::mem::take(&mut *locked(cache));
    let out = work(&mut taken);
    *locked(cache) = taken;
    out
}

/// The count of the shared quota reading: its own reads, off the caller's thread.
fn shared_quota(db: Db, home: PathBuf, history_file: PathBuf) -> SharedProjectQuota {
    let transcripts = Arc::new(Mutex::new((TranscriptCalls::default(), OldStats::default())));
    let (counting, at_home) = (db.clone(), home.clone());
    let runner = Arc::new(move |now: f64| -> Result<Counted, String> {
        with_taken(&transcripts, |(calls, old)| {
            let files = list_transcripts(&at_home.join(".claude").join("projects"), old);
            counting
                .read_blocking(|db| {
                    let workspace = Arc::new(MeteringWorkspace::new(db, &at_home));
                    let sources = QuotaSources { home: &at_home, history_file: &history_file, files: &files, transcripts: calls };
                    count_project_quota(db, workspace, project_limit::shared(), sources, now)
                })
                .map_err(|e| e.to_string())
        })
    });
    let limits = Arc::new(move |raw: Value| -> Result<Value, String> {
        db.read_blocking(|db| with_limits(db, &MeteringWorkspace::new(db, &home), project_limit::shared(), raw))
            .map_err(|e| e.to_string())
    });
    SharedProjectQuota::new(runner, limits)
}

/// `messageQuotaField` of this server: the share of one message or of the figures
/// of one frame, `None` when the last reading cannot tell it.
pub fn message_quota_pct(app: &App, message: &Value, provider: Option<&str>) -> Option<f64> {
    app.services.find::<SharedProjectQuota>()?.message_quota_pct(message, provider)
}

pub fn install(app: &Arc<App>) {
    let (db, home) = (app.ctx.db.clone(), app.ctx.home.clone());
    let history_dir = std::env::var("TOPICS_USAGE_HISTORY_DIR").ok();
    let history_file = usage_history_file(history_dir.as_deref(), &home);
    let hub_budget = HubBudget::default();
    // A null source reads nothing: quiet mode never asks the hub.
    hub_budget.configure((!quiet_skip("usage hub project budgets")).then(|| Arc::new(HttpHub) as Arc<_>));
    match UsageStore::new(&dirs::state_dir(&app.root)) {
        Ok(store) => app.services.put(Arc::new(store)),
        Err(error) => eprintln!("[usage] no usage store: {error}"),
    }
    let hub_budget = Arc::new(hub_budget);
    let quota = Arc::new(shared_quota(db.clone(), home, history_file.clone()));
    let sampler: Arc<Mutex<QuotaSampler>> = Arc::default();
    app.services.put(hub_budget.clone());
    app.services.put(quota.clone());
    app.services.put(sampler.clone());
    app.services.put(Arc::new(ReadingsCache::default()));
    app.services.put(Arc::new(Mutex::new(TranscriptUsageReader::default())));
    app.services.put(Arc::new(Mutex::new(DispatchUsageReader::default())));
    app.services.put(Arc::new(Box::new(MeteringContext) as Box<dyn ContextTable>));
    app.services.put(Arc::new(Box::new(MeteringClock { db }) as Box<dyn DeviceClock>));
    app.services.put(Arc::new(Box::new(MeteringLogin::new(app)) as Box<dyn PlanLogin>));
    app.services.put(Arc::new(MoneyServices { hub_budget, quota, sampler, history_file }));
}

pub fn start(app: &Arc<App>) {
    let services = app.services.get::<MoneyServices>();
    // `summary.json` is rebuilt at every boot; a failure never stops the server.
    let store = app.services.find::<UsageStore>();
    tokio::task::spawn_blocking(move || {
        if let Some(Err(error)) = store.map(|s| s.rebuild_summary()) {
            eprintln!("[usage] rebuildSummary failed at boot (non-fatal): {error}");
        }
    });
    if e2e() || quiet_skip("quota sampler (usage endpoint)") {
        return;
    }
    let login = app.services.get::<Box<dyn PlanLogin>>();
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(Duration::from_millis(QUOTA_SAMPLE_EVERY_MS as u64));
        loop {
            beat.tick().await;
            let (services, login) = (services.clone(), login.clone());
            let round = tokio::task::spawn_blocking(move || {
                let now = topics_server_core::js::now_ms() as f64;
                locked(&services.sampler).round(&services.history_file, now, login.as_ref().as_ref());
            });
            if let Err(error) = round.await {
                eprintln!("[quota-sampler] round skipped: {error}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cache_of_a_count_is_free_while_it_runs_and_comes_back_after() {
        let cache = Mutex::new(vec![1]);
        with_taken(&cache, |taken| {
            assert!(cache.try_lock().is_ok_and(|free| free.is_empty()));
            taken.push(2);
        });
        assert_eq!(*locked(&cache), vec![1, 2]);
    }
}
