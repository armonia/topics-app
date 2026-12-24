use std::sync::LazyLock;

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};

use super::{to_value, Answer};
use crate::api::{Result, TaskError, TaskService};
use crate::side::runs::{
    ask_routing, attempts, auto_model, diff_file, diff_range, elsewhere, intake, model_catalog, tab_persist, tab_teardown, title,
};

/// The registry outlives one request, as the module state of Bun does.
static ASKS: LazyLock<ask_routing::RoutedAsks> = LazyLock::new(Default::default);

fn read<T: DeserializeOwned + Default>(value: &Value) -> Result<T> {
    if value.is_null() {
        return Ok(T::default());
    }
    serde_json::from_value(value.clone()).map_err(|e| TaskError::new("driver", e.to_string()))
}

fn ok<T: Serialize>(value: Result<T>) -> Answer {
    Some(value.and_then(to_value))
}

pub(crate) fn call(svc: &TaskService, name: &str, args: &Value) -> Answer {
    let (db, ports) = (svc.db, svc.ports);
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    let maybe = |key: &str| args[key].as_str();
    let flag = |key: &str| args[key].as_bool().unwrap_or(false);
    Some(match name {
        "attempts.create" => return ok(attempts::create(db, ports, text("taskId"), args["idx"].as_i64().unwrap_or(0), maybe("model"))),
        "attempts.get" => return ok(attempts::get(db, text("id"))),
        "attempts.list" => return ok(attempts::list(db, text("taskId"))),
        "attempts.bind" => return ok(read(&args["patch"]).and_then(|p| attempts::bind(db, ports, text("id"), &p))),
        "attempts.finish" => return ok(read(&args["patch"]).and_then(|p| attempts::finish(db, ports, text("id"), &p))),
        "attempts.runningCount" => return ok(attempts::running_count(db, text("taskId"))),
        "attempts.select" => return ok(attempts::select(db, ports, text("taskId"), text("attemptId"))),
        "attempts.clear" => return ok(attempts::clear(db, text("taskId"))),
        "attempts.setReservation" => return ok(attempts::set_no_local_checks_reservation(db, text("taskId"), args["gb"].as_f64())),
        "attempts.getReservation" => return ok(attempts::no_local_checks_reservation(db, text("taskId"))),
        "attempts.listReservations" => return ok(attempts::no_local_checks_reservation_task_ids(db)),
        "attempts.clearInactive" => return ok(attempts::clear_inactive_no_local_checks_reservations(db)),
        "elsewhere" => {
            let rows: Vec<elsewhere::ElsewhereRow> = match read(&args["rows"]) {
                Ok(rows) => rows,
                Err(e) => return Some(Err(e)),
            };
            to_value(elsewhere::read_elsewhere(db, &rows))
        }
        "title.better" => to_value(title::better_title(ports, text("provider"), text("text"), maybe("description"))),
        "title.clean" => to_value(title::clean_title(ports, text("raw"))),
        "intake.tokenize" => to_value(intake::tokenize(text("raw"))),
        "intake.propose" => return ok(read(args).map(|input| intake::propose_link(&input))),
        "intake.notes" => to_value(intake::link_notes(text("kind"), text("newTaskText"), text("targetText"), text("reason"))),
        "catalog.isCurrent" => Ok(json!(model_catalog::task_model_is_current(ports, &args["value"], &args["snapshot"]))),
        "catalog.staleError" => Ok(model_catalog::stale_task_model_error(&args["value"], &args["snapshot"])),
        "catalog.isStaleChange" => {
            let next = args.get("next");
            Ok(json!(model_catalog::is_stale_model_change(ports, next, maybe("current"), &args["snapshot"])))
        }
        "catalog.isStaleMirrored" => {
            let models: Vec<String> = read(&args["taskModels"]).unwrap_or_default();
            Ok(json!(model_catalog::is_stale_mirrored_model(ports, &args["value"], &models, &args["snapshot"])))
        }
        "auto.models" => {
            let snapshot = auto_model_snapshot(&ports.provider_snapshot());
            let held = |p: &str| ports.is_provider_held(p);
            to_value(auto_model::automatic_task_models(ports, snapshot.as_ref(), &ports.codex_models(), &held))
        }
        "auto.provider" => {
            let snapshot = auto_model_snapshot(&ports.provider_snapshot());
            return ok(auto_model::automatic_task_provider(text("provider"), maybe("model"), snapshot.as_ref()));
        }
        "auto.resolveProvider" => return ok(auto_model::resolve_task_provider(ports, maybe("model"), flag("topicsRouting"))),
        "auto.available" => Ok(json!(auto_model::automatic_model_available(ports))),
        "auto.classifyLocal" => Ok(json!(auto_model::classify_local_files(ports, text("text"), maybe("description")))),
        "auto.pick" => {
            return ok(auto_model::pick_auto_model(
                ports,
                text("text"),
                maybe("description"),
                maybe("selection"),
                maybe("effort"),
                flag("topicsRouting"),
                maybe("avoidProvider"),
            ))
        }
        "auto.pinnedMissing" => Ok(json!(auto_model::pinned_model_missing(text("provider"), text("model"), &args["snapshot"]))),
        "diff.resolve" => return ok(read(args).map(|a| diff_range::resolve_task_diff_range(ports, &a))),
        "diff.landedMerge" => to_value(diff_range::landed_merge_range(ports, text("repo"), text("taskId"), maybe("mainRef"))),
        "diff.delivery" => return ok(read(&args["delivery"]).map(|d| diff_range::delivery_commit_range(ports, text("repo"), &d, maybe("mainRef")))),
        "diff.revs" => to_value(diff_range::revs_of_range(ports, text("cwd"), text("range"), flag("live"))),
        "diff.patch" => {
            return ok(read(&args["options"]).map(|o| diff_file::git_diff_file_patch(ports, text("cwd"), text("range"), text("path"), &o)))
        }
        "diff.blob" => {
            let target: Option<diff_file::DiffFileTarget> = serde_json::from_value(args["target"].clone()).ok();
            Ok(blob(diff_file::serve_diff_blob(ports, target.as_ref(), text("path"), text("blob"))))
        }
        "tabs.parse" => Ok(tab_persist::parse_task_tabs(&args["raw"]).to_value()),
        "tabs.upsert" => {
            let state = tab_persist::parse_task_tabs(&args["state"]);
            let source = maybe("source").unwrap_or("auto");
            Ok(tab_persist::upsert_task_tab(&state, text("contextId"), text("url"), text("title"), source).to_value())
        }
        "tabs.persist" => Ok(json!(tab_persist::persist_agent_task_tab(db, ports, text("taskId"), text("contextId"), text("url"), text("title")))),
        "tabs.attachLogin" => Ok(json!(tab_persist::attach_login_handle(db, ports, text("contextId"), text("handle")))),
        "tabs.owner" => Ok(tab_persist::find_task_tab_owner(db, ports, text("contextId"))
            .map_or(Value::Null, |(task_id, tab)| json!({ "taskId": task_id, "tab": tab }))),
        "tabs.subtree" => return ok(tab_teardown::task_subtree_ids(db, text("taskId"))),
        "tabs.teardown" => return ok(tab_teardown::teardown_archived_task_browser_state(db, ports, text("taskId"))),
        "tabs.sweep" => {
            let live = if flag("live") { tab_teardown::Live::Yes } else { tab_teardown::Live::No };
            return ok(tab_teardown::sweep_archived_task_browser_state(db, ports, live));
        }
        "ask.route" => {
            let questions = args["questions"].as_array().cloned().unwrap_or_default();
            to_value(ASKS.route(db, ports, text("sessionKey"), &questions))
        }
        "ask.answer" => to_value(ASKS.answer(ports, text("taskId"), text("text"), maybe("askId"))),
        "ask.pending" => to_value(ASKS.pending(text("taskId"))),
        "ask.isConfirmation" => Ok(json!(ASKS.is_confirmation(text("taskId")))),
        "ask.clear" => {
            ASKS.clear(text("askId"));
            Ok(Value::Null)
        }
        "ask.close" => Ok(json!(ASKS.close(ports, maybe("askId"), text("line")))),
        _ => return None,
    })
}

fn auto_model_snapshot(value: &Value) -> Option<crate::side::runs::coding_models::Snapshot> {
    crate::side::runs::coding_models::Snapshot::from_value(value)
}

fn blob(reply: diff_file::BlobReply) -> Value {
    let headers = |h: Vec<(&'static str, String)>| h.into_iter().map(|(k, v)| (k.to_string(), Value::from(v))).collect::<serde_json::Map<_, _>>();
    match reply {
        diff_file::BlobReply::Refused { status, body } => json!({ "status": status, "body": body }),
        diff_file::BlobReply::File { headers: h, path, .. } => {
            let bytes = std::fs::read(path).unwrap_or_default();
            json!({ "status": 200, "headers": headers(h), "bytes": String::from_utf8_lossy(&bytes) })
        }
        diff_file::BlobReply::Blob { headers: h, cwd, spec, size } => match diff_file::read_blob(&cwd, &spec, size) {
            Ok(bytes) => json!({ "status": 200, "headers": headers(h), "bytes": String::from_utf8_lossy(&bytes) }),
            Err(e) => json!({ "status": 500, "error": e }),
        },
    }
}
