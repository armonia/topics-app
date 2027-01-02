//! The mirrors a node still holds for cards closed here: the node is asked, since
//! the card names only its last run, on the machine it is on now.

use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_dispatcher::ports_remote::Bridge;
use topics_server_dispatcher::remote::{RemoteNodeLane, MIRRORS_ASKED_EVERY_MS, MIRRORS_CLOSED_PER_ASK};

#[derive(Default)]
struct Node {
    now: i64,
    /// `[runId, originTaskId]`.
    runs: Vec<[String; 2]>,
    asked: u32,
    closed: Vec<String>,
    /// The closing of this run is refused, of this other one never answered.
    refuses: &'static str,
    mute_on: &'static str,
}

/// A board with a finished, an archived and an open card, and one paired node.
fn board(runs: &[(&str, &str)]) -> (Bridge, Arc<Mutex<Node>>) {
    let runs = runs.iter().map(|(run, card)| [run.to_string(), card.to_string()]).collect();
    let node = Arc::new(Mutex::new(Node { runs, ..Default::default() }));
    let seen = node.clone();
    let bridge = Bridge::new(move |name, args| {
        let Ok(mut node) = seen.lock() else { return Value::Null };
        let ok = match name {
            "has_client" => json!(true),
            "now_ms" => json!(node.now),
            "mirroring_nodes" => json!(["pc"]),
            "base_url_of" | "token_of" => json!("x"),
            "get_task" => match args[0].as_str() {
                Some("finished") => json!({ "task": { "id": "finished", "status": "done" } }),
                Some("archived") => json!({ "task": { "id": "archived", "status": "review", "archived": true } }),
                Some("open") => json!({ "task": { "id": "open", "status": "review", "machineId": "elsewhere" } }),
                _ => Value::Null,
            },
            "open_runs" => {
                node.asked += 1;
                json!(node.runs.iter().map(|[run, card]| json!({ "runId": run, "originTaskId": card })).collect::<Vec<_>>())
            }
            "cancel_run" => {
                let run = args[0]["runId"].as_str().unwrap_or_default().to_string();
                if run == node.refuses {
                    return json!({ "err": { "node": true, "status": 409, "message": "a live card waits for it" } });
                }
                if run == node.mute_on {
                    return json!({ "err": { "message": "no road" } });
                }
                node.runs.retain(|[id, _]| *id != run);
                node.closed.push(run);
                Value::Null
            }
            _ => Value::Null,
        };
        json!({ "ok": ok })
    });
    (bridge, node)
}

/// One poll and the sweep it starts, without waiting for it.
async fn round(lane: &Rc<RemoteNodeLane>) {
    lane.poll().await;
    tokio::time::sleep(Duration::from_millis(1)).await;
}

fn run(test: impl std::future::Future<Output = ()>) {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build() else { panic!("no runtime") };
    tokio::task::LocalSet::new().block_on(&runtime, test);
}

fn read<T>(node: &Arc<Mutex<Node>>, what: impl Fn(&Node) -> T) -> T {
    let Ok(node) = node.lock() else { panic!("the fake node is poisoned") };
    what(&node)
}

fn set(node: &Arc<Mutex<Node>>, change: impl Fn(&mut Node)) {
    let Ok(mut node) = node.lock() else { panic!("the fake node is poisoned") };
    change(&mut node);
}

#[test]
fn only_the_mirrors_of_cards_closed_here_are_closed_on_the_node() {
    run(async {
        let (bridge, node) = board(&[("r1", "finished"), ("r2", "open"), ("r3", "of-another-board"), ("r4", "archived")]);
        let lane = RemoteNodeLane::new(Rc::new(bridge));
        round(&lane).await;
        assert_eq!(read(&node, |n| n.closed.clone()), ["r1", "r4"]);
    });
}

#[test]
fn the_node_is_asked_again_only_after_a_while() {
    run(async {
        let (bridge, node) = board(&[]);
        let lane = RemoteNodeLane::new(Rc::new(bridge));
        round(&lane).await;
        round(&lane).await;
        assert_eq!(read(&node, |n| n.asked), 1);
        set(&node, |n| n.now += MIRRORS_ASKED_EVERY_MS);
        round(&lane).await;
        assert_eq!(read(&node, |n| n.asked), 2);
    });
}

#[test]
fn a_few_are_closed_each_time_and_a_refused_one_takes_no_place() {
    run(async {
        let names: Vec<String> = (0..MIRRORS_CLOSED_PER_ASK + 2).map(|i| format!("r{i}")).collect();
        let runs: Vec<(&str, &str)> = names.iter().map(|run| (run.as_str(), "finished")).collect();
        let (bridge, node) = board(&runs);
        set(&node, |n| n.refuses = "r0");
        let lane = RemoteNodeLane::new(Rc::new(bridge));
        round(&lane).await;
        assert_eq!(read(&node, |n| n.closed.len()), MIRRORS_CLOSED_PER_ASK);
        set(&node, |n| n.now += MIRRORS_ASKED_EVERY_MS);
        round(&lane).await;
        assert_eq!(read(&node, |n| n.runs.clone()), [["r0".to_string(), "finished".to_string()]]);
    });
}

#[test]
fn a_node_that_stops_answering_is_left_for_the_next_time() {
    run(async {
        let (bridge, node) = board(&[("r1", "finished"), ("r2", "finished"), ("r3", "finished")]);
        set(&node, |n| n.mute_on = "r2");
        let lane = RemoteNodeLane::new(Rc::new(bridge));
        round(&lane).await;
        assert_eq!(read(&node, |n| n.closed.clone()), ["r1"]);
        set(&node, |n| {
            n.mute_on = "";
            n.now += MIRRORS_ASKED_EVERY_MS;
        });
        round(&lane).await;
        assert_eq!(read(&node, |n| n.closed.clone()), ["r1", "r2", "r3"]);
    });
}
