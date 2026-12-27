//! What `machine` needs from other slices.

use std::cmp::Ordering;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use serde_json::Value;

use crate::api::machine::{MachineSecurity, RunResult, SecurityCheck, ZonedParts};

pub type Fut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// `spawnBounded` as `machine-security-env.ts` uses it (area `processes`): both
/// streams read whole; `missing` when the executable cannot be started.
pub trait BoundedRunner: Send + Sync {
    fn run(&self, argv: Vec<String>, timeout: Duration) -> Fut<'_, RunResult>;
}

/// `device-time-zone.ts`, plus the offset `Date.parse` needs for a local time.
pub trait Calendar: Send + Sync {
    fn zoned_parts(&self, ms: i64) -> ZonedParts;
    fn start_of_day_ms(&self, ms: i64) -> i64;
    /// Local minus UTC at `ms`.
    fn utc_offset_ms(&self, ms: i64) -> i64;
}

/// `compareVersions` of `shared/modelMergeKey.ts`.
pub trait Versions: Send + Sync {
    fn compare(&self, a: &[u64], b: &[u64]) -> Ordering;
}

/// The two functions of `memory-history.ts` the pressure check calls.
pub trait MemoryPressure: Send + Sync {
    fn history_path(&self, app_data_dir: &str) -> String;
    /// `pressureCheck(parseMemoryHistory(text), now_s)`; `None` text reads as empty.
    fn check(&self, text: Option<&str>, now_s: i64) -> SecurityCheck;
}

/// The app settings of this area (`app-settings.ts`).
pub trait MachineSettings: Send + Sync {
    /// The raw `machineHealth` setting.
    fn machine_health(&self) -> Option<String>;
    /// `securityAlertsProjectId`.
    fn security_alerts_project_id(&self) -> Option<String>;
}

/// The paired nodes (`node-client.ts`, `claude-cloud/node.ts`), for the health round.
pub trait NodeAccess: Send + Sync {
    fn is_cloud_base_url(&self, base_url: &str) -> bool;
    /// `GET base_url + path` with the node's session cookie. `None`: no token,
    /// unreachable, or a deadline; otherwise status and JSON body (`Null` if not JSON).
    fn get_json<'a>(&'a self, machine_id: &'a str, base_url: &'a str, path: &'a str, timeout: Duration) -> Fut<'a, Option<(u16, Value)>>;
}

/// Readings owned by the dispatcher and the worktree slices.
pub trait HostGauges: Send + Sync {
    /// `machineSharesNow()`: CPU and memory percent.
    fn machine_shares(&self) -> (Option<f64>, Option<f64>);
    /// `fullestWorktreeVolume(nodeWorktreeDiskRoots())?.pct`.
    fn worktree_disk_pct(&self) -> Option<f64>;
}

#[derive(Debug, Clone)]
pub struct AlertCard {
    pub project_id: String,
    pub title: String,
    pub detail: String,
    /// The alert key.
    pub fingerprint: String,
    pub idempotency_key: String,
    pub description: String,
    pub bar: String,
    pub stay_local_reason: String,
}

/// The board writes of the security alerts (`card-dedupe.ts`, `tasks.ts`).
pub trait AlertBoard: Send + Sync {
    /// `(id, claude_task_id)` of the project's open alert cards:
    /// `claude_task_id LIKE prefix%`, not archived, not done.
    fn open_alert_cards<'a>(&'a self, project_id: &'a str, prefix: &'a str) -> Fut<'a, Result<Vec<(String, String)>, String>>;
    /// `gateAutomationCard`, then `create` and the broadcast unless it merged.
    fn open_card(&self, card: AlertCard) -> Fut<'_, Result<(), String>>;
    /// Service comment `comment`, then `done` by `agent:security-alerts`, then the broadcast.
    fn close_card<'a>(&'a self, project_id: &'a str, task_id: &'a str, comment: &'a str) -> Fut<'a, Result<(), String>>;
}

/// What the stop notice reads and writes of a chat.
pub trait Chat: Send + Sync {
    /// `machineStopToolError(cause)` (`abort-cause.ts`).
    fn stop_text(&self, cause: &str) -> String;
    /// `takeClosedNotices(sessionKey)` (`background-notice.ts`).
    fn take_closed_notices(&self, session_key: &str) -> Vec<Value>;
    fn message_by_id(&self, id: &str) -> Option<Value>;
    fn local_thread(&self, session_key: &str) -> Vec<Value>;
    /// `appendLocalMessage(sessionKey, "assistant", "", undefined, blocks)`; the new id.
    fn append_assistant(&self, session_key: &str, blocks: &[Value]) -> Value;
    fn broadcast(&self, frame: Value);
}

/// The secret store (`secret-store.ts`): names only, never a value.
pub trait SecretNames: Send + Sync {
    /// `loadAllowlistFromStateDir(dir).names`.
    fn allowlist(&self, state_dir: &str) -> Result<Vec<String>, String>;
    /// The names in the unpacked store, off macOS.
    fn unpacked(&self) -> Fut<'_, Result<Vec<String>, String>>;
}

/// `cpuGateClosed` of `dispatch-overflow.ts`.
pub trait CpuGate: Send + Sync {
    fn closed(&self, busy_percent: f64, was_closed: bool) -> bool;
}

/// The reading of one machine handed to the alerts.
pub type RoundMachines = Vec<(String, String, MachineSecurity)>;
