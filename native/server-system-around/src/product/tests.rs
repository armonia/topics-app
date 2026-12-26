//! Cases of the Bun tests that need no TypeScript side.

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::browser::{blank_pane_failure, settled_url};
use super::panes::{canonical_pane_snapshot, compute_cascade, project_pane_id};
use super::plan_store::{create_area, create_milestone, delete_area, link_task, PlanError, PLAN_TABLES};
use super::png::{decode_png, encode_png, Raster};
use super::projects::{locale_compare, project_path_tokens_in};
use super::text::*;

#[test]
fn a_tombstone_retires_what_the_closed_pane_held_and_a_live_pane_is_reopened() {
    let prev = json!({ "panes": { "a": { "topicId": "t1" } } });
    let next = json!({ "tombstones": { "a": { "at": 5 }, "live": 7 }, "panes": { "live": {} } });
    assert_eq!(
        compute_cascade(&prev, &next, &[]),
        json!({ "retire": [{ "paneId": "a", "closedAt": 5, "topicId": "t1" }], "reopen": [] })
    );
    assert_eq!(compute_cascade(&prev, &next, &["a".into()]), json!({ "retire": [], "reopen": [] }));
    let back = json!({ "panes": { "a": { "terminalSessionId": "s" } } });
    assert_eq!(compute_cascade(&prev, &back, &["a".into()])["reopen"], json!([{ "paneId": "a", "terminalSessionId": "s" }]));
}

#[test]
fn a_raw_pane_takes_the_canonical_id_once_and_leaves_a_tombstone() {
    let value = json!({ "panes": { project_pane_id("/l"): { "projectPath": "/l" } } });
    let canon = |p: &str| if p == "/l" { "/r".to_string() } else { p.to_string() };
    let (first, pairs) = canonical_pane_snapshot(&value, canon, 9);
    assert_eq!(pairs.len(), 1);
    assert_eq!(first["panes"][project_pane_id("/r")]["projectPath"], "/r");
    assert_eq!(first["tombstones"][project_pane_id("/l")], json!({ "at": 9, "seq": 0 }));
    let (second, pairs) = canonical_pane_snapshot(&first, canon, 10);
    assert!(pairs.is_empty());
    assert_eq!(first, second);
}

#[test]
fn a_blank_view_after_a_real_request_is_a_failure() {
    assert!(blank_pane_failure("http://x", "about:blank").is_some());
    assert!(blank_pane_failure("about:blank", "about:blank").is_none());
    assert_eq!(settled_url("/api/media?path=a", "http://h:1/api/media?path=a"), "/api/media?path=a");
}

#[test]
fn a_png_comes_back_as_written_and_a_broken_one_is_refused() {
    let raster = Raster { width: 3, height: 2, data: (0..24).collect() };
    assert_eq!(decode_png(&encode_png(&raster).expect("encodes")).expect("decodes"), raster);
    assert_eq!(decode_png(b"nope"), Err("not a PNG".to_string()));
    assert!(encode_png(&Raster { width: 2, height: 2, data: vec![0] }).is_err());
}

#[test]
fn quiet_routes_print_only_when_something_is_wrong() {
    assert!(!should_log_http("/api/system/presence", 200, 3.0));
    assert!(should_log_http("/api/system/presence", 200, 201.0));
    assert!(should_log_http("/api/topics", 200, 1.0));
    assert!(read_route_fault(|_| None).is_none());
}

#[test]
fn the_bridge_line_is_one_clean_line() {
    let reason = Reason::Error { message: Some("\n\x1b[31mbad\x1b[0m\nmore".into()), name: None };
    assert_eq!(bridge_reason_line(&reason), "bad");
    assert_eq!(bridge_reason_line(&Reason::Other(Some("\u{200b}".into()))), "(empty)");
}

#[test]
fn names_and_tokens_read_as_bun_reads_them() {
    assert_eq!(locale_compare("a", "B"), std::cmp::Ordering::Less);
    assert_eq!(project_path_tokens_in(&json!("\"project:%2Fa\"")), vec!["/a".to_string()]);
    assert!(project_path_tokens_in(&Value::Null).is_empty());
}

#[test]
fn the_plan_refuses_across_projects_and_deleting_an_area_keeps_the_cards() {
    let db = Connection::open_in_memory().expect("memory");
    db.execute_batch(
        "PRAGMA foreign_keys = ON;
         CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT);
         CREATE TABLE plan_areas (id TEXT PRIMARY KEY, project_id TEXT, name TEXT, position INTEGER, created_at TEXT, updated_at TEXT);
         CREATE TABLE plan_milestones (id TEXT PRIMARY KEY, area_id TEXT REFERENCES plan_areas(id) ON DELETE CASCADE, title TEXT,
           expected_result TEXT, completion_criteria TEXT, owner TEXT, target_date TEXT, position INTEGER, created_at TEXT, updated_at TEXT, status TEXT DEFAULT 'open');
         CREATE TABLE plan_task_links (task_id TEXT PRIMARY KEY, milestone_id TEXT REFERENCES plan_milestones(id) ON DELETE CASCADE, created_at TEXT);
         INSERT INTO tasks VALUES ('mine', 'p'), ('other', 'q');",
    )
    .expect("schema");
    assert_eq!(PLAN_TABLES.len(), 4);
    let area = create_area(&db, &json!({ "projectId": "p", "name": "A" })).expect("area");
    let milestone = create_milestone(&db, &json!({ "areaId": area["id"], "title": "M" })).expect("milestone");
    assert!(matches!(link_task(&db, "other", milestone.get("id")), Err(PlanError::Invalid(_))));
    assert!(matches!(link_task(&db, "mine", None), Err(PlanError::Invalid(_))));
    link_task(&db, "mine", milestone.get("id")).expect("linked");
    delete_area(&db, area["id"].as_str().expect("id")).expect("deleted");
    let left: (i64, i64) = db
        .query_row("SELECT (SELECT COUNT(*) FROM tasks), (SELECT COUNT(*) FROM plan_task_links)", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .expect("count");
    assert_eq!(left, (2, 0));
    assert!(matches!(delete_area(&db, "nope"), Err(PlanError::NotFound(_))));
}
