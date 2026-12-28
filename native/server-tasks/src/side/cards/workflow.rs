//! `server/services/board-workflow.ts`: the writer and reader of
//! `board_workflow_rules`, and the check of a workflow column.

use serde::Serialize;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

use super::text;
use crate::api::{Result, TaskError};

pub const GLOBAL_WORKFLOW_SCOPE: &str = "*";
pub const STAGE_CI: &str = "ci";

// The parsers below are `shared/workflow.ts`, which no card of the port owns.
// TODO(core): move them next to the rest of shared/workflow.ts.

#[derive(Debug, Clone, Serialize)]
pub struct PersonPath {
    pub pattern: String,
    pub why: String,
}

fn parse_ci_phase(v: &Value) -> Option<&'static str> {
    match v {
        Value::Bool(true) => Some("before"),
        Value::Bool(false) => Some("off"),
        _ => ["before", "after", "off"].into_iter().find(|m| v.as_str() == Some(m)),
    }
}

fn parse_scheduled_review_minutes(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    if n.fract() != 0.0 {
        return None;
    }
    (n == 0.0 || (10.0..=1440.0).contains(&n)).then_some(n as i64)
}

fn parse_reviewer_models(v: &Value) -> Option<Map<String, Value>> {
    let object = v.as_object()?;
    let mut out = Map::new();
    for key in ["primary", "fallback"] {
        match object.get(key) {
            None | Some(Value::Null) => {}
            Some(Value::String(m)) if m.is_empty() => {}
            Some(Value::String(m)) if m.len() <= 80 && m.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b)) => {
                out.insert(key.into(), m.clone().into());
            }
            _ => return None,
        }
    }
    Some(out)
}

fn parse_reviewer_covers(v: &Value) -> Option<Vec<String>> {
    let list = v.as_array().filter(|a| a.len() <= 20)?;
    let mut out: Vec<String> = Vec::new();
    for x in list {
        let c = text::trim(x.as_str()?).to_lowercase();
        let ok = c.len() <= 30 && c.starts_with(|f: char| f.is_ascii_lowercase()) && c.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-');
        if !ok {
            return None;
        }
        if !out.contains(&c) {
            out.push(c);
        }
    }
    Some(out)
}

fn parse_person_paths(v: &Value) -> Option<Vec<PersonPath>> {
    let list = v.as_array().filter(|a| a.len() <= 200)?;
    let mut out = Vec::new();
    for x in list {
        let pattern = text::trim(x["pattern"].as_str().unwrap_or_default());
        let why = text::trim(x["why"].as_str().unwrap_or_default());
        if pattern.is_empty() || text::len(pattern) > 300 || text::len(why) > 80 {
            return None;
        }
        out.push(PersonPath { pattern: pattern.into(), why: if why.is_empty() { "this board".into() } else { why.into() } });
    }
    Some(out)
}

/// The choices of the placement triage, by the key they are stored and sent under.
pub const TRIAGE_CHOICES: [&str; 7] = ["version", "branch", "dependency", "duplicate", "newVersion", "closeVersion", "moveDate"];
pub const TRIAGE_MODES: [&str; 3] = ["apply", "propose", "off"];

/// `{choice: mode}`; a `null` mode is kept, it hands the choice back.
pub fn parse_triage_modes(v: &Value) -> Option<Map<String, Value>> {
    let object = v.as_object()?;
    let known = object.iter().all(|(key, mode)| {
        TRIAGE_CHOICES.contains(&key.as_str()) && (mode.is_null() || mode.as_str().is_some_and(|m| TRIAGE_MODES.contains(&m)))
    });
    known.then(|| object.clone())
}

fn read_own_triage(db: &Connection, scope: &str) -> Option<Map<String, Value>> {
    let raw: Option<String> = db.query_row("SELECT triage FROM board_workflow_rules WHERE scope = ?1", [scope], |r| r.get(0)).optional().ok()??;
    parse_triage_modes(&serde_json::from_str(&raw.filter(|r| !r.is_empty())?).ok()?)
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRulesRow {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub triage: Option<Map<String, Value>>,
    pub ci_phase: Option<&'static str>,
    pub person_paths: Option<Vec<PersonPath>>,
    pub scheduled_review_minutes: Option<i64>,
    pub reviewer_models: Option<Map<String, Value>>,
    pub reviewer_covers: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRules {
    pub ci_phase: &'static str,
    pub person_paths: Vec<PersonPath>,
    pub scheduled_review_minutes: i64,
    pub reviewer_models: Map<String, Value>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reviewer_covers: Vec<String>,
    /// Only what a person set; the defaults are the triage's own.
    #[serde(skip_serializing_if = "Map::is_empty")]
    pub triage: Map<String, Value>,
}

fn read_own_reviewer_covers(db: &Connection, scope: &str) -> Option<Vec<String>> {
    let raw: Option<String> = db.query_row("SELECT reviewer_covers FROM board_workflow_rules WHERE scope = ?1", [scope], |r| r.get(0)).optional().ok()??;
    parse_reviewer_covers(&serde_json::from_str(&raw.filter(|r| !r.is_empty())?).ok()?)
}

/// `None` when there is no row or it cannot be read; an unreadable list of
/// person paths is an error, never an empty list.
pub fn read_own_workflow_rules(db: &Connection, scope: &str) -> Result<Option<WorkflowRulesRow>> {
    type Raw = (Option<i64>, Option<String>, Option<f64>, Option<String>);
    let row: Option<Raw> = db
        .query_row(
            "SELECT ci_phase, person_paths, scheduled_review_minutes, reviewer_models FROM board_workflow_rules WHERE scope = ?1",
            [scope],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .unwrap_or(None);
    let Some((phase, paths, minutes, models)) = row else { return Ok(None) };
    let person_paths = match paths.filter(|p| !p.is_empty()) {
        None => None,
        Some(raw) => match serde_json::from_str(&raw).ok().as_ref().and_then(parse_person_paths) {
            Some(list) => Some(list),
            None => return Err(TaskError::new("internal", format!("board_workflow_rules: unreadable person_paths for {scope}"))),
        },
    };
    Ok(Some(WorkflowRulesRow {
        ci_phase: phase.and_then(|p| match p {
            1 => Some("before"),
            0 => Some("off"),
            2 => Some("after"),
            _ => None,
        }),
        person_paths,
        scheduled_review_minutes: minutes.and_then(|m| parse_scheduled_review_minutes(&json!(m))),
        reviewer_models: models.filter(|m| !m.is_empty()).and_then(|m| serde_json::from_str(&m).ok()).as_ref().and_then(parse_reviewer_models),
        reviewer_covers: read_own_reviewer_covers(db, scope),
        triage: read_own_triage(db, scope),
    }))
}

pub fn read_workflow_rules(db: &Connection, project_id: &str) -> Result<WorkflowRules> {
    let global = read_own_workflow_rules(db, GLOBAL_WORKFLOW_SCOPE)?.unwrap_or_default();
    let project = if project_id == GLOBAL_WORKFLOW_SCOPE { None } else { read_own_workflow_rules(db, project_id)? }.unwrap_or_default();
    let mut models = global.reviewer_models.unwrap_or_default();
    models.extend(project.reviewer_models.unwrap_or_default());
    let mut triage = global.triage.unwrap_or_default();
    triage.extend(project.triage.unwrap_or_default());
    let mut paths = global.person_paths.unwrap_or_default();
    paths.extend(project.person_paths.unwrap_or_default());
    Ok(WorkflowRules {
        ci_phase: project.ci_phase.or(global.ci_phase).unwrap_or("before"),
        person_paths: paths,
        scheduled_review_minutes: project.scheduled_review_minutes.or(global.scheduled_review_minutes).unwrap_or(0),
        reviewer_models: models,
        reviewer_covers: project.reviewer_covers.or(global.reviewer_covers).unwrap_or_default(),
        triage,
    })
}

/// `patch` holds only the fields to change; `null` hands one back to the global rule.
pub fn write_workflow_rules(db: &Connection, scope: &str, patch: &Value, now: &str) -> Result<()> {
    let refuse = |message: &str| TaskError::new("internal", message);
    if scope.is_empty() {
        return Err(refuse("scope is required"));
    }
    if patch.get("personPaths").is_some_and(|p| !p.is_null() && parse_person_paths(p).is_none()) {
        return Err(refuse("invalid personPaths"));
    }
    let current = read_own_workflow_rules(db, scope)?.unwrap_or_default();
    // Choice by choice: one not sent stays, a `null` one is inherited again.
    let had_triage = current.triage.is_some();
    let triage = match patch.get("triage") {
        None => current.triage.clone(),
        Some(Value::Null) => None,
        Some(sent) => {
            let sent = parse_triage_modes(sent).ok_or_else(|| refuse("invalid triage"))?;
            let mut merged = current.triage.clone().unwrap_or_default();
            merged.extend(sent);
            merged.retain(|_, mode| !mode.is_null());
            Some(merged).filter(|m| !m.is_empty())
        }
    };
    let had_covers = current.reviewer_covers.is_some();
    let next = WorkflowRulesRow {
        ci_phase: patch.get("ciPhase").map_or(current.ci_phase, parse_ci_phase),
        person_paths: patch.get("personPaths").map_or(current.person_paths, parse_person_paths),
        scheduled_review_minutes: patch.get("scheduledReviewMinutes").map_or(current.scheduled_review_minutes, parse_scheduled_review_minutes),
        reviewer_models: patch.get("reviewerModels").map_or(current.reviewer_models, parse_reviewer_models),
        reviewer_covers: patch.get("reviewerCovers").map_or(current.reviewer_covers, parse_reviewer_covers),
        triage,
    };
    let has_models = next.reviewer_models.as_ref().is_some_and(|m| !m.is_empty());
    let has_paths = next.person_paths.as_ref().is_some_and(|p| !p.is_empty());
    if next.ci_phase.is_none() && !has_paths && next.scheduled_review_minutes.is_none() && !has_models && next.reviewer_covers.is_none() && next.triage.is_none() {
        db.execute("DELETE FROM board_workflow_rules WHERE scope = ?1", [scope])?;
        return Ok(());
    }
    let phase = next.ci_phase.map(|p| match p {
        "before" => 1,
        "off" => 0,
        _ => 2,
    });
    let encode = |v: &Value| topics_server_core::js::stringify(v);
    let paths = next.person_paths.filter(|p| !p.is_empty()).map(|p| encode(&json!(p)));
    let models = next.reviewer_models.filter(|_| has_models).map(|m| encode(&Value::Object(m)));
    db.execute(
        "INSERT INTO board_workflow_rules (scope, ci_phase, person_paths, scheduled_review_minutes, reviewer_models, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(scope) DO UPDATE SET ci_phase = excluded.ci_phase, person_paths = excluded.person_paths, scheduled_review_minutes = excluded.scheduled_review_minutes, reviewer_models = excluded.reviewer_models, updated_at = excluded.updated_at",
        params![scope, phase, paths, next.scheduled_review_minutes, models, now],
    )?;
    if next.reviewer_covers.is_some() || had_covers {
        let covers = next.reviewer_covers.map(|c| encode(&json!(c)));
        db.execute("UPDATE board_workflow_rules SET reviewer_covers = ?1 WHERE scope = ?2", params![covers, scope])?;
    }
    if next.triage.is_some() || had_triage {
        let triage = next.triage.map(|t| encode(&Value::Object(t)));
        db.execute("UPDATE board_workflow_rules SET triage = ?1 WHERE scope = ?2", params![triage, scope])?;
    }
    Ok(())
}

/// Is `stage` a column of the board, compatible with `status`? `Ok(None)` is the
/// default column of its status.
pub fn check_stage(columns: &[(&str, &str)], stage: &str, status: Option<&str>) -> std::result::Result<Option<String>, String> {
    if stage == STAGE_CI {
        return Err(format!("the \"{STAGE_CI}\" column is entered by approving or landing the card, not by moving it there"));
    }
    let Some((id, base)) = columns.iter().find(|c| c.0 == stage) else {
        let ids: Vec<&str> = columns.iter().map(|c| c.0).collect();
        return Err(format!("stage \"{stage}\" is not a column of this board's workflow ({})", ids.join(", ")));
    };
    if let Some(status) = status.filter(|s| s != base) {
        return Err(format!("stage \"{stage}\" holds cards in status \"{base}\", not \"{status}\""));
    }
    Ok((id != base).then(|| stage.to_string()))
}

/// `WORKFLOW_COLUMNS`: `(id, base status)`.
pub const WORKFLOW_COLUMNS: [(&str, &str); 6] =
    [("backlog", "backlog"), ("todo", "todo"), ("in_progress", "in_progress"), ("review", "review"), (STAGE_CI, "review"), ("done", "done")];
