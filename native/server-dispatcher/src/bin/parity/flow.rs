//! The engine on the fake ports, driven step by step by `parity/flow.ts`:
//! launch, fan-out, turn end, board events, usage ledger and engine fallback.
//! `flow.run` answers every write and side effect in order, plus the final rows.

use std::rc::Rc;
use std::sync::{Arc, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::task::LocalSet;
use topics_server_dispatcher::api::Wait;
use topics_server_dispatcher::engine::Engine;
use topics_server_dispatcher::fake::Fake;
use topics_server_dispatcher::ports::{ResolvedProject, TaskStore};
use topics_server_dispatcher::ports_fallback::fake_impl::FallbackData;
use topics_server_dispatcher::ports_fanout::fake_impl::AttemptData;
use topics_server_dispatcher::types::{Pending, PlanWait};

use super::Answer;

fn text(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn opt<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn set_up(args: &Value) -> Arc<Fake> {
    let fake = Fake::new();
    {
        let mut state = fake.state();
        state.script = args["script"].clone();
        if let (Some(settings), Some(patch)) = (state.board_settings.as_object_mut(), args["settings"].as_object()) {
            settings.extend(patch.clone());
        }
    }
    for card in args["cards"].as_array().into_iter().flatten() {
        fake.add_card(&text(card, "id"), opt(card, "projectId").unwrap_or("p"), card["extra"].clone());
    }
    for (id, thread) in args["comments"].as_object().into_iter().flatten() {
        fake.state().comments.insert(id.clone(), thread.as_array().cloned().unwrap_or_default());
    }
    let attempts = fake.other::<AttemptData>();
    attempts.rows.lock().unwrap_or_else(PoisonError::into_inner).extend(args["attempts"].as_array().cloned().unwrap_or_default());
    let moves = fake.other::<FallbackData>();
    for (id, entry) in args["moves"].as_object().into_iter().flatten() {
        moves.moves.lock().unwrap_or_else(PoisonError::into_inner).insert(id.clone(), entry.clone());
    }
    for (key, hold) in args["holds"].as_object().into_iter().flatten() {
        fake.set_hold(key, hold.clone());
    }
    fake
}

async fn drain() {
    tokio::time::sleep(Duration::from_millis(30)).await;
}

fn card(fake: &Fake, id: &str) -> Value {
    fake.get(id, None).ok().flatten().map(|f| f["task"].clone()).unwrap_or(Value::Null)
}

async fn step(engine: &Rc<Engine>, fake: &Arc<Fake>, s: &Value) -> Value {
    let id = text(s, "id");
    let resolved = || ResolvedProject {
        path: opt(&s["resolved"], "path").unwrap_or("/repo").to_string(),
        project_store_id: s["resolved"].get("projectStoreId").map_or(Some("store".to_string()), |v| v.as_str().map(str::to_string)),
    };
    match text(s, "op").as_str() {
        "launch" => {
            tokio::task::spawn_local(engine.launch(&id, s["settings"].clone(), resolved()));
        }
        "fanout" => {
            let n = s["n"].as_u64().unwrap_or(2) as u32;
            tokio::task::spawn_local(engine.launch_fan_out(&id, n, s["settings"].clone(), resolved()));
        }
        "orphan" => {
            tokio::task::spawn_local(engine.recover_orphaned_fan_out(&id));
        }
        "turnEnd" => {
            let end = s.get("end").filter(|e| !e.is_null()).cloned();
            engine.on_turn_end(&id, s["turnMs"].as_i64(), end, s["after"].as_bool() == Some(true));
        }
        "settleStranded" => engine.settle_stranded_review_chip(&card(fake, &id)),
        "pending" => {
            let messages = s["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|m| Pending {
                    text: text(m, "text"),
                    at: m["at"].as_i64().unwrap_or(0),
                    comment_ids: m["commentIds"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect(),
                })
                .collect();
            engine.core.pending_resume.borrow_mut().insert(id, messages);
        }
        "flight" => {
            engine.begin_run(&id, &text(s, "session"));
        }
        "enterTodo" => engine.on_enter_todo(opt(s, "project").unwrap_or("p"), &id),
        "leaveTodo" => engine.on_leave_todo(&id),
        "defer" => {
            let mail = s["mail"].as_array().map(|m| (m.first().and_then(Value::as_str).unwrap_or("").into(), m.get(1).and_then(Value::as_str).unwrap_or("").into()));
            let wait = Wait {
                reason: text(s, "reason"),
                minutes: s["minutes"].as_f64(),
                by_machine: s["byMachine"].as_bool() == Some(true),
                mail,
                until_task_id: opt(s, "untilTaskId").map(str::to_string),
            };
            return match engine.defer_wait(&id, wait) {
                Ok(card) => json!({ "ok": card }),
                Err(error) => json!({ "err": error.message }),
            };
        }
        "blockerDone" => engine.on_blocker_done(&id),
        "markInterrupted" => return json!(engine.mark_interrupted(&text(s, "by"))),
        "cancel" => return json!(engine.cancel_delegated_task(&card(fake, &id), &text(s, "outcome")).await),
        "revoke" => return json!(engine.revoke_delegated_capability(&text(s, "capability")).await),
        "shutdown" => engine.shutdown(),
        "night" => return serde_json::to_value(engine.night_status(opt(s, "project").unwrap_or("p"))).unwrap_or_default(),
        "anchor" => return json!(engine.anchor_usage(&id, &text(s, "session"), opt(s, "model"))),
        "book" => engine.book_usage_floor(&id, &text(s, "session"), opt(s, "model")),
        "recordMs" => {
            let t0 = engine.clock() - s["ago"].as_i64().unwrap_or(0);
            engine.record_turn_ms(&id, t0);
        }
        "forget" => engine.forget_usage(&id),
        "startLive" => {
            let session = text(s, "session");
            let usage0 = engine.session_usage(&session);
            let t0 = engine.clock();
            engine.start_live_turn(&card(fake, &id), &session, t0, usage0, opt(s, "model"));
        }
        "endLive" => engine.end_live_turn(&id),
        "retryWait" => engine.broadcast_retry_wait(&card(fake, &id), &s["wait"]),
        "machineBlock" => return json!(engine.current_machine_block()),
        "noteBlock" => {
            let block = (text(s, "key"), text(s, "reason"));
            engine.note_current_machine_block(&card(fake, &id), &block);
        }
        "onWall" => {
            let w = &s["wait"];
            let wait = PlanWait {
                until_ms: w["untilMs"].as_i64(),
                reason: text(w, "reason"),
                asks_a_person: false,
                slot: None,
                provider: text(w, "provider"),
                brake: w["brake"].as_bool() == Some(true),
            };
            return json!(engine.on_wall(&card(fake, &id), &wait));
        }
        "giveBack" => {
            let todos: Vec<Value> = s["ids"].as_array().into_iter().flatten().filter_map(Value::as_str).map(|id| card(fake, id)).collect();
            engine.give_back(&todos);
        }
        "setHold" => fake.set_hold(&text(s, "key"), s["hold"].clone()),
        "clearHold" => {
            fake.state().holds.remove(&text(s, "key"));
        }
        "script" => {
            let mut state = fake.state();
            if let (Some(script), Some(patch)) = (state.script.as_object_mut(), s["patch"].as_object()) {
                script.extend(patch.clone());
            }
        }
        "cardPatch" => {
            let _ = fake.update(json!({ "taskId": id, "patch": s["patch"] }));
            fake.state().calls.pop();
        }
        other => return json!(format!("unknown step {other}")),
    }
    Value::Null
}

pub async fn call(name: &str, args: &Value) -> Answer {
    if name != "run" {
        return None;
    }
    let fake = set_up(args);
    let mut returns = Vec::new();
    LocalSet::new()
        .run_until(async {
            let engine = Engine::new(fake.clone());
            for s in args["steps"].as_array().into_iter().flatten() {
                returns.push(step(&engine, &fake, s).await);
                drain().await;
            }
        })
        .await;
    let attempts = fake.attempts();
    let state = fake.state();
    let cards: serde_json::Map<String, Value> = state.cards.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    let comments: serde_json::Map<String, Value> = state.comments.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    Some(Ok(json!({ "calls": state.calls, "cards": cards, "comments": comments, "attempts": attempts, "returns": returns })))
}
