//! Board settings: review checks, workflow rules, the machine-wide defaults,
//! the brakes and the capacity reading.

use serde_json::{json, Map, Value};
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_capacity::api::{self as capacity, BudgetKnob, CapacityMeter};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_tasks::pure::js_text;
use topics_server_tasks::reconciler::{Ledger, ReconcilerMode};
use topics_server_tasks::side::cards::workflow;
use topics_server_tasks_api::{Answer, PortError};

use super::{app_setting, arg, failed, first, missing, object, read, task_error, text, write, Env};
use crate::wire::capacity::BoardDispatchDefaults;
use crate::wire::system_around::session_big_cards_route;

pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    Some(match name {
        "parse_review_checks" => Ok(Value::Array(review_checks(args.first().and_then(Value::as_str)))),
        "reconciler_view" => reconciler_view(env, first(args)),
        "reconciler_pulls" => read(env, |c| Ledger(c).pulls(None)).and_then(|pulls| value!(pulls)),
        "reconciler_set_mode" => reconciler_set_mode(env, first(args), arg(args, 1)),
        "read_workflow_rules" => read_rules(env, first(args)),
        "read_own_workflow_rules" => read_own_rules(env, first(args)),
        "write_workflow_rules" => write_rules(env, first(args), arg(args, 1), arg(args, 2)),
        "parse_workflow_value" => Ok(parse_workflow(first(args), arg(args, 1))),
        "dispatch_default_fields" => default_fields(env),
        "has_dispatch_default_patch" => Ok(json!(capacity::has_dispatch_default_patch(arg(args, 0)))),
        "apply_dispatch_default_patch" => apply_defaults(env, arg(args, 0)),
        // The holds of the providers, and the plan reading their memo keeps.
        "dispatch_brakes" => dispatch_brakes(env),
        "lift_claude_early_stop" => lift_claude_early_stop(env),
        "claude_five_hour_utilization" => claude_five_hour_utilization(env),
        "session_big_cards" => session_big_cards(env, first(args), text(arg(args, 1)), arg(args, 2).as_str(), arg(args, 3)),
        "dispatch_capacity" => dispatch_capacity(env, arg(args, 0), arg(args, 1)),
        _ => return None,
    })
}

/// `MAX_CHECKS`.
const MAX_CHECKS: usize = 6;

/// `parseReviewChecks`: `{name, cmd}` or a bare command; unreadable is no check.
pub(super) fn review_checks(raw: Option<&str>) -> Vec<Value> {
    let Some(Value::Array(items)) = raw.and_then(|r| serde_json::from_str::<Value>(r).ok()) else { return Vec::new() };
    let field = |item: &Value| match item {
        Value::Null => String::new(),
        Value::String(s) => js_text::trim(s).to_string(),
        other => topics_server_core::js::stringify(other),
    };
    items
        .iter()
        .filter_map(|item| {
            let (name, cmd) = match item {
                Value::String(_) => (String::new(), field(item)),
                Value::Object(_) => (field(&item["name"]), field(&item["cmd"])),
                _ => return None,
            };
            (!cmd.is_empty()).then(|| json!({ "name": if name.is_empty() { &cmd } else { &name }, "cmd": cmd }))
        })
        .take(MAX_CHECKS)
        .collect()
}

fn session_big_cards(env: &Env, project: &str, method: &str, title: Option<&str>, body: &Value) -> Answer {
    let (project, verb, title, body) = (project.to_string(), method.to_string(), title.map(str::to_string), body.clone());
    let ask = move |db: &topics_server_core::rusqlite::Connection| Ok(session_big_cards_route(db, &project, &verb, title.as_deref(), &body));
    match if method == "GET" { read(env, ask)? } else { write(env, ask)? } {
        None => Ok(Value::Null),
        Some(Ok((status, body))) => Ok(json!({ "status": status, "body": body })),
        Some(Err(error)) => Err(PortError::new(error)),
    }
}

fn reconciler_view(env: &Env, board: &str) -> Answer {
    let board = board.to_string();
    value!(read(env, move |c| {
        let ledger = Ledger(c);
        Ok(json!({ "mode": ledger.mode_of(&board)?, "cards": ledger.cards(&board)?, "divergences": ledger.divergences(&board)? }))
    })?)
}

fn reconciler_set_mode(env: &Env, board: &str, mode: &Value) -> Answer {
    let Some(mode) = mode.as_str().and_then(ReconcilerMode::parse) else { return Err(PortError::new("unknown reconciler mode")) };
    let board = board.to_string();
    write(env, move |c| Ledger(c).set_mode(&board, mode, now_ms()))?;
    value!(Value::Null)
}

fn read_rules(env: &Env, scope: &str) -> Answer {
    let scope = scope.to_string();
    value!(read(env, move |c| Ok(workflow::read_workflow_rules(c, &scope)))?.map_err(task_error)?)
}

fn read_own_rules(env: &Env, scope: &str) -> Answer {
    let scope = scope.to_string();
    value!(read(env, move |c| Ok(workflow::read_own_workflow_rules(c, &scope)))?.map_err(task_error)?)
}

fn write_rules(env: &Env, scope: &str, patch: &Value, now: &Value) -> Answer {
    let (scope, patch) = (scope.to_string(), patch.clone());
    let now = now.as_str().map(String::from).unwrap_or_else(|| iso_time(now_ms()));
    write(env, move |c| Ok(workflow::write_workflow_rules(c, &scope, &patch, &now)))?.map_err(task_error)?;
    Ok(Value::Null)
}

/// The `parse*` of `shared/workflow.ts` for one key: `null` when invalid.
fn parse_workflow(key: &str, raw: &Value) -> Value {
    match key {
        "triage" => workflow::parse_triage_modes(raw).map_or(Value::Null, Value::Object),
        "ciPhase" => match raw {
            Value::Bool(true) => json!("before"),
            Value::Bool(false) => json!("off"),
            _ => ["before", "after", "off"].into_iter().find(|m| raw.as_str() == Some(m)).map_or(Value::Null, |m| json!(m)),
        },
        "scheduledReviewMinutes" => match raw.as_f64() {
            Some(n) if n.fract() == 0.0 && (n == 0.0 || (10.0..=1440.0).contains(&n)) => json!(n as i64),
            _ => Value::Null,
        },
        "reviewerModels" => reviewer_models(raw).unwrap_or(Value::Null),
        "reviewerCovers" => reviewer_covers(raw).unwrap_or(Value::Null),
        "personPaths" => person_paths(raw).unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

fn reviewer_models(raw: &Value) -> Option<Value> {
    let given = raw.as_object()?;
    let mut out = Map::new();
    for key in ["primary", "fallback"] {
        match given.get(key) {
            None | Some(Value::Null) => {}
            Some(Value::String(m)) if m.is_empty() => {}
            Some(Value::String(m)) if m.len() <= 80 && m.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b)) => {
                out.insert(key.into(), m.clone().into());
            }
            _ => return None,
        }
    }
    Some(Value::Object(out))
}

fn reviewer_covers(raw: &Value) -> Option<Value> {
    let list = raw.as_array().filter(|a| a.len() <= 20)?;
    let mut out: Vec<String> = Vec::new();
    for x in list {
        let c = js_text::trim(x.as_str()?).to_lowercase();
        let fine = c.len() <= 30
            && c.starts_with(|f: char| f.is_ascii_lowercase())
            && c.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-');
        if !fine {
            return None;
        }
        if !out.contains(&c) {
            out.push(c);
        }
    }
    Some(json!(out))
}

fn person_paths(raw: &Value) -> Option<Value> {
    let list = raw.as_array().filter(|a| a.len() <= 200)?;
    let mut out = Vec::new();
    for x in list {
        let pattern = js_text::trim(x["pattern"].as_str().unwrap_or_default());
        let why = js_text::trim(x["why"].as_str().unwrap_or_default());
        if pattern.is_empty() || js_text::len(pattern) > 300 || js_text::len(why) > 80 {
            return None;
        }
        out.push(object([("pattern", json!(pattern)), ("why", json!(if why.is_empty() { "this board" } else { why }))]));
    }
    Some(Value::Array(out))
}

/// The one memo of the provider holds: whoever records them puts it in the registry.
fn holds(env: &Env) -> Result<std::sync::Arc<ProviderHolds>, PortError> {
    env.app.services.find::<ProviderHolds>().ok_or_else(|| super::not_wired("server-shared::provider_hold::ProviderHolds"))
}

fn dispatch_brakes(env: &Env) -> Answer {
    let holds = holds(env)?;
    value!(holds.dispatch_brakes(holds.now()))
}

fn lift_claude_early_stop(env: &Env) -> Answer {
    let holds = holds(env)?;
    Ok(json!(holds.lift_claude_early_stop(holds.now())))
}

/// `planUsage()?.fiveHour?.utilization ?? null`.
fn claude_five_hour_utilization(env: &Env) -> Answer {
    let holds = holds(env)?;
    Ok(json!(holds.plan_usage(holds.now()).and_then(|u| u.five_hour).map(|w| w.utilization)))
}

fn defaults_store(env: &Env) -> Result<std::sync::Arc<BoardDispatchDefaults>, PortError> {
    env.app.services.find::<BoardDispatchDefaults>().ok_or_else(|| super::not_wired("server-capacity::DispatchDefaultsStore"))
}

fn default_fields(env: &Env) -> Answer {
    let store = defaults_store(env)?;
    value!(capacity::dispatch_default_fields(&*store).map_err(failed_text)?)
}

fn apply_defaults(env: &Env, body: &Value) -> Answer {
    let store = defaults_store(env)?;
    capacity::apply_dispatch_default_patch(&*store, body).map_err(failed_text)?;
    Ok(Value::Null)
}

fn failed_text(error: impl std::fmt::Debug) -> PortError {
    failed(format!("{error:?}"))
}

/// `computeDispatchCapacity(running, …)` with the knob of the saved cap.
fn dispatch_capacity(env: &Env, running: &Value, cap: &Value) -> Answer {
    let Some(meter) = env.app.services.find::<CapacityMeter>() else { return missing("server-capacity::CapacityMeter") };
    // `resolveAgentRuntime() === "cli"`: the setting, else the variable, else `topics`; unknown is `cli`.
    let written = app_setting(env, "agent_runtime")?.or_else(|| std::env::var("TOPICS_AGENT_RUNTIME").ok()).unwrap_or_default();
    let runtime = written.trim().to_lowercase();
    let processes = !runtime.is_empty() && !matches!(runtime.as_str(), "topics" | "jcode");
    let knob = BudgetKnob {
        share: cap["budgetShare"].as_f64().unwrap_or(topics_server_capacity::ports::BUDGET_SHARE_DEFAULT),
        frozen: topics_server_metering::api::active_frozen_count() as f64,
        // No swap freezer runs in this server: none of the runs is held by one.
        swap_frozen: 0.0,
        resources: text(&cap["mode"]) == "resources" || text(&cap["maxAgentsMode"]) == "resources",
    };
    value!(meter.compute(running.as_f64().unwrap_or(0.0), processes, &knob))
}
