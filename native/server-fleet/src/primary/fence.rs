//! The client write fence of a server that is handing, or handed, the primary
//! over (`primary-fence.ts`).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};
use topics_server_core::js;

use super::boot_hold::BootHold;
use super::fsx;
use super::markers::{read_retired, RetiredPhase, RetiredState, RETIRED_FILE};
use super::replica::replica_commands_from_env;
use super::role::PrimaryRole;
use super::store::Env;
use super::switch::{is_refused_when_retired, moved_response, PendingChange, ReceiveChecks, Switch, DB_NAME};
use crate::api::primary::PRIMARY_HOLD_RELEASE_PATH;
use crate::ports::primary::Host;

pub const BOOT_HOLD_CODE: &str = "primary_waiting_for_nodes";

/// An answer the front sends instead of the request's own.
#[derive(Debug, Clone, PartialEq)]
pub struct Refusal {
    pub status: u16,
    pub headers: Vec<(&'static str, &'static str)>,
    pub body: String,
}

impl Refusal {
    pub fn json(status: u16, body: Value) -> Self {
        Self { status, headers: vec![("content-type", "application/json"), ("cache-control", "no-store")], body: js::stringify(&body) }
    }
}

fn is_open_during_boot_hold(pathname: &str, method: &str) -> bool {
    // The person's key and its code are files, not the database, and ending the wait takes their signature.
    let open = ["/api/machines/pair", "/api/person-key", "/api/person-key/code", PRIMARY_HOLD_RELEASE_PATH];
    method.eq_ignore_ascii_case("POST") && open.contains(&pathname)
}

pub struct Fence {
    role: Arc<PrimaryRole>,
    hold: Arc<BootHold>,
    host: Arc<dyn Host>,
    app_data_dir: PathBuf,
    current: Mutex<Option<RetiredState>>,
}

impl Fence {
    pub fn new(role: Arc<PrimaryRole>, hold: Arc<BootHold>, host: Arc<dyn Host>, app_data_dir: PathBuf) -> Self {
        Self { role, hold, host, app_data_dir, current: Mutex::new(None) }
    }

    pub fn role(&self) -> &PrimaryRole {
        &self.role
    }

    pub fn host(&self) -> &dyn Host {
        self.host.as_ref()
    }

    pub fn app_data_dir(&self) -> &Path {
        &self.app_data_dir
    }

    fn lock(&self) -> MutexGuard<'_, Option<RetiredState>> {
        self.current.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn state(&self) -> Option<RetiredState> {
        self.lock().clone()
    }

    /// `setPrimaryFence`.
    pub fn set(&self, next: Option<RetiredState>) {
        let phase = next.as_ref().map(|n| n.phase);
        *self.lock() = next;
        self.role.fence_internal_writes(phase.is_some());
        // Every phase but `set-aside` still has the handed over DB open: read-only.
        self.host.set_database_read_only(phase.is_some_and(|p| p != RetiredPhase::SetAside));
        self.host.select_retired_database_file(phase == Some(RetiredPhase::SetAside));
    }

    /// `primary_moved` for a refused request while the fence is up.
    pub fn retired_refusal(&self, pathname: &str, method: &str) -> Option<Refusal> {
        let fence = self.state()?;
        is_refused_when_retired(pathname, method, fence.phase).then(|| moved_response(&fence))
    }

    /// The access gate first, the fence after it, then the boot wait.
    pub fn gated_refusal(&self, access_gate: impl FnOnce() -> Option<Refusal>, pathname: &str, method: &str) -> Option<Refusal> {
        access_gate().or_else(|| self.retired_refusal(pathname, method)).or_else(|| self.boot_hold_refusal(pathname, method))
    }

    pub fn boot_hold_refusal(&self, pathname: &str, method: &str) -> Option<Refusal> {
        if !self.role.is_boot_hold_active() || pathname == "/ws" || pathname.starts_with("/ws/") {
            return None;
        }
        if !is_refused_when_retired(pathname, method, RetiredPhase::SetAside) || is_open_during_boot_hold(pathname, method) {
            return None;
        }
        let hold = self.hold.status();
        let missing = hold.missing.iter().map(|n| n.name.as_str()).collect::<Vec<_>>().join(", ");
        let detail = if missing.is_empty() { String::new() } else { format!(" (missing: {missing})") };
        let mut refusal = Refusal::json(
            503,
            json!({
                "code": BOOT_HOLD_CODE,
                "error": format!("This computer is waiting for its nodes to confirm it is still the primary{detail}: it writes nothing until they answer"),
                "hold": serde_json::to_value(&hold).unwrap_or(Value::Null),
            }),
        );
        refusal.headers.push(("retry-after", "30"));
        Some(refusal)
    }

    /// The boot half, BEFORE the DB opens: the pending change is applied, then
    /// the fence is read from the marker. A failure is logged and the server
    /// boots on what is there, still fenced if a marker says so.
    pub fn boot_primary_change(&self, switch: &Switch, inputs: &PendingChange) {
        if let Err(error) = switch.apply_pending_primary_change(inputs) {
            (inputs.log)(&format!("[primary] the pending primary change could not be applied: {error}"));
        }
        self.set(read_retired(&inputs.app_data_dir));
        if let Some(fence) = self.state() {
            (inputs.log)(&format!(
                "[primary] this server handed the primary over to {} at epoch {} ({}): client writes are refused",
                fence.to_name.as_deref().unwrap_or(&fence.to_machine_id),
                fence.epoch,
                fence.phase.as_str()
            ));
        }
    }

    /// Right after the role is read at boot: a retired marker wins over "primary".
    pub fn hold_retired_role(&self, log: &dyn Fn(&str)) {
        let Some(fence) = self.state() else { return };
        if !self.role.is_primary() {
            return;
        }
        match self.role.adopt(&fence.to_machine_id, fence.epoch) {
            Ok(_) => log(&format!(
                "[primary] retired marker found ({}): this server boots as a secondary of {} at epoch {}",
                fence.phase.as_str(),
                fence.to_machine_id,
                fence.epoch
            )),
            // The fence stays up either way.
            Err(error) => log(&format!("[primary] retired marker found but the role could not follow it: {error}")),
        }
    }

    /// The epoch a reclaim would take, while there is something to take back: an
    /// order kept for a reclaim that is then refused would stay valid on disk.
    pub fn reclaim_epoch(&self) -> Option<i64> {
        read_retired(&self.app_data_dir)
            .filter(|marker| matches!(marker.phase, RetiredPhase::Uncertain | RetiredPhase::Sent))
            .map(|marker| marker.epoch.max(self.role.epoch()) + 1)
    }

    /// The way out of `uncertain` or `sent`, after a person checked. Errors: `(code, message)`.
    pub fn reclaim(&self) -> Result<i64, (&'static str, String)> {
        let Some(marker) = read_retired(&self.app_data_dir) else {
            return Err(("not_retired", "this server did not hand the primary over".into()));
        };
        if !matches!(marker.phase, RetiredPhase::Uncertain | RetiredPhase::Sent) {
            let to = marker.to_name.as_deref().unwrap_or(&marker.to_machine_id);
            return Err(("not_uncertain", format!("the switch to {to} is {}: it cannot be taken back", marker.phase.as_str())));
        }
        let epoch = self.reclaim_epoch().unwrap_or_else(|| marker.epoch + 1);
        self.role.adopt(&self.role.local_machine_id(), epoch).map_err(|e| ("error", e))?;
        fsx::remove_all(&self.app_data_dir.join(RETIRED_FILE)).map_err(|e| ("error", e.to_string()))?;
        self.set(None);
        self.host.restart_server();
        Ok(epoch)
    }
}

/// The folders a restore writes into and the replica commands, as the boot
/// resolves them. The folders come from the caller (`data-dir.ts`).
pub fn receive_checks_for(secrets_dir: PathBuf, app_data_dir: PathBuf, data_dir: &Path, home: &Path, env: &Env) -> ReceiveChecks {
    ReceiveChecks::new(secrets_dir, app_data_dir, data_dir.join(DB_NAME), home.join(".claude").join("projects"), replica_commands_from_env(env))
}
