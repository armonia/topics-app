//! @covers GUEST-15
//!
//! The authority of a delegated card that runs on another computer: at the
//! launch, at every round of the poll, and when this server comes back.

use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_dispatcher::ports_remote::Bridge;
use topics_server_dispatcher::remote::{AfterRestart, LaunchSettings, RemoteNodeLane};

const NO_LONGER_VALID: &str = "Delegated start authorization is no longer valid.";

type Calls = Arc<Mutex<Vec<(String, Vec<Value>)>>>;

struct Node {
    lane: Rc<RemoteNodeLane>,
    calls: Calls,
    /// While false the server finds no live policy.
    granted: Arc<AtomicBool>,
}

fn card() -> Value {
    json!({ "id": "t", "projectId": "p", "status": "in_progress", "machineId": "m", "dispatchState": "working", "delegatedStartCapabilityId": "cap" })
}

/// One delegated card on node `m`; `policy` is what the server finds while
/// granted, `begun` the answer of the audit row.
fn node(policy: Value, begun: Value) -> Node {
    let (calls, granted) = (Calls::default(), Arc::new(AtomicBool::new(true)));
    let (seen, live) = (calls.clone(), granted.clone());
    let slots = Mutex::new(Vec::<Value>::new());
    let bridge = Bridge::new(move |name, args| {
        seen.lock().unwrap().push((name.to_string(), args.clone()));
        let mut slots = slots.lock().unwrap();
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
            "get_task" => json!({ "task": card(), "comments": [] }),
            "node_run_of" => json!("r"),
            "base_url_of" | "token_of" | "delegated_token_of" => json!("x"),
            "origin_url_of" => json!("git@example.com:team/repo.git"),
            "now_ms" | "wall_ms" => json!(0),
            "delegated_policy_for_task" if live.load(Ordering::SeqCst) => policy.clone(),
            "record_delegated_phase" => begun.clone(),
            "set_dispatch_state" | "release_and_emit" => card(),
            "read_run" => json!({ "status": "in_progress", "comments": [] }),
            _ => Value::Null,
        };
        json!({ "ok": ok })
    });
    Node { lane: RemoteNodeLane::new(Rc::new(bridge)), calls, granted }
}

impl Node {
    fn asked(&self, name: &str) -> Vec<Vec<Value>> {
        self.calls.lock().unwrap().iter().filter(|(n, _)| n == name).map(|(_, args)| args.clone()).collect()
    }

    /// Why the card left its run, and that it was not queued again.
    fn released(&self) -> Vec<String> {
        let released = self.asked("release_and_emit");
        assert!(released.iter().all(|args| args[0]["requeue"] == false), "{released:?}");
        released.iter().map(|args| args[0]["reason"].as_str().unwrap_or("").to_string()).collect()
    }
}

fn policy() -> Value {
    json!({ "id": "cap", "machineId": "m", "repositoryKey": "example.com/team/repo", "model": "a", "effort": "low", "maxDurationMinutes": 30, "maxAttempts": 1, "fanout": 1 })
}

fn run(test: impl std::future::Future<Output = ()>) {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap();
    tokio::task::LocalSet::new().block_on(&runtime, test);
}

#[test]
fn a_remote_launch_without_its_authority_creates_no_run() {
    let changed = |key: &str, value: &str| {
        let mut policy = policy();
        policy[key] = json!(value);
        policy
    };
    let cases = [
        (Value::Null, json!(1), NO_LONGER_VALID),
        (changed("id", "cap-2"), json!(1), NO_LONGER_VALID),
        (changed("machineId", "m-2"), json!(1), NO_LONGER_VALID),
        // Revoked between the check and the audit row.
        (policy(), json!(false), "Delegated dispatch authorization could not be persisted."),
    ];
    for (policy, begun, reason) in cases {
        run(async {
            let node = node(policy, begun);
            let settings = LaunchSettings { effort: "low".into(), model: None, timeout_min: 30.0 };
            node.lane.remote_launch("t", settings).expect("a card of the node").await.unwrap();
            assert_eq!(node.released(), [reason]);
            assert!(node.asked("create_run").is_empty() && node.asked("begin_run").is_empty(), "{reason}");
        });
    }
}

#[test]
fn a_remote_run_whose_authority_ends_is_cancelled_at_the_next_round() {
    run(async {
        let node = node(policy(), json!(1));
        assert_eq!(node.lane.queue_after_restart(&card()).await, Some(AfterRestart::Reattached));
        node.lane.poll().await;
        assert!(node.asked("cancel_run").is_empty() && node.released().is_empty(), "a live authority goes on");

        node.granted.store(false, Ordering::SeqCst);
        node.lane.poll().await;
        assert_eq!(node.asked("cancel_run").len(), 1);
        assert_eq!(node.asked("cancel_run")[0][0]["runId"], "r");
        assert_eq!(node.released(), ["Delegated start authorization was revoked."]);
    });
}

#[test]
fn a_restart_reattaches_no_remote_run_without_its_authority() {
    run(async {
        let node = node(Value::Null, json!(1));
        assert_eq!(node.lane.queue_after_restart(&card()).await, Some(AfterRestart::Requeued));
        assert_eq!(node.released(), [NO_LONGER_VALID]);
        assert!(node.asked("read_run").is_empty() && node.asked("begin_run").is_empty());
    });
}
