//! `native/server-capacity` in the server without Bun.
//!
//! In the registry, for the neighbours:
//! - `CapacityMeter` (`server-capacity`): the reading of the machine;
//! - `DispatchHold`: the e2e hold of the reconcile;
//! - [`HeavySlots`]: the queue of heavy commands, served here on `/api/heavy-slot`;
//! - [`BoardDispatchDefaults`]: the store behind `dispatch_default_fields` and
//!   `apply_dispatch_default_patch` of `server-capacity` (routed by the tasks API).
//!
//! For the dispatcher (`sources.rs`):
//! - `BlockSignal` (`server-capacity`);
//! - `Mutex<NoCheckLedger>` and `NoCheckReservations` over that one ledger;
//! - `Mutex<CardWeightMeter>`;
//! - [`ResourceBlock`]: `verdict(&MemoryFloorHold)`, the resource floor of a round.

mod defaults;
mod heavy;
mod host;
mod rules;
mod sources;
pub(super) use sources::stage_mac_reading;

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::Router;
use topics_server_capacity::api::{available_mem_gb, probe_vm, BlockSignal, CapacityMeter, DispatchHold};
use topics_server_capacity::ports::MemReading;
use topics_server_core::Ctx;
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle;
use topics_server_fleet::nodes::mem_signal::{MemSample, MemSignal};
use topics_server_prompt::memory_gate::DispatchMemoryHistory;

use crate::App;

pub(crate) use defaults::BoardDispatchDefaults;
pub(crate) use heavy::HeavySlots;
pub(crate) use sources::ResourceBlock;
use host::Host;
use rules::Rules;

/// `server-prompt` keeps the peaks in `CardPeaks<P>`, whose `P` only its wiring
/// can name: nothing here can find it.
const PEAKS: &str = "server-prompt::memory_gate::CardPeaks";

/// The beat of `server/boot/governor.ts` that feeds the memory window.
const MEMORY_BEAT: Duration = Duration::from_secs(10);

/// One log line per missing neighbour: these are asked at every reading.
fn not_wired_once(what: &'static str) {
    static SAID: Mutex<Vec<&'static str>> = Mutex::new(Vec::new());
    let mut said = SAID.lock().unwrap_or_else(PoisonError::into_inner);
    if !said.contains(&what) {
        said.push(what);
        eprintln!("[capacity] not wired: {what}");
    }
}

fn sample(reading: MemReading) -> MemSample {
    MemSample {
        avail_gb: reading.avail_gb,
        swapins: reading.swapins,
        compressor_pages: reading.compressor_pages,
        page_size: reading.page_size,
        swap_used_mb: reading.swap_used_mb,
        swap_total_mb: reading.swap_total_mb,
        pressure_level: reading.pressure_level,
        free_mb: reading.free_mb,
        load1: Some(reading.load1),
        // Stamped by the signal.
        at: 0.0,
    }
}

pub fn install(app: &Arc<App>) {
    let host = Host::new(app.clone());
    let meter = CapacityMeter::new(Arc::new(host.clone()), Arc::new(Rules));
    // `memSignal.latestAvailGB() ?? availableMemGB()`: the sample the server
    // already takes, the synchronous probe only without one.
    let reading = host.clone();
    meter.set_available_mem_reader(Some(Box::new(move || {
        let sampled = reading.app.services.find::<MemSignal>().and_then(|signal| signal.latest_avail_gb());
        Ok(sampled.or_else(|| available_mem_gb(&reading)))
    })));
    app.services.put(Arc::new(meter));
    app.services.put(Arc::new(DispatchHold::default()));
    app.services.put(Arc::new(HeavySlots::new(host)));
    app.services.put(Arc::new(BoardDispatchDefaults::new(app.clone())));
    app.services.put(Arc::new(BlockSignal::default()));
    app.services.put(Arc::new(DispatchHistory::default()));
    sources::install(app);
}

/// The two hours of free memory behind the dispatch chart (`dispatch-memory-history.ts`).
#[derive(Default)]
pub(crate) struct DispatchHistory(pub(crate) Mutex<DispatchMemoryHistory>);

/// At most one point a minute, with the cards working then when the dispatcher can say.
async fn record_history(app: &App, signal: &MemSignal) {
    let Some(history) = app.services.find::<DispatchHistory>() else { return };
    let Some((at, free)) = signal.samples().pop().and_then(|s| Some((s.at, s.avail_gb?))) else { return };
    // The count is a call into the dispatcher's thread.
    let running = match app.services.find::<Handle>() {
        Some(dispatcher) => tokio::task::spawn_blocking(move || dispatcher.busy_count()).await.ok(),
        None => None,
    };
    history.0.lock().unwrap_or_else(PoisonError::into_inner).record(at, free, running.map(|n| n as f64));
}

/// The heavy commands waiting for a slot, `(pid, place)`. Blocking.
pub(crate) fn waiting_heavy_commands(app: &App) -> Vec<(i64, usize)> {
    app.services.find::<HeavySlots>().map(|slots| slots.waiting_pids()).unwrap_or_default()
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    heavy::router(app.services.get::<HeavySlots>())
}

pub fn start(app: &Arc<App>) {
    let host = Arc::new(Host::new(app.clone()));
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(MEMORY_BEAT);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            beat.tick().await;
            match host.app.services.find::<MemSignal>() {
                Some(signal) => {
                    let machine = host.clone();
                    signal.sample(|| async move { probe_vm(machine, &Rules).await.map(sample) }).await;
                    record_history(&host.app, &signal).await;
                }
                None => not_wired_once("server-fleet::nodes::mem_signal::MemSignal (no memory window)"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_probe_becomes_a_sample_of_the_window() {
        let got = sample(MemReading {
            avail_gb: Some(8.0),
            swapins: Some(2.0),
            compressor_pages: None,
            page_size: Some(16384.0),
            swap_used_mb: Some(1.0),
            swap_total_mb: Some(4.0),
            pressure_level: Some(1.0),
            free_mb: Some(100.0),
            load1: 0.5,
        });
        assert_eq!((got.avail_gb, got.swapins, got.swap_total_mb, got.load1, got.at), (Some(8.0), Some(2.0), Some(4.0), Some(0.5), 0.0));
    }
}
