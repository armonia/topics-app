//! The work clock of a card (`work-clock.test.ts`), on the real schema.

use topics_server_core::rusqlite::Connection;
use topics_server_db::{run_migrations, MigrationSource, SystemEnv};
use topics_server_tasks::fake::FakePorts;
use topics_server_tasks::TaskService;

fn base() -> Connection {
    let db = Connection::open_in_memory().expect("memory");
    run_migrations(&db, &MigrationSource::Embedded, &SystemEnv).expect("migrations");
    for i in 0..6 {
        card(&db, &format!("done{i}"), "done", 100_000 * (i + 1));
    }
    card(&db, "c1", "in_progress", 0);
    db
}

fn card(db: &Connection, id: &str, status: &str, agent_ms: i64) {
    db.execute(
        "INSERT INTO tasks (id, project_id, text, status, agent_ms, created_at, updated_at) VALUES (?1, 'p', ?1, ?2, ?3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        topics_server_core::rusqlite::params![id, status, agent_ms],
    )
    .expect("card");
}

fn at(minutes: u32) -> FakePorts {
    FakePorts::at(&format!("2026-01-02T10:{minutes:02}:00.000Z"))
}

fn number(db: &Connection, sql: &str) -> i64 {
    db.query_row(sql, [], |r| r.get(0)).expect("number")
}

#[test]
fn the_estimate_is_written_at_the_first_start_and_the_time_follows_the_clock() {
    let db = base();
    let started = TaskService::new(&db, &at(0)).start_work("c1", "next-turn").expect("start").expect("card");
    assert_eq!(started.work_since.as_deref(), Some("2026-01-02T10:00:00.000Z"));
    let first = started.estimate.expect("estimate").first_ms;
    assert!(TaskService::new(&db, &at(2)).book_work("c1", false).expect("book").is_none());
    assert_eq!(number(&db, "SELECT agent_ms FROM tasks WHERE id = 'c1'"), 120_000);
    let held = TaskService::new(&db, &at(3)).hold_work("c1", "question").expect("hold").expect("card");
    assert!(held.work_since.is_none() && held.work_held.is_some());
    // The wait is in neither the booked time nor the open stretch.
    TaskService::new(&db, &at(30)).start_work("c1", "answered").expect("resume");
    TaskService::new(&db, &at(31)).stop_work("c1", None).expect("stop");
    assert_eq!(number(&db, "SELECT agent_ms FROM tasks WHERE id = 'c1'"), 240_000);
    assert_eq!(number(&db, "SELECT estimate_first_ms FROM tasks WHERE id = 'c1'"), first as i64);
    assert_eq!(number(&db, "SELECT COUNT(*) FROM task_work_marks WHERE kind IN ('estimate', 'hold', 'resume')"), 3);
}

#[test]
fn a_stretch_nobody_booked_is_thrown_away_unless_the_run_went_on() {
    let db = base();
    TaskService::new(&db, &at(0)).start_work("c1", "next-turn").expect("start");
    assert!(TaskService::new(&db, &at(20)).book_work("c1", false).expect("book").is_some());
    assert_eq!(number(&db, "SELECT agent_ms FROM tasks WHERE id = 'c1'"), 0);
    TaskService::new(&db, &at(40)).book_work("c1", true).expect("book");
    assert_eq!(number(&db, "SELECT agent_ms FROM tasks WHERE id = 'c1'"), 20 * 60_000);
}

#[test]
fn a_forgotten_clock_stops_and_a_waiting_question_keeps_its_wait() {
    let db = base();
    card(&db, "c2", "in_progress", 0);
    for id in ["c1", "c2"] {
        TaskService::new(&db, &at(0)).start_work(id, "next-turn").expect("start");
    }
    TaskService::new(&db, &at(1)).hold_work("c2", "question").expect("hold");
    let stopped = TaskService::new(&db, &at(2)).stop_forgotten_work(&|_| false).expect("sweep");
    assert_eq!(stopped.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["c1"]);
    assert!(TaskService::new(&db, &at(2)).work_clock_of("c2").expect("clock").is_some());
}
