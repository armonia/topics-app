//! The sweeps of what the previous process left behind, and the holds that keep
//! turns from being cut while they run (`boot/boot-sweeps.ts`). Run it before the
//! server listens.

use std::collections::{BTreeSet, HashSet};
use std::time::Duration;

use crate::nodes::boot_orphan_tools::finalize_orphaned_running_tools;
use crate::nodes::jsval::now_ms;
use crate::ports::nodes::{BootPorts, ScanWindow};

/// Rows a turn started before the previous boot still writes into.
pub const ORPHAN_SCAN_MARGIN_MS: i64 = 24 * 60 * 60_000;
const LIST_ATTEMPTS: u32 = 4;
const LIST_RETRY: Duration = Duration::from_millis(250);

/// What the rest of the boot needs.
#[derive(Debug, Default)]
pub struct BootHolds {
    pub broker: BTreeSet<String>,
    pub resume: BTreeSet<String>,
    pub mid_turn: BTreeSet<String>,
    pub native_ended_while_down: BTreeSet<String>,
}

impl BootHolds {
    /// A session held by the boot becomes free.
    pub fn release(&mut self, ports: &impl BootPorts, session_key: &str) {
        if self.broker.remove(session_key) | self.resume.remove(session_key) {
            ports.set_boot_hold(session_key, false);
        }
    }
}

pub async fn boot_sweeps(ports: &impl BootPorts) -> BootHolds {
    ports.backfill_project_parents();
    let mut live: BTreeSet<String> = BTreeSet::new();
    let mut ended: BTreeSet<String> = BTreeSet::new();
    // Only an authoritative list may declare a mid-turn row dead.
    let mut confirmed = !ports.turns_detach();
    if !confirmed {
        for _ in 0..LIST_ATTEMPTS {
            match ports.broker_sessions().await {
                Ok(sessions) => {
                    live = sessions.iter().filter(|s| s.alive && s.id.starts_with("topic:")).map(|s| s.id.clone()).collect();
                    let native = ports.classify_native(&sessions);
                    live.extend(native.alive);
                    ended.extend(native.ended_while_down);
                    for id in &native.kill {
                        ports.forget_native(id);
                    }
                    confirmed = true;
                    break;
                }
                Err(_) => tokio::time::sleep(LIST_RETRY).await,
            }
        }
        if !confirmed {
            eprintln!("[Startup] ai-bridge list() unavailable after retries: keeping all partial rows intact");
        }
    }
    let mid_turn: BTreeSet<String> = ports.mid_turn_sessions().into_iter().collect();
    let spared: HashSet<String> = live.iter().cloned().chain(ended.intersection(&mid_turn).cloned()).collect();
    match ports.partial_sweep(confirmed, &spared) {
        Ok((cleared, kept)) => println!(
            "[Startup] partial sweep: reset {cleared}, kept {kept} (mid-turn {}, broker-alive {}, listConfirmed={confirmed})",
            mid_turn.len(),
            live.len()
        ),
        Err(error) => eprintln!("[Startup] partial sweep failed: {error}"),
    }
    // A session that may still be mid-turn is not free until the boot says so.
    let broker: BTreeSet<String> = spared.iter().cloned().collect();
    let resume: BTreeSet<String> = mid_turn.difference(&broker).cloned().collect();
    for key in broker.iter().chain(&resume) {
        ports.set_boot_hold(key, true);
    }
    ports.hold_answer_relay();
    let window = ports.previous_start_ms().map(|start| ScanWindow {
        since: topics_server_core::js::iso_time(start - ORPHAN_SCAN_MARGIN_MS),
        sessions: broker.union(&mid_turn).cloned().collect(),
    });
    let swept = finalize_orphaned_running_tools(ports.orphan_store(), &broker.iter().cloned().collect(), window.as_ref(), now_ms());
    for owed in ports.load_owed_answers().into_iter().chain(swept) {
        ports.enqueue_owed_answer(owed);
    }
    BootHolds { broker, resume, mid_turn, native_ended_while_down: ended }
}
