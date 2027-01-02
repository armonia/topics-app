use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;

use super::probe::{file_signature, LocalProbes, Ran, SystemProbes};
use super::service::{wait_state, LocalWaitError, LocalWaitPorts, LocalWaits, NewLocalWait};
use crate::ports::BoxFuture;
use crate::post::waits::wake::{ChatWakeTarget, Wake};

/// 2026-12-26T10:00:00Z.
const NOW: i64 = 1_798_279_200_000;
const SCHEMA: &str = include_str!("../../../../runtime/db/migrations/20261226154600-local-waits.sql");

#[derive(Default)]
struct World {
    wakes: Mutex<Vec<String>>,
    changes: Mutex<Vec<String>>,
    closed: Mutex<bool>,
    late: Mutex<i64>,
    answer: Mutex<Option<Wake>>,
}

impl LocalWaitPorts for World {
    fn chat_open(&self, _: &str) -> bool {
        !*self.closed.lock().unwrap()
    }
    fn wake_chat(&self, target: ChatWakeTarget) -> BoxFuture<'_, Wake> {
        self.wakes.lock().unwrap().push(target.wake_text.unwrap_or_default());
        let answer = self.answer.lock().unwrap().unwrap_or(Wake::Done);
        Box::pin(async move { answer })
    }
    fn changed(&self, id: &str) {
        self.changes.lock().unwrap().push(id.into());
    }
    fn now_ms(&self) -> i64 {
        NOW + *self.late.lock().unwrap()
    }
}

/// What every command answers, as the test says.
struct Says(Mutex<(i32, String, String)>);

impl Says {
    fn new(code: i32, out: &str, err: &str) -> Arc<Self> {
        let says = Arc::new(Self(Mutex::default()));
        says.set(code, out, err);
        says
    }
    fn set(&self, code: i32, out: &str, err: &str) {
        *self.0.lock().unwrap() = (code, out.into(), err.into());
    }
}

impl LocalProbes for Says {
    fn has_launchd(&self) -> bool {
        true
    }
    fn run<'a>(&'a self, _: &'a [&'a str]) -> BoxFuture<'a, Ran> {
        let (code, out, err) = self.0.lock().unwrap().clone();
        Box::pin(async move { Ran { code, out, err } })
    }
}

struct Setup {
    dir: PathBuf,
    db: Db,
    world: Arc<World>,
    waits: Arc<LocalWaits>,
}

impl Drop for Setup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Setup {
    fn new(probes: Arc<dyn LocalProbes>) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!("local-waits-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("t.db");
        let messages = "CREATE TABLE messages (session_key TEXT, client_message_id TEXT);";
        Connection::open(&file).unwrap().execute_batch(&format!("{SCHEMA}{messages}")).unwrap();
        let db = Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]);
        let world = Arc::new(World::default());
        let waits = Arc::new(LocalWaits::new(db.clone(), world.clone(), probes));
        Self { dir, db, world, waits }
    }

    fn path(&self, name: &str) -> String {
        self.dir.join(name).to_string_lossy().into_owned()
    }

    async fn create(&self, input: NewLocalWait) -> Result<(String, Option<String>), LocalWaitError> {
        let input = NewLocalWait { session_key: "c".into(), expires_at: input.expires_at.clone().or(Some("2026-12-26T12:00:00Z".into())), ..input };
        self.waits.create(input).await.map(|(w, happened)| (w.id, happened))
    }

    /// A round and the wakes it started.
    async fn round(&self) -> Vec<String> {
        self.waits.sweep().await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        self.world.wakes.lock().unwrap().clone()
    }

    async fn owes(&self) -> &'static str {
        self.db.read(|db| wait_state(db, "local_waits", "c", NOW)).await.unwrap()
    }
}

fn of_file(path: &str) -> NewLocalWait {
    NewLocalWait { path: Some(path.into()), ..Default::default() }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_text_that_appears_across_a_read_boundary_is_found_once() {
    let s = Setup::new(Arc::new(SystemProbes));
    let path = s.path("big.log");
    std::fs::write(&path, "x".repeat(1024 * 1024 - 2)).unwrap();
    // A dot is a dot: the text is not a pattern.
    let (id, _) = s.create(NewLocalWait { contains: Some("FINI.HED".into()), ..of_file(&path) }).await.unwrap();
    use std::io::Write;
    let mut log = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
    log.write_all(b"FINISHED FI").unwrap();
    assert!(s.round().await.is_empty());
    assert_eq!(s.owes().await, "running");
    log.write_all(b"NI.HED\n").unwrap();
    s.round().await;
    let wakes = s.round().await;
    assert_eq!(wakes, [format!("The wait for file {path} to contain «FINI.HED» is over: the file contains the text (wait {id}). You decide what to do now.")]);
    assert_eq!(s.owes().await, "none");
    assert_eq!(s.waits.get(&id).await.unwrap().unwrap().wake_state, "delivered");
    // Made, matched, delivered: the client reads its list again each time.
    assert_eq!(s.world.changes.lock().unwrap().len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn created_written_and_removed_each_count_as_a_change() {
    for (before, after, says) in [(None, Some("a"), "created"), (Some("a"), Some("ab"), "changed"), (Some("a"), None, "removed")] {
        let s = Setup::new(Arc::new(SystemProbes));
        let path = s.path("f");
        if let Some(text) = before {
            std::fs::write(&path, text).unwrap();
        }
        s.create(NewLocalWait { changed: true, ..of_file(&path) }).await.unwrap();
        assert!(s.round().await.is_empty(), "{says}: untouched");
        match after {
            Some(text) => std::fs::write(&path, text).unwrap(),
            None => std::fs::remove_file(&path).unwrap(),
        }
        let wakes = s.round().await;
        assert!(wakes.len() == 1 && wakes[0].contains(&format!("the file was {says}")), "{wakes:?}");
    }
}

/// The signature Bun wrote before the change of server is compared with ours.
#[cfg(unix)]
#[test]
fn the_signature_of_a_file_is_the_one_bun_writes() {
    let path = std::env::temp_dir().join(format!("local-waits-signature-{}", std::process::id()));
    let file = std::fs::File::create(&path).unwrap();
    file.set_modified(std::time::UNIX_EPOCH + Duration::new(1_700_000_000, 123_456_789)).unwrap();
    use std::os::unix::fs::MetadataExt;
    let inode = file.metadata().unwrap().ino();
    assert_eq!(file_signature(path.to_str().unwrap()), Ok(format!("1700000000123456789:0:{inode}")));
    std::fs::remove_file(&path).unwrap();
    assert_eq!(file_signature(path.to_str().unwrap()), Ok("absent".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_event_already_there_is_answered_at_once_with_no_wake() {
    let s = Setup::new(Arc::new(SystemProbes));
    let dir = s.dir.to_string_lossy().into_owned();
    let (id, happened) = s.create(of_file(&dir)).await.unwrap();
    assert_eq!(happened.as_deref(), Some("the file exists"));
    assert!(s.round().await.is_empty());
    assert_eq!((s.waits.get(&id).await.unwrap().unwrap().state.as_str(), s.owes().await), ("matched", "none"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_launchd_job_wakes_when_its_run_ends_and_an_unknown_label_is_refused() {
    let job = Says::new(113, "", "Could not find service");
    let s = Setup::new(job.clone());
    let ask = || s.create(NewLocalWait { launchd_label: Some("com.example.job".into()), ..Default::default() });
    assert!(ask().await.unwrap_err().to_string().contains("no job labelled"));
    job.set(0, "{\n\t\"LastExitStatus\" = 0;\n\t\"PID\" = 42;\n};", "");
    ask().await.unwrap();
    assert!(s.round().await.is_empty());
    job.set(0, "{\n\t\"LastExitStatus\" = 256;\n};", "");
    s.round().await;
    let wakes = s.round().await;
    assert!(wakes.len() == 1 && wakes[0].contains("the job is not running (last exit status 256)"), "{wakes:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_process_is_known_by_its_start_and_a_probe_that_cannot_look_keeps_the_wait() {
    let ps = Says::new(0, "S    Sat Dec 26 09:00:00 2026\n", "");
    let s = Setup::new(ps.clone());
    let (id, _) = s.create(NewLocalWait { pid: Some(4242.0), ..Default::default() }).await.unwrap();
    assert_eq!(s.waits.get(&id).await.unwrap().unwrap().subject.baseline.as_deref(), Some("Sat Dec 26 09:00:00 2026"));
    ps.set(2, "", "boom");
    assert!(s.round().await.is_empty());
    assert_eq!(s.waits.get(&id).await.unwrap().unwrap().last_seen.as_deref(), Some("unreadable: ps exited 2: boom"));
    ps.set(0, "S    Sat Dec 26 09:30:00 2026\n", "");
    let wakes = s.round().await;
    assert!(wakes.len() == 1 && wakes[0].contains("the pid now belongs to another one"), "{wakes:?}");
}

/// A machine with a `/proc` of its own, whose clock is corrected by a second at every look:
/// `ps` tells another start each time for a process that never changed.
struct Corrected {
    proc_root: PathBuf,
    looks: AtomicU32,
}

impl LocalProbes for Corrected {
    fn has_launchd(&self) -> bool {
        false
    }
    fn proc_root(&self) -> Option<PathBuf> {
        Some(self.proc_root.clone())
    }
    fn run<'a>(&'a self, _: &'a [&'a str]) -> BoxFuture<'a, Ran> {
        let second = self.looks.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { Ran { code: 0, out: format!("S    Sat Dec 26 09:00:{second:02} 2026\n"), err: String::new() } })
    }
}

/// @covers LOCALWAIT-02
#[tokio::test(flavor = "multi_thread")]
async fn a_correction_of_the_clock_does_not_end_the_wait_for_a_process() {
    let proc_root = std::env::temp_dir().join(format!("local-waits-proc-{}", std::process::id()));
    std::fs::create_dir_all(proc_root.join("42")).unwrap();
    std::fs::create_dir_all(proc_root.join("sys/kernel/random")).unwrap();
    let boot = |id: &str| std::fs::write(proc_root.join("sys/kernel/random/boot_id"), format!("{id}\n")).unwrap();
    // A name with a bracket and a space, as `comm` may be.
    let stat = |state: &str, tick: u32| {
        let between = "1 42 42 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0";
        std::fs::write(proc_root.join("42/stat"), format!("42 (a) b (c) {state} {between} {tick} 0 0")).unwrap();
    };
    boot("first");
    for (name, ends, says) in [
        ("finished", None, "the process has finished (its exit code"),
        ("a zombie", Some(("Z", 777, "first")), "the process has finished (its exit code"),
        ("the pid reused", Some(("S", 778, "first")), "the pid now belongs to another one"),
        ("another boot", Some(("S", 777, "second")), "the pid now belongs to another one"),
    ] {
        boot("first");
        stat("S", 777);
        let s = Setup::new(Arc::new(Corrected { proc_root: proc_root.clone(), looks: AtomicU32::new(0) }));
        let (_, happened) = s.create(NewLocalWait { pid: Some(42.0), ..Default::default() }).await.unwrap();
        assert_eq!(happened, None, "{name}: over at once, and the process is there");
        for _ in 0..3 {
            assert!(s.round().await.is_empty(), "{name}: woken while the process runs");
        }
        match ends {
            Some((state, tick, id)) => {
                stat(state, tick);
                boot(id);
            }
            None => std::fs::remove_file(proc_root.join("42/stat")).unwrap(),
        }
        let wakes = s.round().await;
        assert!(wakes.len() == 1 && wakes[0].contains(says), "{name}: {wakes:?}");
    }

    // A wait an earlier server left with the time `ps` told: nothing to compare it with.
    boot("first");
    stat("S", 777);
    let s = Setup::new(Arc::new(Corrected { proc_root: proc_root.clone(), looks: AtomicU32::new(0) }));
    s.create(NewLocalWait { pid: Some(42.0), ..Default::default() }).await.unwrap();
    s.db.write(|db| db.execute("UPDATE local_waits SET baseline = 'Sat Dec 26 08:59:59 2026'", [])).await.unwrap();
    assert!(s.round().await.is_empty(), "an old wait ended by the change of server");
    std::fs::remove_dir_all(&proc_root).unwrap();
}

/// The real processes of this machine: this one is there, a finished one is not.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_real_process_is_waited_for_until_it_ends() {
    let s = Setup::new(Arc::new(SystemProbes));
    let mut child = std::process::Command::new("sleep").arg("60").spawn().unwrap();
    let (_, happened) = s.create(NewLocalWait { pid: Some(f64::from(child.id())), ..Default::default() }).await.unwrap();
    assert_eq!((happened, s.round().await.len()), (None, 0));
    child.kill().unwrap();
    child.wait().unwrap();
    let wakes = s.round().await;
    assert!(wakes.len() == 1 && wakes[0].contains("the process has finished"), "{wakes:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_deadline_wakes_once_and_a_wake_that_cannot_go_out_stays_owed() {
    let s = Setup::new(Arc::new(SystemProbes));
    let path = s.path("never");
    let (id, _) = s.create(of_file(&path)).await.unwrap();
    assert!(s.round().await.is_empty());
    *s.world.late.lock().unwrap() = 2 * 3_600_000;
    *s.world.answer.lock().unwrap() = Some(Wake::Retry);
    assert_eq!(s.round().await.len(), 1);
    assert_eq!(s.owes().await, "wake-queued");
    *s.world.answer.lock().unwrap() = None;
    let wakes = s.round().await;
    let text = format!("The wait for file {path} to exist reached its deadline without the event (wait {id}). Last state seen: the file does not exist. You decide what to do now.");
    assert_eq!(wakes, [text.clone(), text]);
    assert_eq!((s.round().await.len(), s.owes().await), (2, "none"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_withdrawn_wait_and_one_of_a_closed_chat_wake_nobody() {
    let s = Setup::new(Arc::new(SystemProbes));
    let path = s.path("f");
    let (id, _) = s.create(of_file(&path)).await.unwrap();
    assert!(s.waits.cancel(&id).await.unwrap());
    assert!(!s.waits.cancel(&id).await.unwrap());
    let (other, _) = s.create(of_file(&path)).await.unwrap();
    *s.world.closed.lock().unwrap() = true;
    std::fs::write(&path, "x").unwrap();
    assert!(s.round().await.is_empty());
    assert_eq!(s.waits.get(&other).await.unwrap().unwrap().state, "cancelled");
    assert!(s.waits.open(None).await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wake_that_ends_while_the_round_reads_the_waits_goes_out_once() {
    let s = Setup::new(Arc::new(SystemProbes));
    let (id, _) = s.create(of_file(&s.path("never"))).await.unwrap();
    *s.world.late.lock().unwrap() = 2 * 3_600_000;
    *s.world.answer.lock().unwrap() = Some(Wake::Retry);
    assert_eq!(s.round().await.len(), 1);
    *s.world.answer.lock().unwrap() = None;
    // What a second round has just read, before the wake of the first one is marked.
    let read = s.waits.owed().await.unwrap();
    assert_eq!(read.iter().map(|w| w.id.clone()).collect::<Vec<_>>(), [id]);
    assert_eq!((s.round().await.len(), s.owes().await), (2, "none"));
    read.into_iter().for_each(|w| s.waits.deliver(w));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(s.world.wakes.lock().unwrap().len(), 2, "a delivered wake went out again");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fired_wait_that_did_not_reach_the_chat_can_still_be_withdrawn() {
    let s = Setup::new(Arc::new(SystemProbes));
    let path = s.path("f");
    let (id, _) = s.create(of_file(&path)).await.unwrap();
    // The chat is busy: the wake stays owed.
    *s.world.answer.lock().unwrap() = Some(Wake::Retry);
    std::fs::write(&path, "x").unwrap();
    assert_eq!(s.round().await.len(), 1);
    assert!(s.waits.cancel(&id).await.unwrap());
    assert_eq!(s.waits.get(&id).await.unwrap().unwrap().wake_state, "dropped");
    *s.world.answer.lock().unwrap() = None;
    assert_eq!((s.round().await.len(), s.owes().await), (1, "none"), "the chat was woken anyway");
}
