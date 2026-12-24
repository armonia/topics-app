//! The two reads of `server/routes/push.ts`. The writes stay in Bun:
//! `push_subscriptions` has other writers there.

use std::path::Path;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::db;

/// The public key Bun wrote at boot; `None` leaves the answer to Bun, which makes it.
pub fn public_key(data_dir: &Path) -> Option<Value> {
    // The state folder is the data folder itself when `DATA_DIR` names it, else its parent.
    [Some(data_dir), data_dir.parent()].into_iter().flatten().find_map(|state| {
        let text = std::fs::read_to_string(state.join(".state").join("vapid-keys.json")).ok()?;
        let keys: Value = serde_json::from_str(&text).ok()?;
        let key = keys.get("publicKey")?.as_str()?;
        Some(json!({ "publicKey": key }))
    })
}

fn label_from_user_agent(user_agent: &str) -> &'static str {
    let s = user_agent.to_ascii_lowercase();
    let has = |needle: &str| s.contains(needle);
    // iPadOS calls itself "Macintosh": the iPad is asked before the Mac.
    if has("iphone") {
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

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

/// `GET /api/push/devices`, for a caller with no paired device of its own.
pub fn devices(db: &Connection, this_device: Option<&str>) -> rusqlite::Result<Value> {
    let rows = db::rows(
        db,
        "SELECT endpoint, device_id, device_label, enabled, when_open, user_agent, created_at, last_seen_at
           FROM push_subscriptions
          ORDER BY datetime(COALESCE(last_seen_at, created_at)) DESC",
        [],
    )?;
    let devices: Vec<Value> = rows
        .iter()
        .map(|r| {
            let label = r[2].as_str().map(crate::js::trim).filter(|s| !s.is_empty());
            let label = label.map(str::to_string).unwrap_or_else(|| label_from_user_agent(text(&r[5]).unwrap_or("")).to_string());
            let when_open = match r[4].as_str() {
                Some("in-app") => "in-app",
                _ => "native",
            };
            json!({
                "deviceId": r[1],
                "label": label,
                "enabled": r[3].as_f64() != Some(0.0),
                "whenOpen": when_open,
                "createdAt": r[6],
                "lastSeenAt": r[7],
                "isThisDevice": this_device.is_some_and(|id| r[1].as_str() == Some(id)),
            })
        })
        .collect();
    Ok(json!({ "devices": devices }))
}
