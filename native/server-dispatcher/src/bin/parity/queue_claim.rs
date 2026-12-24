//! One dispatch pass over a board on the fake ports, the rows read back.
//! `queue_claim.run` takes `{ settings, globalCap, cards, machine, ticks }`.

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::task::LocalSet;
use topics_server_dispatcher::engine::Engine;
use topics_server_dispatcher::fake::Fake;
use topics_server_dispatcher::ports_tick::FakeMachine;

use super::Answer;

fn set_up(args: &Value) -> Arc<Fake> {
    let fake = Fake::new();
    {
        let mut state = fake.state();
        if let (Some(settings), Some(patch)) = (state.board_settings.as_object_mut(), args["settings"].as_object()) {
            settings.extend(patch.clone());
        }
        if args["globalCap"].is_object() {
            state.global_cap = args["globalCap"].clone();
        }
    }
    for card in args["cards"].as_array().into_iter().flatten() {
        let id = card["id"].as_str().unwrap_or_default();
        fake.add_card(id, "p", card["extra"].clone());
    }
    let machine = fake.other::<FakeMachine>();
    let mut readings = machine.readings();
    let given = &args["machine"];
    let some = |key: &str| Some(given[key].clone()).filter(|v| !v.is_null());
    readings.floor = some("floor");
    readings.own_load = some("ownLoad");
    readings.capacity = some("capacity");
    readings.checks_running = given["checksRunning"].as_u64().map(|n| n as u32);
    readings.unresolved_project = given["unresolved"].as_bool() == Some(true);
    drop(readings);
    fake
}

pub async fn call(name: &str, args: &Value) -> Answer {
    if name != "run" {
        return None;
    }
    let fake = set_up(args);
    let ticks = args["ticks"].as_u64().unwrap_or(1);
    let order: Vec<String> = fake.state().cards.keys().cloned().collect();
    let local = LocalSet::new();
    local
        .run_until(async {
            let engine = Engine::new(fake.clone());
            if let Some(reason) = args["draining"].as_str() {
                engine.core.shared.borrow_mut().draining = Some(reason.to_string());
            }
            for _ in 0..ticks {
                engine.tick("p").await;
                for _ in 0..10 {
                    tokio::task::yield_now().await;
                }
            }
        })
        .await;
    let state = fake.state();
    let rows: Vec<Value> = order
        .iter()
        .map(|id| {
            let card = &state.cards[id];
            let claimed = card["status"] == "in_progress";
            let comments: Vec<Value> = state.comments.get(id).into_iter().flatten().map(|c| c["content"].clone()).collect();
            json!({
                "id": id,
                "status": card["status"],
                "attempts": card["dispatchAttempts"],
                // The chip of a claimed card belongs to the launch, not to this part.
                "chip": if claimed { Value::Null } else { card["dispatchState"].clone() },
                "error": if claimed { Value::Null } else { card["dispatchError"].clone() },
                "comments": comments,
            })
        })
        .collect();
    Some(Ok(json!({ "cards": rows })))
}
