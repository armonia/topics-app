use std::sync::Arc;

use serde_json::json;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{Bun, Caller, Ctx, Db, Events, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_tasks::ports::{CardPorts, Clock, CommentPorts, WritePorts};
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

fn connection(board: &Board) -> Connection {
    Connection::open(board.app.ctx.data_dir.join("topics.db")).unwrap()
}

/// A card in review with a picture in its thread gets it as preview, on the
/// connection that asked.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_in_review_gets_the_attached_picture() {
    let board = board("preview");
    tokio::task::spawn_blocking(move || {
        let db = connection(&board);
        let service = TaskService::new(&db, &*board);
        let id = service.create(&new_card()).unwrap().id;
        let shot = board.app.ctx.data_dir.join("shot.png");
        // Eight bytes of signature and an IHDR of 100×50: a shape the card accepts.
        std::fs::write(&shot, b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x64\0\0\0\x32\x08\x06\0\0\0\0\0\0\0").unwrap();
        let shot = shot.to_string_lossy().into_owned();
        db.execute("UPDATE tasks SET status = 'review' WHERE id = ?", [&id]).unwrap();
        db.execute(
            "INSERT INTO task_comments (id, task_id, author, content, media, kind, created_at) VALUES ('c1', ?, 'agent', 'done', ?, 'comment', ?)",
            [&id, &json!([shot]).to_string(), &board.now()],
        )
        .unwrap();
        board.promote_review_preview(&db, &id);
        let preview: Option<String> = db.query_row("SELECT preview_image FROM tasks WHERE id = ?", [&id], |r| r.get(0)).unwrap();
        assert_eq!(preview, Some(shot));
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_row_is_written_and_a_land_asked_from_the_board_meets_the_gate() {
    let board = board("rows");
    tokio::task::spawn_blocking(move || {
        let row = json!({
            "id": "m1", "session_key": "topic:abc", "role": "assistant", "content": "hello", "blocks": null,
            "partial": 0, "timestamp": board.now(), "sort_order": 0, "parent_id": null, "branch_index": 0,
        });
        board.insert_chat_message(row).unwrap();
        let db = connection(&board);
        let said: String = db.query_row("SELECT content FROM messages WHERE id = 'm1'", [], |r| r.get(0)).unwrap();
        assert_eq!(said, "hello");

        let gate = board.gate_land_action(&db, "p", "t", &json!(false));
        assert_eq!(gate["response"]["status"], 501);
        // The queue itself is wired (`wire/landing.rs`): it answers with a receipt and settles the land later.
        let ticket = board.enqueue_land("p", "t", false, "me");
        assert_eq!((ticket["taskId"].as_str(), ticket["error"].as_str()), (Some("t"), None), "{ticket}");

        let node = json!({ "id": "n", "name": "n", "kind": "node", "online": true, "slots": 3 });
        assert_eq!(board.machine_seats(&node, 0), 3);
        assert_eq!(board.machine_seats(&json!("unreadable"), 0), 0);
        assert!(!board.is_chat_busy("topic:abc"));
        assert_eq!(board.paused_project("topic:none"), None);
        let local = board.local_machine_id().unwrap().expect("this machine");
        assert!(!local.is_empty());
    })
    .await
    .unwrap();
}

/// The claim note's reading of the thread, and its slot emptied at each delivery.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_delivery_drops_the_old_claim_note() {
    let board = board("claims");
    tokio::task::spawn_blocking(move || {
        let db = connection(&board);
        let id = TaskService::new(&db, &*board).create(&new_card()).unwrap().id;
        db.execute(
            "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('old', ?, 'verifier', '[consegna] 1', 'review-note', ?)",
            [&id, &board.now()],
        )
        .unwrap();
        assert!(board.delivery_claim_notes(&db, &id, Some("p")).is_empty());
        let left: i64 = db.query_row("SELECT COUNT(*) FROM task_comments WHERE id = 'old'", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    })
    .await
    .unwrap();
}
