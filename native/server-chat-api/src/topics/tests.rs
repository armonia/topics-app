//! Cases brought over from the Bun tests of these files.

use rusqlite::Connection;
use serde_json::{json, Value};

use super::fake::Fake;
use super::{dispatch, projects, ui_state, Body, Request};

fn db() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE topics (id TEXT PRIMARY KEY, parent_id TEXT, project_path TEXT, archived INTEGER, updated_at TEXT);
         CREATE TABLE claude_code_sessions (session_key TEXT, claude_session_id TEXT);
         CREATE TABLE tasks (assigned_topic_id TEXT);",
    )
    .unwrap();
    db
}

fn topic(id: &str) -> Value {
    json!({ "id": id, "name": "A", "sessionKey": format!("topic:{id}"), "archived": false, "links": [], "autonomyLevel": "auto-apply" })
}

fn call(fake: &Fake, db: &Connection, method: &str, path: &str, body: &str) -> (u16, Value) {
    let req = Request { method: method.into(), path: path.into(), body: body.into(), ..Default::default() };
    let answer = dispatch(fake, db, &req).unwrap().expect("a route of these files");
    let Body::Json(body) = answer.body else { panic!("raw body") };
    (answer.status, body)
}

#[test]
fn delete_wants_a_boolean_and_an_empty_body_archives() {
    let (fake, db) = (Fake::new(json!({ "topics": { "a": topic("a") } })), db());
    for bad in ["{", "null", "[]", "1", "{\"archive\":true}", "{\"archived\":\"yes\"}"] {
        assert_eq!(call(&fake, &db, "DELETE", "/api/topics/a", bad).0, 400, "{bad}");
    }
    assert!(fake.effects().is_empty());
    assert_eq!(call(&fake, &db, "DELETE", "/api/topics/a", "").1["archived"], true);
    assert_eq!(call(&fake, &db, "DELETE", "/api/topics/a", "{\"archived\":false}").1["archived"], false);
}

/// @covers TOPIC-DONE-01
#[test]
fn only_a_chat_that_was_archived_is_noted_as_brought_back() {
    let (fake, db) = (Fake::new(json!({ "topics": { "a": topic("a") } })), db());
    let noted = || fake.effects().iter().filter(|e| !e["noteReopened"].is_null()).count();
    call(&fake, &db, "DELETE", "/api/topics/a", "{\"archived\":false}");
    assert_eq!(noted(), 0, "it was open: the sweep may still take it");
    call(&fake, &db, "DELETE", "/api/topics/a", "");
    call(&fake, &db, "DELETE", "/api/topics/a", "{\"archived\":false}");
    assert_eq!(noted(), 1);
}

#[test]
fn patch_refuses_cycles_the_archive_flag_and_a_looser_autonomy() {
    let (fake, db) = (Fake::new(json!({ "topics": { "a": topic("a"), "b": topic("b") } })), db());
    db.execute("INSERT INTO topics (id, parent_id) VALUES ('b', 'a')", []).unwrap();
    assert_eq!(call(&fake, &db, "PATCH", "/api/topics/a", "{\"parentId\":\"b\"}").0, 400);
    assert_eq!(call(&fake, &db, "PATCH", "/api/topics/a", "{\"archived\":true}").1["code"], "wrong_route");
    assert_eq!(call(&fake, &db, "PATCH", "/api/topics/a", "{\"autonomyLevel\":\"yolo\"}").0, 403);
    assert_eq!(call(&fake, &db, "PATCH", "/api/topics/a", "{\"autonomyLevel\":\"ask\"}").0, 200);
    assert_eq!(call(&fake, &db, "PATCH", "/api/topics/a", "{\"autonomyLevel\":\"x\"}").1["code"], "invalid_autonomy_level");
    assert_eq!(call(&fake, &db, "PATCH", "/api/topics/a", "{\"effort\":\"huge\"}").0, 400);
    assert_eq!(call(&fake, &db, "PATCH", "/api/topics/zz", "{}").0, 404);
}

/// @covers KANBAN-111
#[test]
fn a_limited_chat_and_a_board_agent_keep_their_engine_and_model() {
    let mut limited = topic("a");
    limited["tools"] = json!(["read"]);
    let (fake, db) = (Fake::new(json!({ "topics": { "a": limited, "b": topic("b") } })), db());
    db.execute("INSERT INTO tasks VALUES ('b')", []).unwrap();
    assert_eq!(call(&fake, &db, "PATCH", "/api/topics/a", "{\"provider\":\"codex\"}").1["code"], "limited_chat");
    assert_eq!(call(&fake, &db, "PATCH", "/api/topics/b", "{\"model\":\"m\"}").1["code"], "agent_topic_model_locked");
}

#[test]
fn create_is_one_call_with_its_first_message() {
    let (fake, db) = (Fake::new(json!({})), db());
    assert_eq!(call(&fake, &db, "POST", "/api/topics", "{}").0, 400);
    let (status, body) = call(&fake, &db, "POST", "/api/topics", r#"{"name":"New chat","initialMessage":"  hi\u0001 ","effort":"HIGH"}"#);
    assert_eq!((status, body["sessionKey"].as_str(), body["effort"].as_str()), (201, Some("topic:00000000"), Some("high")));
    assert!(fake.effects().iter().any(|e| e["initialMessage"] == json!(["topic:00000000", "hi"])));
}

#[test]
fn other_files_routes_are_not_answered() {
    let (fake, db) = (Fake::new(json!({})), db());
    let req = Request { method: "POST".into(), path: "/api/chat".into(), ..Default::default() };
    assert!(dispatch(&fake, &db, &req).unwrap().is_none());
}

#[test]
fn the_purge_tombstones_the_pane_and_keeps_the_undo_record() {
    let mut value = json!({ "panes": { "t": {}, "browser:t": {} }, "groups": { "g": { "paneIds": ["t", "x"] } },
        "closedStack": [{ "pane": { "id": "t" } }], "activeChatTopicId": "t" });
    assert!(ui_state::remove_topic_from_ui_state_value(&mut value, "t", 7));
    assert_eq!(value["groups"]["g"]["paneIds"], json!(["x"]));
    assert_eq!(value["tombstones"], json!({ "t": 7, "browser:t": 7 }));
    assert_eq!(value["closedStack"].as_array().unwrap().len(), 1);
    assert!(ui_state::retract_topic_tombstone_from_ui_state_value(&mut value, "t"));
    assert_eq!(value["tombstones"], json!({}));
}

#[test]
fn an_adopted_worktree_is_named_after_its_admin_folder() {
    assert_eq!(projects::worktree_stem(Some("12-Fix Bug"), "/x/y"), "fix-bug");
    assert_eq!(projects::worktree_stem(None, "/x/123"), "adopted");
}

#[test]
fn a_dev_server_address_is_followed_unless_it_is_the_server_itself() {
    let nav = super::detect_localhost_auto_nav;
    assert_eq!(nav("see localhost:5173 now", 3333).as_deref(), Some("http://localhost:5173"));
    assert_eq!(nav("https://localhost:8080/x", 3333).as_deref(), Some("https://localhost:8080"));
    assert_eq!(nav("localhost:3333 and localhost:123456", 3333), None);
}

#[test]
fn a_bind_that_would_loosen_keeps_the_autonomy_of_the_chat() {
    let fake = Fake::new(json!({ "topics": { "a": topic("a") }, "policies": { "": "ask", "/nowhere/new": "yolo" } }));
    assert!(projects::bind_topic_to_project(&fake, "a", "/nowhere/new", false, false));
    let saved = fake.effects().iter().find_map(|e| e.get("save").cloned()).unwrap();
    assert_eq!((&saved["autonomyLevel"], &saved["projectPath"]), (&json!("ask"), &json!("/nowhere/new")));
}

#[test]
fn a_registered_project_claims_its_worktrees_and_keeps_its_own_row_when_it_stands_alone() {
    let state = json!({
        "worktreeRoot": "/repo",
        "registered": [{ "path": "/merged-wt", "standsAlone": false }, { "path": "/separate-wt", "standsAlone": true }],
    });
    let (fake, db) = (Fake::new(state), db());
    let (status, body) = call(&fake, &db, "GET", "/api/topics", "");
    assert_eq!((status, &body["worktreeRoots"]), (200, &json!({ "/merged-wt": "/repo" })));
}

fn ask(fake: &Fake, query: &[(&str, &str)]) -> Value {
    let query = query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let req = Request { method: "GET".into(), path: "/api/topics".into(), query, ..Default::default() };
    let Body::Json(body) = dispatch(fake, &db(), &req).unwrap().expect("a route of these files").body else { panic!("raw body") };
    body
}

fn ids(body: &Value) -> Vec<&str> {
    let mut ids: Vec<&str> = body["topics"].as_object().unwrap().keys().map(String::as_str).collect();
    ids.sort_unstable();
    ids
}

/// @covers ARCHIVE-BOOT-01
#[test]
fn named_chats_are_answered_open_or_closed_and_a_missing_one_is_left_out() {
    let mut closed = topic("a");
    closed["archived"] = json!(true);
    closed["systemPrompt"] = json!("long");
    let fake = Fake::new(json!({ "topics": { "a": closed, "b": topic("b"), "c": topic("c"), "side:q": topic("side:q") } }));
    // A question on the side is not a chat of the column, whoever names it.
    let body = ask(&fake, &[("ids", "a,topic:b,gone,side:q")]);
    assert_eq!((ids(&body), &body["part"]), (vec!["a", "b"], &json!(true)));
    assert_eq!((&body["topics"]["a"]["hasSystemPrompt"], &body["topics"]["a"]["systemPrompt"]), (&json!(true), &Value::Null));
}

/// @covers ARCHIVE-BOOT-01
#[test]
fn the_sample_keeps_every_folder_and_the_latest_chats_a_person_opened() {
    let chat = |id: &str, folder: &str, day: u32, agent: bool| {
        let mut chat = topic(id);
        chat["archived"] = json!(true);
        chat["projectPath"] = json!(folder);
        chat["updatedAt"] = json!(format!("2027-01-{day:02}T00:00:00.000Z"));
        if agent {
            chat["subagentOf"] = json!("topic:x");
        }
        chat
    };
    let mut topics = serde_json::Map::new();
    for day in 1..=6 {
        topics.insert(format!("p{day}"), chat(&format!("p{day}"), "/p", day, false));
    }
    topics.insert("agent-new".into(), chat("agent-new", "/p", 9, true));
    topics.insert("agent-old".into(), chat("agent-old", "/p", 8, true));
    topics.insert("only-agent".into(), chat("only-agent", "/q", 1, true));
    topics.insert("live".into(), topic("live"));
    let fake = Fake::new(json!({ "topics": topics }));
    let body = ask(&fake, &[("archived", "1"), ("sample", "1")]);
    assert_eq!((ids(&body), &body["part"]), (vec!["agent-new", "only-agent", "p3", "p4", "p5", "p6"], &json!(true)));
}

#[test]
fn archiving_a_whole_project_archives_each_chat_like_a_single_one() {
    let chat = |id: &str| {
        let mut chat = topic(id);
        chat["projectPath"] = json!("/work/p");
        chat
    };
    let (fake, db) = (Fake::new(json!({ "topics": { "a": chat("a"), "b": chat("b") } })), db());
    db.execute("INSERT INTO topics (id, project_path) VALUES ('a', '/work/p'), ('b', '/work/p')", []).unwrap();
    assert_eq!(call(&fake, &db, "POST", "/api/topics/bulk-archive", r#"{"projectPath":"/work/p","archived":true}"#).0, 200);
    let effects = fake.effects();
    for id in ["a", "b"] {
        // The whole list of steps lives in `archive_topic_fully`: the road goes through it.
        assert!(effects.contains(&json!({ "archive": id })), "{effects:?}");
    }
}

/// Twin of `topics.message-by-id.test.ts`: the short id of a chat.
#[test]
fn messages_are_read_with_the_first_8_characters_of_the_id() {
    let ids = ["3d82e9af-1111-4111-8111-111111111111", "aaaaaaaa-1111-4111-8111-111111111111", "aaaaaaaa-2222-4222-8222-222222222222"];
    let topics: serde_json::Map<String, Value> = ids.iter().map(|id| ((*id).to_owned(), topic(id))).collect();
    let fake = Fake::new(json!({ "topics": topics }));
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE topics (id TEXT PRIMARY KEY, created_at TEXT)").unwrap();
    for id in ids {
        db.execute("INSERT INTO topics VALUES (?, '2026-12-28')", [id]).unwrap();
    }
    let get = |reference: &str| call(&fake, &db, "GET", &format!("/api/topics/{reference}/messages"), "");

    let (status, body) = get("3d82e9af");
    assert_eq!((status, body["topicName"].as_str()), (200, Some("A")));
    assert_eq!(get("3D82E9AF").0, 200);
    assert_eq!(get(ids[0]).0, 200);
    let (status, body) = get("aaaaaaaa");
    assert_eq!((status, body["code"].as_str()), (409, Some("ambiguous_topic_id")));
    assert!(body["error"].as_str().unwrap().contains(ids[2]), "{body}");
    assert_eq!(get("3d82e9a").0, 404);
    assert_eq!(get("bbbbbbbb").0, 404);
}
