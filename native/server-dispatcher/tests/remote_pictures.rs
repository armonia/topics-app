//! A cloud delivery of a card that asks for pictures does not enter review
//! without them (`dispatch-overflow.visual-return.test.ts`).

use std::rc::Rc;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::cloud_visual_proof::{NO_PICTURES_NOTE, PROOF_DIR};
use topics_server_dispatcher::ports_remote::Bridge;
use topics_server_dispatcher::remote::RemoteNodeLane;

struct World {
    /// The card's thread before the delivery lands.
    comments: Value,
    machine: &'static str,
    base_url: &'static str,
    picture_machine: bool,
}

const WORLD: World = World { comments: Value::Null, machine: "cloud", base_url: "claude-cloud://", picture_machine: true };

/// One cloud run that delivers, and the writes it caused.
fn landed(world: World) -> Vec<(String, Value)> {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    let slots = Arc::new(Mutex::new(Vec::<Value>::new()));
    let bridge = Bridge::new(move |name, args| {
        if let Ok(mut log) = seen.lock() {
            log.push((name.to_string(), args.first().cloned().unwrap_or(Value::Null)));
        }
        let Ok(mut slots) = slots.lock() else { return Value::Null };
        let card = json!({
            "id": "t", "projectId": "p", "status": "in_progress", "machineId": world.machine, "dispatchState": "working",
            "description": "Allega le immagini di confronto della pagina sul ramo.", // allow-italian: the words a card is written with
        });
        let comments = if world.comments.is_null() { json!([]) } else { world.comments.clone() };
        let ok = match name {
            "slot" => slots.first().cloned().unwrap_or(Value::Null),
            "slots" => json!(slots.iter().map(|s| json!(["t", s])).collect::<Vec<_>>()),
            "set_slot_node" => {
                if let Some(slot) = slots.first_mut() {
                    slot["node"] = args[1].clone();
                }
                Value::Null
            }
            "delete_slot" => {
                slots.clear();
                Value::Null
            }
            "begin_run" => {
                slots.push(json!({ "runId": 1, "sessionKey": args[1] }));
                json!(1)
            }
            "has_client" | "node_run_is_open" => json!(true),
            "get_task" => json!({ "task": card, "comments": comments }),
            "node_run_of" => json!("r"),
            "base_url_of" => json!(world.base_url),
            "token_of" => json!("x"),
            "now_ms" | "wall_ms" => json!(0),
            "picture_machine_exists" => json!(world.picture_machine),
            "set_dispatch_state" | "release_and_emit" | "update" | "deliver_to_review_by_system" => card,
            "plant_branch" => json!({ "planted": true, "commit": "c", "commitCount": 1 }),
            "fetch_bundle" => json!([1]),
            "read_run" => json!({ "status": "review", "deliveryBranch": "b", "deliveryCommit": "c", "comments": [] }),
            _ => Value::Null,
        };
        json!({ "ok": ok })
    });
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build() else { panic!("no runtime") };
    tokio::task::LocalSet::new().block_on(&runtime, async move {
        let lane = RemoteNodeLane::new(Rc::new(bridge));
        lane.queue_after_restart(&json!({ "id": "t", "projectId": "p", "status": "in_progress", "machineId": world.machine })).await;
        lane.poll().await;
    });
    let log = calls.lock().map(|c| c.clone()).unwrap_or_default();
    log.into_iter().filter(|(name, _)| ["release_and_emit", "add_comment", "update", "deliver_to_review_by_system"].contains(&name.as_str())).collect()
}

fn names(writes: &[(String, Value)]) -> Vec<&str> {
    writes.iter().map(|(name, _)| name.as_str()).collect()
}

fn said(writes: &[(String, Value)]) -> String {
    writes.iter().filter(|(name, _)| name == "add_comment").filter_map(|(_, args)| args["content"].as_str()).collect()
}

fn pictureless() -> Value {
    json!([{ "author": "system", "content": format!("{NO_PICTURES_NOTE}.") }])
}

#[test]
fn with_none_it_does_not_enter_review_and_the_session_gets_the_reason() {
    let writes = landed(WORLD);
    assert_eq!(names(&writes), ["release_and_emit", "add_comment"]);
    assert_eq!(writes[0].1["requeue"], true);
    assert!(said(&writes).starts_with(NO_PICTURES_NOTE));
    assert!(said(&writes).contains(PROOF_DIR));
}

#[test]
fn with_them_it_enters_review() {
    let comments = json!([{ "messageId": "pics-1", "author": "system", "content": "x", "media": ["/media/before.png"] }]);
    let writes = landed(World { comments, ..WORLD });
    assert!(names(&writes).contains(&"deliver_to_review_by_system"), "{writes:?}");
}

#[test]
fn the_second_time_without_them_the_card_leaves_the_cloud() {
    let writes = landed(World { comments: pictureless(), ..WORLD });
    assert_eq!(names(&writes), ["release_and_emit", "update", "add_comment"]);
    let patch = &writes[1].1["patch"];
    assert_eq!(patch["machineId"], Value::Null);
    assert_eq!(patch["overflowSkip"]["machineId"], "cloud");
    assert_eq!(patch["overflowSkip"]["until"], "1970-01-08T00:00:00.000Z");
    assert!(said(&writes).contains("per la seconda volta da «")); // allow-italian: board comment text
}

#[test]
fn with_no_machine_that_can_photograph_it_the_card_is_parked() {
    let writes = landed(World { comments: pictureless(), picture_machine: false, ..WORLD });
    assert_eq!(names(&writes), ["add_comment", "release_and_emit"]);
    assert_eq!(writes[1].1["requeue"], false);
    assert!(writes[1].1["reason"].as_str().is_some_and(|r| r.contains("serve una persona"))); // allow-italian: board comment text
}

#[test]
fn a_paired_node_owes_nothing_here() {
    let writes = landed(World { machine: "m", base_url: "http://node.invalid", ..WORLD });
    assert!(names(&writes).contains(&"deliver_to_review_by_system"), "{writes:?}");
}
