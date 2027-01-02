//! The wakes of a chat, on a server with its database.

use std::path::PathBuf;

use topics_server_chat_around::ports::GoalHost;
use super::*;

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn built(at: &Scratch) -> Arc<App> {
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
    App::build(ctx, at.0.clone(), 1)
}

fn scratch(name: &str) -> Scratch {
    let at = Scratch(std::env::temp_dir().join(format!("topics-wakes-{name}-{}", std::process::id())));
    std::fs::create_dir_all(&at.0).unwrap();
    at
}

/// A lease this server holds only when told to.
#[derive(Default)]
struct Lease(std::sync::atomic::AtomicBool);

impl topics_server_fleet::primary::role::LeaseView for Lease {
    fn lease_is_primary(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// Two servers on one lease: the one that does not hold it resumes no turn
/// and wakes no chat, and starts by itself the moment it holds it.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_without_the_primary_lease_wakes_nobody_until_it_holds_it() {
    use topics_server_chat::api::ResumeRefusal;
    use topics_server_chat::ports::ResumeRole;
    use topics_server_fleet::ports::primary::Host;
    let at = scratch("lease");
    let app = built(&at);
    assert_eq!(Role(&app).refusal(), None, "no lease configured: nothing changes");
    let lease = Arc::new(Lease::default());
    app.services.get::<topics_server_fleet::primary::role::PrimaryRole>().attach_lease(Some(lease.clone()));
    assert_eq!(Role(&app).refusal(), Some(ResumeRefusal::NotPrimary));
    crate::wire::chat_around::start_wakes(&app);
    let running = || lock(&app.services.get::<Wakes>().running).is_some();
    assert!(!running(), "a server that waits for the lease started its wakes");

    lease.0.store(true, Ordering::SeqCst);
    let server = crate::wire::fleet::machines::ports::Server(Arc::downgrade(&app));
    std::thread::spawn(move || server.primary_acquired()).join().unwrap();
    assert!(running(), "the lease is held and nobody wakes");
}

async fn sql(app: &App, statement: &'static str) {
    app.ctx.db.write(move |db| db.execute_batch(statement)).await.unwrap();
}

/// The statements of the two hosts against the schema of the server.
#[tokio::test(flavor = "multi_thread")]
async fn the_hosts_read_the_real_tables() {
    let at = scratch("sql");
    let app = built(&at);
    sql(&app, "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'now', 'now');
        INSERT INTO tasks (id, project_id, text, status, created_by_topic_id, created_at, updated_at) VALUES ('c', 'p', 'x', 'in_progress', 't', 'now', '9999-01-01');
        INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order, branch_index) VALUES ('m', 'topic:t', 'assistant', 'last words', 0, 'now', 0, 0);").await;
    let world = GoalWorld { app: Arc::downgrade(&app), timers: Arc::default(), next: AtomicU64::new(0) };
    assert!(awaits_card(&app, "topic:t"));
    assert!(!busy(&app, "topic:t"));
    assert_eq!(world.topic_of_session("topic:t"), Some(("t".into(), false)));
    assert_eq!(world.last_assistant_words("topic:t"), Ok(Some("last words".into())));
    assert!(!world.has_open_question("topic:t"));
    assert!(world.gate_allows("t"));
    assert!(!world.stopped_subagent_chat("t"));
    let id = world.append_assistant_notice("topic:t", "stopped", "[]").await.unwrap();
    assert!(!id.is_empty());
    world.write_restart_notice("t", "topic:t", "cut").await.unwrap();
    assert_eq!(world.last_assistant_words("topic:t").map(|w| w.is_some()), Ok(true));
    sql(&app, "UPDATE tasks SET status = 'done'; UPDATE messages SET partial = 1 WHERE id = 'm';").await;
    assert!(!awaits_card(&app, "topic:t"));
    assert!(busy(&app, "topic:t"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_goal_waits_with_the_chat_for_a_pull_request_or_a_local_fact() {
    let at = scratch("server-waits");
    let app = built(&at);
    assert_eq!(server_waits(&app, "topic:t"), "none");
    sql(&app, "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'now', 'now');
        INSERT INTO local_waits (id, session_key, kind, target, expires_at, created_at) VALUES ('w', 'topic:t', 'pid', '42', '2999-01-01T00:00:00.000Z', 'now');").await;
    assert_eq!(server_waits(&app, "topic:t"), "running");
    let world = GoalWorld { app: Arc::downgrade(&app), timers: Arc::default(), next: AtomicU64::new(0) };
    assert!(world.declared_wait("topic:t") && !world.declared_wait("topic:other"));
    sql(&app, "UPDATE local_waits SET state = 'matched', wake_state = 'pending';").await;
    assert_eq!(server_waits(&app, "topic:t"), "wake-queued");
    assert!(!world.declared_wait("topic:t"), "the wait is over, its wake is on the way");
    // The message is in the chat already: only the mark of its delivery is missing.
    sql(&app, "INSERT INTO messages (id, session_key, role, content, timestamp, client_message_id) VALUES ('m', 'topic:t', 'user', 'x', 'now', 'mail-wait:w');").await;
    assert_eq!(server_waits(&app, "topic:t"), "none");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_still_running_is_owed_to_its_chat_after_a_restart() {
    let at = scratch("open-cards");
    let app = built(&at);
    sql(&app, "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'now', 'now');
        INSERT INTO tasks (id, project_id, text, status, origin_topic_id, created_at, updated_at) VALUES ('c', 'p', 'x', 'in_progress', 't', '2000-01-01', '2000-01-01');").await;
    assert!(awaits_card(&app, "topic:t"));
    sql(&app, "UPDATE tasks SET dispatch_state = 'failed';").await;
    assert!(!awaits_card(&app, "topic:t"));
    sql(&app, "UPDATE tasks SET dispatch_state = NULL, assigned_topic_id = 't';").await;
    assert!(!awaits_card(&app, "topic:t"));
}

/// A chat nobody may wake gets the result as a row and its durable copy is
/// settled.
#[tokio::test(flavor = "multi_thread")]
async fn a_result_of_an_archived_chat_becomes_a_row_and_wakes_nobody() {
    let at = scratch("wake");
    let app = built(&at);
    assert!(can_wake(&app));
    sql(&app, "INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 1, 'now', 'now');").await;
    start(&app);
    let (said, heard) = std::sync::mpsc::channel::<&'static str>();
    let (row, settle) = (said.clone(), said);
    request_wake(
        &app,
        ExitWake {
            parent_session_key: "topic:t".into(),
            result: json!({ "agentId": "a", "name": "n", "turn": 1, "status": "failed", "text": "" }),
            write_row: Arc::new(move || row.send("row").map_err(|e| e.to_string())),
            settle: Arc::new(move || drop(settle.send("settle"))),
            row_written: false,
            note_row_written: Arc::new(|| {}),
        },
    );
    let both = tokio::task::spawn_blocking(move || [heard.recv_timeout(Duration::from_secs(20)), heard.recv_timeout(Duration::from_secs(20))]).await.unwrap();
    assert_eq!(both, [Ok("row"), Ok("settle")]);
    // The callback is dropped just after `settle` returns, on the worker's thread.
    let wakes = app.services.get::<Wakes>();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !lock(&wakes.callbacks).is_empty() && std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(lock(&wakes.callbacks).is_empty());
}
