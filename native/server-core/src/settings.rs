//! The settings row of the app (`ui_state`, key `settings`): one JSON object.

use rusqlite::{Connection, OptionalExtension};
use serde_json::{Map, Value};

/// Empty when there is no row or it is not an object.
pub fn read(db: &Connection) -> rusqlite::Result<Map<String, Value>> {
    let row: Option<Option<String>> = db.query_row("SELECT value FROM ui_state WHERE key = 'settings'", [], |r| r.get(0)).optional()?;
    Ok(row.flatten().and_then(|text| serde_json::from_str::<Value>(&text).ok()).and_then(|v| v.as_object().cloned()).unwrap_or_default())
}

/// The ids of the slices that are on. `env` is `TOPICS_RUST_SLICES` (ids by
/// comma): when it is set, even empty, it wins over the `rustSlices` setting.
pub fn slice_ids(env: Option<&str>, settings: &Map<String, Value>) -> Vec<String> {
    let ids: Vec<&str> = match env {
        Some(list) => list.split(',').collect(),
        None => settings.get("rustSlices").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default(),
    };
    ids.into_iter().map(str::trim).filter(|id| !id.is_empty()).map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slice_is_off_unless_named() {
        let row = serde_json::json!({ "rustSlices": ["files", 3] });
        let settings = row.as_object().unwrap();
        assert_eq!(slice_ids(None, settings), ["files"]);
        assert!(slice_ids(Some(""), settings).is_empty());
        assert_eq!(slice_ids(Some("a, b"), &Map::new()), ["a", "b"]);
        assert!(slice_ids(None, &Map::new()).is_empty());
    }
}
