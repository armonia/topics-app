//! `tasks-deploy.ts`: the proposal, the run and the push of a landed card.

use serde_json::{json, Value};

use crate::call::{field, truthy, utf16_tail, Call, Detached};
use crate::patch::js_trim;
use crate::ports::{PortError, Ports};

/// After an approval: PROPOSE a deploy, never run one.
pub(crate) fn propose_deploy_if_configured(call: &Call, project_id: &str, task_id: &str) {
    let command = match call.ports.svc_get_board_settings(json!(project_id)) {
        Ok(settings) => js_trim(&field(&settings, "deployCommand")).to_string(),
        Err(error) => return eprintln!("[deploy] board settings unreadable for {project_id}: {error}"),
    };
    if command.is_empty() {
        return;
    }
    let propose = || -> Result<(), PortError> {
        let proposed = call.ports.svc_propose_deploy(json!({ "taskId": task_id, "command": command }))?;
        if truthy(&proposed) {
            call.task_updated(project_id, proposed)?;
        }
        Ok(())
    };
    if let Err(error) = propose() {
        eprintln!("[deploy] propose failed for {task_id}: {error}");
    }
}

/// The folder of a board among the known ones.
fn folder(ports: &dyn Ports, project_id: &str) -> Result<Option<String>, PortError> {
    for dir in ports.list_project_dirs().map(|v| crate::call::strings(&v)).unwrap_or_default() {
        if ports.project_id_for_path(json!(dir))?.as_str() == Some(project_id) {
            return Ok(Some(dir));
        }
    }
    Ok(None)
}

/// A CONFIRMED deploy, in the project's own checkout. The outcome lands on the card.
pub(crate) fn run_deploy(d: &Detached, project_id: &str, task_id: &str, command: &str) {
    let ports = &*d.ports;
    let settle = |ok: bool, detail: String| {
        match ports.svc_finish_deploy(json!({ "taskId": task_id, "ok": ok, "detail": detail })) {
            Ok(task) => drop(ports.broadcast(crate::call::event("task:updated", project_id, task))),
            Err(error) => eprintln!("[deploy] finish failed for {task_id}: {error}"),
        }
    };
    let Ok(Some(cwd)) = folder(ports, project_id) else {
        return settle(false, "progetto non risolvibile su questo host: nessun checkout da usare.".into()); // allow-italian
    };
    // 10 minutes: past that a deploy is stuck, not slow.
    let run = match ports.run_deploy_command(json!(command), json!(cwd), json!(600_000)) {
        Ok(run) => run,
        Err(error) => return settle(false, format!("`{command}`: {error}")),
    };
    if truthy(&run["spawnFailed"]) {
        return settle(false, format!("`{command}`: {}", field(&run, "spawnError")));
    }
    let code = run["exitCode"].as_i64().unwrap_or(124);
    let tail = |name: &str| utf16_tail(js_trim(&field(&run, name)), 1500);
    let mut body = tail("stderr");
    if body.is_empty() {
        body = tail("stdout");
    }
    let mut detail = format!("`{command}` (exit {code})");
    if !body.is_empty() {
        detail.push_str(&format!("\n\n```\n{body}\n```"));
    }
    settle(code == 0, detail);
}

/// Push the project's current branch to origin. Shared by `/publish` and by
/// "land and publish". The answer is the object `publishProject` returns.
pub(crate) fn publish_project(ports: &dyn Ports, project_id: &str) -> Result<Value, PortError> {
    let Some(path) = folder(ports, project_id)? else {
        return Ok(json!({ "ok": false, "error": "project not found", "code": "not_found" }));
    };
    let branch = js_trim(&crate::git::run_git_cap(ports, &path, &["symbolic-ref", "--short", "HEAD"], "write")?.out).to_string();
    if branch.is_empty() {
        return Ok(json!({ "ok": false, "error": "detached HEAD: nothing to publish.", "code": "detached_head" }));
    }
    // A pre-push hook may run for minutes.
    let push = crate::git::run_git_cap(ports, &path, &["push", "origin", &branch], "long")?;
    if push.code != 0 {
        let said = if push.err.is_empty() { &push.out } else { &push.err };
        let mut error = utf16_tail(js_trim(said), 400);
        if error.is_empty() {
            error = "git push fallito".into(); // allow-italian
        }
        return Ok(json!({ "ok": false, "branch": branch, "error": error }));
    }
    let output = utf16_tail(js_trim(&format!("{}\n{}", push.err, push.out)), 400);
    Ok(json!({ "ok": true, "branch": branch, "output": output }))
}

/// The answer of `POST .../publish`.
pub(crate) fn publish_status_code(result: &Value) -> u16 {
    if result["error"] == json!("progetto non trovato") {
        404 // allow-italian: unreachable in Bun too, `publishProject` says "project not found"
    } else if truthy(&result["branch"]) {
        502
    } else {
        400
    }
}
