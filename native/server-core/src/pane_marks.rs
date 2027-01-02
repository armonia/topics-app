//! `scripts/lib/db/pane-close-marks.ts`: the close markers of `pane-store-v2`.
//!
//! A close without its seq beats every later reopen, and one that keeps the
//! seq of an older close loses to a tab it should have closed. So a new marker
//! drops the old seq, and takes its own from the row that stores it.

use serde_json::{Map, Value};

use crate::js;

pub const PANE_STORE_KEY: &str = "pane-store-v2";
const MARKS: [&str; 3] = ["tombstones", "tombstoneSeqs", "tombstoneArchived"];

fn is_seq(value: Option<&Value>) -> bool {
    value.and_then(Value::as_f64).is_some_and(|n| n > 0.0)
}

/// Marks `id` as closed at `at`; the seq comes from [`date_closes`].
pub fn mark_closed(snapshot: &mut Map<String, Value>, id: &str, at: i64) {
    if !snapshot.get("tombstones").is_some_and(Value::is_object) {
        snapshot.insert("tombstones".into(), Value::Object(Map::new()));
    }
    if let Some(Value::Object(marks)) = snapshot.get_mut("tombstones") {
        marks.insert(id.into(), Value::from(at));
    }
    if let Some(Value::Object(seqs)) = snapshot.get_mut("tombstoneSeqs") {
        seqs.shift_remove(id);
    }
}

/// Removes the marker of `id` from every map.
pub fn retract_close(snapshot: &mut Map<String, Value>, id: &str) {
    for key in MARKS {
        if let Some(Value::Object(marks)) = snapshot.get_mut(key) {
            marks.shift_remove(id);
        }
    }
}

/// Gives a seq to every close that has none: the highest the row knows.
pub fn date_closes(snapshot: &mut Value, server_seq: i64) -> bool {
    let Some(root) = snapshot.as_object_mut() else { return false };
    let Some(Value::Object(marks)) = root.get("tombstones") else { return false };
    if server_seq <= 0 {
        return false;
    }
    let known = root.get("tombstoneSeqs").and_then(Value::as_object);
    let undated: Vec<String> = marks
        .iter()
        .filter(|(id, mark)| !is_seq(known.and_then(|k| k.get(id.as_str()))) && !is_seq(mark.get("seq")))
        .map(|(id, _)| id.clone())
        .collect();
    if undated.is_empty() {
        return false;
    }
    let last = root.get("lastSeq").filter(|v| v.as_f64().is_some_and(|n| n > server_seq as f64)).cloned();
    let seq = last.unwrap_or_else(|| Value::from(server_seq));
    if known.is_none() {
        root.insert("tombstoneSeqs".into(), Value::Object(Map::new()));
    }
    if let Some(Value::Object(seqs)) = root.get_mut("tombstoneSeqs") {
        for id in undated {
            seqs.insert(id, seq.clone());
        }
    }
    true
}

/// The text of a row about to be stored under `server_seq`, its closes dated.
/// `None` when it can be stored as it is.
pub fn dated_text(key: &str, text: &str, server_seq: i64) -> Option<String> {
    if key != PANE_STORE_KEY {
        return None;
    }
    let mut value: Value = serde_json::from_str(text).ok()?;
    date_closes(&mut value, server_seq).then(|| js::stringify(&value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_new_close_never_keeps_the_seq_of_an_old_one() {
        let mut row = json!({ "tombstones": { "b": 1, "c": { "at": 1, "seq": 4 } }, "tombstoneSeqs": { "a": 10 }, "lastSeq": 60 });
        mark_closed(row.as_object_mut().unwrap(), "a", 7);
        assert_eq!(row["tombstoneSeqs"], json!({}));
        assert!(date_closes(&mut row, 61));
        assert_eq!(row["tombstoneSeqs"], json!({ "b": 61, "a": 61 }));
        assert!(!date_closes(&mut row, 99), "a close is dated once");
        retract_close(row.as_object_mut().unwrap(), "a");
        assert_eq!((&row["tombstones"]["a"], &row["tombstoneSeqs"]["a"]), (&Value::Null, &Value::Null));
    }

    #[test]
    fn only_the_pane_store_is_dated() {
        let text = r#"{"tombstones":{"a":1},"lastSeq":90}"#;
        assert_eq!(dated_text("other", text, 5), None);
        assert_eq!(dated_text(PANE_STORE_KEY, "{}", 5), None);
        assert_eq!(dated_text(PANE_STORE_KEY, text, 5).as_deref(), Some(r#"{"tombstones":{"a":1},"lastSeq":90,"tombstoneSeqs":{"a":90}}"#));
    }
}
