//! T23 of `nodo-principale-a-mano` (MACHINE-26, scenario «canali e cron»): two services on two machines read the same
//! primary lease from one bucket. Only the one whose machine holds a valid lease sends and runs the jobs of the main
//! node; with the lease expired, or the bucket mute, neither does. The bucket and the clocks are fakes, the channels
//! record what they would send: nothing here talks to the network or to a live service.
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::cron::{HostState, Job, Role, RoleSource, Run, Schedule, Scheduler};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::primary_lease::{Clocks, Effect, LeaseObject, LeaseRead, LeaseStore, Reader, Refusal, LEASE_MS};
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

/// The bucket: one object, its ETag changing at every write as on S3, and a switch that makes every read fail.
#[derive(Default)]
struct FakeR2 {
    object: Mutex<Option<(String, LeaseObject)>>,
    writes: AtomicI64,
    mute: std::sync::atomic::AtomicBool,
}

impl FakeR2 {
    /// What the Topics server of `machine` writes: a claim (new epoch) or a renewal (same epoch, seq + 1).
    fn write(&self, machine: &str, epoch: u64, state: &str) {
        let n = self.writes.fetch_add(1, Ordering::SeqCst) + 1;
        *self.object.lock().unwrap() = Some((format!("\"etag-{n}\""), LeaseObject { epoch, machine_id: machine.into(), state: state.into(), seq: n as u64 }));
    }
    fn renew(&self) {
        let (m, e, s) = {
            let o = self.object.lock().unwrap();
            let (_, l) = o.as_ref().unwrap();
            (l.machine_id.clone(), l.epoch, l.state.clone())
        };
        self.write(&m, e, &s);
    }
    fn mute(&self, on: bool) {
        self.mute.store(on, Ordering::SeqCst);
    }
}

#[async_trait]
impl LeaseStore for FakeR2 {
    async fn read(&self) -> Result<LeaseRead, String> {
        if self.mute.load(Ordering::SeqCst) {
            return Err("timeout".into());
        }
        Ok(match self.object.lock().unwrap().clone() {
            Some((etag, lease)) => LeaseRead::Found { etag, lease },
            None => LeaseRead::Missing,
        })
    }
}

/// One machine's two clocks, moved by hand; `skew` moves the system clock alone.
#[derive(Default)]
struct FakeClocks {
    t: AtomicI64,
    skew: AtomicI64,
}

impl FakeClocks {
    fn advance(&self, ms: i64) {
        self.t.fetch_add(ms, Ordering::SeqCst);
    }
}

impl Clocks for FakeClocks {
    fn suspend_aware_ms(&self) -> i64 {
        self.t.load(Ordering::SeqCst)
    }
    fn wall_ms(&self) -> i64 {
        1_800_000_000_000 + self.t.load(Ordering::SeqCst) + self.skew.load(Ordering::SeqCst)
    }
}

#[derive(Default)]
struct Recorder {
    sent: Mutex<Vec<String>>,
}

#[async_trait]
impl Channel for Recorder {
    fn name(&self) -> &str {
        "whatsapp"
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _chat: &str, text: &str, _: Option<&str>) -> SendResult {
        self.sent.lock().unwrap().push(text.to_string());
        SendResult::ok_id("wa-1")
    }
    async fn stop(&self) {}
}

/// One machine: its service (database, outbox, scheduler) with its own clocks, reading the shared bucket.
struct Machine {
    db: Db,
    ch: Arc<Recorder>,
    outbox: Arc<Outbox>,
    lease: Arc<Reader>,
    clocks: Arc<FakeClocks>,
    scheduler: Arc<Scheduler>,
}

impl Machine {
    fn new(id: &str, r2: &Arc<FakeR2>) -> Machine {
        let ch = Arc::new(Recorder::default());
        let mut m = Machine::with_channel(id, r2, ch.clone());
        m.ch = ch;
        m
    }

    fn with_channel(id: &str, r2: &Arc<FakeR2>, channel: Arc<dyn Channel>) -> Machine {
        isolate();
        let db = store::open(":memory:").unwrap();
        let ch = Arc::new(Recorder::default());
        let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), channel)]);
        let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
        let clocks = Arc::new(FakeClocks::default());
        let lease = Reader::new(r2.clone(), Some(clocks.clone()), id);
        let _ = outbox.lease.set(lease.clone());
        let q = TurnQueue::new(db.clone(), outbox.clone(), TurnConfig { cmd: vec!["true".into()], max_seconds: 5 }, Rules::default());
        let scheduler = Scheduler::new(db.clone(), outbox.clone(), q);
        // the host role lets both machines run the main node's jobs: only the lease tells them apart
        scheduler.set_role(RoleSource::Fixed(HostState::fixed(Role::All)));
        let _ = scheduler.lease.set(lease.clone());
        Machine { db, ch, outbox, lease, clocks, scheduler }
    }

    /// A message waiting in the queue, due now.
    async fn send(&self, text: &str) -> Vec<String> {
        let now = store::now_ms();
        self.db
            .lock()
            .unwrap()
            .execute("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('whatsapp', '1', ?1, 'manda:1', 'pending', ?2, ?2)", (text, now - 1))
            .unwrap();
        self.outbox.tick().await;
        self.ch.sent.lock().unwrap().clone()
    }

    /// A refused row comes back 10 s later: the test does not wait for it.
    async fn retry_now(&self) -> Vec<String> {
        self.db.lock().unwrap().execute("UPDATE outbox SET next_at = 0 WHERE status = 'pending'", []).unwrap();
        self.outbox.tick().await;
        self.ch.sent.lock().unwrap().clone()
    }

    fn pending(&self) -> i64 {
        self.db.lock().unwrap().query_row("SELECT count(*) FROM outbox WHERE status = 'pending'", [], |r| r.get(0)).unwrap()
    }
}

/// Never the live folder: runs of the jobs and rule files go to a temporary one.
fn isolate() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let home = std::env::temp_dir().join(format!("jc-primary-lease-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        unsafe {
            std::env::set_var("JARVIS_CHANNELS_HOME", &home);
            std::env::set_var("JARVIS_RULES_DIR", home.join("no-rules"));
        }
    });
}

/// Machine `a` holds the lease, and both services saw it renewed once: the age of the object is known to both.
async fn a_holds(r2: &Arc<FakeR2>) -> (Machine, Machine) {
    let (a, b) = (Machine::new("a", r2), Machine::new("b", r2));
    r2.write("a", 1, "fatto");
    for m in [&a, &b] {
        assert!(m.lease.poll().await);
    }
    a.clocks.advance(1_000);
    b.clocks.advance(1_000);
    r2.renew();
    for m in [&a, &b] {
        assert!(m.lease.poll().await);
    }
    (a, b)
}

#[tokio::test]
async fn only_the_machine_holding_the_lease_sends() {
    let r2 = Arc::new(FakeR2::default());
    let (a, b) = a_holds(&r2).await;
    assert_eq!(a.send("dal principale").await, ["dal principale"], "the holder sends");
    assert_eq!(b.send("dall'altro").await, Vec::<String>::new(), "the other machine does not");
    assert_eq!(b.pending(), 1, "its message stays in its queue, not lost");
    assert!(a.lease.check(Effect::Open).is_ok());
    assert_eq!(b.lease.check(Effect::Open), Err(Refusal::NotHolding));
}

#[tokio::test]
async fn with_the_lease_expired_neither_sends() {
    let r2 = Arc::new(FakeR2::default());
    let (a, b) = a_holds(&r2).await;
    assert_eq!(a.send("prima").await, ["prima"]);
    // the holder stops renewing (stopped, isolated): for 5 minutes the bucket answers every 10 s read with the same
    // ETag, and a read that answers is not a renewal
    for _ in 0..LEASE_MS / 10_000 {
        for m in [&a, &b] {
            m.clocks.advance(10_000);
            assert!(m.lease.poll().await);
        }
    }
    assert_eq!(a.send("dopo").await, ["prima"], "an expired lease sends nothing, even with the bucket answering");
    assert_eq!(b.send("dopo").await, Vec::<String>::new());
    assert_eq!(a.lease.check(Effect::Open), Err(Refusal::Expired), "the channels close");
}

#[tokio::test]
async fn with_the_store_mute_neither_sends() {
    // mute from the start: nobody ever learns that it holds the lease
    let r2 = Arc::new(FakeR2::default());
    r2.write("a", 1, "fatto");
    r2.mute(true);
    let (a, b) = (Machine::new("a", &r2), Machine::new("b", &r2));
    assert!(!a.lease.poll().await);
    assert_eq!(a.send("muto").await, Vec::<String>::new());
    assert_eq!(b.send("muto").await, Vec::<String>::new());
    assert_eq!(a.lease.check(Effect::Open), Err(Refusal::NotHolding));
}

#[tokio::test]
async fn a_store_gone_mute_stops_the_sends_at_once_and_the_channels_after_the_lease() {
    let r2 = Arc::new(FakeR2::default());
    let (a, b) = a_holds(&r2).await;
    r2.mute(true);
    assert_eq!(a.send("non confermato").await, Vec::<String>::new(), "a send needs a read that answers");
    assert_eq!(b.send("non confermato").await, Vec::<String>::new());
    // a failed read is not a lost lease: the channels stay open until the lease time is over, then they close
    a.clocks.advance(LEASE_MS / 2);
    assert!(!a.lease.poll().await);
    assert!(a.lease.check(Effect::Open).is_ok(), "within the lease the channels stay open");
    a.clocks.advance(LEASE_MS / 2);
    assert_eq!(a.lease.check(Effect::Open), Err(Refusal::Expired));
}

#[tokio::test]
async fn a_lease_first_seen_at_startup_is_not_valid_until_renewed() {
    // an object left by a holder that died long ago: a service starting now cannot tell its age
    let r2 = Arc::new(FakeR2::default());
    r2.write("a", 1, "fatto");
    let a = Machine::new("a", &r2);
    assert!(a.lease.poll().await);
    assert_eq!(a.send("stantio").await, Vec::<String>::new(), "unknown age: nothing leaves");
    assert_eq!(a.lease.check(Effect::Open), Err(Refusal::AgeUnknown));
    r2.renew();
    assert!(a.lease.poll().await);
    assert_eq!(a.retry_now().await, ["stantio"], "a witnessed renewal opens it, and the queued message leaves");
}

#[tokio::test]
async fn a_claim_by_the_other_machine_moves_the_sends() {
    let r2 = Arc::new(FakeR2::default());
    let (a, b) = a_holds(&r2).await;
    r2.write("b", 2, "in_corso");
    for m in [&a, &b] {
        assert!(m.lease.poll().await);
    }
    assert_eq!(a.send("vecchio").await, Vec::<String>::new(), "the old holder stops as soon as it reads the new epoch");
    assert_eq!(b.send("nuovo").await, Vec::<String>::new(), "in_corso: the new one waits for fatto");
    r2.write("b", 2, "fatto");
    assert!(b.lease.poll().await);
    assert_eq!(b.retry_now().await, ["nuovo"]);
    // an older epoch put back (a stale copy) is never ours again
    r2.write("a", 1, "fatto");
    assert!(a.lease.poll().await);
    assert_eq!(a.lease.check(Effect::Open), Err(Refusal::NotHolding));
}

#[tokio::test]
async fn clocks_that_disagree_close_the_lease() {
    let r2 = Arc::new(FakeR2::default());
    let (a, _b) = a_holds(&r2).await;
    a.clocks.skew.store(6_000, Ordering::SeqCst);
    assert_eq!(a.lease.check(Effect::Open), Err(Refusal::ClocksDiverged));
}

fn job(id: &str, host: Option<&str>) -> Job {
    Job {
        id: id.into(),
        name: id.into(),
        paused: false,
        schedule: Schedule::Every { minutes: 60 },
        run: Run::Command { argv: vec![BIN.into(), "echo".into(), "NO_REPLY".into()], cwd: None, env: HashMap::new(), timeout_seconds: None, input: None },
        deliver: None,
        host: host.map(String::from),
        host_reason: None,
    }
}

/// (runs that started, runs skipped for the lease) of one job.
fn runs(m: &Machine, id: &str) -> (i64, i64) {
    let c = m.db.lock().unwrap();
    let count = |sql: &str| c.query_row(sql, [id], |r| r.get::<_, i64>(0)).unwrap();
    (
        count("SELECT count(*) FROM cron_runs WHERE job = ?1 AND status IS NOT 'skipped'"),
        count("SELECT count(*) FROM cron_runs WHERE job = ?1 AND status = 'skipped' AND output LIKE 'senza lease%'"),
    )
}

#[tokio::test]
async fn only_the_holder_runs_the_main_node_jobs() {
    let r2 = Arc::new(FakeR2::default());
    let (a, b) = a_holds(&r2).await;
    let main_job = job("brief", None);
    a.scheduler.fire(&main_job).await;
    b.scheduler.fire(&main_job).await;
    assert_eq!(runs(&a, "brief"), (1, 0), "the holder runs it");
    assert_eq!(runs(&b, "brief"), (0, 1), "the other machine skips it and says why");
    // a job of the desktop Mac is not the main node's: the lease does not decide it
    b.scheduler.fire(&job("backup", Some("mac"))).await;
    assert_eq!(runs(&b, "backup"), (1, 0));
}

#[tokio::test]
async fn with_the_lease_expired_or_the_store_mute_no_main_node_job_runs() {
    let r2 = Arc::new(FakeR2::default());
    let (a, b) = a_holds(&r2).await;
    for _ in 0..LEASE_MS / 10_000 {
        for m in [&a, &b] {
            m.clocks.advance(10_000);
            assert!(m.lease.poll().await);
        }
    }
    a.scheduler.fire(&job("scaduta", None)).await;
    b.scheduler.fire(&job("scaduta", None)).await;
    assert_eq!((runs(&a, "scaduta"), runs(&b, "scaduta")), ((0, 1), (0, 1)), "expired: neither runs it");

    let r2 = Arc::new(FakeR2::default());
    let (a, b) = a_holds(&r2).await;
    r2.mute(true);
    a.scheduler.fire(&job("muto", None)).await;
    b.scheduler.fire(&job("muto", None)).await;
    assert_eq!((runs(&a, "muto"), runs(&b, "muto")), ((0, 1), (0, 1)), "store mute: neither runs it");
}

#[tokio::test]
async fn without_a_lease_configured_everything_works_as_before() {
    isolate();
    let db = store::open(":memory:").unwrap();
    let ch = Arc::new(Recorder::default());
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), ch.clone() as Arc<dyn Channel>)]);
    let outbox = Outbox::new(db.clone(), channels, None);
    db.lock().unwrap().execute("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('whatsapp', '1', 'come prima', 'manda:1', 'pending', 0, 0)", []).unwrap();
    outbox.tick().await;
    assert_eq!(ch.sent.lock().unwrap().clone(), ["come prima"]);
    assert!(jarvis_channels::primary_lease::config_from(|_| None) == jarvis_channels::primary_lease::Config::Off);
}

/// The reader counts from the start of the read that still showed the previous ETag MINUS the 10 s the holder's write may
/// take: the renewal was marked by the holder before it landed. Without those 10 s the reader would outlast the holder.
#[tokio::test]
async fn the_reader_counts_the_holders_write_time_before_its_previous_read() {
    let r2 = Arc::new(FakeR2::default());
    // the previous read (ETag 1) started at 0, the renewal was seen at 1 s: the lease counts from -10 s
    let (a, _b) = a_holds(&r2).await;
    // now at 265 s: 275 s since the reader's mark, 25 s left, too little for a send (without the 10 s: 35 s left)
    a.clocks.advance(264_000);
    assert_eq!(a.lease.check(Effect::Send), Err(Refusal::TooLittleLease));
    assert_eq!(a.send("al limite").await, Vec::<String>::new());
}

/// The channels close with the same rule as the server (`mayRunChannels`): 30 s of lease left, not at the expiry.
#[tokio::test]
async fn the_channels_close_with_30_seconds_of_lease_left() {
    let r2 = Arc::new(FakeR2::default());
    let (a, _b) = a_holds(&r2).await;
    // mark at -10 s, now at 285 s: 5 s left (15 s counting without the write time): still valid, too little for channels
    a.clocks.advance(284_000);
    assert!(a.lease.check(Effect::Cron).is_ok(), "the lease itself is still valid");
    assert_eq!(a.lease.check(Effect::Open), Err(Refusal::TooLittleLease));
}

/// A channel that does not answer cannot carry a send past the lease: with the lease on, a send gives up within the
/// effect timeout (below the 15 s margin) and the message stays in the queue.
#[tokio::test(start_paused = true)]
async fn a_slow_send_gives_up_within_the_effect_timeout_and_stays_queued() {
    let r2 = Arc::new(FakeR2::default());
    let a = Machine::with_channel("a", &r2, Arc::new(Slow::default()));
    r2.write("a", 1, "fatto");
    assert!(a.lease.poll().await);
    r2.renew();
    assert!(a.lease.poll().await);
    let started = tokio::time::Instant::now();
    a.send("lento").await;
    assert!(started.elapsed() <= Duration::from_secs(15), "the send held the queue {:?}", started.elapsed());
    let (status, error): (String, String) = a.db.lock().unwrap().query_row("SELECT status, error FROM outbox", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!(status, "pending", "{error}");
}

/// A channel that takes a minute to answer.
#[derive(Default)]
struct Slow;

#[async_trait]
impl Channel for Slow {
    fn name(&self) -> &str {
        "whatsapp"
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _chat: &str, _text: &str, _: Option<&str>) -> SendResult {
        tokio::time::sleep(Duration::from_secs(60)).await;
        SendResult::ok_id("wa-slow")
    }
    async fn stop(&self) {}
}

/// A machine whose channels stay closed (a `mac` role, a relay): its scheduler still follows the lease, because the
/// role may change under the live service and the main node's jobs would run without it.
#[tokio::test]
async fn the_scheduler_follows_the_lease_also_where_the_channels_are_closed() {
    isolate();
    let r2 = Arc::new(FakeR2::default());
    r2.write("b", 1, "fatto");
    let db = store::open(":memory:").unwrap();
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let q = TurnQueue::new(db.clone(), outbox.clone(), TurnConfig { cmd: vec!["true".into()], max_seconds: 5 }, Rules::default());
    let scheduler = Scheduler::new(db.clone(), outbox.clone(), q);
    scheduler.set_role(RoleSource::Fixed(HostState::fixed(Role::All)));
    let reader = Reader::new(r2.clone(), Some(Arc::new(FakeClocks::default())), "a");
    jarvis_channels::primary_lease::attach(&reader, false, &outbox, &scheduler);
    assert!(outbox.lease.get().is_none(), "the outbox of a closed machine relays to the main node: not gated");
    scheduler.fire(&job("brief", None)).await;
    let skipped: i64 = db.lock().unwrap().query_row("SELECT count(*) FROM cron_runs WHERE job = 'brief' AND status = 'skipped' AND output LIKE 'senza lease%'", [], |r| r.get(0)).unwrap();
    let ran: i64 = db.lock().unwrap().query_row("SELECT count(*) FROM cron_runs WHERE job = 'brief' AND status IS NOT 'skipped'", [], |r| r.get(0)).unwrap();
    assert_eq!((ran, skipped), (0, 1), "a main-node job on a machine without the lease");
}

/// A job of the main node run by hand (`cron-run`, `job-fire`) passes through the lease too. The bucket here does not
/// answer (a closed local port), so the job is skipped with the reason, never run.
#[test]
fn a_main_node_job_run_by_hand_needs_the_lease() {
    isolate();
    let home = std::env::temp_dir().join(format!("jc-lease-manual-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    let ran = home.join("ran");
    std::fs::write(home.join("config.json"), "{\"turn\": {\"maxSeconds\": 60}}").unwrap();
    let mut j = job("brief", None);
    j.run = Run::Command { argv: vec!["/bin/sh".into(), "-c".into(), format!("touch '{}'", ran.display())], cwd: None, env: HashMap::new(), timeout_seconds: Some(20), input: None };
    std::fs::write(home.join("jobs.json"), serde_json::to_string(&vec![j]).unwrap()).unwrap();
    let o = std::process::Command::new(BIN)
        .args(["cron-run", "brief"])
        .env("JARVIS_CHANNELS_HOME", &home)
        .env_remove("JARVIS_HOST_ROLE")
        .env("TOPICS_PRIMARY_LEASE_ENDPOINT", "https://127.0.0.1:9")
        .env("TOPICS_PRIMARY_LEASE_BUCKET", "lease-bucket")
        .env("TOPICS_PRIMARY_LEASE_CREDENTIALS_SECRET", "jc-lease-test/r2")
        .env("JC_SECRET_JC_LEASE_TEST_R2", "{\"accessKeyId\":\"k\",\"secretAccessKey\":\"s\"}")
        .env("TOPICS_PRIMARY_LEASE_MACHINE_ID", "a")
        .env("JC_LEASE_WAIT_SECS", "0")
        .output()
        .unwrap();
    let out = String::from_utf8_lossy(&o.stdout).into_owned() + &String::from_utf8_lossy(&o.stderr);
    assert!(!out.contains("panicked"), "{out}");
    assert!(!ran.exists(), "the job ran without the lease: {out}");
    assert!(out.contains("saltato"), "{out}");
    let _ = std::fs::remove_dir_all(&home);
}
