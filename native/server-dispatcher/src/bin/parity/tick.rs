//! Dispatch passes over a board where every rule and host behind a port answers
//! with Bun's own function (`parity/tick.ts`), the rows read back.
//! `tick.run` takes `{ settings, globalCap, cards, comments, steps }`.

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::task::LocalSet;
use topics_server_dispatcher::engine::Engine;
use topics_server_dispatcher::fake::{Fake, FakeRules};
use topics_server_dispatcher::ports_remote::Bridge;
use topics_server_dispatcher::ports_tick::FakeMachine;

use super::{ask, Answer};

/// What the test lists in `rules` is asked to it; the rest keeps the fake's own.
fn set_up(args: &Value) -> Arc<Fake> {
    let fake = Fake::new();
    let known: Vec<String> = args["rules"].as_array().into_iter().flatten().filter_map(|r| r.as_str().map(str::to_string)).collect();
    if let Ok(mut rules) = fake.other::<FakeRules>().0.lock() {
        *rules = Some(Arc::new(move |name: &str, args: Value| known.iter().any(|k| k == name || (k == "node" && name.starts_with("node."))).then(|| ask(name, &args))));
    }
    {
        let mut state = fake.state();
        if let (Some(settings), Some(patch)) = (state.board_settings.as_object_mut(), args["settings"].as_object()) {
            settings.extend(patch.clone());
        }
        if args["globalCap"].is_object() {
            state.global_cap = args["globalCap"].clone();
        }
        for (id, thread) in args["comments"].as_object().into_iter().flatten() {
            state.comments.insert(id.clone(), thread.as_array().cloned().unwrap_or_default());
        }
    }
    for card in args["cards"].as_array().into_iter().flatten() {
        let id = card["id"].as_str().unwrap_or_default();
        fake.add_card(id, "p", card["extra"].clone());
    }
    let machine = fake.other::<FakeMachine>();
    let mut readings = machine.readings();
    if args["capacity"].is_object() {
        readings.capacity = Some(args["capacity"].clone());
    }
    if args["machines"].is_array() {
        readings.machines = args["machines"].as_array().cloned();
    }
    if args["node"].as_bool() == Some(true) {
        // The bridge holds the hook, not the fake: no cycle of references.
        let rules = fake.other::<FakeRules>();
        readings.node = Some(Arc::new(Bridge::new(move |name, args| {
            let rule = rules.0.lock().ok().and_then(|r| r.clone());
            rule.and_then(|rule| rule(&format!("node.{name}"), json!(args))).unwrap_or_else(|| json!({ "ok": null }))
        })));
    }
    drop(readings);
    fake
}

async fn settle() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

pub async fn call(name: &str, args: &Value) -> Answer {
    if name != "run" {
        return None;
    }
    let fake = set_up(args);
    let order: Vec<String> = fake.state().cards.keys().cloned().collect();
    let local = LocalSet::new();
    local
        .run_until(async {
            let engine = Engine::new(fake.clone());
            for _ in 0..args["ticks"].as_u64().unwrap_or(1) {
                // The test changes its world between two passes.
                ask("beforeTick", &json!([]));
                engine.tick("p").await;
                settle().await;
            }
        })
        .await;
    let state = fake.state();
    let rows: Vec<Value> = order
        .iter()
        .map(|id| {
            let card = &state.cards[id];
            let comments: Vec<Value> = state.comments.get(id).into_iter().flatten().map(|c| c["content"].clone()).collect();
            json!({
                "id": id,
                "status": card["status"],
                "attempts": card["dispatchAttempts"],
                "chip": card["dispatchState"],
                "error": card["dispatchError"],
                "machine": card["machineId"],
                "bound": !card["assignedTopicId"].is_null(),
                "comments": comments,
            })
        })
        .collect();
    Some(Ok(json!({
        "cards": rows,
        "logs": state.logs,
        "turns": state.turns.len(),
        "nightMode": state.board_settings["nightMode"],
    })))
}
