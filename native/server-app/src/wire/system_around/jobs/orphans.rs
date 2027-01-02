//! The round of `orphan_thaw` over this machine, at boot and every three minutes.

use std::collections::HashSet;
use std::sync::{Arc, Weak};
use std::time::Duration;

use topics_server_core::js::now_ms;
use topics_server_metering::api::Fleet;
use topics_server_metering::machine::detached_lineage::{read_env_origin, read_env_session_key};
use topics_server_system_around::processes::orphan_thaw::{read_orphan_table, sweep_orphans, OrphanRow, OrphanWorld};

use super::freezer::SwapLedger;
use crate::wire::metering::heat::see_personal_shells;
use crate::App;

const EVERY: Duration = Duration::from_secs(3 * 60);
/// The first round of a boot: after the ledger's own thaw has run.
const BOOT_DELAY: Duration = Duration::from_secs(15);
/// `FREEZE_MAX_MS`: a tree older than this is no longer held.
const FREEZE_MAX_MS: f64 = 600_000.0;

struct World {
    app: Arc<App>,
    /// Pids the fleet saw under a chat before they were detached from it.
    detached: HashSet<i64>,
    /// The person's own shells, and the pids the fleet saw under one of them.
    shells: HashSet<String>,
    detached_from_shells: HashSet<i64>,
}

impl OrphanWorld for World {
    fn table(&self) -> Option<Vec<OrphanRow>> {
        read_orphan_table()
    }

    fn origin_of(&self, pid: i64) -> Option<&'static str> {
        read_env_origin(pid).or_else(|| self.detached.contains(&pid).then_some("agent"))
    }

    fn personal(&self, pid: i64) -> bool {
        self.detached_from_shells.contains(&pid) || read_env_session_key(pid).is_some_and(|key| self.shells.contains(&key))
    }

    fn held(&self) -> HashSet<i64> {
        let Some(ledger) = self.app.services.find::<SwapLedger>() else { return HashSet::new() };
        let file = ledger.with(&self.app, |ledger| ledger.snapshot());
        let mut held = HashSet::new();
        let live = |tree: &&serde_json::Value| tree["frozenAt"].as_f64().is_some_and(|at| (now_ms() as f64) - at < FREEZE_MAX_MS);
        for tree in file["active"].as_array().into_iter().flatten().filter(live) {
            for batch in tree["batches"].as_array().into_iter().flatten() {
                held.extend(batch["pids"].as_array().into_iter().flatten().filter_map(|p| p["pid"].as_i64()));
                held.extend(batch["groups"].as_array().into_iter().flatten().filter_map(|g| g["pgid"].as_i64()));
            }
        }
        held
    }

    fn log(&self, line: &str) {
        eprintln!("{line}");
    }
}

fn round(app: &Arc<App>) {
    let by_session = app.services.find::<Fleet>().map(|fleet| fleet.detached_pids()).unwrap_or_default();
    let theirs = see_personal_shells(app);
    let shells = theirs.sessions;
    let mut detached_from_shells: HashSet<i64> = by_session.iter().filter(|(key, _)| shells.contains(*key)).flat_map(|(_, pids)| pids.iter().copied()).collect();
    detached_from_shells.extend(theirs.jobs);
    let detached = by_session.into_values().flatten().collect();
    let world = World { app: app.clone(), detached, shells, detached_from_shells };
    sweep_orphans(&world, Duration::from_secs(30), Duration::from_secs(5));
}

async fn run(weak: Weak<App>) {
    tokio::time::sleep(BOOT_DELAY).await;
    let mut beat = tokio::time::interval(EVERY);
    beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        beat.tick().await;
        let Some(app) = weak.upgrade() else { return };
        if let Err(error) = tokio::task::spawn_blocking(move || round(&app)).await {
            eprintln!("[orphan-thaw] round failed: {error}");
        }
    }
}

pub(super) fn start(app: &Arc<App>) {
    if super::e2e() || super::quiet_skip("waking stopped orphans (signals processes)") {
        return;
    }
    tokio::spawn(run(Arc::downgrade(app)));
}
