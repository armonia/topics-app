//! Drives the remote lane from `parity-remote.test.ts` over stdio. One
//! `{"op","args"}` line in; while it runs, every port call goes out as
//! `{"port","args"}` and its answer comes back as one line; then `{"done":..}`.

use std::io::{BufRead, Write};
use std::rc::Rc;

use serde_json::{json, Value};
use topics_server_dispatcher::ports_remote::{Bridge, RemoteNodeHost};
use topics_server_dispatcher::remote::{AfterRestart, LaunchSettings, RemoteNodeLane, SweepVerdict};

fn read_line() -> Option<Value> {
    let mut line = String::new();
    match std::io::stdin().lock().read_line(&mut line) {
        Ok(n) if n > 0 => serde_json::from_str(&line).ok(),
        _ => None,
    }
}

fn write_line(value: &Value) {
    let mut out = std::io::stdout().lock();
    // A closed pipe ends the next read.
    let _ = writeln!(out, "{value}").and_then(|()| out.flush());
}

async fn run(bridge: &Bridge, lane: &Rc<RemoteNodeLane>, op: &str, args: &Value) -> Value {
    let id = args.get(0).and_then(Value::as_str).unwrap_or_default();
    let card = || bridge.get_task(id).and_then(|g| g.get("task").cloned()).unwrap_or(Value::Null);
    let slot = || bridge.slot(id).unwrap_or(Value::Null);
    match op {
        "launch" => {
            let settings = args.get(1).cloned().unwrap_or_default();
            let settings = LaunchSettings {
                effort: settings["effort"].as_str().unwrap_or_default().to_owned(),
                model: settings["model"].as_str().map(str::to_owned),
                timeout_min: settings["timeoutMin"].as_f64().unwrap_or(0.0),
            };
            match lane.remote_launch(id, settings) {
                None => json!("local"),
                Some(launch) => match launch.await {
                    Ok(()) => json!("done"),
                    Err(err) => json!(format!("error: {}", err.message)),
                },
            }
        }
        "poll" => {
            lane.poll().await;
            Value::Null
        }
        "after_restart" => match lane.queue_after_restart(&card()).await {
            None => Value::Null,
            Some(AfterRestart::Requeued) => json!(true),
            Some(AfterRestart::LeftAlone) => json!(false),
            Some(AfterRestart::Reattached) => json!("reattached"),
            Some(AfterRestart::Waiting) => json!("waiting"),
        },
        "cancel" => json!(lane.cancel_task(id).await),
        "park" => json!(lane.park_run(id, args.get(1).and_then(Value::as_str).unwrap_or_default()).await),
        "retire_previous" => json!(lane.retire_previous_run(&card()).await),
        "bury" => {
            lane.bury_run(id, &slot()["node"]);
            Value::Null
        }
        "sweep" => {
            let slot = slot();
            json!(match lane.sweep_verdict(slot["sessionKey"].as_str().unwrap_or_default(), slot.get("node")) {
                SweepVerdict::Local => "local",
                SweepVerdict::Wait => "wait",
                SweepVerdict::Bury => "bury",
            })
        }
        "runs_on" => json!(lane.runs_on(id)),
        "launches" => json!(lane.launches_in_flight()),
        "measuring" => json!(lane.measuring_ids()),
        _ => json!("unknown op"),
    }
}

fn main() -> std::io::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build()?;
    let local = tokio::task::LocalSet::new();
    let bridge = Bridge::new(|name, args| {
        write_line(&json!({ "port": name, "args": args }));
        read_line().unwrap_or_default()
    });
    let mut lane = RemoteNodeLane::new(Rc::new(bridge.clone()));
    while let Some(request) = read_line() {
        let op = request["op"].as_str().unwrap_or_default();
        if op == "reset" {
            lane = RemoteNodeLane::new(Rc::new(bridge.clone()));
            write_line(&json!({ "done": null }));
            continue;
        }
        let done = local.block_on(&runtime, async {
            let done = run(&bridge, &lane, op, &request["args"]).await;
            // Let the detached work (measure, mirror sweep, hooks) finish.
            for _ in 0..200 {
                tokio::task::yield_now().await;
            }
            done
        });
        write_line(&json!({ "done": done }));
    }
    Ok(())
}
