//! The vacuum round and the dispatcher need each other's answer: the round asks
//! who is working, the dispatcher writes on the one writer.

use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use topics_server_core::rusqlite::Connection;
use topics_server_dispatcher::engine::Handle;
use topics_server_dispatcher::ports::TaskStore;
use topics_server_system_around::processes::census::{Census, WorkCensus, Working};

use super::timers::vacuum_round;
use crate::wire::dispatcher::DispatcherHost;
use crate::wire::switch_on_tests::built;
use crate::App;

const PATIENCE: Duration = Duration::from_secs(5);

/// The real census, that lets the dispatcher write once it is asked. It gives up
/// after [`PATIENCE`]: the old cycle then fails the test and leaves no thread behind.
struct Asked {
    real: Arc<Census>,
    go: Sender<()>,
    heard: Mutex<Vec<Result<Working, String>>>,
}

impl WorkCensus for Asked {
    fn still_working(&self) -> Result<Working, String> {
        let _ = self.go.send(());
        let (answer, wait) = channel();
        let real = self.real.clone();
        std::thread::spawn(move || answer.send(real.0.still_working()));
        let said = wait.recv_timeout(PATIENCE).unwrap_or_else(|_| Err("the dispatcher never answered".into()));
        self.heard.lock().unwrap().push(said.clone());
        said
    }
}

fn free_pages(app: &App) -> i64 {
    app.ctx.db.read_blocking(|db| db.query_row("PRAGMA freelist_count", [], |r| r.get(0))).unwrap()
}

/// @covers RUSTSRV-10
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_vacuum_asks_who_works_without_holding_the_writer() {
    let (_at, app) = built("vacuum").await;
    let filled = "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('c', 'p', 'a', 'todo', 'x', 'x');
        CREATE TABLE filler (body BLOB);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500) INSERT INTO filler SELECT zeroblob(4000) FROM n;
        DROP TABLE filler;";
    // The server's writer refuses to change the schema: a connection of its own.
    let file = topics_server_db::database_file_path(&app.ctx.data_dir, false);
    Connection::open(file).unwrap().execute_batch(filled).unwrap();
    let before = free_pages(&app);
    assert!(before > 1024, "more than two steps to give back, not {before} pages");

    let handle = Arc::new(Handle::spawn(Arc::new(DispatcherHost { app: app.clone() })).unwrap());
    app.services.put(handle.clone());
    let (go, gone) = channel();
    let asked = Arc::new(Asked { real: app.services.get::<Census>(), go, heard: Mutex::default() });
    app.services.swap(Arc::new(Census(asked.clone())));

    // The dispatcher is inside a job that writes as soon as the round asks for it.
    let (inside, entered) = channel();
    let host = DispatcherHost { app: app.clone() };
    let job = handle.run(move |_| async move {
        inside.send(()).unwrap();
        gone.recv().unwrap();
        host.add_comment(json!({ "taskId": "c", "author": "system", "kind": "service", "content": "note" })).map(drop)
    });
    let round = app.clone();
    tokio::task::spawn_blocking(move || {
        entered.recv().unwrap();
        vacuum_round(&round, &tokio::runtime::Handle::current(), 0.0)
    })
    .await
    .unwrap()
    .unwrap();

    assert!(job.await.expect("the job ended").is_ok(), "the dispatcher wrote");
    let heard = asked.heard.lock().unwrap().clone();
    assert!(heard.iter().all(Result::is_ok), "{heard:?}");
    assert!(free_pages(&app) < before, "pages went back to the disk");
}
