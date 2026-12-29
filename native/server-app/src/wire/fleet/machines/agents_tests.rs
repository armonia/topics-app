//! The cases of `server/services/machine-agents.test.ts`.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

use super::*;

const NOW: i64 = 1_794_996_000_000; // 2026-11-18T10:00:00.000Z
const H: i64 = 3_600_000;
const D: i64 = 24 * H;
const MAC: &str = "mac-now";
const MAC_OLD: &str = "mac-old-hostname";
const PC: &str = "pc-windows";
const CLOUD: &str = "nodo-cloud";

fn iso(ago: i64) -> String {
    topics_server_core::js::iso_time(NOW - ago)
}

fn ledger() -> String {
    Ids.project_id_for_path("/work/ledger")
}

fn fresh() -> Connection {
    let db = Connection::open_in_memory().expect("db");
    db.execute_batch(
        "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT NOT NULL);
         CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT, session_key TEXT NOT NULL, project_path TEXT, worktree_id TEXT, archived INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE tasks (id TEXT, project_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, machine_id TEXT, dispatch_state TEXT,
           dispatch_error TEXT, human_ask TEXT, human_ask_class TEXT, stage TEXT, delivery_commit TEXT, ai_review_person_commit TEXT,
           ai_review_reminded_at TEXT, description TEXT, in_progress_at TEXT, review_at TEXT, updated_at TEXT NOT NULL,
           created_by_topic_id TEXT, assigned_topic_id TEXT, archived INTEGER NOT NULL DEFAULT 0);
         INSERT INTO projects (id, name, path) VALUES ('p-ledger', 'Ledger', '/work/ledger'), ('p-topics', 'Topics', '/work/topics-app');",
    )
    .expect("schema");
    db
}

/// A todo card of the ledger on this machine, then the fields given.
fn card(db: &Connection, fields: Value) {
    let mut row = json!({ "project_id": ledger(), "text": "Card", "status": "todo", "updated_at": iso(H) });
    for (k, v) in fields.as_object().expect("fields") {
        row[k.as_str()] = v.clone();
    }
    let row = row.as_object().expect("row");
    let columns: Vec<&str> = row.keys().map(String::as_str).collect();
    let values: Vec<Sql> = row
        .values()
        .map(|v| match v {
            Value::String(s) => Sql::Text(s.clone()),
            Value::Number(n) => Sql::Integer(n.as_i64().unwrap_or(0)),
            _ => Sql::Null,
        })
        .collect();
    let marks = vec!["?"; values.len()].join(",");
    db.execute(&format!("INSERT INTO tasks ({}) VALUES ({marks})", columns.join(",")), params_from_iter(values)).expect("card");
}

fn topic(db: &Connection, id: &str, name: &str, path: Option<&str>, worktree_project: Option<&str>, archived: i64) -> String {
    let key = topic_session_key(id);
    let worktree = worktree_project.map(|project| {
        let w = format!("w-{id}");
        db.execute("INSERT INTO worktrees (id, project_id) VALUES (?1, ?2)", params![w, project]).expect("worktree");
        w
    });
    db.execute(
        "INSERT INTO topics (id, name, session_key, project_path, worktree_id, archived) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, name, key, path, worktree, archived],
    )
    .expect("topic");
    key
}

fn read_with(db: &Connection, open: &[(&str, Option<i64>)], parked: &[&str], owners: &[&str]) -> HashMap<String, Value> {
    let machines = [(MAC, false), (MAC_OLD, false), (PC, true), (CLOUD, true)];
    let input = Input {
        machines: machines.iter().map(|m| (m.0.to_string(), m.1)).collect(),
        local_id: Some(MAC.to_string()),
        open_chats: open.iter().map(|c| (c.0.to_string(), c.1.map(|n| n as f64))).collect(),
        parked_chats: parked.iter().map(|k| k.to_string()).collect(),
        now: NOW,
        owner_names: Some(owners.iter().map(|o| o.to_string()).collect()),
        review_waits: ReviewWaits::new(),
    };
    read_machine_agents(db, &input).expect("agents")
}

#[test]
fn a_card_in_review_waits_for_a_person_only_when_the_board_says_so() {
    let db = fresh();
    card(&db, json!({ "id": "goes-on", "text": "goes on", "status": "review", "human_ask": "?" }));
    card(&db, json!({ "id": "asks", "text": "asks", "status": "review" }));
    assert_eq!(listed(&read(&db)[MAC]), ["waiting:goes on", "review:asks"]);
    let review_waits = ReviewWaits::from([("goes-on".to_string(), None), ("asks".to_string(), Some("question".to_string()))]);
    let input = Input {
        machines: vec![(MAC.to_string(), false)],
        local_id: Some(MAC.to_string()),
        open_chats: vec![],
        parked_chats: vec![],
        now: NOW,
        owner_names: Some(vec![]),
        review_waits,
    };
    let out = read_machine_agents(&db, &input).expect("agents");
    assert_eq!(listed(&out[MAC]), ["waiting:asks", "review:goes on"]);
}

fn read(db: &Connection) -> HashMap<String, Value> {
    read_with(db, &[], &[], &[])
}

fn counts(a: &Value, keys: &[&str]) -> Vec<i64> {
    keys.iter().map(|k| a[*k].as_i64().unwrap_or(-1)).collect()
}

fn listed(a: &Value) -> Vec<String> {
    a["items"].as_array().expect("items").iter().map(|i| format!("{}:{}", i["state"].as_str().unwrap_or(""), i["title"].as_str().unwrap_or(""))).collect()
}

#[test]
fn a_card_is_on_its_machine_and_archived_backlog_done_are_not_agents() {
    let db = fresh();
    for machine in [Value::Null, json!(MAC_OLD), json!(PC), json!(CLOUD), json!(CLOUD), json!("unknown")] {
        card(&db, json!({ "machine_id": machine }));
    }
    card(&db, json!({ "status": "in_progress", "dispatch_state": "working", "archived": 1 }));
    card(&db, json!({ "status": "backlog" }));
    card(&db, json!({ "status": "done" }));
    let out = read(&db);
    assert_eq!(counts(&out[MAC], &["queued", "working"]), [2, 0]);
    assert_eq!(out[PC]["queued"], 1);
    assert_eq!(out[CLOUD]["queued"], 2);
    assert_eq!(out[MAC_OLD]["queued"], 0);
}

#[test]
fn live_chips_work_and_a_card_moved_by_hand_follows_its_chat() {
    let db = fresh();
    let chat = topic(&db, "aaaaaaaa-1", "Chat madre", None, None, 0);
    card(&db, json!({ "status": "in_progress", "dispatch_state": "starting" }));
    card(&db, json!({ "status": "in_progress", "dispatch_state": "working", "machine_id": PC }));
    card(&db, json!({ "status": "in_progress", "created_by_topic_id": "aaaaaaaa-1" }));
    assert_eq!(counts(&read(&db)[MAC], &["working", "idle"]), [1, 1]);
    let out = read_with(&db, &[(&chat, Some(NOW - 1000))], &[], &[]);
    assert_eq!(counts(&out[MAC], &["working", "idle"]), [2, 0]);
    assert_eq!(out[PC]["working"], 1);
}

#[test]
fn waiting_is_an_ask_and_any_other_review_is_a_review() {
    let db = fresh();
    card(&db, json!({ "status": "review", "dispatch_state": "delivered", "human_ask": "Ok?" }));
    card(&db, json!({ "status": "review", "dispatch_state": "needs_input" }));
    card(&db, json!({ "status": "in_progress", "dispatch_state": "needs_input" }));
    card(&db, json!({ "status": "review", "human_ask": "   " }));
    card(&db, json!({ "status": "review" }));
    assert_eq!(counts(&read(&db)[MAC], &["waiting", "review"]), [3, 2]);
}

#[test]
fn a_waits_line_counts_only_for_a_declared_owner() {
    let db = fresh();
    card(&db, json!({ "status": "review", "description": "Piano.\naspetta: Sam — completo?" }));
    assert_eq!(counts(&read(&db)[MAC], &["waiting", "review"]), [0, 1]);
    assert_eq!(counts(&read_with(&db, &[], &[], &["Sam"])[MAC], &["waiting", "review"]), [1, 0]);
}

#[test]
fn with_a_scheduled_reviewer_only_a_classed_ask_is_yours() {
    let db = fresh();
    db.execute_batch(&format!(
        "CREATE TABLE board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL);
         INSERT INTO board_workflow_rules (scope, scheduled_review_minutes, updated_at) VALUES ('{}', 60, '2026-11-18T00:00:00Z');",
        ledger()
    ))
    .expect("rules");
    card(&db, json!({ "status": "review", "human_ask": "Va bene?", "review_at": iso(H / 2) }));
    assert_eq!(counts(&read(&db)[MAC], &["waiting", "review"]), [0, 1]);
    card(&db, json!({ "status": "review", "human_ask": "Il colore?", "human_ask_class": "visual", "review_at": iso(H / 2) }));
    assert_eq!(counts(&read(&db)[MAC], &["waiting", "review"]), [1, 1]);
}

#[test]
fn the_plan_limit_is_stuck_and_an_agents_own_wait_is_queued() {
    let db = fresh();
    card(&db, json!({ "dispatch_state": "queued", "dispatch_error": "Claude: quota exhausted." }));
    card(&db, json!({ "status": "in_progress", "dispatch_state": "queued", "dispatch_error": "Codex: piano esaurito." }));
    card(&db, json!({ "dispatch_state": "waiting", "dispatch_error": "In attesa" }));
    card(&db, json!({ "status": "in_progress", "dispatch_state": "queued", "machine_id": CLOUD }));
    let out = read(&db);
    assert_eq!(counts(&out[MAC], &["stuck", "queued"]), [2, 1]);
    assert_eq!(counts(&out[CLOUD], &["stuck", "queued"]), [0, 1]);
}

#[test]
fn projects_are_grouped_and_items_ordered() {
    let db = fresh();
    let topics_board = Ids.project_id_for_path("/work/topics-app");
    card(&db, json!({ "text": "in coda" }));
    card(&db, json!({ "status": "review", "text": "da guardare", "project_id": topics_board }));
    card(&db, json!({ "text": "fermo", "dispatch_state": "queued", "dispatch_error": "Claude: 98%" }));
    card(&db, json!({ "status": "in_progress", "dispatch_state": "working", "text": "al lavoro", "in_progress_at": iso(2 * H) }));
    card(&db, json!({ "status": "review", "human_ask": "Ti va?", "text": "aspetta te", "project_id": "inbox-mn52yh" }));
    let a = &read(&db)[MAC];
    assert_eq!(a["byProject"], json!([{ "project": "Ledger", "count": 3 }, { "project": "inbox", "count": 1 }, { "project": "Topics", "count": 1 }]));
    assert_eq!(listed(a), ["waiting:aspetta te", "working:al lavoro", "stuck:fermo", "review:da guardare", "queued:in coda"]);
    assert_eq!(a["items"][1]["since"], json!(NOW - 2 * H));
}

#[test]
fn an_old_review_is_counted_not_listed_and_the_list_stops_at_twelve() {
    let db = fresh();
    card(&db, json!({ "status": "review", "text": "vecchia", "review_at": iso(8 * D) }));
    card(&db, json!({ "status": "review", "human_ask": "?", "text": "vecchia con domanda", "review_at": iso(9 * D) }));
    card(&db, json!({ "status": "review", "text": "recente", "review_at": iso(2 * D) }));
    let out = read(&db);
    assert_eq!(counts(&out[MAC], &["review", "waiting"]), [2, 1]);
    assert_eq!(listed(&out[MAC]), ["review:recente"]);
    for _ in 0..20 {
        card(&db, json!({}));
    }
    let out = read(&db);
    assert_eq!(out[MAC]["queued"], 20);
    assert_eq!(listed(&out[MAC]).len(), MAX_AGENT_ITEMS);
}

#[test]
fn open_and_parked_chats_are_agents_of_this_machine_but_a_cards_session_is_not() {
    let db = fresh();
    let by_path = topic(&db, "bbbbbbbb-1", "Verifica", Some("/work/topics-app/sub"), None, 0);
    let by_worktree = topic(&db, "cccccccc-1", "Tabelle", None, Some("p-ledger"), 0);
    let loose = topic(&db, "dddddddd-1", "Al volo", None, None, 0);
    let owned = topic(&db, "eeeeeeee-1", "Di una card", None, None, 0);
    let parked = topic(&db, "ffffffff-1", "Quale variante?", None, None, 0);
    let gone = topic(&db, "11111111-1", "Chiusa", None, None, 1);
    card(&db, json!({ "status": "in_progress", "dispatch_state": "working", "assigned_topic_id": "eeeeeeee-1" }));
    let open = [(by_path.as_str(), Some(NOW - 5000)), (by_worktree.as_str(), None), (loose.as_str(), Some(NOW - 1000)), (owned.as_str(), Some(NOW - 1000))];
    let out = read_with(&db, &open, &[&parked, &gone], &[]);
    assert_eq!(counts(&out[MAC], &["chats", "working", "waiting"]), [3, 1, 1]);
    let mut chats: Vec<String> = out[MAC]["items"]
        .as_array()
        .expect("items")
        .iter()
        .filter(|i| i["state"] == "chat")
        .map(|i| format!("{}|{}", i["title"].as_str().unwrap_or(""), i["project"].as_str().unwrap_or("")))
        .collect();
    chats.sort();
    assert_eq!(chats, ["Al volo|Senza progetto", "Tabelle|Ledger", "Verifica|Topics"]);
    assert_eq!(out[PC]["chats"], 0);
}
