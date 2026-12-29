use std::os::unix::process::CommandExt;
use std::sync::atomic::{AtomicUsize, Ordering};

use topics_server_native_agent::ports::{CommandRegistry, NativeCommand};

use super::*;

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn built(name: &str) -> (Scratch, Arc<App>) {
    let at = Scratch(std::env::temp_dir().join(format!("topics-freezer-{name}-{}", std::process::id())));
    std::fs::create_dir_all(&at.0).unwrap();
    built_in(at)
}

fn built_in(at: Scratch) -> (Scratch, Arc<App>) {
    let data = at.0.join("data");
    let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = topics_server_core::Ctx {
        db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
        home: at.0.join("home"),
        data_dir: data,
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    let app = App::build(ctx, at.0.clone(), 1);
    (at, app)
}

/// A command of an agent that keeps a core busy, in a group of its own, as
/// the native engine starts it; with how often it was stopped and let go.
struct Busy {
    child: std::process::Child,
    stopped: Arc<AtomicUsize>,
    let_go: Arc<AtomicUsize>,
    forget: Option<Box<dyn FnOnce() + Send>>,
}

impl Busy {
    fn start(app: &App, session_key: &str) -> Busy {
        let script = "while :; do :; done";
        let child = std::process::Command::new("/bin/sh").args(["-c", script]).process_group(0).spawn().unwrap();
        let (stopped, let_go) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (a, b) = (stopped.clone(), let_go.clone());
        let forget = app.services.get::<NativeAgent>().commands.register(NativeCommand {
            session_key: session_key.into(),
            pid: child.id(),
            command: script.into(),
            started_at: now_ms(),
            on_freeze: Box::new(move || drop(a.fetch_add(1, Ordering::SeqCst))),
            on_thaw: Box::new(move |_, _| drop(b.fetch_add(1, Ordering::SeqCst))),
        });
        Busy { child, stopped, let_go, forget: Some(forget) }
    }

    fn state(&self) -> String {
        let pid = i64::from(self.child.id());
        ps_column("stat", &[pid]).and_then(|rows| rows.into_iter().next()).map_or_else(String::new, |row| row.1)
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        if let Some(forget) = self.forget.take() {
            forget();
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Two readings only macOS gives: two gigabytes each, nobody connected.
fn probes() -> Probes {
    Probes { footprint_kb: |_| Some(2.0 * 1024.0 * 1024.0), outside_peers: |_| Some(Vec::new()) }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_governor_is_given_the_commands_of_the_agents() {
    let (_at, app) = built("commands");
    let busy = Busy::start(&app, "topic:t");
    let freezer = Freezer::new(&app, probes());
    let runs = freezer.agent_commands();
    let run = runs.iter().find(|r| r.pid == busy.child.id() as i32).expect("the command is not offered");
    assert_eq!(run.id, format!("cmd:{}", busy.child.id()));
    // The governor's stop holds the command's own deadline and re-arms it.
    (run.on_freeze.as_ref().unwrap())();
    (run.on_thaw.as_ref().unwrap())(FreezeCause::Cpu);
    assert_eq!((busy.stopped.load(Ordering::SeqCst), busy.let_go.load(Ordering::SeqCst)), (1, 1));
}

async fn until(what: impl Fn() -> bool) -> bool {
    for _ in 0..200 {
        if what() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    false
}

/// Under sustained swap one command of an agent is stopped for real, under
/// the name of its card, and goes on when the freezer lets go.
#[tokio::test(flavor = "multi_thread")]
async fn swap_stops_the_command_of_a_card_until_it_is_released() {
    let (_at, app) = built("swap");
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'x', 'x');
                 INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at)
                 VALUES ('c', 'p', 'x', 'in_progress', 't', 'x', 'x');",
            )
        })
        .await
        .unwrap();
    // Two, or the freezer keeps the only work in flight running. The younger
    // one, of the card, is the one it picks.
    let other = Busy::start(&app, "topic:u");
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    let of_card = Busy::start(&app, "topic:t");
    let freezer = Arc::new(Freezer::new(&app, probes()));
    let swap = SwapVerdict { sustained: true, pages_read_back_per_s: Some(500.0), debt_gb_per_min: Some(1.0), swap_pct: None };
    let held = HeldMemory { held_gb: Some(0.0) };
    // The first beat is the base the CPU of the second is measured on.
    freezer.tick(&swap, &held, &Brake { interrupted: false, skipped: Some("noHeavyRun".into()) });
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    freezer.tick(&swap, &held, &Brake { interrupted: false, skipped: Some("noHeavyRun".into()) });

    assert!(of_card.state().starts_with('T'), "not stopped: {:?}", of_card.state());
    assert!(!other.state().starts_with('T'));
    assert_eq!(of_card.stopped.load(Ordering::SeqCst), 1);
    // The freeze names the card: the clock the dispatcher is asked to hold.
    assert_eq!(lock(&freezer.views).iter().map(|v| v["taskId"].clone()).collect::<Vec<_>>(), [json!("c")]);

    freezer.with(|f, world| f.release(world, "topic:t"));
    assert!(until(|| !of_card.state().starts_with('T')).await, "still stopped");
    assert_eq!(of_card.let_go.load(Ordering::SeqCst), 1);
    assert!(lock(&freezer.views).is_empty());
}

/// A beat holds the freezer's state, and a sub-agent being parked waits for it
/// with the turn the dispatcher may be waiting for: the beat tells the
/// dispatcher what it stopped and ends, however busy the dispatcher is.
///
/// @covers RUSTSRV-10
#[tokio::test(flavor = "multi_thread")]
async fn a_beat_does_not_wait_for_a_busy_dispatcher() {
    let (_at, app) = built("busy-dispatcher");
    let dispatcher = Arc::new(Dispatcher::spawn(Arc::new(crate::wire::dispatcher::DispatcherHost { app: app.clone() })).unwrap());
    app.services.put(dispatcher.clone());
    let (go_on, wait) = std::sync::mpsc::channel::<()>();
    // Gives up by itself: the old wait fails here instead of hanging.
    let busy = dispatcher.run(move |_| async move { wait.recv_timeout(Duration::from_secs(5)).is_ok() });
    let root = ToolRoot {
        kind: ToolRootKind::Native,
        pid: -1,
        pgid: -1,
        session_key: "topic:t".into(),
        command: "x".into(),
        topic_id: None,
        terminal_id: None,
        task_id: Some("c".into()),
        recorded_at: None,
    };
    let freezer = Arc::new(Freezer::new(&app, probes()));
    let beat = freezer.clone();
    let ended = tokio::task::spawn_blocking(move || {
        beat.with(|_, world| {
            world.on_freeze_tree(&root);
            world.on_thaw_tree(&root, 1);
        })
    });
    assert!(ended.await.unwrap().is_some());
    assert!(freezer.state.try_lock().is_ok(), "the beat still holds the state");
    let _ = go_on.send(());
    assert_eq!(busy.await, Some(true), "the beat waited for the dispatcher");
}

/// Under sustained swap the beat interrupts the heavy round of checks: the
/// tree is killed, the delivery counts one interruption, the card says why.
#[tokio::test(flavor = "multi_thread")]
async fn the_beat_interrupts_a_heavy_round_of_checks_under_sustained_swap() {
    use topics_server_review::ports::checks::{FreezableRun, RunRegistry};

    let at = Scratch(std::env::temp_dir().join(format!("topics-swap-brake-{}", std::process::id())));
    std::fs::create_dir_all(&at.0).unwrap();
    let (_scratch, app) = built_in(at);
    crate::wire::review::stage_sustained_swap(&app);
    let rows = topics_server_core::rusqlite::Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
    rows.execute_batch("PRAGMA foreign_keys = OFF; INSERT INTO tasks (id, project_id, text, created_at, updated_at) VALUES ('t1','p','x','x','x');").unwrap();
    let mut round = std::process::Command::new("sleep").arg("60").process_group(0).spawn().unwrap();
    let run = FreezableRun { id: "t1:e2e:1".into(), pid: round.id(), name: "e2e".into(), task_id: Some("t1".into()), commit: Some("c1".into()), ..FreezableRun::default() };
    run.set_tree_kb(3_000_000.0);
    app.services.get::<crate::wire::review::ReviewHost>().register_run(Arc::new(run));

    start(&app);

    let brakes = app.services.get::<topics_server_review::api::checks::Brakes>();
    let end = std::time::Instant::now() + BEAT * 3;
    while round.try_wait().unwrap().is_none() && std::time::Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let killed = round.try_wait().unwrap().is_some();
    let _ = round.kill();
    assert!(killed, "the check tree is still running");
    assert_eq!(brakes.delivery_interruptions("t1", Some("c1")), 1);
    let note = || rows.query_row("SELECT content FROM task_comments WHERE task_id = 't1'", [], |r| r.get::<_, String>(0));
    assert!(until(|| note().is_ok()).await, "no note on the card");
    assert!(note().unwrap().starts_with("Check interrotti, non rossi"), "{:?}", note()); // allow-italian: the note on the card
}
