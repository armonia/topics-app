//! Runs the request flows over a scripted world read from standard input, one
//! JSON per line, for `parity/flow.test.ts`. Not a server, and no program runs.

use std::io::{BufRead, Write};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_landing::api::LandingTicket;
use topics_server_landing::flow::{Flow, LandRunOpts, LegRequest};
use topics_server_landing::ports::flow::ChecksLeg;
use topics_server_landing::ports::{BeforeMerge, Thrown};
use topics_server_landing::records::queue::LandingQueue;
use topics_server_landing::testing::flow::World;

fn opts(input: &Value) -> LandRunOpts {
    let recheck = input.get("recheck").map(|answer| {
        let answer = answer.clone();
        Arc::new(
            move |_: Option<&str>| match answer.get("throw").and_then(Value::as_str) {
                Some(error) => Err(Thrown(error.to_owned())),
                None => Ok(answer.as_str().map(str::to_owned)),
            },
        ) as BeforeMerge
    });
    LandRunOpts {
        force: input["force"] == true,
        no_realign: input["noRealign"] == true,
        recheck,
        signer: input["signer"].as_str().map(str::to_owned),
    }
}

fn ticket(ticket: Option<&LandingTicket>) -> Value {
    ticket.map_or(Value::Null, |t| json!({ "phase": t.phase, "outcome": t.outcome, "reason": t.reason, "error": t.error, "ahead": t.ahead }))
}

fn leg(leg: Option<ChecksLeg>) -> Value {
    match leg {
        None => Value::Null,
        Some(ChecksLeg::Pending) => json!({ "pending": true }),
        Some(ChecksLeg::Interrupted(_)) => json!({ "interrupted": true }),
        Some(ChecksLeg::Verdict(v)) => json!({ "ok": v.ok, "comment": v.comment }),
    }
}

fn run(flow: &Arc<Flow>, world: &Arc<World>, input: &Value) -> Result<Value, String> {
    let task = input["script"]["task"]["id"].as_str().unwrap_or("t1");
    let project = input["script"]["task"]["projectId"]
        .as_str()
        .unwrap_or("p1");
    let body = || input["body"].as_object().cloned().unwrap_or_default();
    Ok(match input["op"].as_str().unwrap_or("") {
        "land" => {
            let done = flow.land_task(project, task, opts(input))?;
            json!({ "outcome": done.outcome, "reason": done.reason })
        }
        "enqueue" => {
            flow.enqueue_land(project, task, opts(input));
            ticket(flow.landings().when_settled(task).as_ref())
        }
        "onDone" => {
            let asked =
                flow.enqueue_land_on_done(project, task, input["branch"].as_str().unwrap_or(""));
            if asked.is_some() {
                ticket(flow.landings().when_settled(task).as_ref())
            } else {
                Value::Null
            }
        }
        "unmeasured" => json!([
            flow.unmeasured_stop(project, task, input["force"] == true),
            flow.repairs_main_ci(task)
        ]),
        "holdDone" => json!(flow.hold_done_for_silent_ci(project, task)),
        "liveness" => {
            let live = flow.card_turn_is_live(&world.task());
            flow.after_delivery(project, task)?;
            let closed = world
                .calls()
                .iter()
                .filter(|c| c[0] == "finishAttempt")
                .count();
            json!([live, closed, flow.running_attempts(task).len()])
        }
        "cut" => json!(flow.cut_live_turn(&world.task(), "why", "superseded")),
        "sweep" => json!(flow.sweep_auto_land()?),
        "green" => {
            flow.start_scheduled_pass_on_green(&world.task());
            Value::Null
        }
        "checks" => {
            let mut request = LegRequest::new(task, project, 1);
            request.fresh = input["fresh"] == true;
            let first = leg(flow.run_checks_gate(&request));
            if input["twice"] == true {
                json!([first, leg(flow.run_checks_gate(&request))])
            } else {
                first
            }
        }
        "remember" => {
            flow.remember_delivery(task, input["pathname"].as_str().unwrap_or(""), body());
            flow.settle_delivery(task);
            Value::Null
        }
        "resume" => {
            flow.resume_pending_deliveries();
            Value::Null
        }
        "chat" => {
            flow.tell_chat_about_checks_wait(
                "topic:abcd",
                input["topic"].as_str(),
                task,
                project,
                Some(&world.task()),
            );
            Value::Null
        }
        other => return Err(format!("unknown op {other}")),
    })
}

fn answer(input: &Value) -> Value {
    let world = match World::new(&input["script"]) {
        Ok(world) => world,
        Err(error) => return json!({ "broken": error.to_string() }),
    };
    for row in input["pending"].as_array().into_iter().flatten() {
        let text = |f: &str| row[f].as_str().map(str::to_owned);
        flow_seed(
            &world,
            text("task").unwrap_or_default(),
            text("pathname").unwrap_or_default(),
            &row["body"],
            text("commit"),
            row["rounds"].as_i64().unwrap_or(0),
        );
    }
    let flow = world.flow(World::quick(), LandingQueue::default());
    let mut out = match run(&flow, &world, input) {
        Ok(value) => json!({ "value": value }),
        Err(error) => json!({ "error": error }),
    };
    // The lands the case queued run on their own thread.
    let task = input["script"]["task"]["id"].as_str().unwrap_or("t1");
    flow.landings().when_settled(task);
    world.run_later();
    flow.landings().when_settled(task);
    out["calls"] = Value::Array(world.calls());
    out["task"] = world.task();
    out["pendingRows"] =
        Value::Array(world.sql("SELECT task_id, commit_sha, rounds FROM pending_deliveries"));
    out
}

fn flow_seed(
    world: &Arc<World>,
    task: String,
    pathname: String,
    body: &Value,
    commit: Option<String>,
    rounds: i64,
) {
    use topics_server_landing::ports::flow::FlowStore;
    world.with(&mut |db| {
        let _ = db.execute(
            "INSERT INTO pending_deliveries (task_id, pathname, body_json, commit_sha, created_at, rounds) VALUES (?, ?, ?, ?, '', ?)",
            topics_server_core::rusqlite::params![task, pathname, body.to_string(), commit, rounds],
        );
    });
}

fn main() {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(input) => answer(&input),
            Err(error) => json!({ "broken": error.to_string() }),
        };
        if writeln!(out, "{reply}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
