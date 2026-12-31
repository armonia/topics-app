//! Epoch 1 for an installation that never moved its primary. Without it the
//! primary declares no epoch and waits for no node, and a node takes itself for
//! the primary and can never claim it. Written at a pairing, and at the first
//! boot for the pairings made before.

use std::sync::Arc;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::Db;
use topics_server_fleet::primary::role::{PairingClaim, PrimaryRole};

use super::ports;
use super::services::Machines;
use crate::App;

fn register(role: &PrimaryRole, machine_id: &str, epoch: i64) {
    match role.register_first(machine_id, epoch) {
        Ok(true) => eprintln!("[primary] {machine_id} is recorded as the primary at epoch {}", role.epoch()),
        Ok(false) => {}
        Err(error) => eprintln!("[primary] the first primary could not be recorded: {error}"),
    }
}

/// The one machine whose server credential this database holds, not revoked.
fn paired_by(db: &Db) -> Option<PairingClaim> {
    let found = db.read_blocking(|db| {
        db.query_row(
            "SELECT MIN(n.device_id), MIN(n.machine_id) FROM node_devices n JOIN devices d ON d.id = n.device_id
              WHERE d.revoked_at IS NULL AND n.machine_id IS NOT NULL HAVING COUNT(DISTINCT n.machine_id) = 1",
            [],
            |row| Ok(PairingClaim { device_id: row.get(0)?, machine_id: row.get(1)?, epoch: None }),
        )
        .optional()
    });
    found.ok().flatten()
}

/// Once, before the boot wait: what the pairings already say this computer is.
pub(super) fn at_boot(db: &Db, role: &PrimaryRole, has_nodes: bool) {
    if role.epoch() > 0 || role.state().primary_machine_id.is_some() {
        return;
    }
    let channel = role.channel().map(|c| PairingClaim { device_id: c.device_id, machine_id: c.machine_id, epoch: None });
    let by = channel.or_else(|| paired_by(db)).filter(|by| by.machine_id != role.local_machine_id());
    match (by, has_nodes) {
        (Some(by), false) => {
            if let Err(error) = role.record_channel(&by) {
                eprintln!("[primary] channel not recorded: {error}");
            }
            register(role, &by.machine_id, 1);
        }
        (None, true) => register(role, &role.local_machine_id(), 1),
        // Paired both ways: nothing says which of the two commands, and guessing would stop one.
        (Some(by), true) => eprintln!(
            "[primary] this computer paired nodes and was paired by {}: no primary is recorded, and a primary that comes back is not held off",
            by.machine_id
        ),
        (None, false) => {}
    }
}

/// This computer is about to pair a node, so it commands: unless it is itself a node.
pub(super) fn pairing_a_node(role: &PrimaryRole) {
    if !ports::quiet_mode() && role.channel().is_none() {
        register(role, &role.local_machine_id(), 1);
    }
}

/// A server just paired this computer: it is the primary, unless this one has nodes of its own.
pub(crate) fn paired_as_node(app: &App, role: &Arc<PrimaryRole>, machine_id: &str) {
    let accepted = role.channel().is_some_and(|c| c.machine_id == machine_id);
    let Some(m) = app.services.find::<Machines>() else { return };
    if ports::quiet_mode() || !accepted || !ports::paired_nodes(&m.db, &m.state_dir, &role.local_machine_id()).is_empty() {
        return;
    }
    // A pairing raises nothing: the primary's next call brings the signed order of its epoch.
    register(role, machine_id, 1);
}
