use std::sync::Arc;

use serde_json::json;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{Bun, Caller, Ctx, Db, Events, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_tasks::{CreateTaskInput, TaskService, UpdateArgs};

use super::{thread, Board};
use crate::App;

/// A board on a freshly migrated database in a folder of its own.
fn board(name: &str) -> Arc<Board> {
    let dir = std::env::temp_dir().join(format!("wire-tasks-{name}-{}", std::process::id()));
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
    let app = App::build(ctx, dir, 0);
    app.services.get::<Board>()
}

fn new_card() -> CreateTaskInput {
    serde_json::from_value(json!({
        "projectId": "p", "text": "A card", "status": "backlog", "priority": 1,
        "description": "```question\nShall we?\n- yes\n- no\n```",
    }))
    .unwrap()
}

fn to_todo(id: &str) -> UpdateArgs {
    serde_json::from_value(json!({ "taskId": id, "actor": "human", "by": "user", "projectId": "p", "patch": { "status": "todo" } })).unwrap()
}

/// The service with the board's ports, on a plain connection: create, move,
/// read. The reads inside reach the ports that get no connection.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_is_created_and_moved_with_the_boards_ports() {
    let board = board("ports");
    tokio::task::spawn_blocking(move || {
        let db = Connection::open(board.app.ctx.data_dir.join("topics.db")).unwrap();
        let service = TaskService::new(&db, &*board);
        let task = service.create(&new_card()).unwrap();
        assert_eq!((task.status.as_str(), task.id.len()), ("backlog", 36));
        assert_eq!(service.update(&to_todo(&task.id)).unwrap().status, "todo");
        let detail = board.read(|svc| svc.get(&task.id, Some("p"))).unwrap().expect("the card");
        assert_eq!(detail.task.status, "todo");
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_is_created_and_moved_through_the_one_writer() {
    let board = board("writer");
    tokio::task::spawn_blocking(move || {
        let task = board.write(|svc| svc.create(&new_card())).unwrap();
        let id = task.id.clone();
        assert_eq!(board.write(move |svc| svc.update(&to_todo(&id))).unwrap().status, "todo");
    })
    .await
    .unwrap();
}

#[test]
fn a_waits_line_counts_only_for_a_named_owner() {
    let owners = thread::owner_names_from(&json!("Sam, sam, "));
    assert_eq!(owners, ["Sam"]);
    assert_eq!(thread::waits_line(Some("Note: «Aspetta: sam — which one?»."), &owners).as_deref(), Some("which one?"));
    assert_eq!(thread::waits_line(Some("aspetta: Samuel, hm"), &owners), None);
    let thread = json!([{ "author": "agent:x", "kind": "comment", "content": "```question\nMerge or rewrite?\n- merge\n- rewrite\n```" }]);
    assert_eq!(thread::agent_ask_in_thread(&thread).as_deref(), Some("Merge or rewrite?"));
}
