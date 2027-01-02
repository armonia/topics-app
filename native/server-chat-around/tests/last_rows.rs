//! The last row of an open chat is read again when it changed, and not otherwise.

use std::time::Duration;

use topics_server_chat_around::waiting_ask::{waiting_ask_started_at, LastRows};
use topics_server_core::rusqlite::{params, Connection};

/// Two statuses of the same length: the weight of the row cannot tell them apart.
const QUIET: &str = r#"[{"kind":"tool","toolCall":{"status":"waited_for_input_","startedAt":7}}]"#;
const ASKS: &str = r#"[{"kind":"tool","toolCall":{"status":"waiting_for_input","startedAt":7}}]"#;

fn chat() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, sort_order INTEGER, tool_calls TEXT, blocks TEXT)").unwrap();
    db.execute("INSERT INTO messages VALUES ('m1', 's', 1, '[]', ?)", [QUIET]).unwrap();
    db
}

fn since(rows: &LastRows, db: &Connection) -> Option<f64> {
    let (calls, blocks) = rows.body(db, "s").unwrap()?;
    waiting_ask_started_at(calls.as_deref(), blocks.as_deref(), Some(1.0), false)
}

/// @covers PERF-IDLE-READS-01
#[test]
fn a_row_where_nobody_waits_is_read_again_only_when_it_changes() {
    assert_eq!(QUIET.len(), ASKS.len());
    let (db, rows) = (chat(), LastRows::default());
    assert_eq!(rows.body(&db, "nobody").unwrap(), None);
    assert_eq!(since(&rows, &db), None);
    // Not read: another text of the same weight is not seen yet.
    db.execute("UPDATE messages SET blocks = ?", [ASKS]).unwrap();
    assert_eq!(since(&rows, &db), None);
    // One more character, and it is; then every time, as long as somebody waits.
    db.execute("UPDATE messages SET blocks = ?", [format!("{ASKS} ")]).unwrap();
    assert_eq!((since(&rows, &db), since(&rows, &db)), (Some(7.0), Some(7.0)));
    db.execute("UPDATE messages SET blocks = ?", [QUIET]).unwrap();
    assert_eq!(since(&rows, &db), None);
    // A new last row of the same weight is another row.
    db.execute("INSERT INTO messages VALUES ('m2', 's', 2, '[]', ?)", params![ASKS]).unwrap();
    assert_eq!(since(&rows, &db), Some(7.0));
}

#[test]
fn a_text_of_the_same_weight_is_found_when_the_reading_is_old() {
    let (db, rows) = (chat(), LastRows::holding(Duration::ZERO));
    assert_eq!(since(&rows, &db), None);
    db.execute("UPDATE messages SET blocks = ?", [ASKS]).unwrap();
    assert_eq!(since(&rows, &db), Some(7.0));
}
