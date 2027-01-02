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
            "plant_branch" => json!({ "planted": true, "commit": "c", "commitCount": answers["commits"].as_i64().unwrap_or(1) }),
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

/// An empty branch, and the closing words of the session.
fn empty_delivery(words: &str) -> Value {
    let mut answers = delivery();
    answers["commits"] = json!(0);
    answers["report"]["comments"] = json!([{ "id": "1", "author": "agent", "kind": "delivery", "content": words }]);
    answers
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

/// The delivery of card 33d74061, 25/12/2026, which sat in review for a week.
const WAITING_DELIVERY: &str = "Il conflitto con `main` è risolto, ma non c'è codice nuovo da consegnare: il ramo `claude/card-33d74061-547a-e5vb7z` ora coincide con `main` (`5e5eaa1`). La migrazione non è partita, perché la nuova UI non è ancora in `main`.

**Per la board**
- **Consegna vuota:** se per la review serve una differenza rispetto a `main`, qui non la troverà. La card va rimessa in attesa.
- **PR #338:** la bozza aperta dalla board punta ancora al ramo vecchio. Si può chiudere, perché non contiene niente che manchi a `main`.";

/// @covers KANBAN-CLOUD-WAIT-01
#[test]
fn an_empty_branch_whose_delivery_asks_to_wait_goes_back_to_waiting() {
    run(async {
        let (bridge, calls) = fake("", empty_delivery(WAITING_DELIVERY));
        reattached(&bridge).await.poll().await;
        let waits = calls.lock().map(|log| log.iter().filter(|c| c.starts_with("defer_wait")).cloned().collect::<Vec<_>>()).unwrap_or_default();
        assert_eq!(waits.len(), 1);
        assert!(waits[0].contains("la nuova UI non è ancora in `main`"), "{}", waits[0]);
        assert!(called(&calls, "set_delivery_branch") && called(&calls, "close_node_run"));
        // Recorded, the commit of main would close the card as landed when it wakes.
        assert!(!called(&calls, "record_delivery") && !called(&calls, "deliver_to_review_by_system"));
    });
}

/// @covers KANBAN-CLOUD-WAIT-01
#[test]
fn an_empty_branch_with_a_result_to_read_goes_to_review() {
    for words in [
        "**Cosa e perché** Analisi: il consumo viene dal ciclo delle anteprime, nessun codice da cambiare.",
        "La cura è già su main: la card non va rimessa in attesa.",
        "Niente da fare qui. La card va chiusa, oppure va rimessa in attesa.",
    ] {
        run(async {
            let (bridge, calls) = fake("", empty_delivery(words));
            reattached(&bridge).await.poll().await;
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert!(called(&calls, "deliver_to_review_by_system") && !called(&calls, "defer_wait"), "{words}");
        });
    }
}

#[test]
fn a_branch_with_commits_goes_to_review_whatever_it_says() {
    run(async {
        let mut answers = empty_delivery(WAITING_DELIVERY);
        answers["commits"] = json!(2);
        let (bridge, calls) = fake("", answers);
        reattached(&bridge).await.poll().await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(called(&calls, "deliver_to_review_by_system") && !called(&calls, "defer_wait"));
    });
}
