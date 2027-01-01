//! "I'll take it" and "give it back" over a migrated database, with a process
//! standing for the agent at work.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_tasks_api::{Request, TasksApi};

use super::identity::signer::PERSON_VERDICT_HEADER;
use crate::App;

/// The app over a new database; the folder goes with the test process.
pub(crate) fn app(name: &str) -> Arc<App> {
    let root = std::env::temp_dir().join(format!("wire-owners-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data = root.join("data");
    std::fs::create_dir_all(&data).unwrap();
    let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = topics_server_core::Ctx {
        db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
        home: root.join("home"),
        data_dir: data,
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    App::build(ctx, root, 1)
}

async fn seed(app: &Arc<App>, sql: &'static str) {
    app.ctx.db.write(move |db| db.execute_batch(sql)).await.unwrap();
}

/// A click of the person, as the door of these routes hands on a signed one: on
/// a Mac, with its root anchor, an unsigned click is not the person's.
async fn press(app: &Arc<App>, path: &str) -> (u16, Value) {
    let api = app.services.get::<TasksApi>();
    let request = Request { method: "POST".into(), path: path.into(), headers: vec![("x-topics-action-origin".into(), "interface".into()), (PERSON_VERDICT_HEADER.into(), "1".into())], ..Default::default() };
    let outcome = tokio::task::spawn_blocking(move || api.handle(&request)).await.unwrap().expect("a route");
    (outcome.reply.status, serde_json::from_slice(&outcome.reply.body).unwrap())
}

pub(crate) fn one<T: topics_server_core::rusqlite::types::FromSql>(app: &Arc<App>, sql: &str) -> T {
    let ask = |db: &Connection| db.query_row(sql, [], |r| r.get(0));
    app.ctx.db.read_blocking(ask).unwrap()
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn taking_a_card_stops_its_agent_and_leaves_the_card_where_it_is() {
    let app = app("take");
    seed(
        &app,
        "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('0a5e7a4e-0000', 'chat', 'chat', 'topic:0a5e7a4e', 'x', 'x');
         INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, dispatch_state, created_at, updated_at)
           VALUES ('held', 'p', 'a', 'in_progress', '0a5e7a4e-0000', 'working', '2026-01-01', '2026-01-01');
         INSERT INTO task_attempts (id, task_id, idx, topic_id, state, created_at) VALUES ('a1', 'held', 1, '0a5e7a4e-0000', 'running', '2026-01-01');",
    )
    .await;
    // The CLI of the session, as the provider records it.
    let mut agent = std::process::Command::new("sleep").arg("60").spawn().unwrap();
    topics_server_providers::core::procs::set_session_cli_pid("topic:0a5e7a4e", Some(agent.id()));

    let (status, card) = press(&app, "/api/boards/p/tasks/held/take").await;
    assert_eq!((status, &card["status"], &card["assignedTopicId"], &card["dispatchState"]), (200, &json!("in_progress"), &json!("0a5e7a4e-0000"), &Value::Null), "{card}");
    assert_eq!(card["ownership"]["hold"]["by"], "user");
    let deadline = Instant::now() + Duration::from_secs(10);
    while agent.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "the agent of a taken card is still running");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(one::<String>(&app, "SELECT state FROM task_attempts WHERE id = 'a1'"), "failed");

    // Taken twice, it is said once.
    assert_eq!(press(&app, "/api/boards/p/tasks/held/take").await.0, 200);
    let notes = "SELECT COUNT(*) FROM task_comments WHERE task_id = 'held' AND kind = 'service'";
    assert_eq!((one::<i64>(&app, notes), one::<i64>(&app, "SELECT COUNT(*) FROM card_step_log")), (1, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_given_back_with_nobody_on_it_goes_back_in_the_queue_with_what_the_person_said() {
    let app = app("back");
    seed(&app, "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('mine', 'p', 'a', 'in_progress', '2026-01-01', '2026-01-01');").await;
    assert_eq!(press(&app, "/api/boards/p/tasks/mine/take").await.0, 200);
    seed(&app, "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('old', 'mine', 'user', 'before', 'comment', '2020-01-01'), ('new', 'mine', 'user', 'the easy half is done', 'comment', '2999-01-01');").await;
    let (status, card) = press(&app, "/api/boards/p/tasks/mine/give-back").await;
    assert_eq!(status, 200, "{card}");
    // With an engine to carry it on, the card is queued again; without one it stays.
    let engine = app.services.find::<topics_server_dispatcher::engine::Handle>().is_some();
    assert_eq!(card["status"], if engine { "todo" } else { "in_progress" });
    let note: String = one(&app, "SELECT content FROM task_comments WHERE task_id = 'mine' AND kind = 'service' ORDER BY rowid DESC LIMIT 1");
    assert!(note.contains("the easy half is done") && !note.contains("before"), "{note}");
    assert_eq!(one::<i64>(&app, "SELECT COUNT(*) FROM card_holds"), 0);
    assert_eq!(press(&app, "/api/boards/p/tasks/mine/give-back").await.0, 409);
}
