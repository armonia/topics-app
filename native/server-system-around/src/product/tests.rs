//! Cases of the Bun tests that need no TypeScript side.

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::big_cards::save_big_card;
use super::browser::{blank_pane_failure, settled_url};
use super::forecast::{blocks_at_90, eta_90_of, read_stored, Forecaster};
use super::panes::{canonical_pane_snapshot, compute_cascade, project_pane_id};
use super::plan_comments::keep_allowed_media;
use super::plan_store::{create_area, create_milestone, delete_area, link_task, unlink_task, PlanError, PLAN_TABLES};
use super::png::{decode_png, encode_png, Raster};
use super::ports::PlanRules;
use super::projects::{locale_compare, project_path_tokens_in};
use super::text::*;

const PLAN_SCHEMA: &str = concat!(
    include_str!("../../../../server/db/migrations/20261107200000-plan-hierarchy.sql"),
    include_str!("../../../../server/db/migrations/20261224151301-plan-big-cards.sql"),
    include_str!("../../../../server/db/migrations/20261227010000-plan-version-state.sql"),
    include_str!("../../../../server/db/migrations/20261229090000-plan-version-comments.sql")
);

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
         INSERT INTO tasks VALUES ('mine', 'p'), ('other', 'q');",
    )
    .expect("cards");
    db.execute_batch(PLAN_SCHEMA).expect("schema");
    assert!(PLAN_TABLES.iter().all(|t| PLAN_SCHEMA.contains(&format!("EXISTS {t} "))));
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

/// Nobody waits, nothing is set: the rules a board with no choices has.
struct Plain;

impl PlanRules for Plain {
    fn is_agent_working(&self, state: Option<&str>) -> bool {
        state == Some("working")
    }
    fn awaits_human(&self, _: &Value) -> bool {
        false
    }
    fn is_grouping_parent(&self, _: &Value, _: u32) -> bool {
        false
    }
    fn waits_on_person(&self, _: &Value, _: &[Value], _: &[String], _: i64) -> bool {
        false
    }
    fn scheduled_review_minutes(&self, _: &str) -> f64 {
        0.0
    }
    fn owner_names(&self) -> Vec<String> {
        Vec::new()
    }
    fn duplicate_groups(&self, _: &[Value]) -> Vec<(String, Vec<String>)> {
        Vec::new()
    }
    fn family_labels(&self, _: &[String], _: &dyn Fn(&str) -> String) -> Vec<String> {
        Vec::new()
    }
    fn unregistered_project_name(&self, id: &str) -> String {
        id.into()
    }
    fn sort_project_groups(&self, items: &[(String, String, bool)]) -> Vec<usize> {
        (0..items.len()).collect()
    }
    fn plan_source_kinds(&self) -> Vec<String> {
        Vec::new()
    }
    fn resolve_card(&self, reference: &str, _: &str) -> Result<String, String> {
        if reference == "two" { Err("task id prefix two is ambiguous".into()) } else { Ok(reference.into()) }
    }
    fn parse_status_event(&self, content: &str) -> Option<(String, String)> {
        content.split_once('→').map(|(from, to)| (from.into(), to.into()))
    }
}

fn big_card_board() -> Connection {
    let db = Connection::open_in_memory().expect("memory");
    db.execute_batch(
        "CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, text TEXT, status TEXT, stage TEXT, description TEXT, created_at TEXT, updated_at TEXT, completed_at TEXT,
           parent_task_id TEXT, human_ask TEXT, human_ask_class TEXT, review_at TEXT, ai_review_reminded_at TEXT, ai_review_person_commit TEXT, delivery_commit TEXT, dispatch_state TEXT,
           dispatch_error TEXT, dispatch_attempts INTEGER, in_progress_at TEXT, delivered_by TEXT, delivered_reason TEXT, blocked_by_task_id TEXT, wait_since TEXT, archived INTEGER DEFAULT 0);
         CREATE TABLE task_comments (task_id TEXT, content TEXT, kind TEXT, author TEXT, message_id TEXT, quiet INTEGER, created_at TEXT);
         CREATE TABLE task_blockers (task_id TEXT, blocker_id TEXT);
         CREATE VIEW task_dependencies AS SELECT id AS task_id, blocked_by_task_id AS blocker_id FROM tasks WHERE COALESCE(blocked_by_task_id, '') != ''
           UNION SELECT task_id, blocker_id FROM task_blockers;
         INSERT INTO tasks (id, project_id, text, status, dispatch_state, created_at, updated_at, completed_at) VALUES
           ('d1', 'p', 'one', 'done', NULL, '2026-06-18T00:00:00Z', 'x', '2026-06-18T12:00:00Z'), ('d2', 'p', 'two', 'done', NULL, '2026-06-18T00:00:00Z', 'x', '2026-06-19T12:00:00Z'),
           ('d3', 'p', 'three', 'done', NULL, '2026-06-18T00:00:00Z', 'x', '2026-06-20T06:00:00Z'), ('w', 'p', 'four', 'in_progress', 'working', '2026-06-18T00:00:00Z', 'x', NULL),
           ('q', 'p', 'five', 'todo', NULL, '2026-06-20T02:00:00Z', 'x', NULL), ('far', 'z', 'six', 'todo', NULL, 'x', 'x', NULL);",
    )
    .expect("cards");
    db.execute_batch(PLAN_SCHEMA).expect("schema");
    db
}

#[test]
fn a_big_card_is_saved_whole_or_not_at_all() {
    let db = big_card_board();
    let save = |body: Value| save_big_card(&db, &Plain, "p", &body);
    let count = |table: &str| db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get::<_, i64>(0)).unwrap();
    for refused in [json!({ "title": "S", "branches": [{ "area": "A", "cards": ["d1", "far"] }] }), json!({ "title": "S", "branches": [{ "area": "A", "cards": ["two"] }] })] {
        assert!(matches!(save(refused), Err(PlanError::NotFound(_) | PlanError::Conflict(_))));
        assert_eq!((count("plan_areas"), count("plan_milestones"), count("plan_task_links")), (0, 0, 0));
    }
    save(json!({ "title": "Search  all", "branches": [{ "area": "A", "cards": ["d1", "d2"] }, { "area": null, "cards": ["q"] }] })).unwrap();
    // A card sits in one place: linked to an area it leaves the branch with none.
    save(json!({ "title": "search all", "branches": [{ "area": "a", "cards": ["d1", "q"] }] })).unwrap();
    assert_eq!((count("plan_areas"), count("plan_task_links"), count("plan_loose_cards")), (1, 2, 0));
    assert!(save(json!({ "title": "SEARCH ALL", "branches": [{ "area": "A", "remove": true }] })).unwrap().is_null());
    assert_eq!((count("plan_milestones"), count("plan_task_links"), count("tasks")), (0, 0, 6));
}

#[test]
fn a_pass_writes_one_row_per_big_card_and_says_only_what_is_new() {
    let db = big_card_board();
    save_big_card(&db, &Plain, "p", &json!({ "title": "Ship", "branches": [{ "area": "A", "cards": ["d1", "d2", "d3", "w", "q"] }] })).unwrap();
    let noon = super::js::date_parse("2026-06-20T12:00:00Z").unwrap();
    let forecaster = Forecaster::default();
    let told = forecaster.pass(&db, &Plain, noon);
    let f = &told[0];
    assert_eq!((told.len(), &f["done"], &f["total"], &f["working"], &f["brake"]), (1, &json!(3), &json!(5), &json!(1), &json!({ "label": "queued", "hours": 10 })), "{f}");
    // Three closures over two days and two cards open: enough for a first estimate, kept from then on.
    assert!(f["eta90"].is_string() && f["firstEta90"] == f["eta90"] && f["delayHours"] == 0, "{f}");
    assert!(forecaster.is_seen(&Forecaster::fingerprint(&db, noon).unwrap()));
    assert!(forecaster.pass(&db, &Plain, noon).is_empty(), "the same figures are not news");
    let later = forecaster.pass(&db, &Plain, noon + 10 * 3_600_000);
    assert_eq!((&later[0]["firstEta90"], &later[0]["delayHours"]), (&f["firstEta90"], &json!(10)), "{}", later[0]);

    db.execute_batch("DELETE FROM plan_milestones").unwrap();
    assert!(forecaster.pass(&db, &Plain, noon).is_empty());
    assert_eq!(db.query_row("SELECT COUNT(*) FROM plan_forecasts", [], |r| r.get::<_, i64>(0)).unwrap(), 0);

    // A table it cannot read: the stored figures stay, marked as stale.
    save_big_card(&db, &Plain, "p", &json!({ "title": "Ship", "branches": [{ "area": "A", "cards": ["w"] }] })).unwrap();
    forecaster.pass(&db, &Plain, noon);
    db.execute_batch("DROP TABLE task_comments").unwrap();
    assert_eq!(forecaster.pass(&db, &Plain, noon)[0]["failed"], true);
    assert_eq!(read_stored(&db, "p", " ship ").unwrap().unwrap()["total"], 1);
}

/// The writer is one for the whole server: the seconds of reading are not spent on it.
#[test]
fn the_figures_are_computed_without_a_write() {
    let db = big_card_board();
    save_big_card(&db, &Plain, "p", &json!({ "title": "Ship", "branches": [{ "area": "A", "cards": ["d1", "d2", "d3", "w", "q"] }] })).unwrap();
    let noon = super::js::date_parse("2026-06-20T12:00:00Z").unwrap();
    let rows = |db: &Connection| db.query_row("SELECT COUNT(*) FROM plan_forecasts", [], |r| r.get::<_, i64>(0)).unwrap();
    db.execute_batch("PRAGMA query_only = ON").unwrap();
    let one = Forecaster::compute_one(&db, &Plain, noon, "p", "Ship").unwrap().unwrap();
    let pass = Forecaster::compute_pass(&db, &Plain, noon);
    assert!(pass.is_ok());
    assert_eq!((rows(&db), &one.forecast["failed"]), (0, &json!(false)));
    db.execute_batch("PRAGMA query_only = OFF").unwrap();
    assert!(one.store(&db).unwrap(), "the first figures are news");
    db.execute_batch("UPDATE plan_forecasts SET first_eta90 = '2026-07-01'").unwrap();
    assert!(Forecaster::default().store(&db, pass).len() <= 1);
    let first: String = db.query_row("SELECT first_eta90 FROM plan_forecasts", [], |r| r.get(0)).unwrap();
    assert_eq!((rows(&db), first.as_str()), (1, "2026-07-01"), "a pass computed before the first date was kept does not replace it");
}

#[test]
fn a_card_with_one_blocker_done_and_another_open_is_forecast_as_blocked() {
    let db = big_card_board();
    db.execute_batch("UPDATE tasks SET blocked_by_task_id = 'd1' WHERE id = 'q'; INSERT INTO task_blockers VALUES ('q', 'w');").unwrap();
    save_big_card(&db, &Plain, "p", &json!({ "title": "Ship", "branches": [{ "area": "A", "cards": ["d1", "d2", "d3", "q"] }] })).unwrap();
    let noon = super::js::date_parse("2026-06-20T12:00:00Z").unwrap();
    let told = Forecaster::default().pass(&db, &Plain, noon);
    assert_eq!(told[0]["brake"]["label"], "blocked", "{}", told[0]);
}

#[test]
fn the_pace_gives_a_date_only_when_there_is_one() {
    assert_eq!(blocks_at_90(&[1], 5), Some(5));
    assert_eq!(blocks_at_90(&[0, 0], 5), None);
    assert_eq!(blocks_at_90(&[0, 1], 1), Some(4), "one half each time: 1 - 0.5^4 is the first past 90%");
    assert_eq!(blocks_at_90(&[3], 0), Some(0));
    assert_eq!(eta_90_of(&[], 3, 0), None);
}

#[test]
fn a_version_of_cards_with_no_area_takes_a_date_and_closes_like_the_others() {
    let db = big_card_board();
    let save = |body: Value| save_big_card(&db, &Plain, "p", &body);
    let count = |table: &str| db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get::<_, i64>(0)).unwrap();
    save(json!({ "title": "Loose", "branches": [{ "area": null, "cards": ["d1", "q"] }] })).unwrap();
    let shown = save(json!({ "title": "loose", "targetDate": "2026-07-01", "closed": true })).unwrap();
    assert_eq!((shown["targetDate"].as_str(), shown["closed"].as_bool()), (Some("2026-07-01"), Some(true)), "{shown}");
    // They follow a new name, and go with the card when it is dropped.
    let shown = save(json!({ "title": "Loose", "newTitle": "Free", "closed": false })).unwrap();
    assert_eq!((shown["targetDate"].as_str(), shown.get("closed")), (Some("2026-07-01"), None), "{shown}");
    assert!(matches!(save(json!({ "title": "Free", "targetDate": "soon" })), Err(PlanError::Invalid(_))));
    save(json!({ "title": "Free", "closed": true, "branches": [{ "area": null, "remove": true }] })).unwrap();
    assert_eq!((count("plan_closed_versions"), count("plan_version_dates")), (0, 0));
}

#[test]
fn an_attachment_outside_the_allowed_folders_is_dropped_before_the_write() {
    let mut body = json!({ "content": "key", "media": ["/home/me/.ssh/id_rsa", 3, "/media/ok.png"] });
    keep_allowed_media(&mut body, |path| path.starts_with("/media/"));
    assert_eq!(body["media"], json!(["/media/ok.png"]));
}

#[test]
fn the_comments_of_a_version_that_went_away_never_show_under_another() {
    let db = big_card_board();
    let save = |body: Value| save_big_card(&db, &Plain, "p", &body).unwrap();
    let left = || db.query_row("SELECT COUNT(*) FROM plan_version_comments", [], |r| r.get::<_, i64>(0)).unwrap();
    // A version with no area, held by one card, with something said on it.
    let talk = |title: &str| {
        save(json!({ "title": title, "branches": [{ "area": null, "cards": ["q"] }] }));
        db.execute("INSERT INTO plan_version_comments (id, project_id, title_key, author, content, created_at) VALUES (?1, 'p', ?1, 'user', 'old talk', 'now')", [title]).unwrap();
    };
    let area = create_area(&db, &json!({ "projectId": "p", "name": "A" })).unwrap();
    let other = create_milestone(&db, &json!({ "areaId": area["id"], "title": "other" })).unwrap();

    talk("linked");
    link_task(&db, "q", other.get("id")).unwrap();
    assert_eq!(left(), 0, "moved into a milestone of another title");

    talk("unlinked");
    unlink_task(&db, "q").unwrap();
    assert_eq!(left(), 0, "unlinked");

    talk("taken");
    save(json!({ "title": "other", "branches": [{ "area": null, "cards": ["q"] }] }));
    assert_eq!(left(), 0, "taken by another version with no area");

    db.execute("INSERT INTO plan_version_comments (id, project_id, title_key, author, content, created_at) VALUES ('stray', 'p', 'renamed', 'user', 'left over', 'now')", []).unwrap();
    save(json!({ "title": "other", "newTitle": "Renamed" }));
    assert_eq!(left(), 0, "a rename does not adopt what was left under the new title");
}
