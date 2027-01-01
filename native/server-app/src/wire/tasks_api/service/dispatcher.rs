//! `services/task-dispatcher.ts`: the engine of the dispatcher area, taken from
//! the registry at each call. Without one `host_has("dispatcher")` is `false`
//! and the routes call none of these; each still says so if it is reached.

use serde_json::{json, Value};
use topics_server_dispatcher::api::{Dispatch, Resume, Wait};
use topics_server_dispatcher::engine::Handle;
use topics_server_tasks_api::{Answer, PortError};

use super::super::{arg, not_wired, Env};

pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    let method = name.strip_prefix("dispatcher_")?;
    Some(match env.app.services.find::<Handle>() {
        Some(dispatcher) => live(&dispatcher, method, args),
        None => absent(method, args),
    })
}

/// What Bun does without a dispatcher.
fn absent(method: &str, args: &[Value]) -> Answer {
    let card = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or("?");
    match method {
        // Fire-and-forget: the card is already written, only nobody will run it.
        "on_enter_todo" => {
            eprintln!("[tasks] not wired: server-dispatcher::engine::Handle (card {} is queued, nothing will launch it)", card(1));
            Ok(Value::Null)
        }
        // The answer is on its row: whoever starts the card again hands it over.
        "deliver_answers" => Ok(Value::Null),
        // `dispatcher?.x?.() ?? null`: Bun's own answer without a dispatcher.
        "on_leave_todo" | "on_blocker_done" | "on_enter_review" | "dispatch_work" | "memory_queue_snapshot" | "night_status" | "admission_holds" | "heat_holds" | "start_anyway" => {
            eprintln!("[tasks] not wired: server-dispatcher::engine::Handle ({method})");
            Ok(Value::Null)
        }
        _ => Err(not_wired(&format!("server-dispatcher::engine::Handle ({method})"))),
    }
}

/// A refusal of the card service that crossed the dispatcher, with the code its status comes from.
fn service_error(error: topics_server_dispatcher::ports::PortError) -> PortError {
    let name = match error.code.as_deref() {
        None => "Error",
        Some("database") => "SQLiteError",
        Some(_) => "TaskServiceError",
    };
    PortError { name: name.into(), message: error.message, code: error.code, status: None }
}

fn live(dispatcher: &Handle, method: &str, args: &[Value]) -> Answer {
    let text = |i: usize| arg(args, i).as_str().unwrap_or("");
    Ok(match method {
        "on_enter_todo" => {
            dispatcher.on_enter_todo(text(0), text(1));
            Value::Null
        }
        "on_leave_todo" => {
            dispatcher.on_leave_todo(text(0));
            Value::Null
        }
        "on_enter_review" => {
            dispatcher.on_enter_review(text(0));
            Value::Null
        }
        "on_blocker_done" => {
            dispatcher.on_blocker_done(text(0));
            Value::Null
        }
        "cancel_remote_run" => {
            // Posted at the call, as `resume`.
            drop(dispatcher.cancel_taken_run(text(0)));
            Value::Null
        }
        "resume" => {
            // Posted at the call: the turn runs on the dispatcher's thread, nobody waits.
            drop(dispatcher.resume(text(0), text(1), resume_options(arg(args, 2))));
            Value::Null
        }
        "deliver_answers" => {
            // As `resume`: posted at the call.
            drop(dispatcher.deliver_answers(text(0)));
            Value::Null
        }
        "defer_wait" => dispatcher.defer_wait_coded(text(0), wait_of(args)).map_err(service_error)?,
        "busy_count" => json!(dispatcher.busy_count()),
        "admission_preview" => json!(dispatcher.admission_preview(arg(args, 0).as_str())),
        "node_status" => Value::Array(dispatcher.node_status()),
        "node_run_doing" => dispatcher.node_run_doing(text(0)).unwrap_or(Value::Null),
        "dispatch_work" => dispatcher.dispatch_work(),
        "memory_queue_snapshot" => dispatcher.memory_queue_snapshot(),
        "night_status" => serde_json::to_value(dispatcher.night_status(text(0))).map_err(|e| PortError::new(e.to_string()))?,
        "admission_holds" => serde_json::to_value(dispatcher.admission_holds()).map_err(|e| PortError::new(e.to_string()))?,
        "heat_holds" => json!(dispatcher.heat_holds()),
        "start_anyway" => {
            let runtime = tokio::runtime::Handle::try_current().map_err(|e| PortError::new(e.to_string()))?;
            let answer = runtime.block_on(dispatcher.start_anyway(text(0), text(1)));
            serde_json::to_value(answer).map_err(|e| PortError::new(e.to_string()))?
        }
        _ => return Err(not_wired(&format!("server-dispatcher::{method}"))),
    })
}

/// `{ commentIds?, origin }` as the routes pass it.
fn resume_options(raw: &Value) -> Resume {
    Resume {
        comment_ids: raw["commentIds"].as_array().into_iter().flatten().filter_map(|i| i.as_str().map(String::from)).collect(),
        from_person: raw["origin"]["kind"] == json!("person"),
    }
}

/// `(taskId, reason, minutes, by, {until, waitId}?, untilTaskId?)`.
fn wait_of(args: &[Value]) -> Wait {
    let deadline = arg(args, 4);
    Wait {
        reason: arg(args, 1).as_str().unwrap_or("").to_string(),
        minutes: arg(args, 2).as_f64(),
        by_machine: arg(args, 3) == &json!("machine"),
        mail: deadline["until"].as_str().zip(deadline["waitId"].as_str()).map(|(until, id)| (until.to_string(), id.to_string())),
        until_task_id: arg(args, 5).as_str().map(String::from),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_arguments_of_the_routes_become_the_options_of_the_engine() {
        let person = resume_options(&json!({ "commentIds": ["c1"], "origin": { "kind": "person" } }));
        assert_eq!((person.comment_ids, person.from_person), (vec!["c1".to_string()], true));
        assert!(!resume_options(&Value::Null).from_person);
        let wait = wait_of(&[json!("t"), json!("mail"), Value::Null, json!("agent"), json!({ "until": "u", "waitId": "w" }), Value::Null]);
        assert_eq!((wait.reason.as_str(), wait.minutes, wait.by_machine, wait.mail), ("mail", None, false, Some(("u".into(), "w".into()))));
    }

    /// A refusal keeps its status when the wait goes through the dispatcher.
    #[test]
    fn a_wait_refused_behind_the_dispatcher_keeps_its_code() {
        let refused = |code: Option<&str>| {
            let error = topics_server_dispatcher::ports::PortError { message: "no".into(), code: code.map(Into::into), name: None };
            service_error(error)
        };
        let moved = refused(Some("card_moved"));
        assert_eq!((moved.name.as_str(), moved.code.as_deref()), ("TaskServiceError", Some("card_moved")));
        assert_eq!(topics_server_tasks_api::error_status("card_moved"), 409);
        assert_eq!(refused(Some("database")).name, "SQLiteError");
        assert_eq!(refused(None).name, "Error");
    }
}
