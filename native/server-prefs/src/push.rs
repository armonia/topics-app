//! `server/routes/push.ts`: the devices list and the writes of
//! `push_subscriptions`.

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

pub fn label_from_user_agent(user_agent: &str) -> &'static str {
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

const ROW: &str = "SELECT endpoint, device_id, device_label, enabled, when_open, user_agent, created_at, last_seen_at FROM push_subscriptions";

fn view(r: &[Value], this_device: Option<&str>) -> Value {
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
}

/// Stamps the paired device on the rows its browser subscribed before it was
/// recorded, so that revoking the device reaches them.
pub fn backfill(db: &Connection, auth_device: &str, this_device: &str) -> rusqlite::Result<()> {
    db.execute("UPDATE push_subscriptions SET auth_device_id = ? WHERE device_id = ? AND auth_device_id IS NULL", [auth_device, this_device])?;
    Ok(())
}

pub struct Subscription {
    pub endpoint: rusqlite::types::Value,
    pub p256dh: rusqlite::types::Value,
    pub auth: rusqlite::types::Value,
    pub user_agent: Option<String>,
    /// The browser's own id: it groups rows, it cannot carry a revocation.
    pub device_id: Option<String>,
    pub label: String,
    /// The paired device, from the identity of the request and never from the body.
    pub auth_device: Option<String>,
}

/// One device, one row. Re-subscribing keeps `enabled` and `when_open`.
pub fn subscribe(db: &Connection, s: &Subscription) -> rusqlite::Result<Value> {
    if let Some(id) = &s.device_id {
        db.execute("DELETE FROM push_subscriptions WHERE device_id = ?1 AND endpoint != ?2", rusqlite::params![id, s.endpoint])?;
    }
    db.execute(
        "INSERT INTO push_subscriptions (endpoint, keys_p256dh, keys_auth, user_agent, device_id, device_label, auth_device_id, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now'))
         ON CONFLICT(endpoint) DO UPDATE SET
           keys_p256dh = ?2, keys_auth = ?3, user_agent = ?4, device_id = ?5, device_label = ?6, auth_device_id = ?7, last_seen_at = datetime('now')",
        rusqlite::params![s.endpoint, s.p256dh, s.auth, s.user_agent, s.device_id, s.label, s.auth_device],
    )?;
    let row = db::rows(db, &format!("{ROW} WHERE endpoint = ?"), [&s.endpoint])?.pop();
    Ok(row.map_or(Value::Null, |r| view(&r, s.device_id.as_deref())))
}

/// The per-device switch, addressed by `deviceId` or by endpoint. `None`: no such
/// row, or one of another person. `own` is asked with a row's paired device.
pub fn set_prefs(db: &Connection, device_id: Option<&str>, endpoint: Option<&str>, enabled: Option<bool>, when_open: Option<&str>, own: &dyn Fn(Option<&str>) -> bool) -> rusqlite::Result<Option<Value>> {
    use rusqlite::types::Value as Sql;
    let (mut sets, mut args) = (Vec::new(), Vec::<Sql>::new());
    if let Some(on) = enabled {
        sets.push("enabled = ?");
        args.push(i64::from(on).into());
    }
    if let Some(when) = when_open {
        sets.push("when_open = ?");
        args.push(when.to_string().into());
    }
    let (column, key) = match device_id {
        Some(id) => ("device_id", id),
        None => ("endpoint", endpoint.unwrap_or_default()),
    };
    let found = db::rows(db, &format!("SELECT auth_device_id FROM push_subscriptions WHERE {column} = ?"), [key])?;
    if !found.first().is_some_and(|r| own(r[0].as_str())) {
        return Ok(None);
    }
    args.push(key.to_string().into());
    db.execute(&format!("UPDATE push_subscriptions SET {} WHERE {column} = ?", sets.join(", ")), rusqlite::params_from_iter(args))?;
    let Some(r) = db::rows(db, &format!("{ROW} WHERE {column} = ?"), [key])?.pop() else { return Ok(None) };
    let this = device_id.map(str::to_string).or_else(|| r[1].as_str().map(str::to_string));
    Ok(Some(view(&r, this.as_deref())))
}

pub fn unsubscribe(db: &Connection, endpoint: &rusqlite::types::Value) -> rusqlite::Result<()> {
    db.execute("DELETE FROM push_subscriptions WHERE endpoint = ?", [endpoint])?;
    Ok(())
}

/// `GET /api/push/devices`: the rows `own` says belong to the person asking.
pub fn devices(db: &Connection, this_device: Option<&str>, own: &dyn Fn(Option<&str>) -> bool) -> rusqlite::Result<Value> {
    let rows = db::rows(
        db,
        "SELECT endpoint, device_id, device_label, enabled, when_open, user_agent, created_at, last_seen_at, auth_device_id
           FROM push_subscriptions
          ORDER BY datetime(COALESCE(last_seen_at, created_at)) DESC",
        [],
    )?;
    let devices: Vec<Value> = rows.iter().filter(|r| own(r[8].as_str())).map(|r| view(r, this_device)).collect();
    Ok(json!({ "devices": devices }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_person_sees_and_switches_their_own_devices_only() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE push_subscriptions (endpoint TEXT, device_id TEXT, device_label TEXT, enabled INTEGER, when_open TEXT, user_agent TEXT, created_at TEXT, last_seen_at TEXT, auth_device_id TEXT);
             INSERT INTO push_subscriptions (endpoint, device_id, enabled, auth_device_id) VALUES ('a', 'mine', 1, NULL), ('b', 'theirs', 1, 'guest');",
        )
        .unwrap();
        let own = |auth: Option<&str>| auth.is_none();
        let listed = devices(&db, None, &own).unwrap();
        assert_eq!(listed["devices"].as_array().map(Vec::len), Some(1));
        assert_eq!(listed["devices"][0]["deviceId"], "mine");
        assert!(set_prefs(&db, Some("theirs"), None, Some(false), None, &own).unwrap().is_none());
        assert!(set_prefs(&db, Some("mine"), None, Some(false), None, &own).unwrap().is_some());
        let enabled: Vec<i64> = db.prepare("SELECT enabled FROM push_subscriptions ORDER BY endpoint").unwrap().query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
        assert_eq!(enabled, [0, 1]);
    }
}
