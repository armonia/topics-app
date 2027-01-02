//! `TaskService` on this process's database, and the fan-out attempts.

use serde_json::{json, Value};
use topics_server_core::card_questions;
use topics_server_tasks::side::runs::{ask_routing, attempts};
use topics_server_tasks::{Actor, AddCommentArgs, AskedAt, CreateTaskInput, ListTasksInput, ReviewDecisionArgs, TaskError, TaskService, UpdateArgs};
use topics_server_tasks_api::{Answer, PortError};

use super::super::{arg, not_wired, Env};
use super::text;

type Done<T> = topics_server_tasks::Result<T>;

/// A service error as the routes read it. A database failure keeps the name of
/// Bun's, so that a broken CHECK still reads as the 400 it is.
fn port_error(error: TaskError) -> PortError {
    let name = if error.code == "database" { "SQLiteError" } else { "TaskServiceError" };
    PortError { name: name.into(), message: error.message, code: Some(error.code), status: None }
}

/// An answer of the service as the JSON the routes read, `null` for `None`.
/// A macro: this crate has no `serde` to name the bound of a function with.
macro_rules! shaped {
    ($value:expr) => {
        serde_json::to_value($value).map_err(|e| TaskError::new("internal", e.to_string()))
    };
}

/// The object a route passed, without its `null` keys (`undefined` and `null`
/// read alike for every field but the ones named in `keep`).
fn input(raw: &Value, keep: &[&str]) -> Value {
    let mut out = raw.clone();
    if let Some(map) = out.as_object_mut() {
        map.retain(|k, v| !v.is_null() || keep.contains(&k.as_str()));
    }
    out
}

macro_rules! parsed {
    ($t:ty, $value:expr) => {
        match serde_json::from_value::<$t>($value) {
            Ok(value) => value,
            Err(e) => return Err(PortError::new(e.to_string())),
        }
    };
}

fn read(env: &Env, f: impl FnOnce(&TaskService) -> Done<Value>) -> Answer {
    env.board().read(f).map_err(port_error)
}

fn write(env: &Env, f: impl FnOnce(&TaskService) -> Done<Value> + Send + 'static) -> Answer {
    env.board().write(f).map_err(port_error)
}

pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    if let Some(method) = name.strip_prefix("attempts_") {
        return attempt(env, method, args);
    }
    // The rules and the writes of a question to a person are ports of the board's services, with no prefix of their own:
    // without this line no route reaches them and a comment with a question answers «not wired».
    let method = match name {
        "store_comment_ask" | "write_ask_fields" | "ask_patch_errors" | "delivery_ask_refusal" | "comment_ask_refusal" => name,
        _ => name.strip_prefix("svc_")?,
    };
    Some(service(env, method, args))
}

fn attempt(env: &Env, method: &str, args: &[Value]) -> Option<Answer> {
    let id = text(args, 0);
    Some(match method {
        "list" => read(env, |s| shaped!(attempts::list(s.db, &id)?)),
        "get" => read(env, |s| shaped!(attempts::get(s.db, &id)?)),
        "running_count" => read(env, |s| Ok(json!(attempts::running_count(s.db, &id)?))),
        "select" => {
            let attempt = text(args, 1);
            write(env, move |s| shaped!(attempts::select(s.db, s.ports, &id, &attempt)?))
        }
        _ => return None,
    })
}

fn service(env: &Env, method: &str, args: &[Value]) -> Answer {
    let first = arg(args, 0).clone();
    let id = text(args, 0);
    // The fields of an `input` object.
    let field = |key: &str| first[key].as_str().unwrap_or_default().to_string();
    let project = || first["projectId"].as_str().map(String::from);
    match method {
        "get" => {
            let project = arg(args, 1).as_str().filter(|p| !p.is_empty()).map(String::from);
            read(env, |s| shaped!(s.get(&id, project.as_deref())?))
        }
        "list" => {
            let query = parsed!(ListTasksInput, input(&first, &[]));
            read(env, |s| shaped!(s.list(&query)?))
        }
        "project_list_json" => {
            let query = parsed!(ListTasksInput, input(&first, &[]));
            read(env, |s| s.project_list_json(&query).map(Value::String))
        }
        "chain_check" => read(env, |s| shaped!(s.chain_check()?)),
        "count_done" => {
            let query = parsed!(ListTasksInput, input(&first, &[]));
            read(env, |s| Ok(json!(s.count_done(&query)?)))
        }
        "create" => {
            // `machineId: null` is "this machine", not "the board's default".
            let new = parsed!(CreateTaskInput, input(&first, &["machineId"]));
            write(env, move |s| shaped!(s.create(&new)?))
        }
        "update" => {
            let change = parsed!(UpdateArgs, input(&first, &[]));
            write(env, move |s| shaped!(s.update(&change)?))
        }
        "add_comment" => {
            let comment = parsed!(AddCommentArgs, input(&first, &[]));
            let now = topics_server_core::js::iso_time(topics_server_core::js::now_ms());
            write(env, move |s| {
                let saved = s.add_comment(&comment)?;
                // A person's reply to the open question is owed to its asker, whatever happens to this process.
                if let Err(error) = ask_routing::owe_reply(s.db, &saved.id, &now) {
                    eprintln!("[tasks] reply owed: {error}");
                }
                shaped!(saved)
            })
        }
        "set_labels" => {
            let (task, source, project) = (field("taskId"), field("source"), project());
            let actor = if first["actor"] == json!("agent") { Actor::Agent } else { Actor::Human };
            let labels: Vec<String> = first["labels"].as_array().into_iter().flatten().filter_map(|l| l.as_str().map(String::from)).collect();
            write(env, move |s| shaped!(s.set_labels(&task, &labels, actor, &source, project.as_deref())?))
        }
        "bind_topic" => {
            let (task, topic) = (field("taskId"), field("topicId"));
            let (fresh, own) = (first["freshSession"] == json!(true), first["ownChat"] == json!(true));
            write(env, move |s| shaped!(s.bind_topic(&task, &topic, fresh, own)?))
        }
        "task_id_of_topic" => read(env, |s| Ok(json!(s.task_id_of_topic(&id)?))),
        "get_global_auto_dispatch" => read(env, |s| Ok(json!(s.get_global_auto_dispatch()?))),
        "set_global_auto_dispatch" => {
            let on = first == json!(true);
            write(env, move |s| Ok(json!(s.set_global_auto_dispatch(on)?)))
        }
        "get_global_cap" => read(env, |s| s.get_global_cap()),
        "set_global_cap" => write(env, move |s| s.set_global_cap(&first)),
        "get_checks_mem_floor_gb" => read(env, |s| Ok(json!(s.get_checks_mem_floor_gb()?))),
        "set_checks_mem_floor_gb" => {
            let Some(gb) = first.as_f64() else { return Err(PortError::new("checksMemFloorGB must be a number")) };
            write(env, move |s| Ok(json!(s.set_checks_mem_floor_gb(gb)?)))
        }
        "get_spend_caps" => read(env, |s| s.get_spend_caps()),
        "agent_spend" => read(env, |s| s.agent_spend()),
        "set_spend_caps" => write(env, move |s| s.set_spend_caps(&first)),
        "get_board_settings" => read(env, |s| s.get_board_settings(&id)),
        "update_board_settings" => {
            let patch = arg(args, 1).clone();
            write(env, move |s| s.update_board_settings(&id, &patch))
        }
        "set_dispatch_state" => {
            let state = arg(args, 1).as_str().map(String::from);
            write(env, move |s| shaped!(s.set_dispatch_state(&id, state.as_deref(), None)?))
        }
        "defer_for_wait" => env.board().defer_for_wait(&first).and_then(|task| shaped!(task)).map_err(port_error),
        "record_checks" => write(env, move |s| shaped!(s.record_checks(&first)?)),
        "restore" => {
            let (task, project) = (field("taskId"), project());
            write(env, move |s| shaped!(s.restore(&task, project.as_deref())?))
        }
        "release" => {
            write(env, move |s| shaped!(s.release(&first)?))
        }
        "move_to_project" => {
            let (task, to, project) = (field("taskId"), field("toProjectId"), project());
            write(env, move |s| shaped!(s.move_to_project(&task, &to, project.as_deref())?))
        }
        "assert_archivable" => {
            let (task, project) = (field("taskId"), project());
            let detaching = first["detachingOpenChildren"] == json!(true);
            read(env, |s| s.assert_archivable(&task, project.as_deref(), detaching).map(|()| Value::Null))
        }
        "check_archive_owner_quote" => {
            let task = field("taskId");
            let with_children = first["withChildren"] == json!(true);
            let note = field("note");
            read(env, |s| s.check_archive_owner_quote(&task, with_children, &note).map(|()| Value::Null))
        }
        "detach_open_children" => {
            let (task, project) = (field("taskId"), project());
            write(env, move |s| Ok(json!(s.detach_open_children(&task, project.as_deref())?)))
        }
        "archive" => {
            let (task, project) = (field("taskId"), project());
            let keep: Vec<String> = first["excludeDependentIds"].as_array().into_iter().flatten().filter_map(|i| i.as_str().map(String::from)).collect();
            write(env, move |s| shaped!(s.archive(&task, project.as_deref(), &keep)?))
        }
        "bound_root_of" => read(env, |s| shaped!(s.bound_root_of(&id)?)),
        "board_project_for_topic" => read(env, |s| Ok(json!(s.board_project_for_topic(&id)?))),
        "set_url_probe_status" => {
            let (task, at) = (field("taskId"), field("checkedAt"));
            let status = first["status"].as_str().map(String::from).unwrap_or_else(|| first["status"].to_string());
            write(env, move |s| shaped!(s.set_url_probe_status(&task, &status, &at)?))
        }
        "review_decision" => {
            let decision = parsed!(ReviewDecisionArgs, input(&first, &[]));
            write(env, move |s| shaped!(s.review_decision(&decision)?))
        }
        "merge" => {
            let (task, into, by, project) = (field("taskId"), field("intoTaskId"), field("by"), project());
            write(env, move |s| shaped!(s.merge(&task, &into, &by, project.as_deref())?))
        }
        "set_delivery_branch" => {
            let branch = text(args, 1);
            write(env, move |s| s.set_delivery_branch(&id, &branch).map(|()| Value::Null))
        }
        "record_landing_state" => {
            let (task, state, at) = (field("taskId"), field("state"), field("checkedAt"));
            let witnessed = first["witnessed"] == json!(true);
            write(env, move |s| s.record_landing_state(&task, &state, &at, witnessed).map(|()| Value::Null))
        }
        "keep_remote_branch" => {
            let (task, keep) = (field("taskId"), first["keep"] == json!(true));
            write(env, move |s| s.keep_remote_branch(&task, keep).map(|()| Value::Null))
        }
        // A person's own PATCH: nobody to tell twice.
        "ask_patch_errors" if arg(args, 0).is_null() => Ok(topics_server_tasks::ask_patch_errors(false, arg(args, 1))),
        "ask_patch_errors" | "delivery_ask_refusal" | "comment_ask_refusal" => {
            let (asked, body, rule) = (arg(args, 0).clone(), arg(args, 1).clone(), method.to_string());
            write(env, move |s| {
                let of = |key: &str| asked[key].as_str().unwrap_or_default();
                let at = AskedAt::card(of("card"), of("asker"));
                Ok(match rule.as_str() {
                    "ask_patch_errors" => topics_server_tasks::ask_patch_errors_once(s.db, at, &body),
                    "delivery_ask_refusal" => json!(topics_server_tasks::delivery_ask_refusal_once(s.db, at, &body)),
                    _ => json!(topics_server_tasks::comment_ask_refusal_once(s.db, at, &body)),
                })
            })
        }
        "store_comment_ask" => {
            let (body, by) = (arg(args, 1).clone(), text(args, 2));
            write(env, move |s| Ok(topics_server_tasks::store_comment_ask(s.db, &id, &body, &by).map(|()| Value::Null)?))
        }
        "write_ask_fields" => {
            let (body, by) = (arg(args, 1).clone(), text(args, 2));
            write(env, move |s| Ok(topics_server_tasks::write_ask_fields(s.db, &id, &body, &by)?))
        }
        "questions_answered" => {
            let given = card_questions::read_given_answers(arg(args, 1)).unwrap_or_default();
            read(env, |s| Ok(card_questions::questions_answered(s.db, &id, &given).map_or(Value::Null, Value::Array)))
        }
        "record_answers" => {
            let given = card_questions::read_given_answers(arg(args, 1)).unwrap_or_default();
            write(env, move |s| {
                let comment = topics_server_metering::schedule::time::uuid();
                Ok(if card_questions::record_answers(s.db, &given, &comment)? { json!(comment) } else { Value::Null })
            })
        }
        "begin_deploy" => {
            let task = field("taskId");
            write(env, move |s| Ok(s.begin_deploy(&task)?.map_or(Value::Null, |command| json!({ "command": command }))))
        }
        "propose_deploy" => {
            let (task, command) = (field("taskId"), field("command"));
            write(env, move |s| shaped!(s.propose_deploy(&task, &command)?))
        }
        "finish_deploy" => {
            let (task, detail) = (field("taskId"), field("detail"));
            let ok = first["ok"] == json!(true);
            write(env, move |s| shaped!(s.finish_deploy(&task, ok, &detail)?))
        }
        _ => Err(not_wired(&format!("server-tasks::TaskService::{method}"))),
    }
}
