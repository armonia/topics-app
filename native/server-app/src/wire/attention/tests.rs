use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_attention::api::AttentionStore;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{Bun, Caller, Ctx, Db, Events, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};

use super::notices::{locked, owner_alert};
use crate::App;

/// The app on a freshly migrated database in a folder of its own.
fn app(name: &str) -> Arc<App> {
    let dir = std::env::temp_dir().join(format!("wire-attention-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).unwrap();
    let path = database.opened().path.clone();
    database.close(&SystemEnv).unwrap();
    let bun = Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
        home: dir.clone(),
        data_dir: dir.clone(),
        caller: Caller::unknown(),
        bun: bun.clone(),
        events: Events::new(bun),
    };
    App::build(ctx, dir, 0)
}

#[tokio::test(flavor = "multi_thread")]
async fn the_owner_alert_rings_once_a_day() {
    let app = app("alert");
    let first = owner_alert(&app, "system:mail", "mail-test", "A title", "Some words").await;
    let second = owner_alert(&app, "system:mail", "mail-test", "A title", "Some words").await;
    assert_eq!((first.as_str(), second.as_str()), ("sent", "already-today"));
}

/// A wait kept in the database is on the chat's state again after a start.
#[tokio::test(flavor = "multi_thread")]
async fn the_external_waits_come_back_at_the_start() {
    let app = app("waits");
    let db = Connection::open(app.ctx.data_dir.join("topics.db")).unwrap();
    db.execute_batch(
        "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t1', 'A chat', 'a-chat', 'key-1', '2026-01-01', '2026-01-01');
         INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at)
         VALUES ('w1', 'key-1', 'example/example', 7, 'merged', '2999-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');",
    )
    .unwrap();
    super::boot::start(&app);
    let store = app.services.get::<Mutex<AttentionStore>>();
    for _ in 0..100 {
        let row = locked(&store).get_attention("topic:t1");
        if row["background"].as_array().is_some_and(|tasks| tasks.iter().any(|t| t["kind"] == "pr")) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the pull request wait never reached the state: {}", locked(&store).get_attention("topic:t1"));
}
