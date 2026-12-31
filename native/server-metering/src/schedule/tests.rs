//! A scheduled job fires once: across a second engine, a restart and a change of
//! the clock. The schema is the one of Bun's migrations.

use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;

use crate::schedule::agent::{AgentAction, Store};
use crate::schedule::attention_sync::{sync_automation_attention, AutomationBell};
use crate::schedule::chat_door::ChatDoor;
use crate::schedule::cron::next_cron_occurrence;
use crate::schedule::engine::{Engine, Executor, StartResult};
use crate::schedule::jobs::{JobsEngine, JobsHooks, JobsService, NoHooks, StartVerdict, Verdict};
use crate::schedule::ports::{ChatReply, ChatRuntime, CronCli, CronCliError, NewCard, ScheduleHost, ScheduleRouteHost};
use crate::schedule::routes::{CronRouter, RouteRequest, ScheduledJobsRouter};
use crate::schedule::store::{Fail, Job, RunRow};
use crate::schedule::time::{iso_time, parse_date};
use crate::schedule::workflow::WorkflowAction;

const SCHEMA: [&str; 14] = [
    include_str!("../../../../runtime/db/migrations/20261014225051-scheduled-cards.sql"),
    include_str!("../../../../runtime/db/migrations/20261118130000-cron-runs.sql"),
    include_str!("../../../../runtime/db/migrations/20261121105631-scheduled-jobs.sql"),
    include_str!("../../../../runtime/db/migrations/20261121160000-scheduled-job-command-output.sql"),
    include_str!("../../../../runtime/db/migrations/20261126100000-scheduled-delivery.sql"),
    include_str!("../../../../runtime/db/migrations/20261126180000-scheduled-delivery-guards.sql"),
    include_str!("../../../../runtime/db/migrations/20261128061145-mail-sent-once.sql"),
    include_str!("../../../../runtime/db/migrations/20261128222054-scheduled-jobs-next-run-zone.sql"),
    include_str!("../../../../runtime/db/migrations/20261129120000-scheduled-jobs-shadow.sql"),
    include_str!("../../../../runtime/db/migrations/20261202010151-scheduled-job-handovers.sql"),
    include_str!("../../../../runtime/db/migrations/20261224000304-scheduled-job-unsigned-start.sql"),
    include_str!("../../../../runtime/db/migrations/20261224163314-scheduled-job-switched-off-by.sql"),
    include_str!("../../../../runtime/db/migrations/20261228130000-automation-workflows.sql"),
    include_str!("../../../../runtime/db/migrations/20261225160721-scheduled-run-history-indexes.sql"),
];

struct Temp(PathBuf);

impl Drop for Temp {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", self.0.display()));
        }
    }
}

fn database(name: &str) -> (Temp, Connection) {
    let path = std::env::temp_dir().join(format!("metering-sched-{name}-{}-{}.db", std::process::id(), crate::schedule::time::uuid()));
    let db = Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA journal_mode = WAL; CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER); CREATE TABLE app_settings (id INTEGER PRIMARY KEY)").unwrap();
    for migration in SCHEMA {
        db.execute_batch(migration).unwrap();
    }
    (Temp(path), db)
}

#[derive(Default)]
struct Clock {
    now: AtomicI64,
    zone: Mutex<String>,
    ids: AtomicUsize,
}

impl Clock {
    fn at(iso: &str, zone: &str) -> Arc<Clock> {
        let clock = Clock::default();
        *clock.zone.lock().unwrap() = zone.into();
        clock.set(iso);
        Arc::new(clock)
    }
    fn set(&self, iso: &str) {
        self.now.store(parse_date(iso, "UTC").unwrap(), Ordering::SeqCst);
    }
}

impl ScheduleHost for Clock {
    fn now_ms(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    fn device_zone(&self) -> String {
        self.zone.lock().unwrap().clone()
    }
    fn new_id(&self) -> String {
        format!("t{}", self.ids.fetch_add(1, Ordering::SeqCst))
    }
    fn warn(&self, _line: &str) {}
}

#[derive(Default)]
struct Launches(Mutex<Vec<String>>);

impl Executor for Launches {
    fn start(&self, _db: &Connection, _job: &Job, run: &RunRow, _now: i64) -> Result<StartResult, Fail> {
        self.0.lock().unwrap().push(run.scheduled_for.clone());
        Ok(StartResult { ok: true, ..Default::default() })
    }
}

/// A card executor that reads through the pool of the server, inside the transaction of
/// its run: what it found.
struct ReadsInside {
    pool: Db,
    found: Mutex<Option<i64>>,
}

impl Executor for ReadsInside {
    fn atomic(&self) -> bool {
        true
    }
    fn start(&self, _db: &Connection, _job: &Job, _run: &RunRow, _now: i64) -> Result<StartResult, Fail> {
        let read = self.pool.read_blocking(|c| c.query_row("SELECT 7", [], |r| r.get(0)));
        *self.found.lock().unwrap() = read.ok();
        Ok(StartResult { ok: true, ..Default::default() })
    }
}

/// Every reader held by who may be waiting for the transaction of the engine: what runs
/// inside it still finds one.
///
/// @covers RUSTSRV-10
#[test]
fn a_read_from_inside_the_transaction_of_a_run_waits_for_no_reader() {
    let (path, db) = database("inside");
    add_job(&db, "j", json!({ "kind": "at", "at": "2026-01-01T09:00:00.000Z" }), "2026-01-01T09:00:00.000Z");
    let pool = Db::new(Some(path.0.clone()), []);
    let held = Arc::new(Barrier::new(5));
    let over = Arc::new(Barrier::new(5));
    let readers = [(); 4].map(|()| {
        let (pool, held, over) = (pool.clone(), held.clone(), over.clone());
        std::thread::spawn(move || {
            pool.read_blocking(|_| {
                held.wait();
                over.wait();
                Ok(())
            })
        })
    });
    held.wait();
    let inside = Arc::new(ReadsInside { pool, found: Mutex::new(None) });
    let (told, ended) = std::sync::mpsc::channel();
    let executor = inside.clone();
    let ticking = std::thread::spawn(move || {
        let clock = Clock::at("2026-01-01T09:00:00.000Z", "UTC");
        Engine::new(clock, vec![("command", executor as Arc<dyn Executor>)]).tick(&db).unwrap();
        told.send(()).unwrap();
    });
    let since = std::time::Instant::now();
    let free = ended.recv_timeout(std::time::Duration::from_secs(5)).is_ok();
    println!("the tick took {:?}", since.elapsed());
    over.wait();
    ticking.join().unwrap();
    readers.into_iter().for_each(|reader| reader.join().unwrap().unwrap());
    assert!(free, "the read inside the transaction waited for a reader");
    assert_eq!(*inside.found.lock().unwrap(), Some(7));
    assert!(!topics_server_core::inside_a_write());
}

fn engine(clock: &Arc<Clock>, launches: &Arc<Launches>) -> Engine {
    Engine::new(clock.clone(), vec![("command", launches.clone() as Arc<dyn Executor>)])
}

fn add_job(db: &Connection, id: &str, schedule: Value, next: &str) {
    let action = json!({ "kind": "command", "argv": ["true"], "stdin": null, "cwd": null, "env": {}, "timeoutSec": 60 });
    db.execute(
        "INSERT INTO scheduled_jobs (id, name, schedule_json, action_json, enabled, next_run_at, created_at, updated_at) VALUES (?1, ?1, ?2, ?3, 1, ?4, 'x', 'x')",
        [id, &schedule.to_string(), &action.to_string(), next],
    )
    .unwrap();
}

/// Ticks every 15 seconds from `from` to `to`, with a new engine every `restart` ticks
/// and two engines on the same file at every instant.
fn walk(path: &std::path::Path, clock: &Arc<Clock>, from: &str, to: &str, restart: usize) -> Vec<String> {
    let launches = Arc::new(Launches::default());
    let (mut at, end) = (parse_date(from, "UTC").unwrap(), parse_date(to, "UTC").unwrap());
    let first = Connection::open(path).unwrap();
    let second = Connection::open(path).unwrap();
    let mut pair = (engine(clock, &launches), engine(clock, &launches));
    let mut ticks = 0;
    while at <= end {
        clock.now.store(at, Ordering::SeqCst);
        if ticks % restart == 0 {
            pair = (engine(clock, &launches), engine(clock, &launches));
        }
        pair.0.tick(&first).unwrap();
        pair.1.tick(&second).unwrap();
        at += 15_000;
        ticks += 1;
    }
    let out = launches.0.lock().unwrap().clone();
    out
}

#[test]
fn a_daily_job_in_the_repeated_hour_runs_once() {
    // Europe/Rome goes back from 03:00 to 02:00 on 25 October 2026.
    let (path, db) = database("fall");
    add_job(&db, "j", json!({ "kind": "cron", "expr": "30 2 * * *", "tz": "Europe/Rome" }), "2026-10-25T00:30:00.000Z");
    let clock = Clock::at("2026-10-25T00:00:00.000Z", "UTC");
    let fired = walk(&path.0, &clock, "2026-10-25T00:00:00.000Z", "2026-10-25T02:00:00.000Z", 7);
    assert_eq!(fired, ["2026-10-25T00:30:00.000Z"]);
    let next: String = db.query_row("SELECT next_run_at FROM scheduled_jobs", [], |r| r.get(0)).unwrap();
    assert_eq!(next, "2026-10-26T01:30:00.000Z");
}

#[test]
fn an_hourly_job_skips_the_second_pass_over_the_repeated_hour() {
    let (path, db) = database("fall-hourly");
    add_job(&db, "j", json!({ "kind": "cron", "expr": "0 * * * *", "tz": "Europe/Rome" }), "2026-10-24T23:00:00.000Z");
    let clock = Clock::at("2026-10-24T23:00:00.000Z", "UTC");
    let fired = walk(&path.0, &clock, "2026-10-24T23:00:00.000Z", "2026-10-25T03:00:00.000Z", 50);
    // 01:00, 02:00 (first pass only), 03:00, 04:00 local.
    assert_eq!(fired, ["2026-10-24T23:00:00.000Z", "2026-10-25T00:00:00.000Z", "2026-10-25T02:00:00.000Z", "2026-10-25T03:00:00.000Z"]);
}

#[test]
fn a_time_that_does_not_exist_waits_for_the_next_day_once() {
    // Europe/Rome jumps from 02:00 to 03:00 on 29 March 2026.
    let (path, db) = database("spring");
    add_job(&db, "j", json!({ "kind": "cron", "expr": "30 2 * * *", "tz": "Europe/Rome" }), "2026-03-28T01:30:00.000Z");
    let clock = Clock::at("2026-03-28T01:29:00.000Z", "UTC");
    let mut fired = walk(&path.0, &clock, "2026-03-28T01:29:00.000Z", "2026-03-28T01:35:00.000Z", 3);
    fired.extend(walk(&path.0, &clock, "2026-03-29T00:00:00.000Z", "2026-03-29T03:00:00.000Z", 40));
    fired.extend(walk(&path.0, &clock, "2026-03-30T00:25:00.000Z", "2026-03-30T00:35:00.000Z", 5));
    assert_eq!(fired, ["2026-03-28T01:30:00.000Z", "2026-03-30T00:30:00.000Z"]);
}

#[test]
fn a_restart_after_the_launch_does_not_start_it_again_and_downtime_runs_it_once() {
    let (path, db) = database("restart");
    add_job(&db, "j", json!({ "kind": "cron", "expr": "0 * * * *", "tz": "UTC" }), "2026-01-01T01:00:00.000Z");
    let clock = Clock::at("2026-01-01T01:00:05.000Z", "UTC");
    let launches = Arc::new(Launches::default());
    engine(&clock, &launches).tick(&db).unwrap();
    // The same occurrence offered again after a restart: the key is already there.
    db.execute("UPDATE scheduled_jobs SET next_run_at = '2026-01-01T01:00:00.000Z'", []).unwrap();
    engine(&clock, &launches).tick(&db).unwrap();
    assert_eq!(launches.0.lock().unwrap().len(), 1);
    // Down for three hours: one run, the others counted.
    clock.set("2026-01-01T04:30:00.000Z");
    engine(&clock, &launches).tick(&db).unwrap();
    assert_eq!(*launches.0.lock().unwrap(), ["2026-01-01T01:00:00.000Z", "2026-01-01T04:00:00.000Z"]);
    let missed: (String, i64) = db.query_row("SELECT cause, missed_count FROM scheduled_job_runs WHERE status = 'missed'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!(missed, ("down".to_string(), 2));
    drop(path);
}

#[test]
fn a_row_left_pending_is_launched_by_one_engine_only() {
    let (path, db) = database("pending");
    add_job(&db, "j", json!({ "kind": "cron", "expr": "0 * * * *", "tz": "UTC" }), "2026-01-01T01:00:00.000Z");
    db.execute("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at) VALUES ('r1', 'j', 'k', '2026-01-01T00:00:00.000Z', 'pending', 'x')", []).unwrap();
    let clock = Clock::at("2026-01-01T00:00:10.000Z", "UTC");
    let fired = walk(&path.0, &clock, "2026-01-01T00:00:10.000Z", "2026-01-01T00:01:00.000Z", 1);
    assert_eq!(fired, ["2026-01-01T00:00:00.000Z"]);
}

#[test]
fn the_reads_of_a_long_history_stay_on_their_indexes() {
    let (_path, db) = database("plans");
    let plan = |sql: &str| {
        let mut explain = db.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let rows = explain.query_map([], |r| r.get::<_, String>(3)).unwrap();
        rows.map(Result::unwrap).collect::<Vec<_>>().join(" | ")
    };
    let open = plan("SELECT 1 FROM scheduled_job_runs INDEXED BY scheduled_job_runs_open WHERE job_id = 'j' AND status IN ('pending','starting','running') LIMIT 1");
    assert!(open.contains("scheduled_job_runs_open"), "{open}");
    let old = plan("DELETE FROM scheduled_job_runs WHERE finished_at IS NOT NULL AND finished_at < 'x'");
    assert!(old.contains("scheduled_job_runs_finished"), "{old}");
    let of_job = plan("SELECT status FROM scheduled_job_runs WHERE job_id = 'j' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 5");
    assert!(of_job.contains("scheduled_job_runs_job_finished"), "{of_job}");
}

#[test]
fn a_local_cron_keeps_one_run_per_day_across_a_trip() {
    let (_path, db) = database("trip");
    add_job(&db, "j", json!({ "kind": "cron", "expr": "20 20 * * *", "tz": "local" }), "2026-12-01T19:20:00.000Z");
    db.execute("UPDATE scheduled_jobs SET next_run_zone = 'Europe/Rome'", []).unwrap();
    let clock = Clock::at("2026-12-01T19:20:05.000Z", "Europe/Rome");
    let launches = Arc::new(Launches::default());
    engine(&clock, &launches).tick(&db).unwrap();
    *clock.zone.lock().unwrap() = "Europe/London".into();
    for hour in 0..48 {
        clock.now.store(parse_date("2026-12-01T19:30:00.000Z", "UTC").unwrap() + hour * 3_600_000, Ordering::SeqCst);
        engine(&clock, &launches).tick(&db).unwrap();
    }
    assert_eq!(*launches.0.lock().unwrap(), ["2026-12-01T19:20:00.000Z", "2026-12-02T20:20:00.000Z"]);
}

#[test]
fn the_wall_clock_is_the_one_of_the_zone() {
    let utc = || "UTC".to_string();
    let next = |tz: &str, after: &str| iso_time(next_cron_occurrence("0 9 * * *", tz, parse_date(after, "UTC").unwrap(), &utc).unwrap());
    assert_eq!(next("europe/rome", "2026-03-28T09:00:00Z"), "2026-03-29T07:00:00.000Z");
    assert_eq!(next("+05:30", "2026-01-01T00:00:00Z"), "2026-01-01T03:30:00.000Z");
    assert!(next_cron_occurrence("0 9 * * *", "Mars/Olympus", 0, &utc).is_err());
}

/// The hand-over between Bun and Rust: a due time the other server already wrote
/// down is not run again, whatever state that server left the run in. The key is
/// the one Bun writes (`toISOString` of the due time).
#[test]
fn a_due_time_the_other_server_wrote_down_is_not_run_again() {
    let due = "2026-01-01T01:00:00.000Z";
    let schedules = [("cron", json!({ "kind": "cron", "expr": "0 * * * *", "tz": "UTC" })), ("every", json!({ "kind": "every", "minutes": 60 })), ("at", json!({ "kind": "at", "at": due }))];
    // 'starting' with no process is a server that died between the claim and the launch.
    for left in ["starting", "running", "ok", "failed_to_start"] {
        for (kind, schedule) in &schedules {
            let (path, db) = database(&format!("handover-{kind}-{left}"));
            add_job(&db, "j", schedule.clone(), due);
            db.execute("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at, started_at) VALUES ('r1', 'j', ?1, ?1, ?2, ?1, ?1)", [due, left]).unwrap();
            let clock = Clock::at("2026-01-01T01:00:05.000Z", "UTC");
            let fired = walk(&path.0, &clock, "2026-01-01T01:00:05.000Z", "2026-01-01T01:05:00.000Z", 1);
            assert_eq!(fired, Vec::<String>::new(), "{kind} left {left}");
        }
    }
}

/// A backlog runs once per job, not once per due time lost.
#[test]
fn an_old_backlog_runs_once() {
    // Three days of hourly times, all within no window but the newest ones.
    let cases = [
        ("cron", json!({ "kind": "cron", "expr": "0 * * * *", "tz": "UTC" }), "2026-01-04T00:00:00.000Z"),
        ("every", json!({ "kind": "every", "minutes": 60 }), "2026-01-01T00:00:00.000Z"),
    ];
    for (kind, schedule, runs) in cases {
        let (path, db) = database(&format!("backlog-{kind}"));
        add_job(&db, "j", schedule, "2026-01-01T00:00:00.000Z");
        let clock = Clock::at("2026-01-04T00:00:30.000Z", "UTC");
        let fired = walk(&path.0, &clock, "2026-01-04T00:00:30.000Z", "2026-01-04T00:30:00.000Z", 1);
        assert_eq!(fired, [runs], "{kind}");
        let lost: i64 = db.query_row("SELECT SUM(missed_count) FROM scheduled_job_runs WHERE status = 'missed'", [], |r| r.get(0)).unwrap();
        assert_eq!(lost, 72, "{kind}");
    }
}

/// Who is asking: the person, or a caller from the interface that has not signed.
struct Asking {
    signed: bool,
    interface: bool,
    signature: bool,
}

impl ScheduleRouteHost for Asking {
    fn verified_person(&self) -> bool {
        self.signed
    }
    fn person_by_interface(&self) -> bool {
        self.interface
    }
    fn needs_key(&self) -> bool {
        self.interface
    }
    fn carries_signature(&self) -> bool {
        self.signature
    }
    fn person_only_body(&self, what: &str) -> Value {
        json!({ "error": what })
    }
}

/// `server/routes/scheduled-jobs.ts`: what is signed is the job as it was read,
/// and what the person switched off stays theirs.
#[test]
fn the_door_of_a_job_holds_what_is_the_persons() {
    let (_path, db) = database("door");
    db.execute_batch("CREATE TABLE projects (id TEXT, path TEXT)").unwrap();
    add_job(&db, "j", json!({ "kind": "cron", "expr": "0 9 * * *", "tz": "UTC" }), "2026-01-01T09:00:00.000Z");
    db.execute("UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, switched_off_by = 'user', action_json = json_set(action_json, '$.cwd', '/srv')", []).unwrap();
    let clock = Clock::at("2026-01-01T00:00:00.000Z", "UTC");
    let engine = Arc::new(engine(&clock, &Arc::new(Launches::default())));
    let jobs = JobsService { host: clock.clone(), hooks: Arc::new(NoHooks), engine: engine.clone() as Arc<dyn JobsEngine> };
    let ask = |host: Asking, method: &str, path: &str, body: Value| {
        let router = ScheduledJobsRouter { jobs: &jobs, starts: &engine, host: &host };
        let body = body.to_string();
        let answer = router.handle(&db, &RouteRequest { method, path, query: &[], body: body.as_bytes() }).unwrap().unwrap();
        (answer.0, answer.1)
    };
    let agent = || Asking { signed: false, interface: false, signature: false };
    let app = || Asking { signed: false, interface: true, signature: false };
    let person = || Asking { signed: true, interface: true, signature: true };

    assert_eq!(ask(agent(), "DELETE", "/api/scheduled-jobs/j", json!({})).0, 403);
    // The app is asked to sign a job that would be born on; an agent's is born off.
    let new = json!({ "name": "n", "schedule": { "kind": "cron", "expr": "0 9 * * *", "tz": "UTC" }, "action": { "kind": "command", "argv": ["ls"], "cwd": "/srv" } });
    assert_eq!(ask(app(), "POST", "/api/scheduled-jobs", new.clone()).0, 403);
    assert_eq!(ask(agent(), "POST", "/api/scheduled-jobs", new).0, 201);
    // A signed switch-on names the version the person read.
    let seen = ask(agent(), "GET", "/api/scheduled-jobs/j", json!({})).1["contentDigest"].clone();
    for stale in [json!({ "enabled": true }), json!({ "enabled": true, "seen": "old" })] {
        let answer = ask(person(), "PATCH", "/api/scheduled-jobs/j", stale);
        assert_eq!((answer.0, answer.1["code"].as_str()), (409, Some("job_changed")));
    }
    assert_eq!(ask(person(), "POST", "/api/scheduled-jobs/j/run", json!({})).0, 409);
    let on = ask(person(), "PATCH", "/api/scheduled-jobs/j", json!({ "enabled": true, "seen": seen }));
    assert_eq!(on.0, 200, "{}", on.1);
}

/// The owner lets agents start jobs (`agentJobs: auto`).
struct Lets;

impl JobsHooks for Lets {
    fn agent_job_mode(&self) -> String {
        "auto".into()
    }
}

/// An agent's request, with the judgement made of what it would start.
struct Agent(Option<StartVerdict>);

impl ScheduleRouteHost for Agent {
    fn verified_person(&self) -> bool {
        false
    }
    fn author(&self) -> Option<String> {
        Some("agent:one".into())
    }
    fn person_only_body(&self, what: &str) -> Value {
        json!({ "error": what })
    }
    fn start_verdict(&self) -> Option<StartVerdict> {
        self.0.clone()
    }
}

/// `server/routes/scheduled-jobs.ts` and `jobs-service.ts` under `agentJobs: auto`
/// (PERMPOL-08): only what was judged starts without the person.
#[test]
fn where_the_person_lets_them_the_judged_jobs_of_an_agent_start_on_their_own() {
    let (_path, db) = database("auto");
    db.execute_batch("CREATE TABLE projects (id TEXT, path TEXT)").unwrap();
    let clock = Clock::at("2026-01-01T00:00:00.000Z", "UTC");
    let engine = Arc::new(engine(&clock, &Arc::new(Launches::default())));
    let jobs = JobsService { host: clock.clone(), hooks: Arc::new(Lets), engine: engine.clone() as Arc<dyn JobsEngine> };
    // What the server does: the subject of the request is judged, then it is served.
    let ask = |verdict: Option<Verdict>, method: &str, path: &str, body: Value| {
        let body = body.to_string();
        let request = RouteRequest { method, path, query: &[], body: body.as_bytes() };
        let silent = Agent(None);
        let subject = ScheduledJobsRouter { jobs: &jobs, starts: &engine, host: &silent }.pending_start(&db, &request);
        let host = Agent(verdict.zip(subject).map(|(verdict, subject)| StartVerdict { verdict, reason: "why".into(), subject, record: "judged".into() }));
        let router = ScheduledJobsRouter { jobs: &jobs, starts: &engine, host: &host };
        router.handle(&db, &request).unwrap().unwrap()
    };
    let new = |id: &str| json!({ "id": id, "name": id, "schedule": { "kind": "cron", "expr": "0 9 * * *", "tz": "UTC" }, "action": { "kind": "command", "argv": ["ls"], "cwd": "/srv" } });
    let row = |id: &str| -> (bool, bool, Option<String>) {
        db.query_row("SELECT enabled, awaiting_owner, unsigned_start FROM scheduled_jobs WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
    };
    let judged = Some("judged".to_string());
    let unjudged = Some("{}".to_string());

    assert_eq!(ask(Some(Verdict::Allow), "POST", "/api/scheduled-jobs", new("allowed")).0, 201);
    assert_eq!(row("allowed"), (true, false, judged.clone()));
    // Flagged, or judged by nobody: it waits for the person.
    for (id, verdict) in [("flagged", Some(Verdict::Flag)), ("unjudged", None)] {
        assert_eq!(ask(verdict, "POST", "/api/scheduled-jobs", new(id)).0, 201);
        assert_eq!(row(id), (false, true, unjudged.clone()), "{id}");
    }
    let refused = ask(Some(Verdict::Deny), "POST", "/api/scheduled-jobs", new("denied"));
    assert_eq!((refused.0, refused.1["code"].as_str()), (403, Some("permission_refused")));
    // A result that goes to somebody else is the person's to allow.
    let mut away = new("away");
    away["deliver"] = json!({ "to": "chat:someone" });
    let answer = ask(Some(Verdict::Allow), "POST", "/api/scheduled-jobs", away);
    assert_eq!(answer.0, 201, "{}", answer.1);
    assert_eq!(row("away").1, true);

    // A rewrite of what is on is a start: judged it stays on, otherwise the approval goes.
    let other = json!({ "action": { "kind": "command", "argv": ["pwd"], "cwd": "/srv" } });
    assert_eq!(ask(Some(Verdict::Allow), "PATCH", "/api/scheduled-jobs/allowed", other).0, 200);
    assert_eq!(row("allowed"), (true, false, judged.clone()));
    let third = json!({ "action": { "kind": "command", "argv": ["id"], "cwd": "/srv" } });
    assert_eq!(ask(None, "PATCH", "/api/scheduled-jobs/allowed", third).0, 200);
    assert_eq!(row("allowed"), (false, true, unjudged.clone()));

    // What the person switched off stays theirs.
    db.execute("UPDATE scheduled_jobs SET awaiting_owner = 0, switched_off_by = 'user' WHERE id = 'allowed'", []).unwrap();
    assert_eq!(ask(Some(Verdict::Allow), "PATCH", "/api/scheduled-jobs/allowed", json!({ "enabled": true })).0, 403);
    assert_eq!(ask(Some(Verdict::Allow), "POST", "/api/scheduled-jobs/allowed/run", json!({})).0, 403);
    // Switched off by the agent: it may run it once, only as judged.
    db.execute("UPDATE scheduled_jobs SET switched_off_by = 'agent:one' WHERE id = 'allowed'", []).unwrap();
    assert_eq!(ask(None, "POST", "/api/scheduled-jobs/allowed/run", json!({})).0, 403);
    assert_eq!(ask(Some(Verdict::Allow), "POST", "/api/scheduled-jobs/allowed/run", json!({})).0, 202);

    // At most twenty jobs started without the person are on at once.
    for n in 0..=20 {
        assert_eq!(ask(Some(Verdict::Allow), "POST", "/api/scheduled-jobs", new(&format!("n{n}"))).0, 201);
    }
    assert_eq!(row("n19"), (true, false, judged.clone()));
    assert_eq!(row("n20"), (false, true, judged));
}

/// The app before the person signed, where one model is known.
struct Unsigned;

impl ScheduleRouteHost for Unsigned {
    fn verified_person(&self) -> bool {
        false
    }
    fn needs_key(&self) -> bool {
        true
    }
    fn person_only_body(&self, what: &str) -> Value {
        json!({ "error": what })
    }
    fn known_models(&self) -> Vec<String> {
        vec!["known".into()]
    }
}

/// `server/routes/scheduled-jobs.ts`: the order of the gates and what `null` says.
#[test]
fn the_gates_of_a_job_answer_in_buns_order() {
    let (_path, db) = database("order");
    db.execute_batch("CREATE TABLE projects (id TEXT, path TEXT)").unwrap();
    add_job(&db, "j", json!({ "kind": "cron", "expr": "0 9 * * *", "tz": "UTC" }), "2026-01-01T09:00:00.000Z");
    db.execute("UPDATE scheduled_jobs SET action_json = json_set(action_json, '$.cwd', '/srv')", []).unwrap();
    let clock = Clock::at("2026-01-01T00:00:00.000Z", "UTC");
    let engine = Arc::new(engine(&clock, &Arc::new(Launches::default())));
    let jobs = JobsService { host: clock.clone(), hooks: Arc::new(NoHooks), engine: engine.clone() as Arc<dyn JobsEngine> };
    let ask = |method: &str, path: &str, body: Value| {
        let router = ScheduledJobsRouter { jobs: &jobs, starts: &engine, host: &Unsigned };
        let body = body.to_string();
        router.handle(&db, &RouteRequest { method, path, query: &[], body: body.as_bytes() }).unwrap().unwrap()
    };

    // `enabled: null` says nothing: leaving the trial of a job that is on switches it on.
    db.execute("UPDATE scheduled_jobs SET shadow = 1", []).unwrap();
    let out = ask("PATCH", "/api/scheduled-jobs/j", json!({ "shadow": false, "enabled": null }));
    assert_eq!(out.0, 403, "{}", out.1);

    // What the person is asked to sign is refused before the rest of the body is read.
    db.execute("UPDATE scheduled_jobs SET enabled = 0, shadow = 0", []).unwrap();
    let change = ask("PATCH", "/api/scheduled-jobs/j", json!({ "enabled": true, "deliver": "nowhere" }));
    assert_eq!(change.0, 403, "{}", change.1);

    // A model nobody lists is said first, as Bun checks it before the gate.
    let action = json!({ "kind": "agent", "prompt": "p", "model": "missing" });
    let new = json!({ "name": "n", "schedule": { "kind": "cron", "expr": "0 9 * * *", "tz": "UTC" }, "action": action });
    let created = ask("POST", "/api/scheduled-jobs", new);
    assert_eq!(created.0, 400, "{}", created.1);
}

/// The scheduler of the machine: it keeps what it is asked and says yes.
#[derive(Default)]
struct Scheduler(Mutex<Vec<String>>);

impl CronCli for Scheduler {
    fn call(&self, args: &[&str]) -> Result<String, CronCliError> {
        self.0.lock().unwrap().push(args.join(" "));
        Ok(r#"{"ok":true}"#.into())
    }
}

/// A click of the person starts it, unsigned; an agent's request is refused before the
/// scheduler hears anything. Switching off stays open.
///
/// @covers PERSON-SIG-16
#[test]
fn a_job_of_the_scheduler_starts_with_a_click_and_stops_for_anyone() {
    let (_path, db) = database("cron-person");
    let ask = |host: &dyn ScheduleRouteHost, method: &str, path: &str, body: &str| {
        let scheduler = Scheduler::default();
        let answer = CronRouter { cli: &scheduler, publish: &|_| {}, host }.handle(&db, &RouteRequest { method, path, query: &[], body: body.as_bytes() }).unwrap().unwrap();
        let asked = scheduler.0.lock().unwrap().first().cloned();
        (answer.0, asked)
    };
    let click = Asking { signed: false, interface: true, signature: false };
    let unmarked = Asking { signed: false, interface: false, signature: false };
    for (method, path, body, command) in [
        ("PATCH", "/api/cron/jobs/j", r#"{"enabled":true}"#, "enable --id j"),
        ("POST", "/api/cron/jobs/j/run", "", "run --id j --json"),
    ] {
        for host in [&unmarked as &dyn ScheduleRouteHost, &Agent(None)] {
            assert_eq!(ask(host, method, path, body), (403, None), "{command}");
        }
        assert_eq!(ask(&click, method, path, body), (200, Some(command.to_string())));
    }
    assert_eq!(ask(&Agent(None), "PATCH", "/api/cron/jobs/j", r#"{"enabled":false}"#), (200, Some("disable --id j".to_string())));
}

struct Held(Mutex<Connection>);

impl crate::schedule::agent::Store for Held {
    fn with(&self, work: &mut dyn FnMut(&Connection) -> Result<(), Fail>) -> Result<(), Fail> {
        work(&self.0.lock().unwrap())
    }
}

struct Silent;

impl crate::schedule::ports::Bell for Silent {
    fn notice(&self, _: &Connection, _: &str, _: &str, _: &str, _: &str) {}
    fn job_subject(&self, job_id: &str) -> String {
        format!("job:{job_id}")
    }
}

impl crate::schedule::deliver::adapter::AdapterRunner for Silent {
    fn run(&self, _: &crate::schedule::deliver::adapter::AdapterCall) -> Result<crate::schedule::deliver::adapter::AdapterResult, String> {
        Err("nothing is sent in this test".into())
    }
}

/// 28/12: every fifteen seconds the sweep read a week of runs, 79,947 rows, of jobs
/// that deliver nothing. Counted in steps of the database, whatever the query.
#[test]
fn a_sweep_does_not_read_the_runs_of_jobs_that_deliver_nothing() {
    use crate::schedule::deliver::{owner_alert::OwnerAlert, run_delivery::RunDelivery, send::Sender};
    let (path, mut db) = database("deliver-cost");
    for id in ["quiet", "loud"] {
        add_job(&db, id, json!({ "kind": "cron", "expr": "0 * * * *", "tz": "UTC" }), "2026-01-03T00:00:00.000Z");
    }
    db.execute_batch(
        r#"UPDATE scheduled_jobs SET deliver_json = '{"to":"owner"}' WHERE id = 'loud';
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
        INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at, finished_at)
          SELECT 'q' || i, 'quiet', i, 'x', 'ok', 'x', strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01T12:00:00Z', '+' || i || ' seconds') FROM n;
        INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at, finished_at)
          VALUES ('owed', 'loud', 'k', 'x', 'cancelled', 'x', '2026-01-01T13:00:00.000Z');"#,
    )
    .unwrap();
    let steps = Arc::new(AtomicUsize::new(0));
    let counted = steps.clone();
    let _ = db.progress_handler(
        100,
        Some(move || {
            counted.fetch_add(100, Ordering::SeqCst);
            false
        }),
    );
    let clock = Clock::at("2026-01-01T20:00:00.000Z", "UTC");
    let sender = Arc::new(Sender { host: clock, runner: Arc::new(Silent), env: Default::default(), wait: Box::new(|_| {}) });
    let store = Held(Mutex::new(db));
    RunDelivery::new(OwnerAlert { sender, bell: Arc::new(Silent) }).sweep(&store).unwrap();
    let spent = steps.load(Ordering::SeqCst);
    let judged: Vec<String> = {
        let db = store.0.lock().unwrap();
        let mut query = db.prepare("SELECT key FROM deliveries").unwrap();
        let keys = query.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        keys
    };
    assert_eq!(judged, ["owed"], "the run that is owed a delivery is still looked at");
    assert!(spent < 10_000, "{spent} steps of the database for one run to deliver");
    drop(path);
}

#[derive(Default)]
struct Rang(Mutex<Vec<String>>);

impl AutomationBell for Rang {
    fn waits(&self, job_id: &str, wait_id: &str, _words: &str) {
        self.0.lock().unwrap().push(format!("waits {job_id} {wait_id}"));
    }
    fn clear(&self, job_id: &str) {
        self.0.lock().unwrap().push(format!("clear {job_id}"));
    }
    fn recovered(&self, job_id: &str) {
        self.0.lock().unwrap().push(format!("recovered {job_id}"));
    }
    fn failed(&self, job_id: &str, _turn_id: &str, _words: &str) {
        self.0.lock().unwrap().push(format!("failed {job_id}"));
    }
}

fn rung(db: &Connection, clock: &Clock) -> Vec<String> {
    let bell = Rang::default();
    sync_automation_attention(db, &bell, clock.now_ms()).unwrap();
    bell.0.into_inner().unwrap()
}

/// AUTO-05: a one-time job whose date passed cannot be switched on by anybody.
#[test]
fn an_expired_one_time_job_waits_for_nobody() {
    let (_path, db) = database("spent");
    add_job(&db, "j", json!({ "kind": "at", "at": "2026-12-05T09:00:00.000Z" }), "2026-12-05T09:00:00.000Z");
    db.execute("UPDATE scheduled_jobs SET enabled = 0, awaiting_owner = 1, next_run_at = NULL", []).unwrap();
    let clock = Clock::at("2026-12-04T09:00:00.000Z", "UTC");
    let jobs = JobsService { host: clock.clone(), hooks: Arc::new(NoHooks), engine: Arc::new(engine(&clock, &Arc::new(Launches::default()))) as Arc<dyn JobsEngine> };
    assert_eq!(rung(&db, &clock), ["waits j switch-on"]);
    clock.set("2026-12-06T09:00:00.000Z");
    assert_eq!(rung(&db, &clock), ["clear j"]);
    assert_eq!(jobs.get(&db, "j").unwrap()["waitsForSwitchOn"], false);
}

/// AUTO-05: the next good round takes a failure off the bell.
#[test]
fn a_good_round_takes_the_failure_off() {
    let (_path, db) = database("recovered");
    add_job(&db, "j", json!({ "kind": "every", "minutes": 60 }), "2027-01-01T00:00:00.000Z");
    let round = |id: &str, status: &str, at: &str| {
        db.execute("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at) VALUES (?1, 'j', ?1, ?3, ?2, ?3)", [id, status, at]).unwrap();
    };
    let clock = Clock::at("2026-12-04T09:00:00.000Z", "UTC");
    round("a", "error", "2026-12-04T07:00:00.000Z");
    assert_eq!(rung(&db, &clock), ["clear j", "failed j"]);
    round("b", "running", "2026-12-04T08:00:00.000Z");
    assert_eq!(rung(&db, &clock), ["clear j"]);
    db.execute("UPDATE scheduled_job_runs SET status = 'ok' WHERE id = 'b'", []).unwrap();
    assert_eq!(rung(&db, &clock), ["clear j", "recovered j"]);
}

/// AUTO-05: a job switched off after a failure asks nobody; a one-time job is off because it ran, and its failure stays.
#[test]
fn a_job_switched_off_takes_its_failure_off() {
    let (_path, db) = database("put-away");
    add_job(&db, "j", json!({ "kind": "every", "minutes": 60 }), "2027-01-01T00:00:00.000Z");
    db.execute("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at) VALUES ('a', 'j', 'a', '2026-12-04T07:00:00.000Z', 'error', '2026-12-04T07:00:00.000Z')", []).unwrap();
    let clock = Clock::at("2026-12-04T09:00:00.000Z", "UTC");
    assert_eq!(rung(&db, &clock), ["clear j", "failed j"]);
    db.execute("UPDATE scheduled_jobs SET enabled = 0", []).unwrap();
    assert_eq!(rung(&db, &clock), ["clear j", "recovered j"]);
    db.execute("UPDATE scheduled_jobs SET schedule_json = ?1", [json!({ "kind": "at", "at": "2026-12-04T07:00:00.000Z" }).to_string()]).unwrap();
    assert_eq!(rung(&db, &clock), ["clear j"]);
}

/// AUTO-02: «run now» beside a stopped round would run again the steps already done.
#[test]
fn a_stopped_workflow_is_not_run_a_second_time() {
    let (_path, db) = database("second-round");
    add_job(&db, "j", json!({ "kind": "every", "minutes": 600 }), "2027-01-01T00:00:00.000Z");
    let step = json!({ "title": "Publish", "ask": true, "action": { "kind": "command", "argv": ["true"] } });
    db.execute("UPDATE scheduled_jobs SET action_json = ?1", [json!({ "kind": "workflow", "steps": [step] }).to_string()]).unwrap();
    let clock = Clock::at("2026-12-04T09:00:00.000Z", "UTC");
    let command: Arc<dyn Executor> = Arc::new(Launches::default());
    let workflow: Arc<dyn Executor> = Arc::new(WorkflowAction { host: clock.clone(), command, agent: None });
    let jobs = JobsService { host: clock.clone(), hooks: Arc::new(NoHooks), engine: Arc::new(Engine::new(clock.clone(), vec![("workflow", workflow)])) as Arc<dyn JobsEngine> };
    jobs.run_now(&db, "j").unwrap();
    let second = jobs.run_now(&db, "j");
    assert!(format!("{second:?}").contains("still open"), "{second:?}");
    let rounds: i64 = db.query_row("SELECT COUNT(*) FROM scheduled_job_runs", [], |r| r.get(0)).unwrap();
    assert_eq!(rounds, 1);
}

#[test]
fn the_recorded_jarvis_list_keeps_where_each_job_lives_and_whether_jarvis_runs_it() {
    // AUTO-06: the recording both servers read, with the answer the panel takes.
    let recorded: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/jarvis-cron-list.json")).unwrap();
    let read = crate::schedule::cron_cli::read_job_list(&recorded["cli"].to_string()).unwrap();
    assert_eq!(json!({ "jobs": read }), recorded["route"]);
}

/// A chat that reads as free and whose route answers that it is busy.
#[derive(Default)]
struct BusyRoute(AtomicUsize);

impl ChatRuntime for BusyRoute {
    fn post(&self, _body: &Value, _sender: &Value) -> Result<ChatReply, String> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(ChatReply { status: 409, code: Some("stream_in_flight".into()), stream: None })
    }
    fn abort(&self, _session_key: &str) {}
    fn turn_live(&self, _session_key: &str) -> bool {
        false
    }
    fn create_chat(&self, name: &str, _project_id: Option<&str>, _agent_id: Option<&str>) -> Result<String, String> {
        Ok(format!("chat:{name}"))
    }
    fn archive_chat(&self, _session_key: &str) {}
    fn has_open_question(&self, _db: &Connection, _session_key: &str) -> bool {
        false
    }
    fn resend_attempts(&self, _db: &Connection, _session_key: &str, _message_id: &str) -> Option<i64> {
        None
    }
    fn decode_column(&self, _column: &topics_server_core::rusqlite::types::Value) -> Option<String> {
        None
    }
    fn brake_window(&self, _provider_key: &str) -> Option<String> {
        None
    }
    fn resume_limits(&self) -> (i64, i64) {
        (0, 0)
    }
}

struct OneStore(Mutex<Connection>);

impl Store for OneStore {
    fn with(&self, work: &mut dyn FnMut(&Connection) -> Result<(), Fail>) -> Result<(), Fail> {
        work(&self.0.lock().unwrap())
    }
}

#[test]
fn a_turn_refused_as_busy_is_not_sent_again_for_thirty_seconds() {
    let (_file, db) = database("busy");
    db.execute_batch("CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, client_message_id TEXT)").unwrap();
    let clock = Clock::at("2026-05-05T10:00:00.000Z", "UTC");
    add_job(&db, "a", json!({ "kind": "at", "at": "2026-05-05T10:00:00.000Z" }), "2026-05-05T10:00:00.000Z");
    db.execute("UPDATE scheduled_jobs SET action_json = ?", [json!({ "kind": "agent", "prompt": "work", "chatMode": "fresh" }).to_string()]).unwrap();
    let chat = Arc::new(BusyRoute::default());
    let action = Arc::new(AgentAction::new(ChatDoor { runtime: chat.clone(), host: clock.clone() }));
    let engine = Engine::new(clock.clone(), vec![("agent", action.clone() as Arc<dyn Executor>)]);
    let store = OneStore(Mutex::new(db));
    let round = |at: &str| {
        clock.set(at);
        engine.tick(&store.0.lock().unwrap()).unwrap();
        action.take_pumps().iter().for_each(|pump| action.pump(&store, pump));
        chat.0.load(Ordering::SeqCst)
    };
    assert_eq!(round("2026-05-05T10:00:00.000Z"), 1);
    assert_eq!(round("2026-05-05T10:00:15.000Z"), 1);
    assert_eq!(round("2026-05-05T10:00:30.000Z"), 2);
}
