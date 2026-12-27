//! SCHED-16: a job is switched on by the person's answer, as it was when the
//! question was asked. The schema is the one of Bun's migrations.

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::Connection;

use crate::schedule::chat_switch::{look, switch_on};
use crate::schedule::engine::Engine;
use crate::schedule::jobs::{JobsService, NoHooks};
use crate::schedule::ports::{Board, NewCard, ScheduleHost, ScheduleRouteHost};
use crate::schedule::routes::{RouteRequest, ScheduledJobsRouter};
use crate::schedule::time::parse_date;

const SCHEMA: [&str; 12] = [
    include_str!("../../../../server/db/migrations/20261014225051-scheduled-cards.sql"),
    include_str!("../../../../server/db/migrations/20261121105631-scheduled-jobs.sql"),
    include_str!("../../../../server/db/migrations/20261121160000-scheduled-job-command-output.sql"),
    include_str!("../../../../server/db/migrations/20261126100000-scheduled-delivery.sql"),
    include_str!("../../../../server/db/migrations/20261126180000-scheduled-delivery-guards.sql"),
    include_str!("../../../../server/db/migrations/20261128061145-mail-sent-once.sql"),
    include_str!("../../../../server/db/migrations/20261128222054-scheduled-jobs-next-run-zone.sql"),
    include_str!("../../../../server/db/migrations/20261129120000-scheduled-jobs-shadow.sql"),
    include_str!("../../../../server/db/migrations/20261202010151-scheduled-job-handovers.sql"),
    include_str!("../../../../server/db/migrations/20261225160721-scheduled-run-history-indexes.sql"),
    include_str!("../../../../server/db/migrations/20261224000304-scheduled-job-unsigned-start.sql"),
    include_str!("../../../../server/db/migrations/20261224163314-scheduled-job-switched-off-by.sql"),
];

struct Clock(AtomicI64);

impl ScheduleHost for Clock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
    fn device_zone(&self) -> String {
        "UTC".into()
    }
    fn new_id(&self) -> String {
        "job-1".into()
    }
    fn warn(&self, _line: &str) {}
}

struct NoBoard;

impl Board for NoBoard {
    fn create_scheduled_card(&self, _db: &Connection, _card: &NewCard) -> Result<String, String> {
        Err("no board".into())
    }
    fn project_id_for_path(&self, path: &str) -> String {
        path.into()
    }
}

/// Who asks: the person or not, and whether the request came signed.
struct Asking {
    person: bool,
    signed: bool,
}

impl ScheduleRouteHost for Asking {
    fn verified_person(&self) -> bool {
        self.person
    }
    fn person_only_body(&self, what: &str) -> Value {
        json!({ "error": what, "code": "person_only" })
    }
    fn carries_signature(&self) -> bool {
        self.signed
    }
}

const AT: &str = "2026-01-01T08:50:00.000Z";
const PERSON: Asking = Asking { person: true, signed: true };

struct World {
    db: Connection,
    clock: Arc<Clock>,
    engine: Arc<Engine>,
    jobs: JobsService,
}

/// One job an agent created, born off.
fn world(argv: Value, schedule: Value) -> World {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys = OFF; CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER); CREATE TABLE app_settings (id INTEGER PRIMARY KEY)").unwrap();
    for migration in SCHEMA {
        db.execute_batch(migration).unwrap();
    }
    let clock = Arc::new(Clock(AtomicI64::new(parse_date(AT, "UTC").unwrap())));
    let engine = Arc::new(Engine::new(clock.clone(), Vec::new()));
    let jobs = JobsService { host: clock.clone(), hooks: Arc::new(NoHooks), engine: engine.clone() };
    let input = json!({ "name": "Nightly", "createdBy": "agent:a", "schedule": schedule, "action": { "kind": "command", "argv": argv, "cwd": "/tmp" } });
    jobs.create(&db, input.as_object().unwrap()).unwrap();
    World { db, clock, engine, jobs }
}

fn daily() -> Value {
    json!({ "kind": "cron", "expr": "0 9 * * *", "tz": "UTC" })
}

impl World {
    fn now(&self) -> f64 {
        self.clock.now_ms() as f64
    }
    fn later(&self, ms: i64) {
        self.clock.0.fetch_add(ms, Ordering::SeqCst);
    }
    fn row(&self) -> (i64, Option<String>, Option<String>) {
        self.db.query_row("SELECT enabled, next_run_at, unsigned_start FROM scheduled_jobs", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
    }
    fn route(&self, who: &Asking, method: &str, path: &str, body: Value) -> (u16, Value) {
        let router = ScheduledJobsRouter { jobs: &self.jobs, starts: &self.engine, host: who, board: &NoBoard };
        let body = body.to_string();
        router.handle(&self.db, &RouteRequest { method, path, query: &[], body: body.as_bytes() }).unwrap().unwrap()
    }
}

fn ids() -> Vec<String> {
    vec!["job-1".into(), "nope".into()]
}

#[test]
fn the_persons_answer_switches_on_the_job_it_names() {
    let w = world(json!(["echo", "hi"]), daily());
    w.db.execute("UPDATE scheduled_jobs SET unsigned_start = 'unjudged'", []).unwrap();
    let seen = look(&w.jobs, &w.db, &ids(), Some(w.now())).unwrap();
    assert_eq!(
        seen,
        [
            json!({ "jobId": "job-1", "verdict": "switchable", "name": "Nightly", "schedule": daily(), "next": "2026-01-01T09:00:00.000Z", "deliver": null, "runs": "echo hi" }),
            json!({ "jobId": "nope", "verdict": "not_found" }),
        ]
    );
    assert_eq!(w.row().0, 0, "looking switches nothing on");

    let asked = w.now();
    w.later(1000);
    let done = switch_on(&w.jobs, &w.db, &ids(), Some(asked), "user").unwrap();
    assert_eq!(done, [json!({ "jobId": "job-1", "name": "Nightly", "outcome": "switched_on" }), json!({ "jobId": "nope", "outcome": "not_found" })]);
    // On in the person's name: no judgement of an unsigned start is left on it.
    assert_eq!(w.row(), (1, Some("2026-01-01T09:00:00.000Z".into()), None));
    w.later(1000);
    assert_eq!(switch_on(&w.jobs, &w.db, &ids()[..1], Some(w.now()), "user").unwrap()[0]["outcome"], "already_on");
}

#[test]
fn a_job_changed_after_the_question_or_with_no_time_to_compare_stays_off() {
    let w = world(json!(["echo", "hi"]), daily());
    let asked = w.now();
    w.later(1000);
    let change = Map::from_iter([("action".to_string(), json!({ "kind": "command", "argv": ["echo", "else"], "cwd": "/tmp" }))]);
    w.jobs.update(&w.db, "job-1", &change).unwrap();
    for asked in [Some(asked), None] {
        assert_eq!(look(&w.jobs, &w.db, &ids()[..1], asked).unwrap()[0]["verdict"], "changed");
        assert_eq!(switch_on(&w.jobs, &w.db, &ids()[..1], asked, "user").unwrap()[0]["outcome"], "changed");
    }
    assert_eq!(w.row().0, 0);
}

#[test]
fn a_moment_already_gone_is_refused_with_its_reason() {
    let w = world(json!(["echo"]), json!({ "kind": "at", "at": "2026-01-01T09:00:00.000Z" }));
    let asked = w.now();
    w.later(3_600_000);
    let done = switch_on(&w.jobs, &w.db, &ids()[..1], Some(asked), "user").unwrap();
    assert_eq!(done[0]["outcome"], "refused");
    assert!(done[0]["reason"].as_str().is_some_and(|r| !r.is_empty()), "{done:?}");
    assert_eq!(w.row().0, 0);
}

#[test]
fn a_long_command_is_shown_as_cut() {
    let w = world(json!(["echo", "x".repeat(400)]), daily());
    let seen = look(&w.jobs, &w.db, &ids()[..1], Some(w.now())).unwrap();
    let runs = seen[0]["runs"].as_str().unwrap();
    assert!(runs.ends_with("x…") && runs.chars().count() == 201, "{runs}");
}

/// The signature covers the bytes of the request, not the job it turns on.
#[test]
fn what_the_person_read_is_what_they_switch_on() {
    let w = world(json!(["echo", "hi"]), daily());
    let path = "/api/scheduled-jobs/job-1";
    let read = w.route(&PERSON, "GET", path, Value::Null).1["contentDigest"].clone();
    w.later(1000);
    let change = json!({ "action": { "kind": "command", "argv": ["echo", "else"], "cwd": "/tmp" } });
    assert_eq!(w.route(&Asking { person: false, signed: false }, "PATCH", path, change).0, 200);
    for body in [json!({ "enabled": true, "seen": read }), json!({ "enabled": true })] {
        let (status, answer) = w.route(&PERSON, "PATCH", path, body);
        assert_eq!((status, answer["code"].as_str()), (409, Some("job_changed")));
    }
    assert_eq!(w.route(&PERSON, "POST", &format!("{path}/run"), json!({ "seen": read })).0, 409);
    assert_eq!(w.route(&PERSON, "POST", &format!("{path}/convert-to-card"), json!({ "projectId": "p", "seen": read })).0, 409);
    assert_eq!(w.row().0, 0);

    let now = w.route(&PERSON, "GET", path, Value::Null).1["contentDigest"].clone();
    assert_eq!(w.route(&PERSON, "PATCH", path, json!({ "enabled": true, "seen": now })).0, 200);
    assert_eq!(w.row().0, 1);
    // Switching off starts nothing, and `seen` beside it is not a rewrite.
    assert_eq!(w.route(&Asking { person: false, signed: false }, "PATCH", path, json!({ "enabled": false, "seen": now })).0, 200);
    assert_eq!(w.row().0, 0);
}
