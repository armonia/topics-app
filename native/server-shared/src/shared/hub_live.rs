//! `shared/hub-live.ts`: the hub entries carried to clients in a `hub:live` frame.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const HUB_LIVE_TOPICS: [&str; 10] =
    ["pace", "mac", "services", "attesa", "alerts", "gates", "automations", "projects", "forecast", "pc"]; // allow-italian: "attesa" is the hub API key

/// `HubLiveTopic` is one of [`HUB_LIVE_TOPICS`].
pub type HubLiveTopic = &'static str;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HubLiveEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub at: f64,
}
