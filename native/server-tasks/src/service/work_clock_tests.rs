//! Mirrors `server/services/tasks/work-clock.test.ts`, on the server's own schema.

use topics_server_core::js;
use topics_server_core::rusqlite::Connection;

use crate::api::Task;
use crate::fake::FakePorts;
use crate::TaskService;

const MIN: i64 = 60_000;
const T0: &str = "2026-12-23T10:00:00.000Z";

fn t0() -> i64 {
    super::ms_of(T0).unwrap()
}

/// The server's own schema, from its migrations.
fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime/db/migrations");
    let mut files: Vec<_> = std::fs::read_dir(dir).unwrap().map(|f| f.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "sql")).collect();
    files.sort();
    for file in files {
        db.execute_batch(&std::fs::read_to_string(&file).unwrap()).unwrap_or_else(|e| panic!("{}: {e}", file.display()));
    }
    db.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    db
}

fn card(db: &Connection, id: &str, status: &str) {
    db.execute(
        "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?1, 'p', ?1, ?2, ?3, ?3)",
        (id, status, T0),
    )
    .unwrap();
}

fn set(db: &Connection, id: &str, assignments: &str) {
    db.execute(&format!("UPDATE tasks SET {assignments} WHERE id = ?1"), [id]).unwrap();
}

/// A closed card of the board that took `minutes`.
fn closed(db: &Connection, id: &str, minutes: i64) {
    card(db, id, "done");
    set(db, id, &format!("agent_ms = {}, completed_at = '{T0}'", minutes * MIN));
}

/// Runs `change` with the clock at `minute`.
fn at<T>(db: &Connection, minute: i64, change: impl FnOnce(&TaskService) -> T) -> T {
    let ports = FakePorts::at(&js::iso_time(t0() + minute * MIN));
    change(&TaskService::new(db, &ports))
}

fn number(db: &Connection, id: &str, name: &str) -> Option<i64> {
    db.query_row(&format!("SELECT {name} FROM tasks WHERE id = ?1"), [id], |r| r.get(0)).unwrap()
}

fn booked(db: &Connection, id: &str) -> i64 {
    number(db, id, "agent_ms").unwrap_or(0) / MIN
}

/// `(kind, worked minutes, estimate minutes, reason)`.
fn marks(db: &Connection, id: &str) -> Vec<(String, i64, Option<i64>, String)> {
    let mut q = db.prepare("SELECT kind, worked_ms, estimate_ms, reason FROM task_work_marks WHERE task_id = ?1 ORDER BY id").unwrap();
    let found = q.query_map([id], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? / MIN, r.get::<_, Option<i64>>(2)?.map(|e| e / MIN), r.get(3)?))).unwrap();
    found.collect::<Result<_, _>>().unwrap()
}

fn mark(kind: &str, worked: i64, estimate: Option<i64>, reason: &str) -> (String, i64, Option<i64>, String) {
    (kind.into(), worked, estimate, reason.into())
}

fn start(db: &Connection, minute: i64, id: &str) -> Option<Task> {
    at(db, minute, |s| s.start_work(id, None).unwrap())
}

#[test]
fn the_time_is_booked_as_it_goes_and_a_wait_is_not_work() {
    let db = database();
    card(&db, "c", "in_progress");
    start(&db, 0, "c");
    let before = at(&db, 0, |s| s.get("c", None).unwrap().unwrap().task.updated_at);
    assert!(at(&db, 3, |s| s.book_work("c", false).unwrap()).is_none());
    assert_eq!(booked(&db, "c"), 3);
    assert_eq!(at(&db, 3, |s| s.get("c", None).unwrap().unwrap().task.updated_at), before);

    let held = at(&db, 4, |s| s.hold_work("c", "question").unwrap()).unwrap();
    assert_eq!(held.work_held.unwrap()["reason"], "question");
    assert!(held.work_since.is_none());
    let resumed = at(&db, 50, |s| s.start_work("c", Some("answered")).unwrap()).unwrap();
    assert!(resumed.work_held.is_none());
    at(&db, 53, |s| s.stop_work("c", None).unwrap());
    assert_eq!(booked(&db, "c"), 7);
    assert_eq!(marks(&db, "c"), [mark("hold", 4, None, "question"), mark("resume", 4, None, "answered")]);
}

#[test]
fn hours_slept_through_are_thrown_away_and_told_but_a_run_elsewhere_counts() {
    let db = database();
    card(&db, "here", "in_progress");
    card(&db, "there", "in_progress");
    start(&db, 0, "here");
    start(&db, 0, "there");
    at(&db, 2, |s| s.book_work("here", false).unwrap());
    let told = at(&db, 300, |s| s.book_work("here", false).unwrap());
    assert!(told.is_some(), "the board holds a start hours old");
    assert_eq!(booked(&db, "here"), 2);
    assert!(at(&db, 40, |s| s.book_work("there", true).unwrap()).is_none());
    assert_eq!(booked(&db, "there"), 40);
}

#[test]
fn a_run_seen_over_late_counts_up_to_its_last_sign_of_life() {
    let db = database();
    card(&db, "c", "in_progress");
    start(&db, 0, "c");
    at(&db, 400, |s| s.stop_work("c", Some(t0() + 20 * MIN)).unwrap());
    assert_eq!(booked(&db, "c"), 20);
}

#[test]
fn clocks_no_run_owns_are_stopped_but_a_question_and_a_node_run_wait() {
    let db = database();
    for id in ["mine", "lost", "remote", "asked"] {
        card(&db, id, "in_progress");
        start(&db, 0, id);
    }
    set(&db, "remote", "node_run_open = 1");
    at(&db, 1, |s| s.hold_work("asked", "question").unwrap());
    let running = |id: &str| id == "mine";
    let stopped = at(&db, 1, |s| s.stop_forgotten_work(&running).unwrap());
    assert_eq!(stopped.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["lost"]);
    set(&db, "asked", "status = 'review'");
    let stopped = at(&db, 1, |s| s.stop_forgotten_work(&running).unwrap());
    assert_eq!(stopped.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["asked"]);
}

#[test]
fn the_estimate_is_written_at_the_first_start_revised_once_and_never_made_up() {
    let db = database();
    for (i, m) in [10, 20, 30, 40, 100].into_iter().enumerate() {
        closed(&db, &format!("old{i}"), m);
    }
    card(&db, "c", "in_progress");
    let first = start(&db, 0, "c").unwrap().estimate.unwrap();
    assert_eq!(first["firstMs"], 38 * MIN);
    for m in 1..=90 {
        at(&db, m, |s| s.book_work("c", false).unwrap());
    }
    assert_eq!(marks(&db, "c"), [mark("estimate", 0, Some(38), "closed-cards:5"), mark("revision", 29, Some(57), "still-running")]);

    card(&db, "worked", "in_progress");
    set(&db, "worked", "agent_ms = 60000");
    assert!(start(&db, 0, "worked").unwrap().estimate.is_none());
    card(&db, "billed", "in_progress");
    set(&db, "billed", "agent_tokens = 5000");
    assert!(start(&db, 0, "billed").unwrap().estimate.is_none());
}

#[test]
fn a_card_says_where_its_agent_was_sent_on_again() {
    let db = database();
    card(&db, "c", "in_progress");
    start(&db, 0, "c");
    at(&db, 2, |s| s.hold_work("c", "question").unwrap());
    at(&db, 9, |s| s.start_work("c", Some("answered")).unwrap());
    let read = |minute| serde_json::to_value(at(&db, minute, |s| s.get("c", None).unwrap().unwrap().task)).unwrap();
    assert!(read(9).get("workCuts").is_none(), "a wait inside a turn is not a cut");
    at(&db, 12, |s| s.stop_work("c", None).unwrap());
    at(&db, 40, |s| s.start_work("c", Some("next-turn")).unwrap());
    assert_eq!(read(41)["workCuts"], serde_json::json!([5 * MIN]));
}
