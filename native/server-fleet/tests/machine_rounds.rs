//! The wiring of `boot/machine-health.ts`, the route and the board alerts, with
//! fakes for every other slice. Cases of `machine-security-alerts.test.ts`.

use std::cmp::Ordering;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;
use topics_server_fleet::api::machine::*;
use topics_server_fleet::machine::health::HealthLoop;
use topics_server_fleet::machine::host;
use topics_server_fleet::machine::local::{ProbeDeps, ProbeNow};
use topics_server_fleet::machine::security::{probe_machine_security, ProbeEnv, ProbeIo};
use topics_server_fleet::ports::machine::*;

fn ready<T: Send + 'static>(value: T) -> Fut<'static, T> {
    Box::pin(async move { value })
}

fn dir(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("fleet-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&path);
    std::fs::create_dir_all(&path).unwrap();
    path
}

#[derive(Default)]
struct World {
    cards: Mutex<Vec<(String, String, bool)>>,
    comments: Mutex<Vec<String>>,
    asked: Mutex<Vec<String>>,
    board: Mutex<Option<String>>,
}

impl BoundedRunner for World {
    fn run(&self, argv: Vec<String>, _timeout: Duration) -> Fut<'_, RunResult> {
        self.asked.lock().unwrap().push(argv.join(" "));
        ready(RunResult { missing: true, ..Default::default() })
    }
}

impl MachineSettings for World {
    fn machine_health(&self) -> Option<String> {
        None
    }
    fn security_alerts_project_id(&self) -> Option<String> {
        self.board.lock().unwrap().clone()
    }
}

impl Calendar for World {
    fn zoned_parts(&self, _ms: i64) -> ZonedParts {
        ZonedParts { day: 1, month: 1, hour: 0 }
    }
    fn start_of_day_ms(&self, ms: i64) -> i64 {
        ms - ms % 86_400_000
    }
    fn utc_offset_ms(&self, _ms: i64) -> i64 {
        0
    }
}

impl Versions for World {
    fn compare(&self, a: &[u64], b: &[u64]) -> Ordering {
        a.cmp(b)
    }
}

impl MemoryPressure for World {
    fn history_path(&self, dir: &str) -> String {
        format!("{dir}/h")
    }
    fn check(&self, _text: Option<&str>, _now: i64) -> SecurityCheck {
        SecurityCheck { key: "pressure".into(), status: CheckStatus::Ok, detail: String::new(), msgs: None }
    }
}

impl AlertBoard for World {
    fn open_alert_cards<'a>(&'a self, _project: &'a str, prefix: &'a str) -> Fut<'a, Result<Vec<(String, String)>, String>> {
        let cards = self.cards.lock().unwrap();
        let open = cards.iter().filter(|c| c.2 && c.1.starts_with(prefix)).map(|c| (c.0.clone(), c.1.clone())).collect();
        ready(Ok(open))
    }
    fn open_card(&self, card: AlertCard) -> Fut<'_, Result<(), String>> {
        let mut cards = self.cards.lock().unwrap();
        let id = format!("c{}", cards.len());
        cards.push((id, card.idempotency_key, true));
        ready(Ok(()))
    }
    fn close_card<'a>(&'a self, _project: &'a str, task_id: &'a str, comment: &'a str) -> Fut<'a, Result<(), String>> {
        for c in self.cards.lock().unwrap().iter_mut().filter(|c| c.0 == task_id) {
            c.2 = false;
        }
        self.comments.lock().unwrap().push(comment.to_string());
        ready(Ok(()))
    }
}

impl NodeAccess for World {
    fn is_cloud_base_url(&self, url: &str) -> bool {
        url.starts_with("cloud:")
    }
    fn get_json<'a>(&'a self, _id: &'a str, _base: &'a str, path: &'a str, _timeout: Duration) -> Fut<'a, Option<(u16, Value)>> {
        self.asked.lock().unwrap().push(format!("GET {path}"));
        ready(match path {
            "/api/system/machine-security" => Some((404, Value::Null)),
            "/api/system/machine-metrics" => Some((200, json!({ "metrics": { "cpuPct": 7, "memPct": null } }))),
            _ => Some((200, json!({ "memTotalMB": 100, "procs": [{ "memMB": 25 }] }))),
        })
    }
}

impl HostGauges for World {
    fn machine_shares(&self) -> (Option<f64>, Option<f64>) {
        (Some(3.0), Some(4.0))
    }
    fn worktree_disk_pct(&self) -> Option<f64> {
        None
    }
}

impl CpuGate for World {
    fn closed(&self, _busy: f64, was: bool) -> bool {
        was
    }
}

fn security(status: CheckStatus) -> MachineSecurity {
    MachineSecurity { checked_at: Some(1), status, checks: vec![SecurityCheck { key: "disk".into(), status, detail: "Disk".into(), msgs: None }] }
}

#[tokio::test]
async fn red_opens_one_card_green_closes_it_and_an_ssh_id_keeps_its_at() {
    let world = Arc::new(World::default());
    let clock = Arc::new(AtomicI64::new(1_000));
    let now = clock.clone();
    let alerts = SecurityAlertsRound { board: world.clone(), settings: world.clone(), state_path: dir("alerts").join("state.json"), now: Arc::new(move || now.load(SeqCst)) };
    let round = |status| vec![("ssh:root@host".to_string(), "host".to_string(), security(status))];
    alerts.run(&round(CheckStatus::Problem)).await.unwrap();
    assert!(world.cards.lock().unwrap().is_empty(), "no board chosen, no card");
    *world.board.lock().unwrap() = Some("p".into());
    for _ in 0..2 {
        clock.fetch_add(1, SeqCst);
        alerts.run(&round(CheckStatus::Problem)).await.unwrap();
    }
    assert_eq!(world.cards.lock().unwrap().len(), 1);
    alerts.run(&round(CheckStatus::Ok)).await.unwrap();
    assert_eq!(*world.comments.lock().unwrap(), ["Back to ok: Disk"]);
    clock.fetch_add(1, SeqCst);
    alerts.run(&round(CheckStatus::Problem)).await.unwrap();
    let cards = world.cards.lock().unwrap();
    assert_eq!(cards.len(), 2);
    assert_ne!(cards[0].1, cards[1].1, "one episode per key");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_route_answers_once_a_minute_and_shares_a_running_probe() {
    let runs = Arc::new(AtomicUsize::new(0));
    let clock = Arc::new(AtomicI64::new(0));
    let counted = runs.clone();
    let probe: ProbeNow = Arc::new(move || {
        let counted = counted.clone();
        Box::pin(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            counted.fetch_add(1, SeqCst);
            MachineSecurityReport { checked_at: 1, status: CheckStatus::Ok, checks: vec![], access_facts: None }
        })
    });
    let now = clock.clone();
    let route = MachineSecurityRoute::new(probe, Arc::new(move || now.load(SeqCst)));
    assert!(route.handle("POST", "/api/system/machine-security").await.is_none());
    assert!(route.handle("GET", "/api/system/other").await.is_none());
    let (a, b) = tokio::join!(route.report(), route.report());
    assert_eq!((a, runs.load(SeqCst)), (b, 1));
    clock.store(59_999, SeqCst);
    assert_eq!(route.handle("GET", "/api/system/machine-security").await.unwrap(), r#"{"checked_at":1,"status":"ok","checks":[]}"#);
    assert_eq!(runs.load(SeqCst), 1);
    clock.store(60_000, SeqCst);
    route.report().await;
    assert_eq!(runs.load(SeqCst), 2);
}

/// @covers MACHINE-05
#[tokio::test(flavor = "multi_thread")]
async fn a_round_of_the_wired_machines_writes_the_tray_file() {
    let root = dir("round");
    let database = root.join("db.sqlite");
    let db = Connection::open(&database).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT, hostname TEXT UNIQUE, arch TEXT, platform TEXT, daemon_version TEXT, status TEXT, last_heartbeat_at TEXT, last_seen_at TEXT, acknowledged_warnings TEXT, base_url TEXT, slots INTEGER, created_at TEXT, updated_at TEXT);
         CREATE TABLE tasks (id TEXT, machine_id TEXT, status TEXT, in_progress_at TEXT);
         CREATE TABLE task_attempts (task_id TEXT, created_at TEXT);
         INSERT INTO machines (id, name, hostname, base_url, last_heartbeat_at) VALUES ('n', 'Node', 'n', 'http://node', 'z'), ('c', 'Cloud', 'c', 'cloud:x', 'z');",
    )
    .unwrap();
    drop(db);
    let world = Arc::new(World::default());
    let db = Db::new(Some(database), OWNED_TABLES.iter().map(|t| t.to_string()));
    let store = MachineStore::with_hostname(db.clone(), root.clone(), world.clone(), "me".into());
    let probes = ProbeDeps { runner: world.clone(), settings: world.clone(), calendar: world.clone(), versions: world.clone(), pressure: world.clone() };
    let route = MachineSecurityRoute::local(probes.clone(), root.clone());
    let alerts = SecurityAlertsRound { board: world.clone(), settings: world.clone(), state_path: root.join("alerts.json"), now: Arc::new(|| 0) };
    let round = Arc::new(HealthRound::new(store, db, root.clone(), root.clone(), probes, route, world.clone(), world.clone(), alerts));
    let health = Arc::new(MachineHealth::new(round, root.join(MACHINES_HEALTH_FILE), root.join("history.json")));

    let running: HealthLoop = start_machine_health(health.clone(), Duration::from_millis(1));
    let file = root.join(MACHINES_HEALTH_FILE);
    for _ in 0..500 {
        if file.exists() && root.join("history.json").exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    drop(running);
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    let machines = written["machines"].as_array().unwrap();
    assert_eq!(machines.iter().map(|m| m["name"].as_str().unwrap()).collect::<Vec<_>>(), ["me", "Node"]);
    assert_eq!(machines[0]["history"]["cpu"][287], 3);
    assert_eq!(machines[1]["history"]["cpu"][287], 7);
    assert_eq!(machines[1]["history"]["mem"][287], 25);
    // A node without the probe route is recorded as four unknowns.
    assert_eq!(machines[1]["security"]["checks"].as_array().unwrap().len(), 4);
    assert!(world.asked.lock().unwrap().iter().any(|a| a == "GET /api/system/machine-security"));
}

#[tokio::test]
async fn the_host_answers_on_this_system() {
    assert!(!host::hostname().is_empty());
    let (total, free) = host::memory_bytes().unwrap();
    assert!(total > 0.0 && free <= total);
    assert!(host::uptime_seconds() > 0.0);
    assert!(!host::cpu_times().unwrap().is_empty());
    assert!(machine_cores() >= 1);
}

/** @covers MACHINE-86 */
/// @covers MACHINE-86
#[tokio::test]
async fn asking_which_machine_this_is_writes_nothing_while_the_row_is_fresh() {
    let root = dir("local-row");
    let database = root.join("db.sqlite");
    let db = Connection::open(&database).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT, hostname TEXT UNIQUE, arch TEXT, platform TEXT, daemon_version TEXT, status TEXT, last_heartbeat_at TEXT, last_seen_at TEXT, acknowledged_warnings TEXT, base_url TEXT, slots INTEGER, created_at TEXT, updated_at TEXT);",
    )
    .unwrap();
    drop(db);
    let db = Db::new(Some(database.clone()), OWNED_TABLES.iter().map(|t| t.to_string()));
    let store = MachineStore::with_hostname(db, root.clone(), Arc::new(World::default()), "me".into());
    let beat = |sql: &str| -> String {
        let db = Connection::open(&database).unwrap();
        if !sql.is_empty() {
            db.execute(sql, []).unwrap();
        }
        db.query_row("SELECT last_heartbeat_at || ' ' || status FROM machines", [], |r| r.get(0)).unwrap()
    };

    store.upsert_local().await.unwrap();
    let first = beat("");
    tokio::time::sleep(Duration::from_millis(5)).await;
    store.upsert_local().await.unwrap();
    assert_eq!(beat(""), first, "a fresh row is left alone");

    // Old heartbeat (the next tick of the timer) and a row marked offline: both are written again.
    beat("UPDATE machines SET last_heartbeat_at = '2000-01-01T00:00:00.000Z'");
    store.upsert_local().await.unwrap();
    assert!(beat("").as_str() > "2001", "an old heartbeat is refreshed");
    beat("UPDATE machines SET status = 'offline'");
    store.upsert_local().await.unwrap();
    assert!(beat("").ends_with(" online"));
}

/// A Mac with three agents kept alive, all running and all with a failed last exit.
struct ThreeAgents;

impl ProbeIo for ThreeAgents {
    fn run(&self, argv: Vec<String>, _timeout: Option<Duration>) -> Fut<'_, RunResult> {
        let asked = argv.join(" ");
        let stdout = match asked.as_str() {
            "launchctl list" => "700\t-9\tcom.example.settled\n701\t-9\tcom.example.fresh\n702\t1\tcom.example.unaged\n".to_string(),
            "ps -o pid=,etime= -p 700,701,702" => "  700 1-02:51:16\n  701    01:05\n".to_string(),
            _ => {
                let name = argv.last().and_then(|p| p.rsplit('/').next()).and_then(|f| f.strip_suffix(".plist"));
                let label = name.map(|n| format!("com.example.{n}")).unwrap_or_default();
                json!({ "Label": label, "KeepAlive": true }).to_string()
            }
        };
        ready(RunResult { code: Some(0), stdout, ..Default::default() })
    }
    fn read_file(&self, _path: String) -> Fut<'_, Option<String>> {
        ready(None)
    }
    fn list_dir(&self, _path: String) -> Fut<'_, Option<Vec<String>>> {
        ready(Some(["settled", "fresh", "unaged"].map(|n| format!("{n}.plist")).to_vec()))
    }
    fn mtime_ms(&self, _path: String) -> Fut<'_, Option<f64>> {
        ready(None)
    }
}

/// @covers MACHINE-80
#[tokio::test]
async fn an_agent_running_for_a_while_after_one_kill_is_not_a_crash_loop() {
    let world = Arc::new(World::default());
    let env = ProbeEnv {
        platform: "darwin".into(),
        io: Arc::new(ThreeAgents),
        app_data_dir: "/data".into(),
        now: Arc::new(|| 0),
        machine_health: None,
        home_dir: "/home/u".into(),
        calendar: world.clone(),
        versions: world.clone(),
        pressure: world,
    };
    let report = probe_machine_security(&env).await;
    let services = report.checks.iter().find(|c| c.key == "services").expect("a services check");
    let named = services.msgs.as_ref().and_then(|m| serde_json::to_value(m).ok()).expect("a message");
    assert_eq!(named[0]["params"]["names"], "com.example.fresh, com.example.unaged");
}
