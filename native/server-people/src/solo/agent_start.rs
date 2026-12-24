//! What a guest holds (`GET /api/auth/shared`) and the agent-start capability of
//! a project (`server/routes/agent-start-capabilities.ts`,
//! `server/lib/{delegated-agent-start,grants-query}.ts`).

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{params, params_from_iter, Connection, Result};

use super::access::devices_of_subject;
use super::share::{changed, first_column, is_subject_kind, rejection};
use super::{text, trim, uuid, Ask, Done};
use crate::db::{self, number, text as cell};

const REVOKED: &str = "delegated_capability_revoked";

/// What the rest of the server says, gathered before the database is opened.
#[derive(Debug, Clone, Default)]
pub struct Facts {
    /// `machineStore.upsertLocal().id`; `None` without the store.
    pub local_machine: Option<String>,
    /// The coding models a task may run; `None` when no provider registry is wired.
    pub task_models: Option<Vec<String>>,
    /// The normalised `origin` of the project's repository.
    pub repository_key: Option<String>,
}

// ── Grants (`grants-query.ts`).

type Principals = Vec<(&'static str, String)>;

fn principals(db: &Connection, device: &str) -> Result<Principals> {
    let p = db::resolve_principals(db, device)?;
    let mut list = vec![("device", device.to_string())];
    list.extend(p.person_id.map(|id| ("person", id)));
    list.extend(p.orgs.into_iter().map(|id| ("org", id)));
    Ok(list)
}

fn matching(principals: &Principals) -> (String, Vec<String>) {
    let sql = principals.iter().map(|_| "(subject_type = ? AND subject_id = ?)").collect::<Vec<_>>().join(" OR ");
    let args = principals.iter().flat_map(|(kind, id)| [kind.to_string(), id.clone()]).collect();
    (sql, args)
}

#[derive(Default)]
struct Projects(HashMap<String, (String, Vec<String>)>);

impl Projects {
    fn of(&mut self, db: &Connection, id: &str) -> (String, Vec<String>) {
        self.0.entry(id.to_string()).or_insert_with(|| db::project_identity(db, id)).clone()
    }
}

/// `effectiveLevel`: a deny beats everything, else the highest.
fn effective(levels: &[String]) -> Option<&'static str> {
    if levels.is_empty() {
        return None;
    }
    if levels.iter().any(|l| l == "deny") {
        return Some("deny");
    }
    ["edit", "comment"].into_iter().find(|want| levels.iter().any(|l| l == want)).or(Some("read"))
}

fn levels(db: &Connection, principals: &Principals, kind: &str, ids: &[String]) -> Result<Vec<String>> {
    let (who, args) = matching(principals);
    let sql = format!("SELECT level FROM grants WHERE resource_type = ? AND resource_id IN ({}) AND ({who})", db::placeholders(ids.len()));
    let all = std::iter::once(kind.to_string()).chain(ids.iter().cloned()).chain(args);
    Ok(first_column(db::all(db, &sql, params_from_iter(all))?))
}

/// The resources of a kind with a row, and those of them that are denied.
fn granted(db: &Connection, principals: &Principals, kind: &str, projects: &mut Projects) -> Result<(Vec<String>, HashSet<String>)> {
    let (who, args) = matching(principals);
    let sql = format!("SELECT resource_id, level FROM grants WHERE resource_type = ? AND ({who})");
    let rows = db::all(db, &sql, params_from_iter(std::iter::once(kind.to_string()).chain(args)))?;
    let rows: Vec<(String, bool)> = rows
        .iter()
        .map(|r| {
            let id = cell(&r[0]);
            let id = if kind == "project" { projects.of(db, id).0 } else { id.to_string() };
            (id, cell(&r[1]) == "deny")
        })
        .collect();
    let denied: HashSet<String> = rows.iter().filter(|r| r.1).map(|r| r.0.clone()).collect();
    let mut seen = HashSet::new();
    let ids = rows.into_iter().map(|r| r.0).filter(|id| !denied.contains(id) && seen.insert(id.clone())).collect();
    Ok((ids, denied))
}

/// `readableTaskIds`: the cards shared one by one and those inside a shared project.
fn readable_tasks(db: &Connection, principals: &Principals, projects: &mut Projects) -> Result<Vec<String>> {
    let (mut ids, denied_tasks) = granted(db, principals, "task", projects)?;
    let (allowed, denied) = granted(db, principals, "project", projects)?;
    let mut inside = Vec::new();
    for board in allowed.into_iter().chain(denied) {
        let (board, aliases) = projects.of(db, &board);
        if effective(&levels(db, principals, "project", &aliases)?).is_some_and(|l| l != "deny") && !inside.contains(&board) {
            inside.push(board);
        }
    }
    if inside.is_empty() {
        return Ok(ids);
    }
    let sql = format!("SELECT id FROM tasks WHERE project_id IN ({})", db::placeholders(inside.len()));
    let Ok(rows) = db::all(db, &sql, params_from_iter(inside)) else { return Ok(ids) };
    for id in first_column(rows) {
        if !denied_tasks.contains(&id) && !ids.contains(&id) {
            ids.push(id);
        }
    }
    Ok(ids)
}

/// `levelFor`: what the gate would allow. A container gives `read` at most.
fn level_for(db: &Connection, principals: &Principals, kind: &str, id: &str, projects: &mut Projects) -> Result<Option<&'static str>> {
    let direct = levels(db, principals, kind, &[id.to_string()])?;
    if !direct.is_empty() {
        return Ok(effective(&direct));
    }
    if kind != "task" {
        return Ok(None);
    }
    let row = db::first(db, "SELECT project_id FROM tasks WHERE id = ?", [id]).ok().flatten();
    let Some(project) = row.as_ref().map(|r| cell(&r[0])).filter(|p| !p.is_empty()) else { return Ok(None) };
    let aliases = projects.of(db, project).1;
    let inherited = effective(&levels(db, principals, "project", &aliases)?);
    Ok(inherited.map(|l| if l == "deny" { "deny" } else { "read" }))
}

// ── Capabilities.

const SELECT: &str = "SELECT c.id, c.recipient_kind, c.recipient_id, c.project_id, c.machine_id, m.name, c.repository_key, c.model, c.effort,
       c.max_duration_minutes, c.granted_by_person_id, c.granted_at, c.expires_at, c.revoked_at
  FROM agent_start_capabilities c LEFT JOIN machines m ON m.id = c.machine_id";

fn capability(r: &[Value]) -> Value {
    json!({
        "id": r[0], "subjectType": r[1], "subjectId": r[2], "projectId": r[3], "machineId": r[4], "machineName": r[5],
        "repositoryKey": r[6], "model": r[7], "effort": r[8], "maxDurationMinutes": r[9],
        "maxAttempts": 1, "fanout": 1,
        "grantedByPersonId": r[10], "grantedAt": r[11], "expiresAt": r[12], "revokedAt": r[13],
    })
}

/// Every capability of the project, under any of its names.
fn list(db: &Connection, aliases: &[String]) -> Result<Vec<Value>> {
    let mut out = Vec::new();
    for alias in aliases {
        let sql = format!("{SELECT} WHERE c.project_id = ? ORDER BY c.granted_at DESC");
        out.extend(db::all(db, &sql, [alias])?.iter().map(|r| capability(r)));
    }
    Ok(out)
}

fn live(db: &Connection, principals: &Principals, aliases: &[String], now: i64, local: Option<&str>) -> Result<Option<Value>> {
    let who = principals.iter().map(|_| "(c.recipient_kind = ? AND c.recipient_id = ?)").collect::<Vec<_>>().join(" OR ");
    let sql = format!(
        "{SELECT} WHERE c.project_id IN ({}) AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ?) AND ({who})
           AND (? IS NULL OR m.base_url IS NOT NULL OR c.machine_id = ?)
           AND (m.base_url IS NULL OR EXISTS (SELECT 1 FROM machine_repository_authorizations a
                 WHERE a.machine_id = c.machine_id AND a.repository_key = c.repository_key AND a.revoked_at IS NULL))
         ORDER BY c.granted_at DESC LIMIT 1",
        db::placeholders(aliases.len())
    );
    let mut args: Vec<Value> = aliases.iter().map(|a| a.clone().into()).collect();
    args.push(now.into());
    args.extend(principals.iter().flat_map(|(kind, id)| [Value::from(*kind), Value::from(id.as_str())]));
    args.extend([Value::from(local), Value::from(local)]);
    let bound = args.iter().map(|v| match v {
        Value::Number(n) => topics_server_core::rusqlite::types::Value::Integer(n.as_i64().unwrap_or(0)),
        Value::String(s) => topics_server_core::rusqlite::types::Value::Text(s.clone()),
        _ => topics_server_core::rusqlite::types::Value::Null,
    });
    Ok(db::first(db, &sql, params_from_iter(bound))?.map(|r| capability(&r)))
}

// ── The guest's inventory.

struct Task {
    id: String,
    status: String,
    project: String,
    dispatch_state: String,
    dispatch_error: String,
    bound: String,
}

fn agent_start(db: &Connection, principals: &Principals, task: &Task, now: i64, local: Option<&str>, projects: &mut Projects) -> Result<Value> {
    let (board, aliases) = projects.of(db, &task.project);
    let live = live(db, principals, &aliases, now, local)?;
    let bound = if task.bound.is_empty() { None } else { list(db, &aliases)?.into_iter().find(|c| c["id"] == task.bound) };
    let Some(capability) = live.as_ref().or(bound.as_ref()) else { return Ok(Value::Null) };
    let mut executable = live.is_some() && task.status == "backlog";
    let sql = format!("SELECT dispatch_paused FROM board_settings WHERE project_id IN ({}) ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END LIMIT 1", db::placeholders(aliases.len()));
    if let Ok(Some(row)) = db::first(db, &sql, params_from_iter(aliases.iter().chain([&board]))) {
        executable &= number(&row[0]) == 0.0;
    }
    let error = task.dispatch_error.as_str();
    let state = match () {
        _ if bound.is_none() => None,
        _ if task.status == "review" || task.status == "done" => Some("completed"),
        _ if error == REVOKED => Some("cancelled"),
        _ if !error.is_empty() => Some("failed"),
        _ if ["starting", "working", "queued"].contains(&task.dispatch_state.as_str()) => Some(task.dispatch_state.as_str()),
        _ => (!task.bound.is_empty() && task.status == "backlog").then_some("cancelled"),
    };
    Ok(json!({
        "capabilityId": capability["id"],
        "machineName": capability["machineName"],
        "model": capability["model"],
        "effort": capability["effort"],
        "maxDurationMinutes": capability["maxDurationMinutes"],
        "executable": executable,
        "state": state,
        "error": (bound.is_some() && !error.is_empty() && error != REVOKED).then_some(error),
    }))
}

/// `GET /api/auth/shared`: only what a grant names. It filters nothing.
pub fn shared(db: &Connection, now: i64, ask: &Ask, local_machine: Option<&str>) -> Done {
    let Some(device) = ask.device_id.as_deref().filter(|d| !d.is_empty()) else { return Done::ok(json!({ "tasks": [], "topics": [] })) };
    let run = || -> Result<Done> {
        let principals = principals(db, device)?;
        let mut projects = Projects::default();
        let (topic_ids, _) = granted(db, &principals, "topic", &mut projects)?;
        let task_ids = readable_tasks(db, &principals, &mut projects)?;

        let columns = first_column(db::all(db, "SELECT name FROM pragma_table_info('tasks')", [])?);
        let start: Vec<&str> = ["dispatch_state", "dispatch_error", "delegated_start_capability_id"].into_iter().filter(|c| columns.iter().any(|have| have == c)).collect();
        let mut tasks = Vec::new();
        if !task_ids.is_empty() {
            let names: Vec<&str> = ["id", "text", "status", "project_id", "preview_image"].into_iter().chain(start).collect();
            let sql = format!("SELECT {} FROM tasks WHERE id IN ({})", names.join(", "), db::placeholders(task_ids.len()));
            for r in db::all(db, &sql, params_from_iter(&task_ids))? {
                let mut row: Map<String, Value> = names.iter().map(|n| n.to_string()).zip(r).collect();
                let field = |row: &Map<String, Value>, key: &str| row.get(key).and_then(Value::as_str).unwrap_or("").to_string();
                let task = Task {
                    id: field(&row, "id"),
                    status: field(&row, "status"),
                    project: field(&row, "project_id"),
                    dispatch_state: field(&row, "dispatch_state"),
                    dispatch_error: field(&row, "dispatch_error"),
                    bound: field(&row, "delegated_start_capability_id"),
                };
                let level = level_for(db, &principals, "task", &task.id, &mut projects)?.unwrap_or("read");
                row.insert("level".into(), level.into());
                let start = agent_start(db, &principals, &task, now, local_machine, &mut projects).unwrap_or(Value::Null);
                row.insert("agentStart".into(), start);
                tasks.push(Value::Object(row));
            }
        }
        let mut topics = Vec::new();
        if !topic_ids.is_empty() {
            let sql = format!("SELECT id, name, updated_at FROM topics WHERE id IN ({})", db::placeholders(topic_ids.len()));
            for r in db::all(db, &sql, params_from_iter(&topic_ids))? {
                let level = level_for(db, &principals, "topic", cell(&r[0]), &mut projects)?.unwrap_or("read");
                topics.push(json!({ "id": r[0], "name": r[1], "updated_at": r[2], "level": level }));
            }
        }
        Ok(Done::ok(json!({ "tasks": tasks, "topics": topics })))
    };
    or_500(run())
}

fn or_500(done: Result<Done>) -> Done {
    done.unwrap_or_else(|error| {
        eprintln!("[people] agent start: {error}");
        Done::error(500, "Internal Server Error")
    })
}

// ── The owner's routes.

fn coded(status: u16, error: &str, code: &str) -> Done {
    Done::json(status, json!({ "error": error, "code": code }))
}

/// The installation owner asking, or `None`.
pub fn owner(db: &Connection, ask: &Ask) -> Option<String> {
    if ask.owner == Some(false) {
        return None;
    }
    let person = match ask.device_id.as_deref().filter(|d| !d.is_empty()) {
        Some(device) => db::acting_person_id(db, Some(device)),
        None => db::first(db, "SELECT person_id FROM installation_owners ORDER BY is_default DESC LIMIT 1", [])
            .ok()?
            .and_then(|r| r[0].as_str().map(str::to_string)),
    }?;
    db::exists(db, "SELECT 1 FROM installation_owners WHERE person_id = ?", [&person]).ok()?.then_some(person)
}

fn owner_required() -> Done {
    coded(403, "installation owner required", "owner_required")
}

/// The folder whose repository a project is, to ask git about.
pub fn project_path(db: &Connection, project_id: &str) -> Option<String> {
    let (board, aliases) = db::project_identity(db, project_id);
    let store = aliases.last().map(String::as_str).unwrap_or(project_id);
    let direct = db::first(db, "SELECT path FROM projects WHERE id = ?", [store]).ok()?;
    let path = match direct {
        Some(row) => row[0].as_str().map(str::to_string),
        None => db::all(db, "SELECT id, path FROM projects WHERE archived = 0", [])
            .ok()?
            .iter()
            .find(|r| db::project_identity(db, cell(&r[0])).0 == board)
            .and_then(|r| r[1].as_str().map(str::to_string)),
    };
    path.filter(|p| !p.is_empty())
}

/// `normalizeRepositoryKey`: `host/owner/name` in lower case.
pub fn repository_key(raw: &str) -> Option<String> {
    let value = trim(raw);
    let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    // `user@host:path`, the form ssh reads.
    let scp = value.split_once(':').and_then(|(left, path)| {
        let host = match left.split_once('@') {
            Some((user, host)) if !user.is_empty() && user.chars().all(word) => host,
            Some(_) => return None,
            None => left,
        };
        (!host.is_empty() && host.chars().all(word) && !path.is_empty() && !path.starts_with("//")).then(|| (host.to_string(), path.to_string()))
    });
    let (host, path) = match scp {
        Some(found) => found,
        None => {
            let url = url::Url::parse(value).ok()?;
            (url.host_str().unwrap_or("").to_string(), url.path().to_string())
        }
    };
    let path = path.trim_matches('/');
    let path = match path.len().checked_sub(4).filter(|&at| path.is_char_boundary(at) && path[at..].eq_ignore_ascii_case(".git")) {
        Some(at) => &path[..at],
        None => path,
    };
    (!host.is_empty() && !path.is_empty()).then(|| format!("{}/{}", host.to_lowercase(), path.to_lowercase()))
}

fn not_wired(what: &str) -> Done {
    eprintln!("[people] not wired: {what}");
    Done::error(500, &format!("not wired: {what}"))
}

fn catalog(db: &Connection, machine: &str, repository: &str, now: i64) -> Option<Vec<String>> {
    let row = db::first(
        db,
        "SELECT models_json FROM machine_delegated_model_catalogs WHERE machine_id=? AND repository_key=? AND revoked_at IS NULL AND expires_at>?",
        params![machine, repository, now],
    )
    .ok()??;
    serde_json::from_str::<Vec<String>>(row[0].as_str()?).ok()
}

/// `GET /api/auth/agent-start-capabilities`.
pub fn capabilities(db: &Connection, now: i64, ask: &Ask, facts: &Facts) -> Done {
    if owner(db, ask).is_none() {
        return owner_required();
    }
    let project_id = crate::js::param(ask.query.as_deref(), "projectId").unwrap_or_default();
    if project_id.is_empty() {
        return coded(400, "projectId required", "invalid_input");
    }
    let Some(task_models) = &facts.task_models else { return not_wired("server-providers::SnapshotManager") };
    let run = || -> Result<Done> {
        let (board, aliases) = db::project_identity(db, &project_id);
        let mut capabilities = list(db, &aliases)?;
        capabilities.sort_by(|a, b| number(&b["grantedAt"]).total_cmp(&number(&a["grantedAt"])));
        let key = facts.repository_key.as_deref();
        let machines = db::all(db, "SELECT id, name, status, base_url FROM machines ORDER BY name", [])?;
        let local = facts.local_machine.clone().or_else(|| machines.iter().find(|m| m[3].is_null()).map(|m| cell(&m[0]).to_string()));
        let sql = format!("SELECT dispatch_model FROM board_settings WHERE project_id IN ({}) ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END LIMIT 1", db::placeholders(aliases.len()));
        let model_of = |row: Option<Vec<Value>>| row.map(|r| cell(&r[0]).to_string()).filter(|m| !m.is_empty());
        let recommended = db::first(db, &sql, params_from_iter(aliases.iter().chain([&board])))
            .and_then(|row| match model_of(row) {
                Some(model) => Ok(Some(model)),
                None => Ok(model_of(db::first(db, "SELECT dispatch_model FROM board_settings WHERE project_id = '*'", [])?)),
            })
            .ok()
            .flatten()
            .filter(|m| task_models.contains(m));
        let options: Vec<Value> = task_models.iter().map(|id| json!({ "id": id })).collect();
        let mut computers = Vec::new();
        // (id, remote, verified, models)
        let mut support: Vec<(String, bool, bool, Vec<String>)> = Vec::new();
        for m in &machines {
            let id = cell(&m[0]).to_string();
            let remote = !m[3].is_null();
            if !remote && Some(&id) != local.as_ref() {
                continue;
            }
            let remote_models = key.filter(|_| remote).and_then(|k| catalog(db, &id, k, now));
            let verified = remote_models.is_some();
            let remote_models = remote_models.unwrap_or_default();
            let available = key.is_some_and(|k| {
                !remote || db::exists(db, "SELECT 1 FROM machine_repository_authorizations WHERE machine_id = ? AND repository_key = ? AND revoked_at IS NULL", [&id, k]).unwrap_or(false)
            });
            computers.push(json!({
                "id": m[0], "name": m[1], "remote": remote, "repositoryKey": key,
                "repositoryName": key.and_then(|k| k.rsplit('/').next()),
                "available": available,
                "modelSupport": if !remote || verified { "verified" } else { "unverified" },
                "models": if remote { remote_models.iter().map(|id| json!({ "id": id })).collect() } else { options.clone() },
            }));
            support.push((id, remote, verified, remote_models));
        }
        for capability in &mut capabilities {
            let model = cell(&capability["model"]).to_string();
            let availability = match support.iter().find(|s| capability["machineId"] == s.0.as_str()) {
                None => "unavailable",
                Some((_, false, ..)) => if task_models.contains(&model) { "available" } else { "unavailable" },
                Some((_, true, true, models)) => if models.contains(&model) { "available" } else { "unavailable" },
                Some(_) => "unverified",
            };
            capability["modelAvailability"] = availability.into();
        }
        let efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
        let durations = [15, 30, 60, 120];
        Ok(Done::ok(json!({
            "capabilities": capabilities,
            "computers": computers,
            "models": options,
            "recommendedModel": recommended,
            "efforts": efforts,
            "durationsMinutes": durations,
            "policyOptions": { "machines": computers, "models": options, "efforts": efforts, "durationsMinutes": durations },
        })))
    };
    or_500(run())
}

fn revoke(db: &Connection, id: &str, project: &str, by: &str, now: i64) -> Result<bool> {
    let changed = db.execute(
        "UPDATE agent_start_capabilities SET revoked_at = ?, revoked_by_person_id = ? WHERE id = ? AND project_id = ? AND revoked_at IS NULL",
        params![now, by, id, project],
    )?;
    Ok(changed == 1)
}

/// `POST /api/auth/agent-start-capabilities`: the answer and the capabilities it
/// replaced, whose runs have to stop.
pub fn put_capability(db: &Connection, now: i64, ask: &Ask, facts: &Facts) -> (Done, Vec<String>) {
    let Some(owner) = owner(db, ask) else { return (owner_required(), Vec::new()) };
    let word = |key: &str| text(&ask.body, key).unwrap_or("");
    let (project_id, subject_type, subject, machine) = (word("projectId"), text(&ask.body, "subjectType"), word("subjectId"), word("machineId"));
    let (model, effort) = (trim(word("model")), trim(word("effort")));
    let minutes = super::field(&ask.body, "maxDurationMinutes").and_then(Value::as_f64).filter(|m| m.fract() == 0.0 && (1.0..=1440.0).contains(m));
    let subject_type = subject_type.filter(|k| is_subject_kind(k));
    let (Some(kind), Some(minutes)) = (subject_type, minutes.map(|m| m as i64)) else {
        return (coded(400, "invalid capability policy", "invalid_input"), Vec::new());
    };
    if [project_id, subject, machine, model, effort].contains(&"") {
        return (coded(400, "invalid capability policy", "invalid_input"), Vec::new());
    }
    let mut replaced = Vec::new();
    let mut run = || -> Result<Done> {
        if let Some((status, code)) = rejection(db, kind, subject)? {
            return Ok(Done::refuse(status, code));
        }
        let Some(row) = db::first(db, "SELECT base_url FROM machines WHERE id = ?", [machine])? else {
            return Ok(coded(404, "machine not found", "machine_not_found"));
        };
        let remote = !row[0].is_null();
        let local = match &facts.local_machine {
            Some(id) => Some(id.clone()),
            None => db::first(db, "SELECT id FROM machines WHERE base_url IS NULL ORDER BY id LIMIT 1", [])?.map(|r| cell(&r[0]).to_string()),
        };
        if !remote && local.as_deref() != Some(machine) {
            return Ok(coded(409, "local machine is not canonical", "machine_not_available"));
        }
        let (board, aliases) = db::project_identity(db, project_id);
        let Some(key) = facts.repository_key.as_deref() else { return Ok(coded(409, "project repository unresolved", "repository_unresolved")) };
        let Some(task_models) = &facts.task_models else { return Ok(not_wired("server-providers::SnapshotManager")) };
        let allowed = if remote {
            let Some(models) = catalog(db, machine, key, now) else {
                return Ok(coded(409, "remote machine model catalog unverified", "model_catalog_unverified"));
            };
            models
        } else {
            task_models.clone()
        };
        if !allowed.iter().any(|m| m == model) {
            return Ok(coded(409, "coding model unavailable", "model_unavailable"));
        }
        let old: Vec<(String, String)> = list(db, &aliases)?
            .iter()
            .filter(|c| c["subjectType"] == kind && c["subjectId"] == subject && c["revokedAt"].is_null())
            .map(|c| (cell(&c["id"]).to_string(), cell(&c["projectId"]).to_string()))
            .collect();
        for (id, project) in &old {
            revoke(db, id, project, &owner, now)?;
        }
        let Ok(id) = uuid() else { return Ok(Done::error(500, "Internal Server Error")) };
        let write = db.unchecked_transaction()?;
        write.execute(
            "UPDATE agent_start_capabilities SET revoked_at = ?, revoked_by_person_id = ? WHERE recipient_kind = ? AND recipient_id = ? AND project_id = ? AND revoked_at IS NULL",
            params![now, owner, kind, subject, board],
        )?;
        write.execute(
            "INSERT INTO agent_start_capabilities
               (id, recipient_kind, recipient_id, project_id, machine_id, repository_key, model, effort,
                max_duration_minutes, max_attempts, fanout, granted_by_person_id, granted_at, expires_at)
             VALUES (?,?,?,?,?,?,?,?,?,1,1,?,?,NULL)",
            params![id, kind, subject, board, machine, key, model, effort, minutes, owner, now],
        )?;
        write.commit()?;
        replaced = old.into_iter().map(|c| c.0).collect();
        let row = db::first(db, &format!("{SELECT} WHERE c.id = ?"), [&id])?;
        let done = Done::json(201, json!({ "capability": row.map(|r| capability(&r)) }));
        Ok(changed(done, devices_of_subject(db, kind, subject)))
    };
    let done = or_500(run());
    (done, replaced)
}

/// `DELETE /api/auth/agent-start-capabilities`: the answer (`canceledRuns` still
/// to fill) and the capability revoked.
pub fn delete_capability(db: &Connection, now: i64, ask: &Ask) -> (Done, Option<String>) {
    let Some(owner) = owner(db, ask) else { return (owner_required(), None) };
    let param = |name| crate::js::param(ask.query.as_deref(), name).unwrap_or_default();
    let (project_id, id) = (param("projectId"), param("capabilityId"));
    if project_id.is_empty() || id.is_empty() {
        return (coded(400, "projectId and capabilityId required", "invalid_input"), None);
    }
    let mut revoked = None;
    let mut run = || -> Result<Done> {
        let existing = list(db, &db::project_identity(db, &project_id).1)?.into_iter().find(|c| c["id"] == id.as_str());
        let Some(existing) = existing else { return Ok(coded(404, "capability not found", "not_found")) };
        if !revoke(db, &id, cell(&existing["projectId"]), &owner, now)? {
            return Ok(coded(409, "capability already revoked", "already_revoked"));
        }
        revoked = Some(id.clone());
        let devices = devices_of_subject(db, cell(&existing["subjectType"]), cell(&existing["subjectId"]));
        Ok(changed(Done::ok(json!({ "ok": true, "canceledRuns": 0 })), devices))
    };
    let done = or_500(run());
    (done, revoked)
}

/// How many runs still hang on a capability: what a dispatcher would have to stop.
pub fn runs_of(db: &Connection, capability_id: &str) -> Result<i64> {
    let local = db::count(db, "SELECT COUNT(*) FROM tasks WHERE delegated_start_capability_id = ? AND status IN ('todo', 'in_progress')", [capability_id])?;
    let remote = db::count(
        db,
        "SELECT COUNT(*) FROM delegated_node_requests WHERE direction='origin' AND purpose='authorization' AND capability_id=? AND state NOT IN ('revoked','denied','expired')",
        [capability_id],
    )
    .unwrap_or(0);
    Ok(local + remote)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repository_has_one_key_however_it_is_spelled() {
        for spelled in ["git@Example.com:Acme/Tool.git", "https://example.com/acme/tool", "ssh://git@example.com/acme/tool.git/", "example.com:acme/tool"] {
            assert_eq!(repository_key(spelled).as_deref(), Some("example.com/acme/tool"), "{spelled}");
        }
        assert_eq!((repository_key(""), repository_key("not a url"), repository_key("https://example.com/")), (None, None, None));
    }

    #[test]
    fn a_deny_beats_every_level() {
        let l = |v: &[&str]| effective(&v.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!((l(&[]), l(&["read", "edit"]), l(&["comment", "deny"])), (None, Some("edit"), Some("deny")));
    }
}
