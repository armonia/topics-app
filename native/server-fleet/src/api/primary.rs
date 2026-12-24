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
    pub epoch: u64,
    pub confirmed: Vec<PrimaryHoldNode>,
    pub missing: Vec<PrimaryHoldNode>,
}
