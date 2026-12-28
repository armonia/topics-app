//! The delivery cases of `process-exit-wake.test.ts` and `.pause.test.ts`, with
//! the chat, the board and the providers faked; and the census runner.

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_core::rusqlite::{types::Value as Column, Connection};
use topics_server_core::Db;
use topics_server_fleet::api::processes as api;
use topics_server_fleet::ports::processes::*;

#[derive(Default)]
struct World {
    /// Rows the chat route writes for each wake it accepts: the answer's blocks.
    answers: VecDeque<(u16, Option<&'static str>, &'static str)>,
    busy_rounds: usize,
    held_rounds: usize,
    paused: bool,
    missing_topic: bool,
    refused_topic: bool,
    spent: bool,
    sent: Vec<serde_json::Value>,
    attempts: u64,
    parked: Vec<(String, Box<dyn FnOnce() + Send>)>,
    log: Vec<String>,
}

struct Fake {
    path: std::path::PathBuf,
    world: Mutex<World>,
}

impl Fake {
    fn write_wake(&self, answer: &str) {
        let db = Connection::open(&self.path).unwrap();
        let n: i64 = db.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0)).unwrap();
        db.execute(
            "INSERT INTO messages VALUES (?1, NULL, 's', 'user', ?2, NULL)",
            [format!("w{n}"), r#"[{"kind":"process-exit","processId":"p1"}]"#.to_string()],
        )
        .unwrap();
        db.execute("INSERT INTO messages VALUES (?1, ?2, 's', 'assistant', ?3, '2026-01-02T03:04:05.007Z')", [format!("a{n}"), format!("w{n}"), answer.to_string()]).unwrap();
    }
}

impl Wake for Fake {
    fn topic(&self, _id: &str) -> Option<WakeTopic> {
        (!self.world.lock().unwrap().missing_topic).then(|| WakeTopic { session_key: "s".into(), archived: false, provider: None })
    }
    fn default_provider(&self) -> Option<String> {
        None
    }
    fn adopts(&self, _: &str, _: &WakeTopic, _: Option<&str>) -> bool {
        !self.world.lock().unwrap().refused_topic
    }
    fn is_busy(&self, _: &str) -> bool {
        let mut w = self.world.lock().unwrap();
        let busy = w.busy_rounds > 0;
        w.busy_rounds = w.busy_rounds.saturating_sub(1);
        busy
    }
    fn turn_allowed(&self, _: &str) -> bool {
        !self.world.lock().unwrap().paused
    }
    fn provider_held(&self, provider: &str) -> bool {
        assert_eq!(provider, "claude-code");
        let mut w = self.world.lock().unwrap();
        let held = w.held_rounds > 0;
        w.held_rounds = w.held_rounds.saturating_sub(1);
        held
    }
    fn outage_resend_owed(&self, _: &str, _: &str, _: bool) -> bool {
        false
    }
    fn decode_column(&self, raw: &Column) -> Option<String> {
        match raw {
            Column::Text(t) => Some(t.clone()),
            _ => None,
        }
    }
    fn outage_cut_unanswered(&self, blocks: Option<&serde_json::Value>) -> bool {
        blocks.is_some_and(|b| b.to_string().contains("outage"))
    }
    fn is_chats_last_word(&self, _: &Connection, _: &str, _: &str) -> bool {
        true
    }
    fn outage_resend_attempt(&self, _: &str, cut: &CutWake) -> Option<ResendChain> {
        assert_eq!(cut.timestamp_ms, Some(1_767_323_045_007));
        let mut w = self.world.lock().unwrap();
        w.attempts += 1;
        (!w.spent).then(|| ResendChain { attempts: w.attempts, message_id: cut.wake_id.clone() })
    }
    fn post_chat<'a>(&'a self, body: serde_json::Value) -> BoxFuture<'a, Option<ChatAnswer>> {
        Box::pin(async move {
            let (status, code, answer) = {
                let mut w = self.world.lock().unwrap();
                w.sent.push(body);
                w.answers.pop_front().unwrap_or((200, None, "[]"))
            };
            if status == 200 {
                self.write_wake(answer);
            }
            // A stream that never closes: the free session ends the turn.
            let ended: BoxFuture<'static, ()> = Box::pin(std::future::pending());
            Some(ChatAnswer { status, code: code.map(String::from), ended: (status == 200).then_some(ended) })
        })
    }
    fn project_of_topic(&self, _: &str) -> Option<String> {
        Some("proj".into())
    }
    fn hold_until_resumed(&self, _project: &str, key: &str, again: Box<dyn FnOnce() + Send>) {
        self.world.lock().unwrap().parked.push((key.into(), again));
    }
    fn log(&self, line: &str) {
        self.world.lock().unwrap().log.push(line.into());
    }
}

fn setup(name: &str, world: World) -> (Arc<Fake>, api::WakeDelivery<Fake>) {
    let path = std::env::temp_dir().join(format!("fleet-wake-{name}-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = Connection::open(&path).unwrap();
    db.execute_batch("CREATE TABLE messages (id TEXT, parent_id TEXT, session_key TEXT, role TEXT, blocks TEXT, timestamp TEXT)").unwrap();
    drop(db);
    let fake = Arc::new(Fake { path: path.clone(), world: Mutex::new(world) });
    let mut delivery = api::WakeDelivery::new(Db::new(Some(path), []), fake.clone());
    delivery.poll = Duration::from_millis(5);
    delivery.end_grace = Duration::from_millis(20);
    (fake, delivery)
}

fn request() -> api::WakeRequest {
    api::WakeRequest {
        facts: api::ExitFacts { process_id: "p1".into(), topic_id: "t".into(), label: "x".into(), exit_code: Some(0), lines: vec!["done".into()], ..Default::default() },
        ..Default::default()
    }
}

#[tokio::test]
async fn waits_for_the_turn_and_the_hold_then_sends_once() {
    let (fake, delivery) = setup("once", World { busy_rounds: 3, held_rounds: 2, ..Default::default() });
    assert_eq!(delivery.deliver(&request()).await.unwrap(), api::WakeOutcome::Sent);
    assert_eq!(delivery.deliver(&request()).await.unwrap(), api::WakeOutcome::Delivered);
    let world = fake.world.lock().unwrap();
    assert_eq!(world.sent.len(), 1);
    assert_eq!(world.sent[0]["processExit"]["lastLine"], "done");
    assert!(world.sent[0].get("ripresa").is_none());
    assert_eq!(world.log, ["p1: the topic's provider is held, the wake waits for the hold to lift"]);
}

#[tokio::test]
async fn refusals_a_busy_session_is_retried_any_other_fails() {
    let (fake, delivery) = setup("busy", World { answers: [(409, Some("stream_in_flight"), ""), (200, None, "[]")].into(), ..Default::default() });
    assert_eq!(delivery.deliver(&request()).await.unwrap(), api::WakeOutcome::Sent);
    assert_eq!(fake.world.lock().unwrap().sent.len(), 2);
    let (fake, delivery) = setup("refused", World { answers: [(409, Some("topics_routing_incompatible"), "")].into(), ..Default::default() });
    assert_eq!(delivery.deliver(&request()).await.unwrap(), api::WakeOutcome::Failed);
    assert_eq!(fake.world.lock().unwrap().log, ["p1: the chat route answered 409 topics_routing_incompatible"]);
    let (_, delivery) = setup("status", World { answers: [(500, None, "")].into(), ..Default::default() });
    assert_eq!(delivery.deliver(&request()).await.unwrap(), api::WakeOutcome::Failed);
}

#[tokio::test]
async fn a_turn_cut_by_an_outage_goes_again_until_the_budget_is_spent() {
    let cut = r#"[{"kind":"outage"}]"#;
    let answers = [(200, None, cut), (409, Some("stream_in_flight"), ""), (200, None, "[]")];
    let (fake, delivery) = setup("cut", World { answers: answers.into(), ..Default::default() });
    assert_eq!(delivery.deliver(&request()).await.unwrap(), api::WakeOutcome::Sent);
    {
        let world = fake.world.lock().unwrap();
        // The copy turned away as busy goes again with the count it was given.
        assert_eq!(world.attempts, 1);
        assert_eq!(world.sent.iter().map(|b| b["ripresa"].clone()).collect::<Vec<_>>(), [serde_json::Value::Null, 1.into(), 1.into()]);
        assert_eq!(world.sent[2]["resendOf"], "w0");
    }
    let (_, delivery) = setup("spent", World { answers: [(200, None, cut)].into(), spent: true, ..Default::default() });
    assert_eq!(delivery.deliver(&request()).await.unwrap(), api::WakeOutcome::Capped);
}

#[tokio::test]
async fn no_topic_an_archived_one_or_an_outcome_already_read_send_nothing() {
    for (name, world) in [("gone", World { missing_topic: true, ..Default::default() }), ("archived", World { refused_topic: true, ..Default::default() })] {
        let (_, delivery) = setup(name, world);
        assert_eq!(delivery.deliver(&request()).await.unwrap(), api::WakeOutcome::NoTopic);
    }
    let (fake, delivery) = setup("read", World::default());
    let mut read = request();
    read.owed = Some(Box::new(|| false));
    assert_eq!(delivery.deliver(&read).await.unwrap(), api::WakeOutcome::Delivered);
    assert!(fake.world.lock().unwrap().sent.is_empty());
}

#[tokio::test]
async fn a_paused_project_parks_the_wake_and_continue_sends_it_once() {
    let (fake, delivery) = setup("paused", World { paused: true, ..Default::default() });
    let wakes = Arc::new(api::Wakes::default());
    let settled = Arc::new(Mutex::new(0));
    let mut asked = request();
    let count = settled.clone();
    asked.settle = Some(Box::new(move || *count.lock().unwrap() += 1));
    // Asked before the route is ready: it waits for it.
    wakes.request(asked);
    wakes.start(delivery);
    wakes.idle().await;
    assert_eq!(*settled.lock().unwrap(), 0);
    let (key, again) = {
        let mut world = fake.world.lock().unwrap();
        assert!(world.sent.is_empty());
        world.paused = false;
        world.parked.pop().unwrap()
    };
    assert_eq!(key, "process-exit-wake:p1");
    again();
    wakes.idle().await;
    assert_eq!(fake.world.lock().unwrap().sent.len(), 1);
    assert_eq!(*settled.lock().unwrap(), 1);
}

struct Roster {
    park: Mutex<Vec<String>>,
    log: Mutex<Vec<String>>,
}

impl Census for &Roster {
    fn sessions(&self) -> Vec<(String, bool, bool)> {
        vec![("a".into(), false, false), ("b".into(), true, false)]
    }
    fn ui_state_values(&self) -> Vec<String> {
        vec!["b".into()]
    }
    fn referenced_session_ids(&self, value: &str) -> HashSet<String> {
        HashSet::from([value.to_string()])
    }
    fn scan(&self, input: OrphanScanInput) -> OrphanScan {
        let orphans = input.live_session_ids.iter().filter(|id| !input.referenced_ids.contains(*id) && !input.attached_ids.contains(*id)).cloned().collect();
        OrphanScan { examined: input.live_session_ids.len(), orphans, spared_reasons: vec![("attached".into(), 1)] }
    }
    fn plan_park(&self, now: &[String], before: &HashSet<String>, rows: usize, enabled: bool) -> ParkPlan {
        assert_eq!(rows, 1);
        let park = now.iter().filter(|id| enabled && before.contains(*id)).cloned().collect::<Vec<_>>();
        ParkPlan { line: (!park.is_empty()).then(|| "plan".to_string()), park, remember: now.to_vec() }
    }
    fn park(&self, ids: &[String]) {
        self.park.lock().unwrap().extend_from_slice(ids);
    }
    fn log(&self, line: &str) {
        self.log.lock().unwrap().push(line.into());
    }
}

#[test]
fn the_second_sighting_parks() {
    let roster = Roster { park: Mutex::default(), log: Mutex::default() };
    let mut runner = api::OrphanCensusRunner::new(&roster, true);
    runner.run_once();
    assert!(roster.park.lock().unwrap().is_empty());
    runner.run_once();
    assert_eq!(*roster.park.lock().unwrap(), ["a"]);
    assert_eq!(roster.log.lock().unwrap().last().unwrap(), "plan");
}

/// One pass of the leftover reaper on a scripted table: the orphan whose folder
/// is gone is ended, a tracked one is not.
#[tokio::test]
async fn a_reaper_pass_ends_an_orphan_and_spares_what_the_server_tracks() {
    use topics_server_fleet::processes::reaper::{Deps, Reaper};
    use topics_server_fleet::processes::reaper_rules::{parse_settings, Settings};

    #[derive(Default)]
    struct Table(Mutex<Vec<u32>>);
    impl Deps for Table {
        fn settings(&self) -> Settings {
            parse_settings(Some(r#"{"enabled":true}"#))
        }
        async fn snapshot(&self) -> Option<String> {
            Some("500 1 1000 05:00:00 0.0 100 sleep 1\n600 1 1000 05:00:00 0.0 100 sleep 2\n".into())
        }
        fn own_pid(&self) -> u32 {
            42
        }
        fn own_uid(&self) -> u32 {
            1000
        }
        fn tracked_pids(&self) -> Vec<u32> {
            vec![600]
        }
        fn protected_ports(&self) -> Vec<u16> {
            Vec::new()
        }
        async fn listeners(&self) -> Vec<(u32, u16)> {
            Vec::new()
        }
        async fn cwd_exists(&self, pids: &[u32]) -> std::collections::HashMap<u32, bool> {
            pids.iter().map(|p| (*p, false)).collect()
        }
        async fn established_tcp(&self, _: &[u32]) -> std::collections::HashMap<u32, u64> {
            Default::default()
        }
        async fn swap_percent(&self) -> Option<f64> {
            None
        }
        fn kill(&self, pid: u32, _: api::Signal) -> bool {
            self.0.lock().unwrap().push(pid);
            true
        }
        async fn still_same(&self, _: u32, _: &str) -> bool {
            false
        }
        async fn sleep(&self, _: Duration) {}
        fn grace(&self) -> Duration {
            Duration::ZERO
        }
        fn log(&self, _: &str) {}
    }

    let mut reaper = Reaper::new(Table::default());
    let pass = reaper.pass().await;
    assert_eq!((pass.status, pass.terminated), ("done", vec![500]));
    assert_eq!(*reaper.deps.0.lock().unwrap(), [500]);
}

/// The sweep that keeps agents behind the person's own work.
#[tokio::test]
async fn the_nice_sweep_demotes_an_agent_tree_that_runs_at_normal_priority() {
    struct Ps;
    impl Capture for Ps {
        fn capture<'a>(&'a self, _: &'a [&'a str], _: Duration, _: &'a [(&'a str, &'a str)]) -> BoxFuture<'a, Option<String>> {
            Box::pin(async { Some("100 1 0\n101 100 0\n102 100 15\n200 1 0\n".to_string()) })
        }
    }
    #[derive(Default)]
    struct Lowered(Mutex<Vec<u32>>);
    impl Priority for Lowered {
        fn agent_nice(&self) -> i64 {
            15
        }
        fn lower_priority(&self, pid: u32) {
            self.0.lock().unwrap().push(pid);
        }
    }
    let lowered = Lowered::default();
    // The CLI itself is left alone; what it started below it is not.
    assert_eq!(api::sweep_fleet_nice(&[100], &Ps, &lowered).await, 1);
    assert_eq!(*lowered.0.lock().unwrap(), [101]);
}
