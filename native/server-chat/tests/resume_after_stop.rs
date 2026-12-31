//! A turn the person stopped is never started again by the server: the whole
//! pass, on a database, with the chat route replaced by a note of what it got.
//!
//! @covers RESUME-01

use serde_json::{json, Value};
use topics_server_chat::driver;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, Connection};
use topics_server_shared::server::cancelled_notice::{is_resumable_cause, STOP_PRESSED_LOG_TITLE, USER_ABORT_LOG_TITLE};

const CHAT: &str = "topic:s";
/// The message is four minutes old; a Stop on its turn came right after it.
const ASKED: i64 = 230_000;
const STOPPED: i64 = 225_000;

#[derive(Default)]
struct Case<'a> {
    name: &'a str,
    /// Rows of `activity_log`: chat, title, how long ago.
    logged: &'a [(&'a str, &'a str, i64)],
    /// The end this process remembers: cause, how long ago.
    remembered: Option<(&'a str, i64)>,
    /// The cause written on the cut answer, when there is an answer.
    cut: Option<&'a str>,
}

/// Runs one pass: the messages sent again, and the rows the chat has after it.
fn pass(case: Case) -> (usize, i64) {
    let path = std::env::temp_dir().join(format!("chat-stop-{}-{}.db", case.name, std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT, tool_calls TEXT, partial INTEGER,
         timestamp TEXT, sort_order INTEGER, parent_id TEXT, branch_index INTEGER);
         CREATE TABLE activity_log (id INTEGER PRIMARY KEY, timestamp TEXT, category TEXT, title TEXT, session_key TEXT);
         CREATE TABLE compaction_markers (id TEXT PRIMARY KEY, session_key TEXT, after_message_id TEXT, trigger TEXT);
         CREATE TABLE resend_counts (message_id TEXT PRIMARY KEY, session_key TEXT, attempts INTEGER, free_probes INTEGER, last_copy_id TEXT, updated_at TEXT);",
    )
    .unwrap();
    let now = now_ms();
    let ago = |ms: i64| iso_time(now - ms);
    db.execute("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES ('u', ?, 'user', 'merge it', ?, 0)", params![CHAT, ago(ASKED)]).unwrap();
    if let Some(cause) = case.cut {
        let blocks = json!([{ "kind": "error", "text": "a sentence no list knows", "cause": cause }]).to_string();
        db.execute(
            "INSERT INTO messages (id, session_key, role, content, blocks, timestamp, sort_order, parent_id) VALUES ('a', ?, 'assistant', '', ?, ?, 1, 'u')",
            params![CHAT, blocks, ago(STOPPED)],
        )
        .unwrap();
    }
    for (chat, title, at) in case.logged {
        db.execute("INSERT INTO activity_log (timestamp, category, title, session_key) VALUES (?, 'stream', ?, ?)", params![ago(*at), title, chat]).unwrap();
    }
    let ends = match case.remembered {
        Some((cause, at)) => json!({ CHAT: { "info": { "end": "cancelled", "cause": cause }, "atMs": now - at } }),
        None => json!({}),
    };
    // Which causes are the machine's, as the server itself answers.
    let resumable: Vec<&str> = ["user", "watchdog", "server-shutdown"].into_iter().filter(|c| is_resumable_cause(&json!(c))).collect();
    let log = driver::dispatch(
        "resume.sweep",
        &json!({
            "db": path.to_str().unwrap(),
            "bootedAtMs": now - 60_000,
            "topics": { CHAT: { "id": "s", "archived": false } },
            "ends": ends,
            "notSteeredSql": "1 = 1",
            "machineSql": "0",
            "notices": { "resumable": resumable, "logTitles": [USER_ABORT_LOG_TITLE, STOP_PRESSED_LOG_TITLE] },
        }),
    )
    .unwrap();
    let sent = log.as_array().unwrap().iter().filter(|entry| entry.get("send").is_some_and(Value::is_string)).count();
    let rows = db.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0)).unwrap();
    drop(db);
    let _ = std::fs::remove_file(&path);
    (sent, rows)
}

#[test]
fn a_turn_the_person_stopped_is_not_sent_again() {
    // Remembered by the process that was stopped.
    assert_eq!(pass(Case { name: "remembered", remembered: Some(("user", STOPPED)), ..Case::default() }), (0, 1));
    // After a restart nothing is remembered: the log says it, under either title it is written with.
    for (name, title) in [("aborted", "stream aborted by user"), ("pressed", "stop pressed by user")] {
        assert_eq!(pass(Case { name, logged: &[(CHAT, title, STOPPED)], ..Case::default() }), (0, 1), "{title}");
    }
    // An answer already begun, cut by the person.
    assert_eq!(pass(Case { name: "answer", cut: Some("user"), ..Case::default() }), (0, 2));
}

#[test]
fn a_turn_the_machine_cut_is_sent_again_once() {
    // Nobody stopped it: a notice in the chat, then one resend.
    assert_eq!(pass(Case { name: "nobody", ..Case::default() }), (1, 2));
    // A Stop of the turn before, or of another chat, does not silence this one.
    assert_eq!(pass(Case { name: "before", remembered: Some(("user", 300_000)), ..Case::default() }), (1, 2));
    let elsewhere = [(CHAT, "stop pressed by user", 300_000), ("topic:other", "stop pressed by user", STOPPED)];
    assert_eq!(pass(Case { name: "elsewhere", logged: &elsewhere, ..Case::default() }), (1, 2));
    // The watchdog is not a person.
    assert_eq!(pass(Case { name: "watchdog", remembered: Some(("watchdog", STOPPED)), ..Case::default() }), (1, 2));
    assert_eq!(pass(Case { name: "cut", cut: Some("watchdog"), ..Case::default() }), (1, 2));
}
