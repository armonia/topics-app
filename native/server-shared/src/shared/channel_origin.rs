//! `shared/channel-origin.ts`: the channel a card came from.

use serde::{Deserialize, Serialize};

/// `"discord" | "whatsapp" | "telegram"`.
pub type ChannelKind = &'static str;

/// `channelKindOfIcon`.
pub fn channel_kind_of_icon(icon: Option<&str>) -> Option<ChannelKind> {
    match icon? {
        "Discord" => Some("discord"),
        "WhatsApp" => Some("whatsapp"),
        "Telegram" => Some("telegram"),
        _ => None,
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ChannelPlace {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread: Option<String>,
}
