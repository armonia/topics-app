//! `shared/pty-bridge.ts`: why the terminal bridge in use is the one it is.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PtyBridgeReason {
    Override,
    Checkout,
    Disabled,
    Stale,
    NotBuilt,
    Reused,
    Disconnected,
    NotConnected,
}
