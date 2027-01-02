//! The primary computer: role, lease, switch (`shared/primary-hold.ts`).

use serde::{Deserialize, Serialize};

pub const PRIMARY_HOLD_PATH: &str = "/api/machines/primary-hold";
pub const PRIMARY_HOLD_RELEASE_PATH: &str = "/api/machines/primary-hold/release";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrimaryHoldNode {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrimaryHoldStatus {
    pub active: bool,
    pub epoch: i64,
    pub confirmed: Vec<PrimaryHoldNode>,
    pub missing: Vec<PrimaryHoldNode>,
    /// This server writes, but these nodes never confirmed it since the boot.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unconfirmed: Vec<PrimaryHoldNode>,
}

pub use crate::primary::boot_hold::BootHold;
pub use crate::primary::fence::{Fence, Refusal};
pub use crate::primary::lease::{LeaseDeps, PrimaryLease};
pub use crate::primary::role::{PrimaryRole, RoleDeps};
pub use crate::primary::switch::{Switch, SwitchDirs};
