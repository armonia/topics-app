//! `shared/push-device.ts`, `server/push-devices.ts`, `server/push-recipients.ts`.
//! `push_subscriptions` is only read here; its writers are Bun's routes.

use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::{self, types::ValueRef, Connection};

use super::text;

pub const DEFAULT_WHEN_OPEN: &str = "native";

/// `None` for a value nobody recognises.
pub fn parse_when_open(value: &str) -> Option<&'static str> {
    match value {
        "native" => Some("native"),
        "in-app" => Some("in-app"),
        _ => None,
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct PushDeviceRow {
    pub device_id: Option<String>,
    pub device_label: Option<String>,
    pub enabled: Option<i64>,
    pub when_open: Option<String>,
    pub user_agent: Option<String>,
    pub created_at: Option<String>,
    pub last_seen_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushDeviceView {
    pub device_id: Option<String>,
    pub label: String,
    pub enabled: bool,
    pub when_open: &'static str,
    pub created_at: Option<String>,
    pub last_seen_at: Option<String>,
    pub is_this_device: bool,
}

pub fn device_label_from_user_agent(user_agent: Option<&str>) -> &'static str {
    let s = text::trim(user_agent.unwrap_or("")).to_ascii_lowercase();
    let has = |part: &str| s.contains(part);
    if s.is_empty() {
        "Dispositivo"
    } else if has("iphone") {
        "iPhone"
    } else if has("ipad") {
        "iPad"
    } else if has("android") {
        if has("mobile") { "Android" } else { "Tablet Android" }
    } else if has("macintosh") || has("mac os x") {
        "Mac"
    } else if has("windows") {
        "Windows"
    } else if has("cros") {
        "ChromeOS"
    } else if has("linux") {
        "Linux"
    } else {
        "Dispositivo"
    }
}

pub fn to_device_view(row: &PushDeviceRow, this_device: Option<&str>) -> PushDeviceView {
    let named = row.device_label.as_deref().map(text::trim).filter(|l| !l.is_empty());
    PushDeviceView {
        device_id: row.device_id.clone(),
        label: named.unwrap_or_else(|| device_label_from_user_agent(row.user_agent.as_deref())).into(),
        enabled: row.enabled != Some(0),
        when_open: row.when_open.as_deref().and_then(parse_when_open).unwrap_or(DEFAULT_WHEN_OPEN),
        created_at: row.created_at.clone(),
        last_seen_at: row.last_seen_at.clone(),
        is_this_device: this_device.is_some() && row.device_id.as_deref() == this_device,
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct DeliverableSubscription {
    pub endpoint: String,
    pub keys_p256dh: String,
    pub keys_auth: String,
    pub when_open: Option<String>,
    pub device_label: Option<String>,
    /// Whose preferences it follows, and which channel it is (`notices`).
    pub auth_device_id: Option<String>,
    pub user_agent: Option<String>,
}

fn said(row: &rusqlite::Row, column: usize) -> rusqlite::Result<Option<String>> {
    Ok(match row.get_ref(column)? {
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Integer(n) => Some(n.to_string()),
        ValueRef::Real(n) => Some(n.to_string()),
        ValueRef::Null => None,
    })
}

/// Who can be reached now: enabled, and not a revoked device.
pub fn deliverable_subscriptions(db: &Connection) -> rusqlite::Result<Vec<DeliverableSubscription>> {
    let mut statement = db.prepare(
        "SELECT ps.endpoint, ps.keys_p256dh, ps.keys_auth, ps.when_open, ps.device_label, ps.auth_device_id, ps.user_agent
           FROM push_subscriptions ps
           LEFT JOIN devices d ON d.id = ps.auth_device_id
          WHERE ps.enabled = 1
            AND (ps.auth_device_id IS NULL OR (d.id IS NOT NULL AND d.revoked_at IS NULL AND d.access = 'full'))",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(DeliverableSubscription {
            endpoint: said(row, 0)?.unwrap_or_default(),
            keys_p256dh: said(row, 1)?.unwrap_or_default(),
            keys_auth: said(row, 2)?.unwrap_or_default(),
            when_open: said(row, 3)?,
            device_label: said(row, 4)?,
            auth_device_id: said(row, 5)?,
            user_agent: said(row, 6)?,
        })
    })?;
    rows.collect()
}
