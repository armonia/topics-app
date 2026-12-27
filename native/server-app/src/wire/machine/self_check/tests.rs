//! The timers on simulated time: a migrated database, the real board, a dead
//! man's switch on the loopback and a model that costs nothing.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::primary::role::{LeaseView, PrimaryRole};
use topics_server_providers::api::{
    Capability, ChatMessage, CompletionOptions, CompletionResult, Handler, Provider, ProviderError, SendOptions, SendOutcome,
};

use super::*;
use crate::wire::switch_on_tests::{built, Scratch};

/// 2026-06-15T12:00:00Z.
const NOON: i64 = 1_781_524_800_000;
const MINUTE: u64 = 60;

struct Model {
    answer: &'static str,
    asked: Mutex<Vec<(Option<String>, Option<String>)>>,
}

#[async_trait]
impl Provider for Model {
    fn name(&self) -> &str {
        "claude-code"
    }
    fn capabilities(&self) -> &[Capability] {
        &[]
    }
    fn connected(&self) -> bool {
        true
    }
    fn start(&self) {}
    async fn send_chat(&self, _: &str, _: &str, _: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
        unreachable!("the self-check opens no turn")
    }
    async fn complete(&self, _: Vec<ChatMessage>, options: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        self.asked.lock().unwrap().push((options.model, options.purpose));
        Ok(serde_json::from_value(serde_json::json!({ "content": self.answer })).unwrap())
    }
}

/// Counts the GETs of the dead man's switch.
fn switch() -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/alive", listener.local_addr().unwrap());
    let pings = Arc::new(AtomicUsize::new(0));
    let seen = pings.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let mut head = [0; 2048];
            let _ = stream.read(&mut head);
            seen.fetch_add(1, Ordering::SeqCst);
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        }
    });
    (url, pings)
}

fn database(app: &Arc<App>) -> Connection {
    own_connection(app).unwrap()
}

fn one<T: topics_server_core::rusqlite::types::FromSql>(app: &Arc<App>, sql: &str) -> T {
    database(app).query_row(sql, [], |r| r.get(0)).unwrap()
}

/// Three cards a cure or the sweep must change: a scheduled run that never
/// fired, a "this Mac only" pin with no reason, a pin on a silent machine.
fn seed(app: &Arc<App>, url: &str) {
    let settings = serde_json::json!({ "deadManUrl": url, "investigation": { "boardId": "p", "perDay": 3 }, "dailyHour": 0, "perfLogs": ["/nonexistent"] }).to_string();
    let db = database(app);
    db.execute("INSERT OR IGNORE INTO app_settings (id) VALUES (1)", []).unwrap();
    db.execute("UPDATE app_settings SET auto_dispatch = 1, topics_check_json = ?", [settings]).unwrap();
    let old = "2026-06-01T00:00:00.000Z";
    db.execute_batch(&format!(
        "PRAGMA foreign_keys = OFF;
         INSERT INTO machines (id, name, base_url, hostname, platform, arch, daemon_version, status, last_seen_at, last_heartbeat_at, created_at, updated_at) VALUES ('far', 'far', 'http://far', 'far', 'darwin', 'arm64', '1', 'offline', '{old}', '{old}', '{old}', '{old}');
         INSERT INTO tasks (id, project_id, text, status, scheduled_by, scheduled_at, created_at, updated_at) VALUES ('late', 'p', 'nightly report', 'todo', 'someone', '{old}', '{old}', '{old}');
         INSERT INTO tasks (id, project_id, text, status, stay_local, created_at, updated_at) VALUES ('pinned', 'p', 'rename a label', 'backlog', 1, '{old}', '{old}');
         INSERT INTO tasks (id, project_id, text, status, machine_id, created_at, updated_at) VALUES ('away', 'p', 'sort imports', 'todo', 'far', '{old}', '{old}');"
    ))
    .unwrap();
}

fn simulated(app: &Arc<App>, env: &[(&str, &str)], model: &Arc<Model>) -> Setup {
    let env = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let mut setup = Setup::of(app, &env);
    let start = Instant::now();
    setup.clock = Arc::new(move || NOON + start.elapsed().as_millis() as i64);
    let model = model.clone();
    setup.provider = Arc::new(move || Some(model.clone() as Arc<dyn Provider>));
    setup
}

async fn prepared(name: &str, answer: &'static str) -> (Scratch, Arc<App>, Arc<Model>, Arc<AtomicUsize>) {
    let (scratch, app) = built(name).await;
    let (url, pings) = switch();
    seed(&app, &url);
    (scratch, app, Arc::new(Model { answer, asked: Mutex::default() }), pings)
}

/// Lets `seconds` of simulated time pass; the clock does not move while a round runs.
async fn pass(seconds: u64) {
    tokio::time::pause();
    tokio::time::sleep(Duration::from_secs(seconds)).await;
    tokio::time::resume();
}

fn samples(app: &Arc<App>) -> i64 {
    one(app, "SELECT COUNT(*) FROM topics_check_samples")
}

#[tokio::test]
async fn the_round_runs_every_five_minutes_with_cures_and_ping_and_the_reading_once() {
    let (_scratch, app, model, pings) = prepared("self-check", "RED: the queue is stuck").await;
    arm(&app, simulated(&app, &[], &model));

    pass(29).await;
    assert_eq!((samples(&app), pings.load(Ordering::SeqCst)), (0, 0), "nothing before the first delay");
    pass(2).await;
    assert_eq!((samples(&app), pings.load(Ordering::SeqCst)), (1, 1));

    // The cures of that round.
    assert_eq!(one::<i64>(&app, "SELECT scheduled_by IS NULL FROM tasks WHERE id = 'late'"), 1, "the missed run lost its schedule");
    assert_eq!(one::<i64>(&app, "SELECT stay_local FROM tasks WHERE id = 'pinned'"), 0, "the sweep lifted the pin");
    assert_eq!(one::<i64>(&app, "SELECT machine_id IS NULL FROM tasks WHERE id = 'away'"), 1, "the silent machine let the card go");
    assert_eq!(one::<i64>(&app, "SELECT COUNT(*) FROM topics_check_paused_pins WHERE ref_id = 'away'"), 1);
    assert!(model.asked.lock().unwrap().is_empty(), "the reading waits a minute");

    pass(5 * MINUTE).await;
    assert_eq!((samples(&app), pings.load(Ordering::SeqCst)), (2, 2));
    pass(10 * MINUTE).await;
    assert_eq!((samples(&app), pings.load(Ordering::SeqCst)), (4, 4));

    // Two looks of the daily timer, one reading, its card opened.
    assert_eq!(*model.asked.lock().unwrap(), vec![(Some("claude-haiku-4-5".to_string()), Some("topics-check".to_string()))]);
    let verdict: String = one(&app, "SELECT verdict_json FROM topics_check_daily");
    assert!(verdict.contains("\"color\":\"red\""), "{verdict}");
    assert_eq!(one::<String>(&app, "SELECT status FROM tasks WHERE text = 'Topics check: the queue is stuck' AND project_id = 'p'"), "backlog");
}

#[tokio::test]
async fn the_e2e_server_measures_and_pings_and_changes_no_card() {
    let (_scratch, app, model, pings) = prepared("self-check-e2e", "RED: x").await;
    let cards = "SELECT group_concat(id || status || COALESCE(scheduled_by, '') || stay_local || COALESCE(machine_id, '') || updated_at) FROM tasks";
    let before: String = one(&app, cards);
    arm(&app, simulated(&app, &[("TOPICS_E2E", "1")], &model));
    pass(12 * MINUTE).await;
    assert_eq!((samples(&app), pings.load(Ordering::SeqCst)), (3, 3));
    assert_eq!(one::<String>(&app, cards), before);
    assert_eq!(one::<i64>(&app, "SELECT COUNT(*) FROM task_comments"), 0);
    assert!(model.asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_quiet_copy_runs_neither() {
    let (_scratch, app, model, pings) = prepared("self-check-quiet", "RED: x").await;
    arm(&app, simulated(&app, &[("TOPICS_QUIET", "1")], &model));
    pass(12 * MINUTE).await;
    assert_eq!((samples(&app), pings.load(Ordering::SeqCst), model.asked.lock().unwrap().len()), (0, 0, 0));
}

struct Lease(Arc<AtomicUsize>);

impl LeaseView for Lease {
    fn lease_is_primary(&self) -> bool {
        self.0.load(Ordering::SeqCst) == 1
    }
}

#[tokio::test]
async fn the_reading_waits_for_the_lease() {
    let (_scratch, app, model, _pings) = prepared("self-check-lease", "GREEN: fine").await;
    let held = Arc::new(AtomicUsize::new(0));
    let role = app.services.find::<PrimaryRole>().expect("the fleet installs the role");
    role.release_boot_hold();
    role.attach_lease(Some(Arc::new(Lease(held.clone()))));
    arm(&app, simulated(&app, &[], &model));
    pass(12 * MINUTE).await;
    assert!(model.asked.lock().unwrap().is_empty());
    held.store(1, Ordering::SeqCst);
    pass(2 * MINUTE).await;
    assert_eq!(model.asked.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_round_that_fails_or_panics_does_not_stop_the_next() {
    let (_scratch, app) = built("self-check-repeat").await;
    let ran = Arc::new(AtomicUsize::new(0));
    let seen = ran.clone();
    let second = Duration::from_secs(1);
    repeat(&app, "test", second, second, (), move |_, (), _| match seen.fetch_add(1, Ordering::SeqCst) {
        0 => Err("broken".into()),
        1 => panic!("broken"),
        _ => Ok(()),
    });
    tokio::time::pause();
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    assert_eq!(ran.load(Ordering::SeqCst), 3);
}

/// The boot itself arms the round: with `start` left empty, nothing samples.
#[tokio::test]
async fn the_start_of_the_server_arms_the_round() {
    let (_scratch, app, _model, pings) = prepared("self-check-start", "GREEN: fine").await;
    crate::wire::machine::start(&app);
    pass(31).await;
    assert_eq!((samples(&app), pings.load(Ordering::SeqCst)), (1, 1));
}
