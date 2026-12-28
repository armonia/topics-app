//! `tasks-board-settings.ts`: night status, workflow, delegated sight-oks and
//! the settings of one board.

use serde_json::{json, Map, Value};
use topics_server_core::js;

use crate::api::Reply;
use crate::call::{match_route, object, ok, param, reply, str_of, strings, truthy, Call, Routed};
use crate::patch::js_trim;
use crate::ports::PortError;

/// The command to SUGGEST (never written) when the project already has a `deploy` script.
pub(crate) fn deploy_suggestion(project_path: &str) -> Option<String> {
    let raw = std::fs::read(std::path::Path::new(project_path).join("package.json")).ok()?;
    let package: Value = serde_json::from_str(&String::from_utf8_lossy(&raw)).ok()?;
    package.get("scripts")?.get("deploy")?.as_str()?;
    let runner = match str_of(&package, "packageManager").map(|p| p.split('@').next().unwrap_or("")) {
        Some("yarn") => "yarn",
        Some("pnpm") => "pnpm run",
        Some("bun") => "bun run",
        _ => "npm run",
    };
    Some(format!("{runner} deploy"))
}

fn invalid(message: String) -> Routed {
    Ok(Some(reply(&json!({ "error": message, "code": "invalid_input" }), 400)))
}

const RULE_KEYS: [&str; 6] = ["ciPhase", "personPaths", "scheduledReviewMinutes", "reviewerModels", "reviewerCovers", "triage"];

fn view(call: &Call, scope: &str) -> Routed {
    ok(json!({
        "columns": call.constant("WORKFLOW_COLUMNS")?,
        "rules": call.ports.read_workflow_rules(json!(scope))?,
        "ownRules": call.ports.read_own_workflow_rules(json!(scope))?,
    }))
}

fn put_workflow(call: &mut Call, scope: &str) -> Routed {
    let mut body = call.body();
    if body.is_null() {
        body = json!({});
    }
    if body.get("preset").is_none() && RULE_KEYS.iter().all(|k| body.get(k).is_none()) {
        return invalid("nothing to write: send ciPhase or personPaths".into());
    }
    // Every present, non-null value must parse.
    let mut parsed = Map::new();
    for key in ["ciPhase", "scheduledReviewMinutes", "reviewerModels", "reviewerCovers", "personPaths", "triage"] {
        let Some(raw) = body.get(key) else { continue };
        let value = if raw.is_null() { Value::Null } else { call.ports.parse_workflow_value(json!(key), raw.clone())? };
        if value.is_null() && !raw.is_null() {
            return invalid(match key {
                "ciPhase" => format!("ciPhase must be one of {}, true, false or null", strings(&call.constant("CI_PHASE_MODES")?).join(", ")),
                "scheduledReviewMinutes" => "scheduledReviewMinutes must be 0 (off), a whole number from 10 to 1440, or null".into(),
                "reviewerModels" => "reviewerModels must be { primary?, fallback? } with plain model ids, or null".into(),
                "reviewerCovers" => "reviewerCovers must be a list of at most 20 short lowercase class names, or null".into(),
                "triage" => "triage must be { version|branch|dependency|duplicate|newVersion|closeVersion|moveDate: apply|propose|off|null }, or null".into(),
                _ => format!("personPaths must be a list of at most {} {{ pattern, why }}", js::stringify(&call.constant("MAX_PERSON_PATHS")?)),
            });
        }
        // Minutes and models are written as sent, the others as parsed.
        let as_sent = key == "scheduledReviewMinutes" || key == "reviewerModels";
        parsed.insert(key.into(), if as_sent { raw.clone() } else { value });
    }
    call.tried(|call| {
        if !parsed.is_empty() {
            let patch: Map<String, Value> = RULE_KEYS.iter().filter_map(|k| parsed.get(*k).map(|v| (k.to_string(), v.clone()))).collect();
            call.ports.write_workflow_rules(json!(scope), Value::Object(patch), json!(js::iso_time(js::now_ms())))?;
        }
        view(call, scope)
    })
}

fn get_settings(call: &mut Call, project_id: &str) -> Routed {
    call.tried(|call| {
        let settings = call.ports.svc_get_board_settings(json!(project_id))?;
        // Facts shown next to the switches, not settings.
        let mut suggestion = None;
        if !truthy(&settings["deployCommand"]) {
            let mut path = None;
            for dir in call.project_dirs() {
                if call.project_id_for(&dir)? == project_id || call.ports.canonical_board_id_for_path(json!(dir))?.as_str() == Some(project_id) {
                    path = Some(dir);
                    break;
                }
            }
            suggestion = path.and_then(|p| deploy_suggestion(&p));
        }
        let holds = if call.has("dispatcher")? { call.ports.dispatcher_admission_holds().unwrap_or(Value::Null) } else { Value::Null };
        let ready = call.ports.worktree_ready(json!(project_id))?;
        ok(crate::call::spread(
            &settings,
            json!({ "worktreeReady": if ready.is_null() { json!(true) } else { ready }, "deployCommandSuggestion": suggestion, "admissionHolds": holds }),
        ))
    })
}

/// The check command of a `reviewChecks` row, sent as a string or as `{cmd}`.
fn check_command(row: &Value) -> Option<&str> {
    row.as_str().or_else(|| str_of(row, "cmd"))
}

fn patch_settings(call: &mut Call, project_id: &str) -> Routed {
    let body = call.body();
    if body.get("delegateSightOk") == Some(&json!(true)) && !truthy(&call.ports.is_verified_person(call.headers())?) {
        return Ok(Some(reply(&call.ports.person_only_body(json!("switching the delegated sight-ok"))?, 403)));
    }
    // The merge switch is the board's approval default: only a person moves it.
    if let Some(wanted) = body.get("dispatchAutoMerge").filter(|v| v.is_boolean()) {
        let current = call.ports.svc_get_board_settings(json!(project_id))?;
        if current.get("dispatchAutoMerge") != Some(wanted) && !truthy(&call.ports.is_verified_person(call.headers())?) {
            return Ok(Some(reply(&call.ports.person_only_body(json!("changing who approves merges on a board"))?, 403)));
        }
    }
    // More checks than the cap: said, never truncated.
    if let Some(checks) = body.get("reviewChecks").and_then(Value::as_array) {
        let max = call.constant("MAX_CHECKS")?;
        if checks.len() as u64 > max.as_u64().unwrap_or(u64::MAX) {
            let rails = call.constant("STATIC_RAILS_CHECK")?;
            let message = format!(
                "too many checks: you sent {}, the maximum is {}. I do not save a subset of them: you would have a gate you believe you have and do not. Drop a few, or join two commands into one with `&&`: the first red stops the chain and its exit code arrives whole, the way `{}` does: `{}`.",
                checks.len(), js::stringify(&max), crate::call::field(&rails, "name"), crate::call::field(&rails, "cmd"),
            );
            return Ok(Some(reply(&json!({ "error": message, "code": "review_checks_too_many" }), 400)));
        }
        for row in checks {
            let command = check_command(row).map(js_trim).filter(|c| c.starts_with("github-ci:"));
            if let Some(command) = command {
                if !truthy(&call.ports.ci_evidence_names_a_job(json!(command))?) {
                    return Ok(Some(reply(&json!({ "error": "a github-ci check needs a job name: github-ci:<job> or github-ci:<file>.yml/<job>", "code": "review_checks_empty_ci_job" }), 400)));
                }
            }
        }
    }
    // The default machine is checked BEFORE it is saved.
    let wanted = body.get("dispatchMachineId");
    if wanted.is_some_and(|w| !w.is_null() && !w.is_string()) {
        return Ok(Some(reply(&json!({ "error": "dispatchMachineId must be a machine id, or null/empty to clear the rule", "code": "invalid_machine" }), 400)));
    }
    if let Some(machine) = wanted.and_then(Value::as_str).map(js_trim).filter(|m| !m.is_empty()) {
        let store = call.ports.canonical_project_store_id(json!(project_id))?;
        let path = call.ports.project_store_path(store)?;
        let check = call.ports.check_dispatch_machine(json!(machine), path)?;
        if !truthy(&check["ok"]) {
            return Ok(Some(reply(&object([("error", check.get("error").cloned()), ("code", check.get("code").cloned())]), 400)));
        }
    }
    let machine = wanted.map(|w| if w.is_null() { json!("") } else { w.clone() });
    call.tried(|call| {
        let kept = |key: &str, fits: fn(&Value) -> bool| body.get(key).filter(|v| fits(v)).cloned();
        let boolean = |key: &str| kept(key, Value::is_boolean);
        let text = |key: &str| kept(key, Value::is_string);
        let number = |key: &str| kept(key, Value::is_number);
        let fallback = match body.get("dispatchFallbackOrder").and_then(Value::as_array) {
            None => None,
            Some(engines) => {
                let mut kept = Vec::new();
                for engine in engines {
                    if truthy(&call.ports.is_fallback_engine(engine.clone())?) {
                        kept.push(engine.clone());
                    }
                }
                Some(Value::Array(kept))
            }
        };
        let checks = match body.get("reviewChecks") {
            None => None,
            Some(raw) => Some(call.ports.parse_review_checks(json!(js::stringify(raw)))?),
        };
        let patch = object([
            ("autoDispatch", boolean("autoDispatch")),
            ("dispatchEffort", text("dispatchEffort")),
            ("dispatchUseWorktree", boolean("dispatchUseWorktree")),
            ("dispatchAutoMerge", boolean("dispatchAutoMerge")),
            ("delegateSightOk", boolean("delegateSightOk")),
            ("deployCommand", text("deployCommand")),
            ("dispatchTimeoutMin", number("dispatchTimeoutMin")),
            ("dispatchIdleMin", number("dispatchIdleMin")),
            ("dispatchMcp", text("dispatchMcp")),
            ("dispatchModel", text("dispatchModel")),
            // Present but not a boolean goes back to "no choice".
            ("dispatchTopicsRouting", body.get("dispatchTopicsRouting").map(|v| if v.is_boolean() { v.clone() } else { Value::Null })),
            ("dispatchMachineId", machine.clone()),
            ("dispatchOverflow", boolean("dispatchOverflow")),
            ("dispatchStayLocal", boolean("dispatchStayLocal")),
            ("dispatchPlacement", kept("dispatchPlacement", |v| v == "mac_first" || v == "cloud_first")),
            ("dispatchFallbackOrder", fallback),
            ("dispatchClientBoard", boolean("dispatchClientBoard")),
            ("backlogTriage", boolean("backlogTriage")),
            ("dispatchFanOut", number("dispatchFanOut")),
            ("dispatchPaused", boolean("dispatchPaused")),
            ("dispatchRetryCap", number("dispatchRetryCap")),
            ("dispatchRetryBackoffS", number("dispatchRetryBackoffS")),
            ("kickoffRules", text("kickoffRules")),
            ("language", text("language")),
            ("nightMode", boolean("nightMode")),
            ("nightModeUntil", text("nightModeUntil")),
            ("reviewChecks", checks),
        ]);
        let settings = call.ports.svc_update_board_settings(json!(project_id), patch)?;
        call.broadcast(object([("type", Some(json!("board:settings"))), ("projectId", Some(json!(project_id))), ("settings", Some(settings.clone()))]))?;
        // autoDispatch is global: every board header must flip its pill.
        if boolean("autoDispatch").is_some() {
            call.broadcast(object([("type", Some(json!("board:dispatch"))), ("autoDispatch", settings.get("autoDispatch").cloned())]))?;
        }
        ok(settings)
    })
}

/// `None`: not one of these routes, the caller goes on to the next ones.
pub(crate) fn board_settings_routes(call: &mut Call, path: &str) -> Result<Option<Option<Reply>>, PortError> {
    let method = call.req.method.clone();
    if let Some(p) = match_route(path, "/api/boards/:projectId/night-status")?.filter(|_| method == "GET") {
        let status = if call.has("dispatcher")? {
            match call.ports.dispatcher_night_status(json!(param(&p, "projectId"))) {
                Ok(status) => status,
                Err(error) => return Ok(Some(Some(crate::guards::fail_in(call, &error)))),
            }
        } else {
            Value::Null
        };
        return Ok(Some(ok(if status.is_null() { json!({ "enabled": false, "action": "off" }) } else { status })?));
    }
    // `/api/boards/*/workflow` is the global default of the rules.
    if let Some(p) = match_route(path, "/api/boards/:projectId/workflow")? {
        let scope = param(&p, "projectId").to_string();
        if method == "GET" {
            return call.tried(|call| view(call, &scope)).map(Some);
        }
        if method == "PUT" {
            return put_workflow(call, &scope).map(Some);
        }
    }
    // The card reconciler, per board (KANBAN-RECON-01): off by default, `shadow`
    // reads and records beside today's code, `on` also acts. Switching it on is a
    // person's gesture only.
    if let Some(p) = match_route(path, "/api/boards/:projectId/reconciler")?.filter(|_| method == "GET" || method == "PUT") {
        let board = param(&p, "projectId").to_string();
        if method == "PUT" {
            let body = call.body();
            let Some(mode) = str_of(&body, "mode").filter(|m| matches!(*m, "off" | "shadow" | "on")).map(str::to_string) else {
                return Ok(Some(invalid("mode must be off, shadow or on".into())?));
            };
            if mode == "on" && !truthy(&call.ports.is_verified_person(call.headers())?) {
                return Ok(Some(Some(reply(&call.ports.person_only_body(json!("switching the card reconciler on"))?, 403))));
            }
            return call.tried(|call| {
                call.ports.reconciler_set_mode(json!(board), json!(mode))?;
                ok(call.ports.reconciler_view(json!(board))?)
            })
            .map(Some);
        }
        return call.tried(|call| ok(call.ports.reconciler_view(json!(board))?)).map(Some);
    }
    // Every close given by an independent reviewer, for a person to reread.
    if let Some(p) = match_route(path, "/api/boards/:projectId/delegated-sight-oks")?.filter(|_| method == "GET") {
        let items = call.ports.delegated_sight_approvals(json!(param(&p, "projectId")))?;
        return Ok(Some(ok(json!({ "items": items }))?));
    }
    if let Some(p) = match_route(path, "/api/boards/:projectId/settings")? {
        let project_id = param(&p, "projectId").to_string();
        return Ok(Some(match method.as_str() {
            "GET" => get_settings(call, &project_id)?,
            "PATCH" => patch_settings(call, &project_id)?,
            _ => None,
        }));
    }
    Ok(None)
}
