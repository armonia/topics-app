//! The rounds of the area, on the conditions of Bun's boot (`boot/heartbeat.ts`,
//! `boot/post-listen.ts`, `boot/governor.ts`).

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use topics_server_fleet::nodes::offload_orphans::{sweep_offload_orphans, SystemOffload};
use topics_server_fleet::wiring::Processes;

use super::ports::{self, not_wired, quiet_mode};
use super::routes_delegated::tick_revocations;
use super::services::Machines;

const HEARTBEAT: Duration = Duration::from_secs(30);
const STALE_MS: i64 = 5 * 60_000;
const HEALTH_STEP: Duration = Duration::from_secs(topics_server_fleet::machine::health::STEP_S as u64);
const HEALTH_FIRST: Duration = Duration::from_secs(20);
const OFFLOAD: Duration = Duration::from_secs(30 * 60);

/// `bootTimerDelay`: a test may shorten the first wait.
fn boot_delay(delay: Duration) -> Duration {
    let cap = std::env::var("TOPICS_TEST_BOOT_TIMER_MS").ok().and_then(|v| v.trim().parse::<u64>().ok()).filter(|c| *c > 0);
    cap.map_or(delay, |cap| delay.min(Duration::from_millis(cap)))
}

fn every(first: Duration, step: Duration) -> tokio::time::Interval {
    let mut beat = tokio::time::interval_at(tokio::time::Instant::now() + first, step);
    beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    beat
}

async fn heartbeat(m: &Arc<Machines>, probe_outside: bool) {
    match m.store.upsert_local().await {
        Ok(local) => m.emit("machine:upserted", json!(local)),
        Err(error) => eprintln!("[Heartbeat] tick failed: {error}"),
    }
    // The cloud row has no heartbeat of its own: the cloud lane refreshes it.
    not_wired("remote-agents::cloud_node_heartbeat (the cloud row is not refreshed)");
    if probe_outside {
        let m = m.clone();
        tokio::spawn(async move { m.probe.tick().await });
    }
    match m.store.mark_stale_offline(STALE_MS).await {
        Ok(flipped) => flipped.into_iter().for_each(|machine| m.emit("machine:updated", json!(machine))),
        Err(error) => eprintln!("[Heartbeat] tick failed: {error}"),
    }
}

async fn sweep_offload(m: &Machines) {
    let Some(local) = super::services::local_row(&m.db) else { return };
    let (root, after) = match m.store.offload_cleanup(&local).await {
        Ok(found) => found,
        Err(error) => return eprintln!("[offload] orphan sweep failed: {error}"),
    };
    let swept = sweep_offload_orphans(root.as_deref(), after.map(|n| n as f64), &SystemOffload(Processes)).await;
    if !swept.removed.is_empty() || !swept.failed.is_empty() {
        eprintln!("[offload] orphan rounds removed: {}, failed: {}", swept.removed.len(), swept.failed.len());
    }
}

pub fn start(m: &Arc<Machines>) {
    let quiet = quiet_mode();
    let machines = m.clone();
    tokio::spawn(async move {
        let mut beat = every(Duration::ZERO, HEARTBEAT);
        loop {
            beat.tick().await;
            heartbeat(&machines, !quiet).await;
        }
    });

    // Revocations owed from before the restart first, then those whose backoff is over.
    let machines = m.clone();
    tokio::spawn(async move {
        if quiet {
            return;
        }
        let mut force = true;
        let mut beat = every(Duration::ZERO, HEARTBEAT);
        loop {
            beat.tick().await;
            if let Err(error) = tick_revocations(&machines, None, force).await {
                eprintln!("[delegated-revoke] retry failed: {error}");
            }
            force = false;
        }
    });

    if !quiet {
        // Nodes, ssh servers and their probes are all outside this computer.
        let health = m.health.clone();
        tokio::spawn(async move {
            let mut beat = every(boot_delay(HEALTH_FIRST), HEALTH_STEP);
            loop {
                beat.tick().await;
                let health = health.clone();
                // A round longer than the step keeps running while the next is due.
                tokio::spawn(async move { health.tick().await });
            }
        });
        if ports::setting(&m.db, "machine_health_json").is_some_and(|s| s.contains("historyDays")) {
            not_wired("prompt::memory_read_ports (the memory history is not written)");
        }

        // It deletes folders under the root the machine row names, which a copy of the DB names too.
        let machines = m.clone();
        tokio::spawn(async move {
            let mut beat = every(boot_delay(OFFLOAD), OFFLOAD);
            loop {
                beat.tick().await;
                sweep_offload(&machines).await;
            }
        });
    }

    if !std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1") {
        drop(m.disk.clone().start());
    }
}
