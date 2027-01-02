use std::cell::RefCell;

use rusqlite::Connection;
use serde_json::{json, Value};
use topics_server_metering::schedule::jobs::JobsError;

use super::*;

/// The jobs as their views, with `projectId` moved by `place`.
struct Jobs(RefCell<Vec<Value>>);

impl LinkJobs for Jobs {
    fn list(&self, _db: &Connection) -> Result<Value, JobsError> {
        Ok(json!(*self.0.borrow()))
    }
    fn get(&self, _db: &Connection, id: &str) -> Result<Value, JobsError> {
        self.0.borrow().iter().find(|j| j["id"] == id).cloned().ok_or_else(|| JobsError::new("Job not found.", 404))
    }
    fn place(&self, _db: &Connection, id: &str, project_id: Option<&str>) -> Result<(), JobsError> {
        for job in self.0.borrow_mut().iter_mut().filter(|j| j["id"] == id) {
            job["projectId"] = json!(project_id);
        }
        Ok(())
    }
}

fn db() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, slug TEXT, path TEXT, color TEXT, icon TEXT, archived INTEGER NOT NULL DEFAULT 0,
            org_id TEXT, owner_person_id TEXT, incognito INTEGER NOT NULL DEFAULT 0, listed INTEGER NOT NULL DEFAULT 0, parent_id TEXT, merge_mode TEXT, publish_mode TEXT,
            permission_policy TEXT, permission_rules TEXT, created_at TEXT, updated_at TEXT);
         CREATE TABLE project_channels (project_id TEXT, chat TEXT, created_at TEXT, PRIMARY KEY (project_id, chat));
         CREATE TABLE project_link_refusals (kind TEXT, subject_id TEXT, project_id TEXT, created_at TEXT, PRIMARY KEY (kind, subject_id, project_id));
         CREATE TABLE people (id TEXT, display_name TEXT, revoked_at TEXT);
         INSERT INTO projects (id, name, slug, path, updated_at, created_at) VALUES ('h', 'Harbor', 'harbor', '/w/harbor', '2', '1'), ('a', 'Ada', 'ada', '/w/ada', '1', '1');
         INSERT INTO people VALUES ('p', 'Ada Lovelace', NULL);",
    )
    .unwrap();
    db
}

fn job(id: &str, name: &str, schedule: &str, action: Value) -> Value {
    json!({ "id": id, "name": name, "projectId": null, "shadow": false, "enabled": true, "schedule": { "kind": schedule }, "action": action })
}

fn jobs() -> Jobs {
    Jobs(RefCell::new(vec![
        job("j1", "Harbor backup", "every", json!({ "kind": "agent" })),
        job("once", "Harbor once", "at", json!({ "kind": "agent" })),
        job("card", "Harbor card", "every", json!({ "kind": "card" })),
    ]))
}

fn chats() -> Vec<GroupChat> {
    vec![GroupChat { chat: "-1".into(), title: "notes with ada".into(), service: "discord".into() }]
}

fn ask(db: &Connection, jobs: &Jobs, method: &str, body: Value, person: bool) -> Answered {
    let sources = Sources { jobs, group_chats: &chats, agent_names: Vec::new() };
    let bytes = body.to_string().into_bytes();
    let is_person = move || person;
    handle(db, &sources, &Asked { method, device_id: None, body: &bytes, is_person: &is_person }).expect("a method of the route")
}

#[test]
fn subjects_carry_a_proposal_until_it_is_refused() {
    let (db, jobs) = (db(), jobs());
    let view = ask(&db, &jobs, "GET", Value::Null, false).reply.body;
    assert_eq!(view["projects"], json!([{ "id": "h", "name": "Harbor" }, { "id": "a", "name": "Ada" }]));
    assert_eq!(
        view["subjects"],
        json!([
            { "kind": "job", "id": "j1", "name": "Harbor backup", "service": null, "enabled": true, "movesRun": true,
              "suggestion": { "projectId": "h", "reason": "name" } },
            // «ada» is a person's name, so it says who and not where.
            { "kind": "channel", "id": "-1", "name": "notes with ada", "service": "discord", "enabled": true, "movesRun": false, "suggestion": null },
        ])
    );
    let pair = json!([{ "kind": "job", "id": "j1", "projectId": "h" }]);
    ask(&db, &jobs, "POST", json!({ "refuse": pair }), true);
    assert_eq!(ask(&db, &jobs, "GET", Value::Null, false).reply.body["subjects"][0]["suggestion"], Value::Null);
    ask(&db, &jobs, "POST", json!({ "reconsider": pair }), true);
    assert_eq!(ask(&db, &jobs, "GET", Value::Null, false).reply.body["subjects"][0]["suggestion"]["projectId"], "h");
}

#[test]
fn only_the_person_places_and_a_yes_can_be_taken_back() {
    let (db, jobs) = (db(), jobs());
    let both = json!([{ "kind": "job", "id": "j1", "projectId": "h" }, { "kind": "channel", "id": "-1", "projectId": "h" }]);
    assert_eq!(ask(&db, &jobs, "POST", json!({ "link": both }), false).reply.status, 403);
    assert_eq!(ask(&db, &jobs, "POST", json!({ "link": [{ "kind": "job" }] }), true).reply.status, 400);
    let done = ask(&db, &jobs, "POST", json!({ "link": both }), true);
    assert_eq!(done.reply.body, json!({ "linked": both, "skipped": [] }));
    assert_eq!(done.updated.len(), 1);
    assert_eq!(done.updated[0]["channelChats"], json!(["-1"]));
    assert_eq!(jobs.0.borrow()[0]["projectId"], json!(quota::project_id("/w/harbor")));
    // Already placed, and a project nobody has: both skipped.
    let again = ask(&db, &jobs, "POST", json!({ "link": both }), true).reply.body;
    assert_eq!(again, json!({ "linked": [], "skipped": both }));
    let undone = ask(&db, &jobs, "POST", json!({ "undo": both }), true);
    assert_eq!(undone.updated[0]["channelChats"], json!([]));
    assert_eq!(jobs.0.borrow()[0]["projectId"], Value::Null);
}

#[test]
fn group_chats_take_their_last_title_outside_threads() {
    let file = std::env::temp_dir().join(format!("topics-links-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&file);
    let db = Connection::open(&file).unwrap();
    db.execute_batch(
        r#"CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, channel TEXT, chat_type TEXT, thread TEXT, meta TEXT);
           INSERT INTO turns (chat, channel, chat_type, thread, meta) VALUES
             ('-1', 'discord:second', 'group', NULL, '{"chat_title":"old"}'),
             ('-1', 'discord:second', 'group', '', '{"chat_title":"new"}'),
             ('-1', 'discord:second', 'group', '7', '{"chat_title":"a thread"}'),
             ('9', 'telegram', 'private', NULL, '{"chat_title":"private"}');"#,
    )
    .unwrap();
    assert_eq!(GroupChatsCache::default().read(&file), [GroupChat { chat: "-1".into(), title: "new".into(), service: "discord".into() }]);
    // Windows removes no file that is still open.
    drop(db);
    std::fs::remove_file(&file).unwrap();
    assert!(read_group_chats(&file).is_empty());
}
