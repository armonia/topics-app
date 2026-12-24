//! The machines a card can go to and how many it can take now
//! (`server/services/dispatch-overflow.ts`).

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::text::filled;
use super::{dates, Overflow};
use crate::ports::MachineCapabilities;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MachineKind {
    Cloud,
    #[default]
    Node,
}

/// `OVERFLOW_SLOTS`: the seats of a machine that declares none.
pub const fn default_slots(kind: MachineKind) -> f64 {
    match kind {
        MachineKind::Cloud => 4.0,
        MachineKind::Node => 2.0,
    }
}

/// Cards one round may send to one machine (MACHINE-71).
pub const OVERFLOW_MAX_PER_ROUND: u32 = 2;
/// Free RAM kept for the node's own use.
const NODE_RESERVE_MB: f64 = 4096.0;
/// The list price of one more card on a node.
pub const NODE_CARD_PRICE_MB: f64 = 4096.0;
pub const NODE_CPU_CLOSE_PERCENT: f64 = 60.0;
pub const NODE_CPU_REOPEN_PERCENT: f64 = 50.0;
pub const NODE_STEP_PER_READING: f64 = 2.0;
/// Two probes of the primary, 30 s each.
pub const NODE_READING_MAX_AGE_MS: f64 = 60_000.0;
pub const NODE_SAFETY_CEILING: f64 = 50.0;
/// Before MACHINE-35 a card was priced at this.
const LEGACY_CARD_MB: f64 = 150.0;
/// How long a machine that lacked a model stays skipped for that card.
pub const MODEL_SKIP_MS: f64 = 21_600_000.0;
/// How long an offline node may stay silent before its cards move.
pub const MACHINE_MUTE_MS: f64 = 900_000.0;

/// The disk figures of a node closed by its disk; the client words them.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskUnderFloor {
    pub free_gb: f64,
    pub floor_gb: f64,
}

fn absent(flag: &bool) -> bool {
    !*flag
}

/// A machine the overflow can send a card to: never this one. A field that is
/// `None` (or a flag that is false) is absent on the wire.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OverflowMachine {
    pub id: String,
    pub name: String,
    pub kind: MachineKind,
    pub online: bool,
    /// A node only: offline, but the `node-run` hook wakes it before the run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wakeable: Option<bool>,
    /// Cloud only: the account is known to be refused.
    #[serde(skip_serializing_if = "absent")]
    pub refused: bool,
    #[serde(skip_serializing_if = "absent")]
    pub resource_report: bool,
    #[serde(skip_serializing_if = "absent")]
    pub daemon_outdated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slots: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtimes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_memory_mb: Option<f64>,
    #[serde(skip_serializing_if = "absent")]
    pub ram_unreported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_disk_gb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_busy_percent: Option<f64>,
    /// The CPU gate after hysteresis; absent opens no seat.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_closed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resources_at_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_under_floor: Option<DiskUnderFloor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<MachineCapabilities>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_heartbeat_ms: Option<f64>,
    /// Cards sent to this node since that reading.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent_since_reading: Option<f64>,
}

impl OverflowMachine {
    fn os(&self) -> Option<&str> {
        self.capabilities.as_ref()?.os.as_deref()
    }

    /// Linux first: the server box has the toolchain, a Windows PC sleeps and lacks tools.
    pub(super) fn os_rank(&self) -> u8 {
        match self.os() {
            Some("linux") => 0,
            Some("macos") => 1,
            Some("windows") => 2,
            _ => 3,
        }
    }
}

/// Whether a node's CPU gate is closed, given whether it was closed before.
pub fn cpu_gate_closed(busy_percent: f64, was_closed: bool) -> bool {
    if busy_percent >= NODE_CPU_CLOSE_PERCENT {
        return true;
    }
    busy_percent >= NODE_CPU_REOPEN_PERCENT && was_closed
}

/// Cards sent to each node since its last RAM and CPU reading: a new reading starts the count again.
#[derive(Debug, Default)]
pub struct SentLedger {
    sent: HashMap<String, (f64, f64)>,
}

impl SentLedger {
    fn count(&self, id: &str, at: f64) -> f64 {
        self.sent.get(id).filter(|sent| sent.0 == at).map_or(0.0, |sent| sent.1)
    }

    pub fn with_sent(&self, machine: &OverflowMachine) -> OverflowMachine {
        let mut out = machine.clone();
        if let (MachineKind::Node, Some(at)) = (machine.kind, machine.resources_at_ms) {
            out.sent_since_reading = Some(self.count(&machine.id, at));
        }
        out
    }

    pub fn note_sent(&mut self, machine: &OverflowMachine) {
        if let (MachineKind::Node, Some(at)) = (machine.kind, machine.resources_at_ms) {
            let n = self.count(&machine.id, at) + 1.0;
            self.sent.insert(machine.id.clone(), (at, n));
        }
    }
}

/// A machine no card may be pinned to right now.
pub fn machine_forbidden(machine: &OverflowMachine, wake_blocked: Option<&dyn Fn(&str) -> bool>) -> bool {
    if machine.slots == Some(0.0) {
        return true;
    }
    // The cloud row's "online" only says whether the overflow may choose it.
    if machine.kind == MachineKind::Cloud {
        return machine.refused;
    }
    // The breaker before `online`: a node can answer and still refuse every run.
    if wake_blocked.is_some_and(|blocked| blocked(&machine.id)) {
        return true;
    }
    !machine.online && machine.wakeable != Some(true)
}

/// An offline node silent for longer than `MACHINE_MUTE_MS`.
pub fn machine_mute(machine: &OverflowMachine, now: f64) -> bool {
    machine.kind == MachineKind::Node && !machine.online && machine.last_heartbeat_ms.is_some_and(|beat| now - beat > MACHINE_MUTE_MS)
}

/// What the overflow reads of one row of the machine store.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OverflowMachineRow {
    pub id: String,
    pub name: String,
    pub base_url: Option<String>,
    pub status: String,
    pub slots: Option<f64>,
    pub resource_report: Option<bool>,
    pub models: Option<Vec<String>>,
    pub runtimes: Option<Vec<String>>,
    pub free_memory_mb: Option<f64>,
    pub free_disk_gb: Option<f64>,
    pub cpu_busy_percent: Option<f64>,
    pub cpu_closed: Option<bool>,
    pub resources_at_ms: Option<f64>,
    pub capabilities: Option<MachineCapabilities>,
    pub platform: Option<String>,
    pub last_heartbeat_at: Option<String>,
}

/// The live inputs next to the rows.
pub struct MachineInputs<'a> {
    pub is_cloud: &'a dyn Fn(&str) -> bool,
    pub cloud_enabled: bool,
    /// `Some(false)` = known to have no environment, `None` = not asked yet.
    pub environment_ok: Option<bool>,
    pub wakeable: bool,
    /// Seats the cloud account was measured to take.
    pub cloud_slots: Option<f64>,
}

impl Overflow<'_> {
    /// Null when the disk is fine or not reported.
    pub fn disk_under_floor(&self, free_disk_gb: Option<f64>) -> Option<DiskUnderFloor> {
        let free_gb = free_disk_gb.filter(|free| *free < self.disk_floor_gb)?;
        Some(DiskUnderFloor { free_gb, floor_gb: self.disk_floor_gb })
    }

    /// Cards a machine may run now. A node grows by a step on a fresh reading of
    /// its RAM and CPU, and by nothing without one. `card_mb` is the predicted
    /// weight of the card being placed.
    pub fn effective_slots(&self, m: &OverflowMachine, running: f64, now: f64, card_mb: Option<f64>) -> f64 {
        let declared = m.slots.unwrap_or(default_slots(m.kind));
        if m.kind != MachineKind::Node {
            return declared;
        }
        if m.free_disk_gb.is_some_and(|free| free < self.disk_floor_gb) || declared == 0.0 {
            return 0.0;
        }
        if !m.resource_report {
            return legacy_node_slots(m, running, declared);
        }
        let runs = NODE_SAFETY_CEILING.min(running.max(0.0));
        let fresh = m.resources_at_ms.is_some_and(|at| now - at <= NODE_READING_MAX_AGE_MS);
        let Some(free) = m.free_memory_mb.filter(|_| fresh && m.cpu_busy_percent.is_some() && m.cpu_closed == Some(false)) else {
            return runs;
        };
        let by_ram = ((free - NODE_RESERVE_MB) / card_mb.unwrap_or(NODE_CARD_PRICE_MB).max(1.0)).floor().max(0.0);
        let sent = m.sent_since_reading.unwrap_or(0.0).max(0.0);
        let step = (NODE_STEP_PER_READING - sent).min(by_ram - sent).max(0.0);
        NODE_SAFETY_CEILING.min(runs + step)
    }

    /// The store's rows with an address, as overflow targets.
    pub fn machines_from(&self, rows: &[OverflowMachineRow], input: &MachineInputs<'_>) -> Vec<OverflowMachine> {
        rows.iter()
            .filter_map(|row| {
                let base_url = filled(row.base_url.as_deref())?;
                Some(if (input.is_cloud)(base_url) { cloud_machine(row, input) } else { self.node_machine(row, input) })
            })
            .collect()
    }

    fn node_machine(&self, row: &OverflowMachineRow, input: &MachineInputs<'_>) -> OverflowMachine {
        let reports = row.resource_report == Some(true);
        OverflowMachine {
            id: row.id.clone(),
            name: row.name.clone(),
            kind: MachineKind::Node,
            online: row.status == "online",
            wakeable: Some(input.wakeable),
            resource_report: reports,
            daemon_outdated: !reports,
            slots: row.slots,
            models: row.models.clone(),
            runtimes: row.runtimes.clone(),
            free_memory_mb: row.free_memory_mb,
            ram_unreported: row.free_memory_mb.is_none(),
            free_disk_gb: row.free_disk_gb,
            cpu_busy_percent: row.cpu_busy_percent,
            cpu_closed: row.cpu_closed,
            resources_at_ms: row.resources_at_ms,
            disk_under_floor: self.disk_under_floor(row.free_disk_gb),
            capabilities: Some(
                row.capabilities
                    .clone()
                    .unwrap_or_else(|| MachineCapabilities { os: self.nodes.os_of_platform(row.platform.as_deref()), ..Default::default() }),
            ),
            last_heartbeat_ms: row.last_heartbeat_at.as_deref().and_then(dates::parse).map(|ms| ms as f64),
            ..Default::default()
        }
    }
}

/// The seats before MACHINE-35: declared, or running plus free RAM at 150 MB a card.
fn legacy_node_slots(m: &OverflowMachine, running: f64, declared: f64) -> f64 {
    let Some(free) = m.free_memory_mb else { return declared };
    let extra = ((free - NODE_RESERVE_MB) / LEGACY_CARD_MB).floor().max(0.0);
    declared.max(NODE_SAFETY_CEILING).min(running.max(0.0) + extra)
}

/// `cloudSeatCount` of the Bun server: the row's number is written only by a person, so it
/// is a limit on the measured seats. With no limit, every measured seat; 0 stays a drain.
fn cloud_seat_count(measured: Option<f64>, chosen: Option<f64>) -> Option<f64> {
    match (measured, chosen) {
        (Some(measured), Some(chosen)) => Some(measured.min(chosen)),
        (measured, chosen) => measured.or(chosen),
    }
}

/// A cloud session is a Linux box with the repo. Its row is online only while
/// the cloud is enabled here and the account has an environment.
fn cloud_machine(row: &OverflowMachineRow, input: &MachineInputs<'_>) -> OverflowMachine {
    let refused = input.environment_ok == Some(false);
    OverflowMachine {
        id: row.id.clone(),
        name: row.name.clone(),
        kind: MachineKind::Cloud,
        online: input.cloud_enabled && row.status == "online" && !refused,
        refused,
        slots: cloud_seat_count(input.cloud_slots, row.slots),
        capabilities: Some(MachineCapabilities { os: Some("linux".into()), ..Default::default() }),
        ..Default::default()
    }
}
