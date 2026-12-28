//! `server/services/topic-browser-teardown.ts`: a topic's browser window dies
//! with the topic. The caller's slice must own `ui_state` to run this.

use std::collections::HashSet;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, params_from_iter, Connection, TransactionBehavior};

use super::util::utf16_len;

pub const TOPIC_BROWSER_PREFIX: &str = "topic-browser:";

pub fn topic_browser_key_for(topic_id: &str) -> String {
    format!("{TOPIC_BROWSER_PREFIX}{topic_id}")
}

#[derive(Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeardownReport {
    pub keys_deleted: Vec<String>,
    pub bytes_freed: usize,
    pub contexts_released: Vec<String>,
}

/// The sheets of a persisted window; the row is untrusted JSON.
fn sheet_context_ids(value: &str) -> Vec<String> {
    let parsed: Value = serde_json::from_str(value).unwrap_or(Value::Null);
    parsed
        .get("tabs")
        .and_then(Value::as_array)
        .map(|tabs| tabs.iter().filter_map(|t| t.get("contextId").and_then(Value::as_str)).filter(|s| !s.is_empty()).map(str::to_string).collect())
        .unwrap_or_default()
}

/// Where the page of a context is, as the window of that chat last saved it.
pub fn topic_sheet_url(db: &Connection, window_topic_id: &str, context_id: &str) -> Option<String> {
    let key = topic_browser_key_for(window_topic_id);
    let value: String = db.query_row("SELECT value FROM ui_state WHERE key = ?", [key], |r| r.get(0)).ok()?;
    let parsed: Value = serde_json::from_str(&value).ok()?;
    let tab = parsed["tabs"].as_array()?.iter().find(|t| t["contextId"] == context_id)?;
    tab["url"].as_str().filter(|url| !url.is_empty() && *url != "about:blank").map(str::to_owned)
}

fn take_rows(db: &Connection, keys: &[String]) -> rusqlite::Result<Vec<(String, String)>> {
    let placeholders = vec!["?"; keys.len()].join(",");
    let tx = rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let rows: Vec<(String, String)> = tx
        .prepare(&format!("SELECT key, value FROM ui_state WHERE key IN ({placeholders})"))?
        .query_map(params_from_iter(keys), |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default())))?
        .collect::<rusqlite::Result<_>>()?;
    if !rows.is_empty() {
        tx.execute(&format!("DELETE FROM ui_state WHERE key IN ({placeholders})"), params_from_iter(keys))?;
    }
    tx.commit()?;
    Ok(rows)
}

/// Drops the window of each topic and releases the contexts behind its sheets.
/// A database failure is logged and never fails the archive.
pub fn purge_topic_browser_state(
    db: &Connection,
    topic_ids: &[String],
    broadcast: &dyn Fn(Value),
    destroy_context: &dyn Fn(&str),
) -> TeardownReport {
    let mut seen = HashSet::new();
    let ids: Vec<&String> = topic_ids.iter().filter(|id| !id.is_empty() && seen.insert(id.as_str())).collect();
    if ids.is_empty() {
        return TeardownReport::default();
    }
    let keys: Vec<String> = ids.iter().map(|id| topic_browser_key_for(id)).collect();
    let found = match take_rows(db, &keys) {
        Ok(found) => found,
        Err(error) => {
            let ids = ids.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(",");
            eprintln!("[topic-browser] teardown failed for topicIds={ids}: {error}");
            return TeardownReport::default();
        }
    };
    let contexts: Vec<String> = found.iter().flat_map(|(_, value)| sheet_context_ids(value)).collect();
    for context in &contexts {
        broadcast(json!({ "type": "browser:close-pane", "contextId": context }));
        destroy_context(context);
    }
    TeardownReport {
        bytes_freed: found.iter().map(|(k, v)| utf16_len(k) + utf16_len(v)).sum(),
        keys_deleted: found.into_iter().map(|(k, _)| k).collect(),
        contexts_released: contexts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// NATDEL-07: the address a page is rebuilt from is the one its window last saved.
    #[test]
    fn the_address_of_a_page_is_the_one_its_window_saved() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            r#"CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT);
            INSERT INTO ui_state VALUES ('topic-browser:w', '{"tabs":[{"contextId":"a","url":"https://a/now"},{"contextId":"b","url":"about:blank"},{"contextId":"c"}]}'), ('topic-browser:bad', '{oops');"#,
        )
        .unwrap();
        assert_eq!(topic_sheet_url(&db, "w", "a").as_deref(), Some("https://a/now"));
        for (window, context) in [("w", "b"), ("w", "c"), ("w", "gone"), ("bad", "a"), ("none", "a")] {
            assert_eq!(topic_sheet_url(&db, window, context), None, "{window} {context}");
        }
    }
}
