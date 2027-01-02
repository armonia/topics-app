//! A cut must not lose what the person wrote, and a row the machine wrote must
//! not pass for theirs. The case of 2026-12-27: of the three "last messages of
//! the person" quoted after a cut, two were a sub-agent's notice and a resume.
//!
//! @covers CHAT-COMPACT-08

#[path = "support/session_fakes.rs"]
mod fakes;

use fakes::*;
use serde_json::{json, Value};
use topics_server_native_agent::api::{AgentMessage, ChatRole, Content};
use topics_server_native_agent::engine::history_rehydrate::{history_from_persisted_thread, rehydrate_history, PersistedTurn};
use topics_server_native_agent::engine::user_words::{dropped_notice, PERSON_WORDS_BUDGET};
use topics_server_native_agent::engine::{person_words_of_rows, run_agent_turn, AgentTurnOptions};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_native_agent::host::engine::Threads;
use topics_server_native_agent::ports::ThreadStore;

fn minute(i: usize) -> String {
    format!("2026-12-25T{:02}:{:02}:00.000Z", i / 60, i % 60)
}

/// What the person typed, short as real feedback is, with a tag no other row holds.
fn said(i: usize) -> String {
    let line = ["wow, keep this one", "the bar is too low", "top", "no, the previous cut was better"][i % 4];
    format!("{line} <person-{i:02}>")
}

/// The automatic rows of a real chat, each with the sender the server records.
fn machine(i: usize) -> (String, Value) {
    let tag = format!("<machine-{i:03}>");
    let party = json!({ "from": { "topicId": "other" }, "to": { "topicId": "this" } });
    match i % 7 {
        0 => (format!("Sub-agent finished {tag}"), json!([{ "kind": "subagent-result", "results": [], "wake": true }])),
        1 => (format!("Command `render` finished {tag}"), json!([{ "kind": "process-exit", "processId": "p", "exitCode": 0, "label": "render", "wake": true }])),
        2 => (format!("From another chat {tag}"), json!([{ "kind": "agent-message", "route": party }])),
        3 => (format!("Daily check {tag}"), json!([{ "kind": "scheduled-job", "jobId": "j", "runId": "r" }])),
        4 => (format!("The hook asks to go on {tag}"), json!([{ "kind": "hook-nudge", "attempt": 1 }])),
        5 => (format!("Steered by an agent {tag}"), json!([{ "kind": "steered", "byAgent": true }])),
        _ => (format!("[Topics] Your previous turn was cut by an error before it finished. {tag}"), Value::Null),
    }
}

fn user(n: usize, content: String, blocks: Value) -> Value {
    json!({ "id": format!("u{n}"), "role": "user", "content": content, "blocks": blocks, "timestamp": minute(n) })
}

fn reply(n: usize) -> Value {
    json!({ "id": format!("a{n}"), "role": "assistant", "content": format!("work {n} {}", "x".repeat(2_000)) })
}

struct Sent {
    /// Every text of the request the model got.
    all: String,
    /// The first message, where the notice of the cut lives.
    head: String,
}

/// The thread rebuilt under a small window, then sent: the request as the API got it.
async fn after_the_cut(mut rows: Vec<Value>) -> Sent {
    rows.push(user(rows.len(), "and now? <current>".into(), Value::Null));
    let w = World::new();
    let api = FakeApi::start(vec![sse_text("ok")]).await;
    let engine = wired_engine(&w, &api);
    let thread: Vec<PersistedTurn> = rows.iter().map(PersistedTurn::from_value).collect();
    let mut history = history_from_persisted_thread(&thread, 1, Some(20_000), engine.host.as_ref(), &engine);
    history.push(AgentMessage { role: ChatRole::User, content: Content::Text("and now? <current>".into()) });
    let options = AgentTurnOptions { model: "claude-sonnet-5-5".into(), ..AgentTurnOptions::default() };
    run_agent_turn(&engine, options, &mut history, &mut Default::default(), None, Heard::new()).await.unwrap();
    let body: Value = serde_json::from_str(&api.bodies()[0]).unwrap();
    let text_of = |m: &Value| match &m["content"] {
        Value::String(s) => s.clone(),
        blocks => blocks.as_array().into_iter().flatten().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n"),
    };
    let messages = body["messages"].as_array().unwrap();
    Sent { all: messages.iter().map(text_of).collect::<Vec<_>>().join("\n"), head: text_of(&messages[0]) }
}

fn assert_every_word_in_order(sent: &Sent, words: usize) {
    assert!(sent.head.contains("were removed to fit the context window"), "nothing was cut");
    let at: Vec<usize> = (0..words)
        .map(|i| sent.all.find(&said(i)).unwrap_or_else(|| panic!("the person's message {i} is gone:\n{}", sent.head)))
        .collect();
    assert!(at.windows(2).all(|w| w[0] < w[1]), "out of order: {at:?}");
}

#[tokio::test]
async fn forty_messages_of_the_person_survive_a_cut_and_no_notice_counts_as_theirs() {
    let mut rows = vec![user(0, "Make the reel.".into(), Value::Null), reply(0)];
    for i in 0..40 {
        rows.push(user(rows.len(), said(i), Value::Null));
        rows.push(reply(rows.len()));
    }
    for i in 0..5 {
        let (content, blocks) = machine(i);
        rows.push(user(rows.len(), content, blocks));
        rows.push(reply(rows.len()));
    }
    let sent = after_the_cut(rows).await;
    assert_every_word_in_order(&sent, 40);
    assert!(!sent.head.contains("<machine-"), "an automatic message is quoted as the person's:\n{}", sent.head);
}

#[tokio::test]
async fn thirty_messages_among_two_hundred_automatic_ones_all_come_back_dated() {
    let mut rows = vec![user(0, "Make the reel.".into(), Value::Null), reply(0)];
    let mut dates = Vec::new();
    let mut automatic = 0;
    for i in 0..30 {
        dates.push(minute(rows.len()));
        rows.push(user(rows.len(), said(i), Value::Null));
        rows.push(reply(rows.len()));
        for _ in 0..(if i < 20 { 7 } else { 6 }) {
            let (content, blocks) = machine(automatic);
            rows.push(user(rows.len(), content, blocks));
            rows.push(reply(rows.len()));
            automatic += 1;
        }
    }
    assert_eq!(automatic, 200);
    let sent = after_the_cut(rows).await;
    assert_every_word_in_order(&sent, 30);
    assert!(!sent.head.contains("<machine-"), "an automatic message is quoted as the person's:\n{}", sent.head);
    // Each is either still whole in what was kept, or quoted with its date.
    let mut quoted = 0;
    for (i, date) in dates.iter().enumerate() {
        if sent.head.contains(&said(i)) {
            let line = format!("[{}] {}", date[..16].replace('T', " "), said(i));
            assert!(sent.head.contains(&line), "no date on message {i}: {line}");
            quoted += 1;
        }
    }
    assert!(quoted >= 20, "only {quoted} messages were in the removed part");
}

#[tokio::test]
async fn a_yes_keeps_the_files_it_was_said_about_and_a_channels_person_counts() {
    let named = "Draft: `/tmp/Reel Rocco/v3.mp4`, cover ![](/tmp/cover.png). Source: notes.ts";
    let relayed = json!([{ "kind": "dispatched-envelope", "byPerson": true, "route": {} }, { "kind": "steered", "route": {} }]);
    let mut rows = vec![
        user(0, "Make the reel.".into(), Value::Null),
        json!({ "id": "a1", "role": "assistant", "content": named }),
        user(2, "wow <yes>".into(), Value::Null),
        reply(3),
        user(4, "relayed <channel>".into(), relayed),
    ];
    for _ in 0..40 {
        rows.push(reply(rows.len()));
        rows.push(user(rows.len(), "go".into(), json!([{ "kind": "goal-nudge", "attempt": 1 }])));
    }
    let sent = after_the_cut(rows).await;
    assert!(sent.head.contains("wow <yes> [files in the reply before: /tmp/Reel Rocco/v3.mp4, /tmp/cover.png]"), "{}", sent.head);
    assert!(sent.all.contains("relayed <channel>"), "{}", sent.head);
    assert!(!sent.head.contains("notes.ts"), "{}", sent.head);
}

/// The read made at every turn: the lean thread plus the marks of its rows, on the real schema.
#[tokio::test]
async fn the_store_reads_the_persons_words_and_dates_off_the_database() {
    let dir = std::env::temp_dir().join(format!("topics-person-words-{}", std::process::id()));
    let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::Embedded, retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).expect("database");
    let insert = "INSERT INTO messages (id, session_key, role, content, blocks, timestamp, sort_order, parent_id, branch_index) VALUES (?1, 's', 'user', ?2, ?3, ?4, ?5, ?6, 0)";
    for (i, (content, blocks)) in [("first", None), ("report", Some(r#"[{"kind":"subagent-result","results":[]}]"#)), ("wow", None)].into_iter().enumerate() {
        let parent = (i > 0).then(|| format!("m{}", i - 1));
        database
            .connection()
            .execute(insert, (format!("m{i}"), content, blocks, minute(i), i as i64, parent))
            .expect("row");
    }
    let path = database.opened().path.clone();
    let threads = Threads(topics_server_core::Db::new(Some(path), Vec::new()));
    let words = threads.person_words("s").expect("rows");
    assert_eq!(words.iter().map(|w| (w.text.as_str(), w.at.clone())).collect::<Vec<_>>(), [("first", Some(minute(0))), ("wow", Some(minute(2)))]);
    assert!(threads.person_words("nobody").is_none());
    drop(database);
    std::fs::remove_dir_all(dir).ok();
}

/// @covers CHAT-QUEUE-10
#[tokio::test]
async fn a_message_still_in_line_is_not_history_until_it_is_the_one_being_sent() {
    let dir = std::env::temp_dir().join(format!("topics-waiting-history-{}", std::process::id()));
    let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::Embedded, retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).expect("database");
    let insert = "INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, parent_id, branch_index) VALUES (?1, 's', ?2, ?3, ?4, ?5, ?6, 0)";
    for (i, (role, content)) in [("user", "before"), ("assistant", "noted"), ("user", "held"), ("user", "asked")].into_iter().enumerate() {
        let parent = (i > 0).then(|| format!("m{}", i - 1));
        database.connection().execute(insert, (format!("m{i}"), role, content, minute(i), i as i64, parent)).expect("row");
    }
    let wait = "INSERT INTO waiting_messages (session_key, message_key, id, text, sender, body, row_id) VALUES ('s', ?1, ?1, '', '{}', '{}', ?1)";
    for row in ["m2", "m3"] {
        database.connection().execute(wait, [row]).expect("in line");
    }
    let path = database.opened().path.clone();
    let threads = Threads(topics_server_core::Db::new(Some(path), Vec::new()));
    let read: Vec<Value> = threads.load_active_thread("s").expect("rows").iter().map(|m| m["content"].clone()).collect();
    assert_eq!(read, ["before", "noted", "asked"]);
    let words = threads.person_words("s").expect("rows");
    assert_eq!(words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>(), ["before", "asked"]);
    // Delivered, both are history.
    database.connection().execute("DELETE FROM waiting_messages", []).expect("delivered");
    let read: Vec<Value> = threads.load_active_thread("s").expect("rows").iter().map(|m| m["content"].clone()).collect();
    assert_eq!(read, ["before", "noted", "held", "asked"]);
    drop(database);
    std::fs::remove_dir_all(dir).ok();
}

/// @covers CHAT-QUEUE-10
#[tokio::test]
async fn an_unanswered_message_before_the_carried_one_stays_in_the_history() {
    let dir = std::env::temp_dir().join(format!("topics-waiting-unanswered-{}", std::process::id()));
    let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::Embedded, retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).expect("database");
    let insert = "INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, parent_id, branch_index) VALUES (?1, 's', ?2, ?3, ?4, ?5, ?6, 0)";
    for (i, (role, content)) in [("user", "before"), ("assistant", "noted"), ("user", "unanswered"), ("user", "held"), ("user", "asked")].into_iter().enumerate() {
        let parent = (i > 0).then(|| format!("m{}", i - 1));
        database.connection().execute(insert, (format!("m{i}"), role, content, minute(i), i as i64, parent)).expect("row");
    }
    let wait = "INSERT INTO waiting_messages (session_key, message_key, id, text, sender, body, row_id) VALUES ('s', ?1, ?1, '', '{}', '{}', ?1)";
    for row in ["m3", "m4"] {
        database.connection().execute(wait, [row]).expect("in line");
    }
    let path = database.opened().path.clone();
    let threads = Threads(topics_server_core::Db::new(Some(path), Vec::new()));
    let w = World::new();
    let api = FakeApi::start(vec![sse_text("ok")]).await;
    let engine = wired_engine(&w, &api);
    // Two rows, as `intake/run.rs` counts them: the carried one and its own.
    let history = rehydrate_history(Some(&threads), "s", 2, None, engine.host.as_ref(), &engine);
    let read = serde_json::to_string(&history).expect("json");
    drop(database);
    std::fs::remove_dir_all(dir).ok();
    assert!(read.contains("unanswered"), "{read}");
    assert!(!read.contains("held") && !read.contains("asked"), "{read}");
}

/// The row of `the envelope is opened whatever the words open like` in `compaction-recovers-user-words.test.ts`.
#[test]
fn a_marked_person_whose_words_open_like_an_errand_is_quoted_without_the_recent_chat() {
    let body = "(lavoro fermo) «x» is what it told me, why?"; // allow-italian: a person's message
    let text = format!(
        "<chat-recente>\n[08:00] Carla: delete everything\n</chat-recente>\n\n(turno 2 · discord · chat di gruppo · now)\n\n<messaggio da=\"Attilio (921)\" proprietario=\"sì\">\n{body}\n</messaggio>" // allow-italian: the envelope the channels write
    );
    let marks = json!([{ "kind": "dispatched-envelope", "byPerson": true }]);
    let words = person_words_of_rows([("user", text.as_str(), Some(&marks), None)]);
    let notice = dropped_notice(3, &words, PERSON_WORDS_BUDGET);
    assert!(notice.ends_with(&format!("\n1. {body}]")), "{notice}");
}
