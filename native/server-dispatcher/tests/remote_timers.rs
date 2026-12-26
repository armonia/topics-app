//! The lane's timers on the fake host, under tokio's paused clock: the parity
//! run cannot wait ceilings of minutes.

use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_dispatcher::ports_remote::Bridge;
use topics_server_dispatcher::remote::{AfterRestart, RemoteNodeLane};

/// Every port call, and a fake with one card in progress on a node.
fn fake(hang: &'static str, answers: Value) -> (Bridge, Arc<Mutex<Vec<String>>>) {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    let slots = Arc::new(Mutex::new(vec![]));
    let bridge = Bridge::new(move |name, args| {
        if let Ok(mut log) = seen.lock() {
            log.push(format!("{name} {}", Value::Array(args.clone())));
        }
        if name == hang {
            return json!({ "hang": true });
        }
        let Ok(mut slots) = slots.lock() else { return Value::Null };
        let card = json!({ "id": "t", "projectId": "p", "status": "in_progress", "machineId": "m", "dispatchState": "working" });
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
            "has_client" | "node_run_is_open" | "has_publish_delivery" | "has_measure_red" => json!(true),
            "get_task" => json!({ "task": card, "comments": [] }),
            "node_run_of" => json!("r"),
            "base_url_of" | "token_of" => json!("x"),
            "now_ms" => answers["now"].clone(),
            "set_dispatch_state" | "release_and_emit" | "deliver_to_review_by_system" => card,
            "plant_branch" => json!({ "planted": true, "commit": "c", "commitCount": 1 }),
            "fetch_bundle" => json!([1]),
            "read_run" => answers["report"].clone(),
            _ => Value::Null,
        };
        json!({ "ok": ok })
    });
    (bridge, calls)
}

fn called(calls: &Arc<Mutex<Vec<String>>>, prefix: &str) -> bool {
    calls.lock().map(|log| log.iter().any(|c| c.starts_with(prefix))).unwrap_or(false)
}

fn delivery() -> Value {
    json!({ "now": 0, "report": { "status": "review", "deliveryBranch": "b", "deliveryCommit": "c", "comments": [] } })
}

/// A lane with its slot already on the node.
async fn reattached(bridge: &Bridge) -> Rc<RemoteNodeLane> {
    let lane = RemoteNodeLane::new(Rc::new(bridge.clone()));
    let card = json!({ "id": "t", "projectId": "p", "status": "in_progress", "machineId": "m" });
    lane.queue_after_restart(&card).await;
    lane
}

fn run(test: impl std::future::Future<Output = ()>) {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build() else { panic!("no runtime") };
    tokio::task::LocalSet::new().block_on(&runtime, test);
}

#[test]
fn a_push_past_its_ceiling_parks_the_delivery() {
    run(async {
        let mut answers = delivery();
        answers["report"]["status"] = json!("review");
        let (bridge, calls) = fake("publish_delivery", answers);
        let lane = reattached(&bridge).await;
        lane.poll().await;
        tokio::time::sleep(Duration::from_secs(331)).await;
        assert!(called(&calls, "release_and_emit"));
        assert!(calls.lock().is_ok_and(|log| log.iter().any(|c| c.contains("took more than 330 s"))));
        assert!(!called(&calls, "deliver_to_review_by_system"));
    });
}

#[test]
fn a_measure_past_its_ceiling_goes_to_review() {
    run(async {
        let (bridge, calls) = fake("measure_delivery_red", delivery());
        let lane = reattached(&bridge).await;
        lane.poll().await;
        assert_eq!(lane.measuring_ids(), ["t"]);
        tokio::time::sleep(Duration::from_secs(91 * 60)).await;
        assert!(called(&calls, "deliver_to_review_by_system"));
        assert!(lane.measuring_ids().is_empty());
    });
}

#[test]
fn a_node_that_never_answers_the_reattach_keeps_the_run_for_a_while() {
    run(async {
        let (bridge, _) = fake("read_run", json!({ "now": 0 }));
        let lane = RemoteNodeLane::new(Rc::new(bridge));
        let card = json!({ "id": "t", "projectId": "p", "status": "in_progress", "machineId": "m" });
        assert_eq!(lane.queue_after_restart(&card).await, Some(AfterRestart::Waiting));
    });
}
