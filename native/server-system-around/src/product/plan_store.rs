//! Writes of the plan and its REST routes (`server/services/plan.ts`,
//! `server/routes/plan.ts`). No route touches the cards.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, params, types::Value as Sql, Connection, OptionalExtension};

use super::big_cards::{big_cards_route, title_key};
use super::goals_view::goals_view;
use super::js;
use super::plan_comments::{add_version_comment, leaving_loose_versions, list_version_comments, settle_version_comments, versions_of};
use super::plan::{build_plan, rows, PlanOptions};
use super::ports::{PlanRules, ProjectIds};

/// The tables only this slice writes once it is on.
pub const PLAN_TABLES: &[&str] = &["plan_areas", "plan_milestones", "plan_task_links", "plan_sources", "plan_loose_cards", "plan_forecasts", "plan_closed_versions", "plan_version_dates", "plan_version_comments"];
const MILESTONE_STATUS: [&str; 3] = ["open", "done", "dropped"];

#[derive(Debug)]
pub enum PlanError {
    NotFound(String),
    Invalid(String),
    Conflict(String),
    /// Anything Bun would not catch: a 500.
    Internal(String),
}

impl From<rusqlite::Error> for PlanError {
    fn from(e: rusqlite::Error) -> Self {
        PlanError::Internal(e.to_string())
    }
}

pub(super) fn invalid<T>(message: &str) -> Result<T, PlanError> {
    Err(PlanError::Invalid(message.into()))
}

fn missing<T>(message: &str) -> Result<T, PlanError> {
    Err(PlanError::NotFound(message.into()))
}

fn optional(v: Option<&Value>, field: &str) -> Result<Option<String>, PlanError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(js::trim(s).to_string()).filter(|s| !s.is_empty())),
        Some(_) => invalid(&format!("{field} must be a string")),
    }
}

fn required(v: Option<&Value>, field: &str) -> Result<String, PlanError> {
    match optional(v, field)? {
        Some(s) => Ok(s),
        None => invalid(&format!("{field} is required")),
    }
}

pub(super) fn now() -> String {
    topics_server_core::js::iso_time(topics_server_core::js::now_ms())
}

pub(super) fn new_id(db: &Connection) -> Result<String, PlanError> {
    let bytes: Vec<u8> = db.query_row("SELECT randomblob(16)", [], |r| r.get(0))?;
    let hex: String = bytes
        .iter()
        .enumerate()
        .map(|(i, b)| match i {
            6 => format!("{:02x}", (b & 0x0f) | 0x40),
            8 => format!("{:02x}", (b & 0x3f) | 0x80),
            _ => format!("{b:02x}"),
        })
        .collect();
    Ok(format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]))
}

fn row_by_id(db: &Connection, table: &str, id: &str) -> Result<Value, PlanError> {
    let found = rows(db, &format!("SELECT * FROM {table} WHERE id = ?"), [id])?;
    Ok(found.into_iter().next().map(Value::Object).unwrap_or(Value::Null))
}

fn exists(db: &Connection, table: &str, id: &str) -> Result<bool, PlanError> {
    Ok(db.query_row(&format!("SELECT 1 FROM {table} WHERE id = ?"), [id], |_| Ok(())).optional()?.is_some())
}

fn next_position(db: &Connection, table: &str, column: &str, id: &str) -> Result<f64, PlanError> {
    let max: Option<f64> = db.query_row(&format!("SELECT MAX(position) AS m FROM {table} WHERE {column} = ?"), [id], |r| r.get(0))?;
    Ok(max.unwrap_or(-1.0) + 1.0)
}

/// A JS number bound as Bun binds it: integral values as integers.
fn number(n: f64) -> Sql {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        Sql::Integer(n as i64)
    } else {
        Sql::Real(n)
    }
}

pub fn create_area(db: &Connection, input: &Value) -> Result<Value, PlanError> {
    let project = required(input.get("projectId"), "projectId")?;
    let name = required(input.get("name"), "name")?;
    let (id, at) = (new_id(db)?, now());
    let position = number(next_position(db, "plan_areas", "project_id", &project)?);
    db.execute(
        "INSERT INTO plan_areas (id, project_id, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)",
        params![id, project, name, position, at, at],
    )?;
    row_by_id(db, "plan_areas", &id)
}

pub fn update_area(db: &Connection, id: &str, input: &Value) -> Result<Value, PlanError> {
    let row = row_by_id(db, "plan_areas", id)?;
    if row.is_null() {
        return missing("area not found");
    }
    let name = match input.get("name") {
        None => row["name"].as_str().unwrap_or_default().to_string(),
        some => required(some, "name")?,
    };
    let position = input.get("position").and_then(Value::as_f64).or_else(|| row["position"].as_f64()).unwrap_or(0.0);
    db.execute("UPDATE plan_areas SET name = ?, position = ?, updated_at = ? WHERE id = ?", params![name, number(position), now(), id])?;
    row_by_id(db, "plan_areas", id)
}

/// Deletes the area and its milestones (cascade): cards are unlinked, never deleted.
pub fn delete_area(db: &Connection, id: &str) -> Result<(), PlanError> {
    if !exists(db, "plan_areas", id)? {
        return missing("area not found");
    }
    let held = versions_of(db, "a.id", id)?;
    db.execute("DELETE FROM plan_areas WHERE id = ?", [id])?;
    for (project, title) in &held {
        settle_version_comments(db, project, title, None)?;
    }
    Ok(())
}

pub fn create_milestone(db: &Connection, input: &Value) -> Result<Value, PlanError> {
    let area = required(input.get("areaId"), "areaId")?;
    if !exists(db, "plan_areas", &area)? {
        return missing("area not found");
    }
    let title = required(input.get("title"), "title")?;
    let (id, at) = (new_id(db)?, now());
    let expected = optional(input.get("expectedResult"), "expectedResult")?;
    let criteria = optional(input.get("completionCriteria"), "completionCriteria")?;
    let owner = optional(input.get("owner"), "owner")?;
    let target = optional(input.get("targetDate"), "targetDate")?;
    let position = number(next_position(db, "plan_milestones", "area_id", &area)?);
    db.execute(
        "INSERT INTO plan_milestones (id, area_id, title, expected_result, completion_criteria, owner, target_date, position, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)",
        params![id, area, title, expected, criteria, owner, target, position, at, at],
    )?;
    row_by_id(db, "plan_milestones", &id)
}

pub fn update_milestone(db: &Connection, id: &str, input: &Value) -> Result<Value, PlanError> {
    let row = row_by_id(db, "plan_milestones", id)?;
    if row.is_null() {
        return missing("milestone not found");
    }
    let text = |v: &Value| v.as_str().map(str::to_string);
    let status = match input.get("status") {
        Some(v) => js::string(v),
        None => js::string(&row["status"]),
    };
    if !MILESTONE_STATUS.contains(&status.as_str()) {
        return invalid("invalid status");
    }
    let mut area = text(&row["area_id"]).unwrap_or_default();
    if let Some(wanted) = input.get("areaId").and_then(Value::as_str).filter(|a| *a != area) {
        let project_of = |a: &str| -> Result<Option<String>, PlanError> {
            Ok(db.query_row("SELECT project_id FROM plan_areas WHERE id = ?", [a], |r| r.get(0)).optional()?)
        };
        let from = project_of(&area)?;
        let Some(to) = project_of(wanted)? else { return missing("area not found") };
        if Some(to) != from {
            return invalid("area belongs to another project");
        }
        area = wanted.to_string();
    }
    let pick = |key: &str, column: &str, must: bool| -> Result<Option<String>, PlanError> {
        match input.get(key) {
            None => Ok(text(&row[column])),
            some if must => required(some, key).map(Some),
            some => optional(some, key),
        }
    };
    let title = pick("title", "title", true)?;
    let expected = pick("expectedResult", "expected_result", false)?;
    let criteria = pick("completionCriteria", "completion_criteria", false)?;
    let owner = pick("owner", "owner", false)?;
    let target = pick("targetDate", "target_date", false)?;
    let position = input.get("position").and_then(Value::as_f64).or_else(|| row["position"].as_f64()).unwrap_or(0.0);
    db.execute(
        "UPDATE plan_milestones SET title=?, expected_result=?, completion_criteria=?, owner=?, target_date=?, status=?, area_id=?, position=?, updated_at=? WHERE id=?",
        params![title, expected, criteria, owner, target, status, area, number(position), now(), id],
    )?;
    let old = row["title"].as_str().unwrap_or_default();
    if let Some((project, renamed)) = versions_of(db, "m.id", id)?.first() {
        if title_key(renamed) != title_key(old) {
            settle_version_comments(db, project, old, Some(renamed))?;
        }
    }
    row_by_id(db, "plan_milestones", id)
}

pub fn delete_milestone(db: &Connection, id: &str) -> Result<(), PlanError> {
    if !exists(db, "plan_milestones", id)? {
        return missing("milestone not found");
    }
    let held = versions_of(db, "m.id", id)?;
    db.execute("DELETE FROM plan_milestones WHERE id = ?", [id])?;
    for (project, title) in &held {
        settle_version_comments(db, project, title, None)?;
    }
    Ok(())
}

/// Links (or moves) a card to a milestone of the same project.
pub fn link_task(db: &Connection, task_id: &str, milestone_id: Option<&Value>) -> Result<(), PlanError> {
    let Some(milestone) = milestone_id.and_then(Value::as_str).filter(|m| !m.is_empty()) else {
        return invalid("milestoneId is required");
    };
    let task: Option<String> = db.query_row("SELECT project_id FROM tasks WHERE id = ?", [task_id], |r| r.get(0)).optional()?;
    let Some(task_project) = task else { return missing("task not found") };
    let of_milestone: Option<String> = db
        .query_row("SELECT a.project_id FROM plan_milestones m JOIN plan_areas a ON a.id = m.area_id WHERE m.id = ?", [milestone], |r| r.get(0))
        .optional()?;
    let Some(milestone_project) = of_milestone else { return missing("milestone not found") };
    if milestone_project != task_project {
        return invalid("milestone belongs to another project");
    }
    // A moved card takes the new time too: the forecast sees the move by it.
    leaving_loose_versions(db, task_id, || {
        db.execute(
            "INSERT INTO plan_task_links (task_id, milestone_id, created_at) VALUES (?,?,?)
                ON CONFLICT(task_id) DO UPDATE SET milestone_id = excluded.milestone_id, created_at = excluded.created_at",
            params![task_id, milestone, now()],
        )?;
        db.execute("DELETE FROM plan_loose_cards WHERE task_id = ?", [task_id])?;
        Ok(())
    })
}

pub fn unlink_task(db: &Connection, task_id: &str) -> Result<(), PlanError> {
    leaving_loose_versions(db, task_id, || {
        db.execute("DELETE FROM plan_task_links WHERE task_id = ?", [task_id])?;
        db.execute("DELETE FROM plan_loose_cards WHERE task_id = ?", [task_id])?;
        Ok(())
    })
}

pub fn add_source(db: &Connection, input: &Value, rules: &dyn PlanRules) -> Result<Value, PlanError> {
    let task = optional(input.get("taskId"), "taskId")?;
    let milestone = optional(input.get("milestoneId"), "milestoneId")?;
    if task.is_some() == milestone.is_some() {
        return invalid("exactly one of taskId or milestoneId is required");
    }
    let kind = input.get("kind").filter(|k| !k.is_null()).map(js::string).unwrap_or_default();
    if !rules.plan_source_kinds().contains(&kind) {
        return invalid("invalid kind");
    }
    let label = required(input.get("label"), "label")?;
    if let Some(t) = &task {
        if !exists(db, "tasks", t)? {
            return missing("task not found");
        }
    }
    if let Some(m) = &milestone {
        if !exists(db, "plan_milestones", m)? {
            return missing("milestone not found");
        }
    }
    let id = new_id(db)?;
    let url = optional(input.get("url"), "url")?;
    db.execute(
        "INSERT INTO plan_sources (id, task_id, milestone_id, kind, label, url, created_at) VALUES (?,?,?,?,?,?,?)",
        params![id, task, milestone, kind, label, url, now()],
    )?;
    row_by_id(db, "plan_sources", &id)
}

pub fn delete_source(db: &Connection, id: &str) -> Result<(), PlanError> {
    if !exists(db, "plan_sources", id)? {
        return missing("source not found");
    }
    db.execute("DELETE FROM plan_sources WHERE id = ?", [id])?;
    Ok(())
}

/// `matchRoute` with one trailing `:param`: `Ok(None)` when the path is another.
fn param(pathname: &str, base: &str) -> Result<Option<String>, PlanError> {
    match pathname.strip_prefix(base).and_then(|r| r.strip_prefix('/')).filter(|r| !r.contains('/')) {
        None => Ok(None),
        Some(raw) => match js::decode_uri_component(raw) {
            Some(id) => Ok(Some(id)),
            None => Err(PlanError::Internal("URIError: URI error".into())),
        },
    }
}

pub struct PlanRequest<'a> {
    pub method: &'a str,
    pub pathname: &'a str,
    /// First value of each query parameter.
    pub project_id: Option<&'a str>,
    pub include_done: Option<&'a str>,
    /// `view=goals`: what the board's goal cards need, a fraction of the whole tree.
    pub view: Option<&'a str>,
    /// `title` of a big card.
    pub title: Option<&'a str>,
    /// The JSON body; `Null` when it could not be read.
    pub body: &'a Value,
    /// `listProjectDirs()`, empty when it fails.
    pub known_dirs: Vec<String>,
    /// `resolveRequestSigner(req, db).author`: who signs a comment.
    pub author: &'a str,
}

fn dispatch(db: &Connection, req: PlanRequest, rules: &dyn PlanRules, ids: &dyn ProjectIds) -> Result<Option<(u16, Value)>, PlanError> {
    let PlanRequest { method, pathname, body, .. } = req;
    let empty = json!({});
    let body = if body.is_object() || body.is_array() { body } else { &empty };
    let ok = || json!({ "ok": true });
    if pathname == "/api/plan" && method == "GET" {
        let options = PlanOptions {
            project_id: req.project_id.map(str::to_string),
            include_done: req.include_done == Some("1"),
            known_dirs: req.known_dirs,
            ..Default::default()
        };
        let tree = build_plan(db, &options, rules, ids)?;
        return Ok(Some((200, if req.view == Some("goals") { goals_view(tree) } else { tree })));
    }
    if pathname == "/api/plan/comments" && method == "GET" {
        return Ok(Some((200, list_version_comments(db, req.project_id, req.title)?)));
    }
    if pathname == "/api/plan/comments" && method == "POST" {
        return Ok(Some((201, add_version_comment(db, req.author, body)?)));
    }
    if pathname == "/api/plan/big-cards" {
        let project = match req.project_id {
            Some(project) => project,
            None if method == "PUT" => body.get("projectId").and_then(Value::as_str).unwrap_or(""),
            None => "",
        };
        if project.is_empty() {
            return invalid("projectId is required");
        }
        return match big_cards_route(db, rules, project, method, req.title, body) {
            None => Ok(None),
            Some(answer) => answer.map(Some).map_err(PlanError::Internal),
        };
    }
    if pathname == "/api/plan/areas" && method == "POST" {
        return Ok(Some((201, create_area(db, body)?)));
    }
    if let Some(id) = param(pathname, "/api/plan/areas")? {
        if method == "PATCH" {
            return Ok(Some((200, update_area(db, &id, body)?)));
        }
        if method == "DELETE" {
            delete_area(db, &id)?;
            return Ok(Some((200, ok())));
        }
    }
    if pathname == "/api/plan/milestones" && method == "POST" {
        return Ok(Some((201, create_milestone(db, body)?)));
    }
    if let Some(id) = param(pathname, "/api/plan/milestones")? {
        if method == "PATCH" {
            return Ok(Some((200, update_milestone(db, &id, body)?)));
        }
        if method == "DELETE" {
            delete_milestone(db, &id)?;
            return Ok(Some((200, ok())));
        }
    }
    if let Some(id) = param(pathname, "/api/plan/links")? {
        if method == "PUT" {
            link_task(db, &id, body.get("milestoneId"))?;
            return Ok(Some((200, ok())));
        }
        if method == "DELETE" {
            unlink_task(db, &id)?;
            return Ok(Some((200, ok())));
        }
    }
    if pathname == "/api/plan/sources" && method == "POST" {
        return Ok(Some((201, add_source(db, body, rules)?)));
    }
    if let Some(id) = param(pathname, "/api/plan/sources")? {
        if method == "DELETE" {
            delete_source(db, &id)?;
            return Ok(Some((200, ok())));
        }
    }
    Ok(None)
}

/// `planRouter`: `None` when the request is not of this router; `Err` is a 500.
pub fn handle(db: &Connection, req: PlanRequest, rules: &dyn PlanRules, ids: &dyn ProjectIds) -> Option<Result<(u16, Value), String>> {
    if !req.pathname.starts_with("/api/plan") {
        return None;
    }
    match dispatch(db, req, rules, ids) {
        Ok(answer) => answer.map(Ok),
        Err(error) => Some(refusal(error)),
    }
}

/// The answer of a refusal; `Err` is a 500.
pub(super) fn refusal(error: PlanError) -> Result<(u16, Value), String> {
    let (status, code, message) = match error {
        PlanError::NotFound(m) => (404, "not_found", m),
        PlanError::Conflict(m) => (409, "conflict", m),
        PlanError::Invalid(m) => (400, "invalid_input", m),
        PlanError::Internal(m) => return Err(m),
    };
    Ok((status, json!({ "error": message, "code": code })))
}
