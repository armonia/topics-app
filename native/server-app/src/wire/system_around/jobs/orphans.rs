//! The round of `orphan_thaw` over this machine, at boot and every three minutes.

use std::collections::HashSet;
use std::sync::{Arc, Weak};
use std::time::Duration;

use topics_server_agents_around::terminals::swap_freeze_ledger::held_by_ledger;
use topics_server_core::js::now_ms;
use topics_server_metering::api::Fleet;
use topics_server_metering::machine::detached_lineage::read_env_origin;
use topics_server_system_around::processes::orphan_thaw::{read_orphan_table, sweep_orphans, OrphanRow, OrphanWorld};

use super::freezer::SwapLedger;
use crate::App;

const EVERY: Duration = Duration::from_secs(3 * 60);
/// The first round of a boot: after the ledger's own thaw has run.
const BOOT_DELAY: Duration = Duration::from_secs(15);

struct World {
    app: Arc<App>,
    /// Pids the fleet saw under a chat before they were detached from it.
    detached: HashSet<i64>,
}

impl OrphanWorld for World {
    fn table(&self) -> Option<Vec<OrphanRow>> {
        read_orphan_table()
    }

    fn origin_of(&self, pid: i64) -> Option<&'static str> {
        read_env_origin(pid).or_else(|| self.detached.contains(&pid).then_some("agent"))
    }

    fn held(&self) -> HashSet<i64> {
        let Some(ledger) = self.app.services.find::<SwapLedger>() else { return HashSet::new() };
        held_by_ledger(&ledger.with(&self.app, |ledger| ledger.snapshot()), now_ms() as f64)
    }

    fn log(&self, line: &str) {
        eprintln!("{line}");
    }
}

fn round(app: &Arc<App>) {
    let detached = app.services.find::<Fleet>().map(|fleet| fleet.detached_pids()).unwrap_or_default().into_values().flatten().collect();
    sweep_orphans(&World { app: app.clone(), detached }, Duration::from_secs(30), Duration::from_secs(5));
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
