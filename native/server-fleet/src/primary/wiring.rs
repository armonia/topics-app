//! How the boot wires the lease to the role (`primary-lease-wiring.ts`).

use std::path::Path;
use std::sync::{Arc, OnceLock};

use super::boot_hold::{BootHold, HoldDeps};
use super::holder::{is_process_alive, predecessor_nonce, record_lease_holder, LEASE_HOLDER_FILE};
use super::lease::{LeaseDeps, PrimaryLease};
use super::role::PrimaryRole;
use crate::api::primary::PrimaryHoldStatus;
use crate::ports::primary::Host;

pub struct Wiring {
    pub role: Arc<PrimaryRole>,
    pub hold: Arc<BootHold>,
    pub host: Arc<dyn Host>,
    /// Where the holder file lives, next to the role's state file.
    pub app_data_dir: std::path::PathBuf,
    pub on_hold_change: Box<dyn Fn(&PrimaryHoldStatus) + Send + Sync>,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

/// With the lease configured (`deps` from `lease::deps_from_env`) it is created
/// on every server, chosen or not. `None` deps: nothing changes.
pub fn wire_primary_lease(wiring: Wiring, deps: Option<LeaseDeps>) -> Result<Option<Arc<PrimaryLease>>, String> {
    let Some(mut deps) = deps else { return Ok(None) };
    let Wiring { role, hold, host, app_data_dir, on_hold_change, log } = wiring;
    let chosen_at_boot = role.is_primary();
    let holder_file = app_data_dir.join(LEASE_HOLDER_FILE);
    let pid = i64::from(std::process::id());
    let held: Arc<OnceLock<std::sync::Weak<PrimaryLease>>> = Arc::default();
    deps.predecessor_nonce = predecessor_nonce(&holder_file, &is_process_alive, pid);
    let machine_id = deps.machine_id.clone();
    deps.on_alarm = Some(Box::new({
        let log = log.clone();
        move |alarm| log(&format!("[primary-lease] {}", alarm.message))
    }));
    deps.on_acquired = Some(Box::new({
        let (role, hold, held, log) = (role.clone(), hold.clone(), held.clone(), log.clone());
        move |epoch| {
            if let Some(lease) = held.get().and_then(std::sync::Weak::upgrade) {
                record_lease_holder(Path::new(&holder_file), lease.nonce(), pid, log.as_ref());
            }
            role.follow_lease(*epoch, &machine_id);
            hold.release_for_lease();
            host.primary_acquired();
        }
    }));
    deps.on_retired = Some(Box::new({
        let role = role.clone();
        move |by| role.follow_lease(by.epoch, &by.machine_id)
    }));
    let lease = Arc::new(PrimaryLease::new(deps)?);
    let _ = held.set(Arc::downgrade(&lease));
    role.attach_lease(Some(lease.clone()));
    if chosen_at_boot {
        let weak = Arc::downgrade(&lease);
        hold.start_for_lease(HoldDeps {
            paired_nodes: Box::new(Vec::new),
            node_for: Box::new(|_| None),
            on_change: on_hold_change,
            log: Box::new({
                let log = log.clone();
                move |line| log(line)
            }),
            on_released_by_hand: Some(Box::new(move || {
                if let Some(lease) = weak.upgrade() {
                    lease.write_anyway();
                }
            })),
        });
        log("[primary] waiting for the lease on the store before writing (the banner, POST /api/machines/primary-hold/release or bun run primary release end the wait by hand)");
    } else {
        log("[primary] the lease is configured and this server is not the chosen primary: it follows the lease, and resumes only a stalled transfer of its own");
    }
    lease.start();
    Ok(Some(lease))
}
