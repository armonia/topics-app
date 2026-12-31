//! An approval as superseded with `keepBranch` asks every cleanup of the card to
//! leave its branches on origin.  @covers LAND-36

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;
use topics_server_tasks_api::{Answer, Forward, Request, Sweep, TasksApi};

#[test]
fn a_superseded_approval_with_keep_branch_asks_every_cleanup_to_keep_the_branch() {
    let file = std::env::temp_dir().join(format!("keep-branch-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&file);
    Connection::open(&file)
        .unwrap()
        .execute_batch(
            "PRAGMA journal_mode = WAL; \
             CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER, delivery_branch TEXT, prior_branch TEXT, \
               base_branch TEXT, past_delivery_branches TEXT, keep_remote_branch INTEGER NOT NULL DEFAULT 0, auto_merge_intent TEXT); \
             INSERT INTO tasks (id, status, delivery_branch) VALUES ('t', 'review', 'topics/x')",
        )
        .unwrap();
    let closes: Arc<Mutex<Vec<Value>>> = Arc::default();
    let (seen, database) = (closes.clone(), file.clone());
    let call = move |name: &str, args: Vec<Value>| -> Answer {
        let task = json!({ "id": "t", "status": "review", "deliveryBranch": "topics/x" });
        Ok(match name {
            "constants" => json!({ "TASK_STATUSES": ["review", "done"], "AUTO_PROJECT_ID": "_auto", "UNASSIGNED_PROJECT_ID": "_none", "STOP_CAUSE_HEADER": "x-stop" }),
            "resolve_board_path" => args[0].clone(),
            "svc_get" => json!({ "task": task, "comments": [], "children": [] }),
            "svc_review_decision" => json!({ "id": "t", "status": "done", "deliveryBranch": "topics/x" }),
            // The real write lives in the task service; this is its statement.
            "svc_keep_remote_branch" => {
                let keep = args[0]["keep"] == json!(true);
                Connection::open(&database).unwrap().execute("UPDATE tasks SET keep_remote_branch = ? WHERE id = 't'", [keep]).unwrap();
                Value::Null
            }
            "list_project_dirs" => json!(["/checkout"]),
            "project_id_for_path" => json!("b"),
            "attempts_list" => json!([]),
            "close_delivery" => {
                seen.lock().unwrap().push(args[0].clone());
                json!({ "pr": { "number": 7 }, "branchDeleted": false, "problems": [] })
            }
            _ => Value::Null,
        })
    };
    let api = TasksApi::new(Arc::new(Forward { call, db: Db::new(Some(file.clone()), []) }));
    let body = br#"{"decision":"approve","superseded":true,"keepBranch":true,"force":true}"#.to_vec();
    let request = Request { method: "POST".into(), path: "/api/boards/b/tasks/t/review".into(), body, ..Request::default() };
    let outcome = api.handle(&request).expect("the review route is claimed");
    let status = outcome.reply.status;
    outcome.after.into_iter().for_each(|job| job());
    // The cleanup a land or an archive runs later on the same card.
    api.sweep_remote_delivery("b", "t", "later", Sweep::default()).unwrap();

    let asked: Vec<Value> = closes.lock().unwrap().iter().map(|c| c["keepBranch"].clone()).collect();
    assert_eq!((status, asked), (200, vec![json!(true), json!(true)]));
    let _ = std::fs::remove_file(&file);
}
